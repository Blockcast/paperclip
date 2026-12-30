import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// PEN-3314: deliberately the real metrics module, save for ONE pass-through
// override — see the `vi.mock` below and the recovery-chain series test for why
// a blanket spy would not prove anything.
import {
  HEARTBEAT_RECOVERY_CHAIN_DURATION_METRIC,
  HEARTBEAT_RECOVERY_CHAIN_INFLIGHT_METRIC,
  HEARTBEAT_RECOVERY_CHAIN_SKIPPED_METRIC,
  HEARTBEAT_RECOVERY_CHAIN_STALLED_METRIC,
  recordHeartbeatRecoveryChainDuration,
  recordHeartbeatRecoveryChainSkipped,
  renderMetrics,
} from "../services/metrics.js";

const ORIGINAL_PAPERCLIP_API_URL = process.env.PAPERCLIP_API_URL;
const ORIGINAL_PAPERCLIP_RUNTIME_API_URL = process.env.PAPERCLIP_RUNTIME_API_URL;
const ORIGINAL_PAPERCLIP_RUNTIME_API_CANDIDATES_JSON = process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON;
const ORIGINAL_PAPERCLIP_LISTEN_HOST = process.env.PAPERCLIP_LISTEN_HOST;
const ORIGINAL_PAPERCLIP_LISTEN_PORT = process.env.PAPERCLIP_LISTEN_PORT;

const {
  createAppMock,
  createBetterAuthInstanceMock,
  createDbMock,
  detectPortMock,
  deriveAuthTrustedOriginsMock,
  environmentCustomImagesServiceMock,
  environmentCustomImagesServiceFactoryMock,
  executionWorkspaceCleanupServiceMock,
  executionWorkspaceCleanupServiceFactoryMock,
  feedbackExportServiceMock,
  feedbackServiceFactoryMock,
  fakeServer,
  heartbeatServiceFactoryMock,
  heartbeatServiceMock,
  loadAuthCapabilitiesMock,
  loadConfigMock,
  resolveHeartbeatSchedulingSuppressionMock,
  routineServiceFactoryMock,
  routineServiceMock,
} = vi.hoisted(() => {
  const createAppMock = vi.fn(
    async (_db: unknown, _opts: unknown) => ((_: unknown, __: unknown) => {}) as never,
  );
  const createBetterAuthInstanceMock = vi.fn(() => ({}));
  const createDbMock = vi.fn(() => ({}) as never);
  const detectPortMock = vi.fn(async (port: number) => port);
  const deriveAuthTrustedOriginsMock = vi.fn(() => []);
  const loadAuthCapabilitiesMock = vi.fn(() => ({
    emailPasswordEnabled: true,
    oidcProviders: [],
  }));
  const resolveHeartbeatSchedulingSuppressionMock = vi.fn(() => ({
    suppressed: false,
    reason: null,
  }));
  const heartbeatServiceMock = {
    resolveSchedulingSuppression: resolveHeartbeatSchedulingSuppressionMock,
    resumeRunningExternalRuntimeRuns: vi.fn(async () => 0),
    stopDispatch: vi.fn(),
    reconcileHotRestartAdoption: vi.fn(async () => ({ mode: "none" })),
    reconcileWorkerCrashedRuns: vi.fn(async () => ({ reconciledRunIds: [], retryRunIds: [], unresolvedRunIds: [] })),
    reapOrphanedRuns: vi.fn(async () => ({ reaped: 0, runIds: [] })),
    // PEN-4736: the periodic tick calls this, NOT `reapOrphanedRuns` — it is the
    // same sweep with per-row dispatch suppressed. Startup recovery still calls
    // `reapOrphanedRuns`, so the two spies keep those call sites distinguishable;
    // asserting the periodic latch on `reapOrphanedRuns` would silently pass.
    reapOrphanedRunsPeriodic: vi.fn(async () => ({ reaped: 0, runIds: [] })),
    renewPrelaunchReservationOwnership: vi.fn(async () => undefined),
    promoteDueScheduledRetries: vi.fn(async () => ({ promoted: 0, runIds: [] })),
    resumeQueuedRuns: vi.fn(async () => undefined),
    reconcileStrandedAssignedIssues: vi.fn(async () => ({
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      successfulRunHandoffEscalated: 0,
      escalated: 0,
      skipped: 0,
      issueIds: [],
    })),
    reconcileIssueGraphLiveness: vi.fn(async () => ({
      escalationsCreated: 0,
      dependencyWakesHealed: 0,
    })),
    reconcileTaskWatchdogs: vi.fn(async () => ({ triggered: 0 })),
    scanSilentActiveRuns: vi.fn(async () => ({ created: 0, escalated: 0 })),
    sweepStaleIssueLocks: vi.fn(async () => ({ cleared: 0 })),
    reconcileDetachedQueuedRuns: vi.fn(async () => ({
      scanned: 0,
      terminalized: 0,
      recovered: 0,
      skipped: 0,
      failed: 0,
    })),
    reconcileProductivityReviews: vi.fn(async () => ({ created: 0, updated: 0, failed: 0 })),
    reconcileResolvedBlockerDependents: vi.fn(async () => ({ woken: 0, failed: 0 })),
    reconcileUndeliverableIssueMonitors: vi.fn(async () => ({ scanned: 0, cleared: 0, skipped: 0, failed: 0 })),
    // PEN-5346: the handoff half of the same post-condition. This mock is a
    // LITERAL, not a Proxy, so a method the startup path calls but the literal
    // omits is `undefined` and throws `is not a function` — which is how the
    // two new call sites in `index.ts` took all 11 tests in this file red
    // without touching it. All-zero so the `logger.warn` guard stays quiet.
    reconcileCancelledIssueMonitorRecoveries: vi.fn(async () => ({
      scanned: 0,
      recovered: 0,
      cleared: 0,
      skipped: 0,
      unowned: 0,
      failed: 0,
      pages: 0,
      oldestClearedAt: null,
    })),
    reconcileFailedWakeDispatches: vi.fn(async () => ({ recovered: 0, exhausted: 0 })),
    sweepExpiredRuntimeStatuses: vi.fn(() => 0),
    publishAgentLivenessGauges: vi.fn(async () => {}),
    publishGithubReviewDeadLetterGauge: vi.fn(async () => {}),
    publishAgentWakeupTerminalFailedGauge: vi.fn(async () => {}),
    publishCrashRecoveryCandidateIndexGauge: vi.fn(async () => true),
    tickTimers: vi.fn(async () => ({ checked: 0, enqueued: 0, skipped: 0 })),
  };
  const heartbeatServiceFactoryMock = vi.fn(() => heartbeatServiceMock);
  const environmentCustomImagesServiceMock = {
    cleanupExpiredSetupSessions: vi.fn(async () => ({ scanned: 0, timedOut: 0, failed: 0 })),
  };
  const environmentCustomImagesServiceFactoryMock = vi.fn(() => environmentCustomImagesServiceMock);
  const executionWorkspaceCleanupServiceMock = {
    reconcileExecutionWorkspaceCleanup: vi.fn(async () => ({
      stamped: 0,
      scanned: 0,
      collected: 0,
      skipped: 0,
      failed: 0,
    })),
    stampIdleLegacyWorkspaces: vi.fn(async () => 0),
  };
  const executionWorkspaceCleanupServiceFactoryMock = vi.fn(
    () => executionWorkspaceCleanupServiceMock,
  );
  const routineServiceMock = {
    tickScheduledTriggers: vi.fn(async () => ({ triggered: 0 })),
  };
  const routineServiceFactoryMock = vi.fn(() => routineServiceMock);
  const feedbackExportServiceMock = {
    flushPendingFeedbackTraces: vi.fn(async () => ({ attempted: 0, sent: 0, failed: 0 })),
  };
  const feedbackServiceFactoryMock = vi.fn(() => feedbackExportServiceMock);
  const fakeServer = {
    once: vi.fn().mockReturnThis(),
    off: vi.fn().mockReturnThis(),
    listen: vi.fn((_port: number, _host: string, callback?: () => void) => {
      callback?.();
      return fakeServer;
    }),
    close: vi.fn(),
  };
  const loadConfigMock = vi.fn();

  return {
    createAppMock,
    createBetterAuthInstanceMock,
    createDbMock,
    detectPortMock,
    deriveAuthTrustedOriginsMock,
    environmentCustomImagesServiceMock,
    environmentCustomImagesServiceFactoryMock,
    executionWorkspaceCleanupServiceMock,
    executionWorkspaceCleanupServiceFactoryMock,
    feedbackExportServiceMock,
    feedbackServiceFactoryMock,
    fakeServer,
    heartbeatServiceFactoryMock,
    heartbeatServiceMock,
    loadAuthCapabilitiesMock,
    loadConfigMock,
    resolveHeartbeatSchedulingSuppressionMock,
    routineServiceFactoryMock,
    routineServiceMock,
  };
});

function buildTestConfig(overrides: Record<string, unknown> = {}) {
  return {
    deploymentMode: "authenticated",
    deploymentExposure: "private",
    bind: "loopback",
    customBindHost: undefined,
    host: "127.0.0.1",
    port: 3210,
    allowedHostnames: [],
    authBaseUrlMode: "auto",
    authPublicBaseUrl: undefined,
    authDisableSignUp: false,
    databaseMode: "postgres",
    databaseUrl: "postgres://paperclip:paperclip@127.0.0.1:5432/paperclip",
    embeddedPostgresDataDir: "/tmp/paperclip-test-db",
    embeddedPostgresPort: 54329,
    databaseBackupEnabled: false,
    databaseBackupIntervalMinutes: 60,
    databaseBackupRetentionDays: 30,
    databaseBackupDir: "/tmp/paperclip-test-backups",
    serveUi: false,
    uiDevMiddleware: false,
    secretsProvider: "local_encrypted",
    secretsStrictMode: false,
    secretsMasterKeyFilePath: "/tmp/paperclip-master.key",
    storageProvider: "local_disk",
    storageLocalDiskBaseDir: "/tmp/paperclip-storage",
    storageS3Bucket: "paperclip-test",
    storageS3Region: "us-east-1",
    storageS3Endpoint: undefined,
    storageS3Prefix: "",
    storageS3ForcePathStyle: false,
    githubAppId: "3966421",
    githubAppInstallationId: "12345678",
    githubAppPrivateKey: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----",
    githubPrReviewerAgentIds: [],
    prReviewerBotLogin: "allyblockcast[bot]",
    feedbackExportBackendUrl: "https://telemetry.example.com",
    feedbackExportBackendToken: "telemetry-token",
    heartbeatSchedulerEnabled: false,
    heartbeatSchedulerIntervalMs: 30000,
    paperclipNodeRole: "all" as const,
    companyDeletionEnabled: false,
    ...overrides,
  };
}

vi.mock("node:http", () => ({
  createServer: vi.fn(() => fakeServer),
}));

vi.mock("detect-port", () => ({
  default: detectPortMock,
}));

// Spread the real module rather than enumerating exports: `@paperclipai/db`'s
// entry point is pure re-exports (no connection is opened until `createDb` is
// called), while its table objects are dereferenced at module-evaluation time
// by services in `startServer`'s import graph (e.g. `issueDocumentSelect` in
// `services/documents.ts`). An allowlist mock therefore fails at import with
// `No "<table>" export is defined` the first time that graph grows — which is
// what BLO-21995 hit by importing `routes/github-webhook.js` here. Only the
// side-effecting functions below need to stay stubbed.
vi.mock("@paperclipai/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/db")>()),
  createDb: createDbMock,
  ensurePostgresDatabase: vi.fn(),
  getPostgresDataDirectory: vi.fn(),
  inspectMigrations: vi.fn(async () => ({ status: "upToDate" })),
  applyPendingMigrations: vi.fn(),
  // BLO-21526 wired this into every startup migration pass (server/src/index.ts).
  // Returns the deferred indexes it had to build; an empty array is the
  // steady-state "nothing pending" answer and keeps the caller's loop a no-op.
  ensurePendingConcurrentIndexes: vi.fn(async () => []),
  reconcilePendingMigrationHistory: vi.fn(async () => ({ repairedMigrations: [] })),
  formatDatabaseBackupResult: vi.fn(() => "ok"),
  runDatabaseBackup: vi.fn(),
}));

// BLO-45763: a lease holder that never reached `scheduler_leases` now stays a
// follower instead of failing open. The mocked db above never reaches it, so
// the real holder would gate off every scheduler tick these tests drive. Pin it
// to leader; lease semantics are scheduler-lease.test.ts's job. `start` fires
// `onAcquire` as the real holder does on acquisition: BLO-45212 runs the
// startup recovery chain from that callback, so a pinned leader that skips it
// never runs recovery at all.
//
// BLO-46694: `singletonLease.leader` lets the worker-singleton tests below run
// this process as a follower. Every other test leaves it `true`.
const singletonLease = vi.hoisted(() => ({ leader: true, events: [] as string[] }));
vi.mock("../services/scheduler-lease.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/scheduler-lease.js")>()),
  schedulerLeaseHolder: vi.fn((_db: unknown, opts?: { onAcquire?: () => void }) => ({
    identity: { pod: "test-pod", holderId: "test-pod#leader" },
    isLeader: () => singletonLease.leader,
    shouldRunLoop: () => singletonLease.leader,
    start: async () => {
      if (singletonLease.leader) opts?.onAcquire?.();
      return singletonLease.leader;
    },
    stop: async (stopOpts?: { release?: boolean }) => {
      singletonLease.events.push(`lease-stop release=${stopOpts?.release}`);
      return false;
    },
  })),
}));

// BLO-46694: every worker-tier singleton started from startServer, stubbed so
// the tests below can see whether a follower started any of them.
const singletonStarts = vi.hoisted(() => {
  const stop = () => {};
  return {
    reconcilerSweepTick: vi.fn(async () => undefined),
    // PEN-6413: startServer destructures this alongside reconcilerSweepTick and
    // resolves a token per tick, so the mock below must export it too -- vitest
    // throws on an undefined export rather than yielding undefined.
    resolveReconcilerToken: vi.fn(async () => ({
      ok: true as const,
      token: "test-token",
      source: "env" as const,
    })),
    startStrandedBlockedIssueReconciler: vi.fn(() => stop),
    startApprovalEnforcementReconciler: vi.fn(() => stop),
    startIsolationWorkspaceReaper: vi.fn(() => stop),
    startHumanGatedDigestSweep: vi.fn(() => stop),
    startPrReviewStateReconciler: vi.fn(() => stop),
    startApprovalGateReconciler: vi.fn(() => stop),
    startTerminalGateReconciler: vi.fn(() => stop),
  };
});
vi.mock("../services/pr-reconciler-sweep.js", () => ({
  reconcilerSweepTick: singletonStarts.reconcilerSweepTick,
  resolveReconcilerToken: singletonStarts.resolveReconcilerToken,
}));
vi.mock("../services/stranded-blocked-issue-reconciler.js", () => ({
  startStrandedBlockedIssueReconciler: singletonStarts.startStrandedBlockedIssueReconciler,
}));
vi.mock("../services/approval-enforcement-reconciler.js", () => ({
  startApprovalEnforcementReconciler: singletonStarts.startApprovalEnforcementReconciler,
}));
vi.mock("../services/isolation-workspace-reaper.js", () => ({
  startIsolationWorkspaceReaper: singletonStarts.startIsolationWorkspaceReaper,
}));
vi.mock("../services/human-gated-ageing-digest.js", () => ({
  startHumanGatedDigestSweep: singletonStarts.startHumanGatedDigestSweep,
}));
vi.mock("../services/pr-review-state-reconciler.js", () => ({
  startPrReviewStateReconciler: singletonStarts.startPrReviewStateReconciler,
}));
// BLO-46694: a demoted holder must kill its tunnel without deleting the
// webhook, which is shared with (and may already be repointed by) the next
// holder. The delete only happens when a token is passed.
const stopLinearTunnelMock = vi.hoisted(() => vi.fn(async (_token?: string) => undefined));
vi.mock("../linear-tunnel.js", () => ({
  startLinearTunnel: vi.fn(async () => null),
  stopLinearTunnel: stopLinearTunnelMock,
}));
vi.mock("../services/approval-gate-reconciler.js", () => ({
  startApprovalGateReconciler: singletonStarts.startApprovalGateReconciler,
}));
vi.mock("../services/terminal-gate-reconciler.js", () => ({
  startTerminalGateReconciler: singletonStarts.startTerminalGateReconciler,
}));

// PEN-3314 review follow-up: a PASS-THROUGH partial mock, not a replacement.
// Every export stays the genuine article — including `renderMetrics` and the
// metric-name constants — so the recovery-chain series test below still drives
// the real recorder all the way to the rendered `/metrics` body. The two
// wrapped functions exist only so the wedge-safety tests can force them to
// throw; their default implementations are the real ones, delegated to on every
// call. They are the two recorders reached from inside the scheduler tick's
// `void`-ed IIFE — the settle pair and the skip branch — which is exactly the
// set whose throws have no caller to receive them.
vi.mock("../services/metrics.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/metrics.js")>();
  return {
    ...actual,
    recordHeartbeatRecoveryChainDuration: vi.fn(actual.recordHeartbeatRecoveryChainDuration),
    recordHeartbeatRecoveryChainSkipped: vi.fn(actual.recordHeartbeatRecoveryChainSkipped),
  };
});

vi.mock("../app.js", () => ({
  createApp: createAppMock,
  shouldEnablePrivateHostnameGuard: vi.fn(() => false),
}));

vi.mock("../config.js", () => ({
  loadConfig: loadConfigMock,
}));

vi.mock("../middleware/logger.js", () => ({
  logger: {
    child: vi.fn(function child(this: unknown) {
      return this;
    }),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../realtime/live-events-ws.js", () => ({
  setupLiveEventsWebSocketServer: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  EXTERNAL_LIFECYCLE_COLD_BOOT_REATTACH_GRACE_MS: 0,
  // Not 30_000: tests below pick the scheduler interval out by that delay.
  PRELAUNCH_OWNER_RENEW_MS: 20_000,
  backfillLegacyToolOAuthTokens: vi.fn(async () => ({
    scannedConnections: 0,
    migratedConnections: 0,
    sanitizedConnections: 0,
    createdSecrets: 0,
    rotatedSecrets: 0,
    accessTokensBackfilled: 0,
    refreshTokensBackfilled: 0,
  })),
  backfillPrincipalAccessCompatibility: vi.fn(async () => ({
    agentMembershipsInserted: 0,
    humanGrantsInserted: 0,
  })),
  feedbackService: feedbackServiceFactoryMock,
  bootstrapExecutionPolicyFromEnv: vi.fn(async () => null),
  environmentCustomImageService: environmentCustomImagesServiceFactoryMock,
  executionWorkspaceCleanupService: executionWorkspaceCleanupServiceFactoryMock,
  heartbeatService: heartbeatServiceFactoryMock,
  instanceSettingsService: vi.fn(() => ({
    getGeneral: vi.fn(async () => ({
      backupRetention: {
        dailyDays: 7,
        weeklyWeeks: 4,
        monthlyMonths: 1,
      },
    })),
  })),
  reconcileCloudUpstreamRunsOnStartup: vi.fn(async () => ({ reconciled: 0 })),
  reconcileCodexLocalManagedHomesOnStartup: vi.fn(async () => ({
    scanned: 0,
    seeded: 0,
    alreadySeeded: 0,
    externalOverride: 0,
    noManagedHome: 0,
    sourceAuthMissing: 0,
    failed: 0,
    seededAgentIds: [],
  })),
  reconcileBuiltInAgentsOnStartup: vi.fn(async () => ({
    scanned: 0,
    reconciled: 0,
    unknown: 0,
    duplicates: 0,
  })),
  reconcilePersistedRuntimeServicesOnStartup: vi.fn(async () => ({ reconciled: 0 })),
  resolveHeartbeatSchedulingSuppression: resolveHeartbeatSchedulingSuppressionMock,
  routineService: routineServiceFactoryMock,
  toolAccessService: vi.fn(() => ({
    sweepConnectionHealth: vi.fn(async () => ({
      checked: 0,
      healthy: 0,
      needsAttention: 0,
      failed: 0,
    })),
  })),
}));

vi.mock("../storage/index.js", () => ({
  createStorageServiceFromConfig: vi.fn(() => ({ id: "storage-service" })),
}));

vi.mock("../services/feedback-share-client.js", () => ({
  createFeedbackTraceShareClientFromConfig: vi.fn(() => ({ id: "feedback-share-client" })),
}));

vi.mock("../services/plugin-worker-manager.js", () => ({
  createPluginWorkerManager: vi.fn(() => ({ id: "plugin-worker-manager" })),
}));

vi.mock("../startup-banner.js", () => ({
  printStartupBanner: vi.fn(),
}));

vi.mock("../board-claim.js", () => ({
  getBoardClaimWarningUrl: vi.fn(() => null),
  initializeBoardClaimChallenge: vi.fn(async () => undefined),
}));

vi.mock("../auth/better-auth.js", () => ({
  createBetterAuthHandler: vi.fn(() => undefined),
  createBetterAuthInstance: createBetterAuthInstanceMock,
  deriveAuthTrustedOrigins: deriveAuthTrustedOriginsMock,
  loadAuthCapabilities: loadAuthCapabilitiesMock,
  resolveBetterAuthSession: vi.fn(async () => null),
  resolveBetterAuthSessionFromHeaders: vi.fn(async () => null),
}));

import { startServer } from "../index.js";
import { logger } from "../middleware/logger.js";
import { SCHEDULER_LEASE_RENEW_INTERVAL_MS } from "../services/scheduler-lease.js";

describe("startServer feedback export wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadConfigMock.mockReturnValue(buildTestConfig());
    resolveHeartbeatSchedulingSuppressionMock.mockReturnValue({
      suppressed: false,
      reason: null,
    });
    createBetterAuthInstanceMock.mockReturnValue({});
    deriveAuthTrustedOriginsMock.mockReturnValue([]);
    process.env.BETTER_AUTH_SECRET = "test-secret";
  });

  it("passes the feedback export service into createApp so pending traces flush in runtime", async () => {
    const started = await startServer();

    expect(started.server).toBe(fakeServer);
    expect(feedbackServiceFactoryMock).toHaveBeenCalledTimes(1);
    expect(createAppMock).toHaveBeenCalledTimes(1);
    expect(createAppMock.mock.calls[0]?.[1]).toMatchObject({
      feedbackExportService: feedbackExportServiceMock,
      storageService: { id: "storage-service" },
      serverPort: 3210,
    });
  });

  it("gives the live-events upgrade the app, the hostname allow list and the public URLs", async () => {
    const { shouldEnablePrivateHostnameGuard } = await import("../app.js");
    const { setupLiveEventsWebSocketServer } = await import("../realtime/live-events-ws.js");
    vi.mocked(shouldEnablePrivateHostnameGuard).mockReturnValueOnce(true);
    loadConfigMock.mockReturnValue(buildTestConfig({
      allowedHostnames: ["paperclip.internal"],
      authPublicBaseUrl: "https://auth.example.test",
    }));
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "https://public.example.test");

    await startServer();
    vi.unstubAllEnvs();

    const opts = vi.mocked(setupLiveEventsWebSocketServer).mock.calls[0]?.[2];
    expect(opts?.app).toBe(await createAppMock.mock.results[0]?.value);
    expect(opts?.privateHostnames).toContain("paperclip.internal");
    expect(opts?.publicUrls).toEqual(["https://auth.example.test", "https://public.example.test"]);
  });

  it("warns when PR-reviewer App identity is configured without GitHub App credentials", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      githubAppId: "",
      githubAppInstallationId: "",
      githubAppPrivateKey: "",
      githubPrReviewerAgentIds: ["reviewer-agent"],
      prReviewerBotLogin: "allyblockcast[bot]",
    }));

    await startServer();

    expect(logger.warn).toHaveBeenCalledWith(
      {
        configuredLogin: "allyblockcast[bot]",
        missingCredentials: ["GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID", "GITHUB_APP_PRIVATE_KEY"],
      },
      "GitHub App credentials are required to verify PR-review evidence; missing credentials will fail reviewer completion closed",
    );
  });

  it("does not warn about missing PR-review GitHub App credentials when no PR-reviewer agent is configured", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      githubAppId: "",
      githubAppInstallationId: "",
      githubAppPrivateKey: "",
      githubPrReviewerAgentIds: [],
      prReviewerBotLogin: "allyblockcast[bot]",
    }));

    await startServer();

    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({
        configuredLogin: "allyblockcast[bot]",
        missingCredentials: expect.any(Array),
      }),
      "GitHub App credentials are required to verify PR-review evidence; missing credentials will fail reviewer completion closed",
    );
  });

  it("keeps routine ticks, setup cleanup, and agent-health emission active when heartbeat scheduling is suppressed", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    resolveHeartbeatSchedulingSuppressionMock.mockReturnValue({
      suppressed: true,
      reason: "worktree_instance",
    });
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    try {
      await startServer();

      expect(heartbeatServiceMock.reapOrphanedRuns).not.toHaveBeenCalled();
      expect(heartbeatServiceMock.reapOrphanedRunsPeriodic).not.toHaveBeenCalled();
      expect(heartbeatServiceMock.tickTimers).not.toHaveBeenCalled();
      expect(environmentCustomImagesServiceMock.cleanupExpiredSetupSessions).toHaveBeenCalledTimes(1);
      // The scheduler tick is the sole emission path (BLO-26727): startup
      // recovery deliberately no longer publishes gauges, so nothing has
      // emitted yet at this point.
      expect(heartbeatServiceMock.publishAgentLivenessGauges).not.toHaveBeenCalled();

      expect(intervalCallback).not.toBeNull();
      intervalCallback?.();
      await Promise.resolve();
      await Promise.resolve();

      expect(heartbeatServiceMock.tickTimers).not.toHaveBeenCalled();
      expect(routineServiceMock.tickScheduledTriggers).toHaveBeenCalledTimes(1);
      expect(environmentCustomImagesServiceMock.cleanupExpiredSetupSessions).toHaveBeenCalledTimes(2);
      // The point of the fix: emission runs ahead of the suppression gate, so a
      // suppressed tick still reports fleet health. Folding this call back
      // below the gate (or into the recovery chain) must fail here.
      expect(heartbeatServiceMock.publishAgentLivenessGauges).toHaveBeenCalledTimes(1);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-31335: the two wake-dispatch gauges used to publish from the tail of
  // `reconcileFailedWakeDispatches`, whose periodic call site sits below the
  // suppression gate — so a suppressed replica emitted neither, and any
  // earlier rejection in the long `.then` chain skipped both silently. A
  // stale gauge renders identically to a healthy-but-unchanged one, so
  // neither failure was visible. These two cases pin the tick as the sole
  // emission path, the same contract BLO-26727 gave the liveness gauges.
  it("publishes both wake-dispatch gauges on a suppressed tick, without reaching the reconcile pass", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    resolveHeartbeatSchedulingSuppressionMock.mockReturnValue({
      suppressed: true,
      reason: "worktree_instance",
    });
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    try {
      await startServer();

      // Pre-tick control. Be precise about what this does and does NOT prove.
      // With suppression active `startServer` skips the entire
      // startup-recovery block, so nothing has had the opportunity to emit
      // yet. It therefore establishes exactly one thing: any call observed
      // after the tick below came FROM that tick. It cannot detect a build
      // that also published from startup recovery, because on this path
      // startup recovery never runs at all — the unsuppressed sibling test
      // below carries that stronger control, where recovery has fully drained
      // before the assertion is made.
      expect(heartbeatServiceMock.publishGithubReviewDeadLetterGauge).not.toHaveBeenCalled();
      expect(heartbeatServiceMock.publishAgentWakeupTerminalFailedGauge).not.toHaveBeenCalled();

      expect(intervalCallback).not.toBeNull();
      intervalCallback?.();
      await Promise.resolve();
      await Promise.resolve();

      // The point of the fix: both emit ahead of the suppression gate. Folding
      // either call back below that gate must fail exactly here.
      expect(heartbeatServiceMock.publishGithubReviewDeadLetterGauge).toHaveBeenCalledTimes(1);
      expect(heartbeatServiceMock.publishAgentWakeupTerminalFailedGauge).toHaveBeenCalledTimes(1);
      // ...and they got there without the pass they used to live inside being
      // reached. This holds for two independent reasons here — suppression
      // skips startup recovery, and the tick's own gate keeps the chain
      // unreached — so it still fails if the reconcile call is hoisted above
      // the suppression gate.
      expect(heartbeatServiceMock.reconcileFailedWakeDispatches).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("runs the later recovery passes on a tick whose pass 1 rejects (BLO-66008)", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    const errorSpy = vi.spyOn(logger, "error");

    try {
      await startServer();
      // Startup recovery calls these passes too, so drain it before clearing.
      await vi.waitFor(() => {
        expect(heartbeatServiceMock.reconcileFailedWakeDispatches).toHaveBeenCalled();
      });
      await Promise.resolve();
      await Promise.resolve();

      heartbeatServiceMock.reconcileIssueGraphLiveness.mockClear();
      heartbeatServiceMock.reconcileFailedWakeDispatches.mockClear();
      const failure = new Error("stranded sweep failed");
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockRejectedValueOnce(failure);

      expect(intervalCallback).not.toBeNull();
      intervalCallback!();

      await vi.waitFor(() => {
        expect(heartbeatServiceMock.reconcileFailedWakeDispatches).toHaveBeenCalled();
      });
      expect(heartbeatServiceMock.reconcileIssueGraphLiveness).toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(
        { err: failure, pass: "reconcileStrandedAssignedIssues" },
        "periodic heartbeat recovery pass failed",
      );
    } finally {
      errorSpy.mockRestore();
      setIntervalSpy.mockRestore();
    }
  });

  it("sweeps productivity reviews every 5 minutes even while the recovery chain is stuck (BLO-65713)", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    let releaseChain: () => void = () => {};
    let releaseSweep: () => void = () => {};
    const sweep = heartbeatServiceMock.reconcileProductivityReviews;
    const dispatch = heartbeatServiceMock.resumeQueuedRuns;
    // Dispatch resumes late in a tick, so waiting on it means the tick has run.
    const tick = async (advanceMs: number) => {
      now += advanceMs;
      dispatch.mockClear();
      intervalCallback!();
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
    };

    try {
      await startServer();
      await vi.waitFor(() => {
        expect(heartbeatServiceMock.reconcileFailedWakeDispatches).toHaveBeenCalled();
      });
      await new Promise((resolve) => setImmediate(resolve));
      sweep.mockClear();
      // The startup sweep stamps its start time, so the periodic slot opens 5 minutes later.
      now += 5 * 60_000;
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockImplementationOnce(
        () => new Promise((_resolve, reject) => {
          releaseChain = () => reject(new Error("released"));
        }),
      );

      await tick(0);
      expect(sweep).toHaveBeenCalledTimes(1);
      await tick(5 * 60_000 - 1);
      expect(sweep).toHaveBeenCalledTimes(1);
      sweep.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseSweep = () => resolve({ created: 0, updated: 0, failed: 0 });
        }),
      );
      await tick(1);
      expect(sweep).toHaveBeenCalledTimes(2);
      // Still in flight: the next interval must not start a second one.
      await tick(5 * 60_000);
      expect(sweep).toHaveBeenCalledTimes(2);
      releaseSweep();
      // Let the sweep's `.finally` release the latch before the next tick reads it.
      await new Promise((resolve) => setImmediate(resolve));
      await tick(0);
      expect(sweep).toHaveBeenCalledTimes(3);
    } finally {
      releaseSweep();
      releaseChain();
      nowSpy.mockRestore();
      setIntervalSpy.mockRestore();
    }
  });

  it("publishes both wake-dispatch gauges on an unsuppressed tick whose reconcile pass rejects", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    try {
      await startServer();

      // Drain startup recovery BEFORE touching the mocks or driving a tick.
      // `startServer` registers recovery without awaiting it, and the tick
      // early-returns while it is pending, so the old shape — firing the
      // callback inside a `vi.waitFor` that waited on
      // `reconcileFailedWakeDispatches` having been called — could go green off
      // recovery's OWN call to that pass at index.ts while every tick it drove
      // had early-returned and published nothing. The gauge assertions then
      // failed. Recovery's last step is that same pass, so waiting for it here
      // (before any mockClear) is what makes the single tick below deterministic.
      await vi.waitFor(() => {
        expect(heartbeatServiceMock.reconcileFailedWakeDispatches).toHaveBeenCalled();
      });
      // Let the `.finally()` that clears `heartbeatStartupRecoveryPending` run.
      await Promise.resolve();
      await Promise.resolve();

      // The strong negative control the suppressed sibling test cannot give:
      // startup recovery has now actually RUN, including the reconcile pass
      // these two gauges used to be the last act of, and neither has emitted.
      // On a build that still published from inside that pass, both would
      // already be non-zero here.
      expect(heartbeatServiceMock.publishGithubReviewDeadLetterGauge).not.toHaveBeenCalled();
      expect(heartbeatServiceMock.publishAgentWakeupTerminalFailedGauge).not.toHaveBeenCalled();

      heartbeatServiceMock.reconcileFailedWakeDispatches.mockClear();
      // The pass the two gauges used to be the last act of. Rejecting it is
      // the chain-fragility half of the defect: pre-fix this erased both.
      heartbeatServiceMock.reconcileFailedWakeDispatches.mockRejectedValue(
        new Error("wake-dispatch reconciliation failed"),
      );

      // Exactly one tick, driven OUTSIDE the predicate so the call counts below
      // are exact rather than "however many times waitFor happened to retry".
      expect(intervalCallback).not.toBeNull();
      intervalCallback?.();
      await vi.waitFor(() => {
        expect(heartbeatServiceMock.reconcileFailedWakeDispatches).toHaveBeenCalled();
      });

      // Both gauges emitted exactly once from that single tick, even though the
      // pass at the tail of its chain rejected. Pre-fix they were that pass's
      // final two awaits and the rejection erased both.
      expect(heartbeatServiceMock.publishGithubReviewDeadLetterGauge).toHaveBeenCalledTimes(1);
      expect(heartbeatServiceMock.publishAgentWakeupTerminalFailedGauge).toHaveBeenCalledTimes(1);
      // Ordering, asserted rather than argued: both gauges are registered at
      // the top of the tick, so they must be invoked ahead of the chain link
      // that reaches the reconcile pass.
      expect(heartbeatServiceMock.publishGithubReviewDeadLetterGauge.mock.invocationCallOrder[0])
        .toBeLessThan(heartbeatServiceMock.reconcileFailedWakeDispatches.mock.invocationCallOrder[0]);
      expect(heartbeatServiceMock.publishAgentWakeupTerminalFailedGauge.mock.invocationCallOrder[0])
        .toBeLessThan(heartbeatServiceMock.reconcileFailedWakeDispatches.mock.invocationCallOrder[0]);
    } finally {
      // `beforeEach` uses `clearAllMocks`, which keeps implementations — so the
      // rejection above would leak into every later test unless restored here.
      heartbeatServiceMock.reconcileFailedWakeDispatches.mockImplementation(
        async () => ({ recovered: 0, exhausted: 0 }),
      );
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-21526 (Ally round 1 on #1933): the crash-recovery candidate-index
  // gauge's only publisher was the gate read inside `reconcileWorkerCrashedRuns`,
  // whose periodic call site sits below the suppression gate AND behind the
  // `crashReconcileSweepInFlight` latch — so a suppressed replica published
  // nothing, and the series was never published during startup recovery at
  // all. That matters more than for the BLO-31335 gauges: suppression includes
  // `database_restore_in_progress`, and a restored database is a leading way
  // to end up WITHOUT the index. A cleared series also makes the `== 0`
  // Missing alert structurally silent, leaving only Unobservable, whose
  // remediation names three things that all look healthy under a restore.
  it("publishes the crash-recovery candidate-index gauge on a suppressed tick, without reaching the reconcile pass", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    resolveHeartbeatSchedulingSuppressionMock.mockReturnValue({
      suppressed: true,
      reason: "database_restore_in_progress",
    });
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    try {
      await startServer();

      // Pre-tick control, with the same caveat as the sibling tests: under
      // suppression `startServer` skips startup recovery entirely, so this
      // establishes only that any call seen below came FROM the tick.
      expect(heartbeatServiceMock.publishCrashRecoveryCandidateIndexGauge).not.toHaveBeenCalled();

      expect(intervalCallback).not.toBeNull();
      intervalCallback?.();
      await Promise.resolve();
      await Promise.resolve();

      // The point of the fix. Removing the ungated registration in index.ts
      // must fail exactly here.
      expect(heartbeatServiceMock.publishCrashRecoveryCandidateIndexGauge).toHaveBeenCalledTimes(1);
      // ...and it got there without the gated pass that used to be its only
      // publisher being reached at all.
      expect(heartbeatServiceMock.reconcileWorkerCrashedRuns).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-33539 (Ally round 1): the undeliverable-monitor reconciler is a
  // producer-agnostic backstop, so it must not be a link in the long serial
  // recovery chain — that chain is single-flighted, so a slow or stuck pass
  // holds back every link after it, and the conditions that stall an unrelated
  // pass are exactly the conditions that strand monitors. Same defect class as
  // BLO-31335 above.
  it("reconciles undeliverable monitors on a tick whose recovery chain is stuck at pass 1", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    // Released in `finally` so the chain still drains for later tests.
    let releaseSweep: () => void = () => {};
    const sweepGate = new Promise<void>((resolve) => {
      releaseSweep = resolve;
    });

    try {
      await startServer();

      // Drain startup recovery before clearing mocks: it calls this same pass,
      // so without this the assertion below could go green off recovery's call
      // rather than the tick's. Same reasoning as the sibling test above.
      await vi.waitFor(() => {
        expect(heartbeatServiceMock.reconcileFailedWakeDispatches).toHaveBeenCalled();
      });
      await Promise.resolve();
      await Promise.resolve();

      heartbeatServiceMock.reconcileUndeliverableIssueMonitors.mockClear();
      heartbeatServiceMock.reconcileFailedWakeDispatches.mockClear();
      // An UNRELATED pass, early in the chain and well ahead of where this
      // reconciler used to sit.
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockImplementationOnce(async () => {
        await sweepGate;
        throw new Error("stranded-assigned-issue reconciliation failed");
      });

      expect(intervalCallback).not.toBeNull();
      intervalCallback?.();

      // The point of the fix.
      await vi.waitFor(() => {
        expect(heartbeatServiceMock.reconcileUndeliverableIssueMonitors).toHaveBeenCalledTimes(1);
      });
      // Control that the chain really is stuck where we think: this pass sits
      // downstream of pass 1 and must NOT have run.
      expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalled();
      expect(heartbeatServiceMock.reconcileFailedWakeDispatches).not.toHaveBeenCalled();
      // Drain the chain here, or it runs on into the next test.
      releaseSweep();
      await vi.waitFor(() => {
        expect(heartbeatServiceMock.reconcileFailedWakeDispatches).toHaveBeenCalled();
      });
    } finally {
      releaseSweep();
      setIntervalSpy.mockRestore();
    }
  });

  // registrations sit above the `heartbeatStartupRecoveryPending` early-return,
  // not merely above the suppression gate. Both gauges are zero-initialized, so
  // a replica that skipped them while recovery ran would not render "No data" —
  // it would export a confident `0`, which is the fabricated-health mode this
  // issue exists to remove, time-boxed to a boot that can last minutes rather
  // than the one tick a naive reading suggests. Neither sibling test above can
  // catch a regression here: the suppressed one never starts recovery at all,
  // and the unsuppressed one deliberately drains it first.
  it("publishes both wake-dispatch gauges on a tick while startup recovery is still pending", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    // Hold the FIRST startup-recovery step open so the pass cannot complete and
    // `heartbeatStartupRecoveryPending` stays true for the whole test. A gate
    // we release in `finally` rather than a never-resolving promise, so the
    // registered scheduler work still drains for later tests in this file.
    let releaseRecovery: () => void = () => {};
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    heartbeatServiceMock.reconcileWorkerCrashedRuns.mockImplementation(async () => {
      await recoveryGate;
      return { reconciledRunIds: [], retryRunIds: [], unresolvedRunIds: [] };
    });

    try {
      await startServer();

      expect(intervalCallback).not.toBeNull();
      intervalCallback?.();
      await Promise.resolve();
      await Promise.resolve();

      // Positive: both emitted while recovery is still mid-flight.
      expect(heartbeatServiceMock.publishGithubReviewDeadLetterGauge).toHaveBeenCalledTimes(1);
      expect(heartbeatServiceMock.publishAgentWakeupTerminalFailedGauge).toHaveBeenCalledTimes(1);
      // The hoist moved THREE publishers above this gate, not two. The liveness
      // gauge is pinned above the *suppression* gate by the tests further up,
      // but its position relative to the *recovery* gate is a behaviour change
      // of this diff (it used to sit below) and is only covered here.
      expect(heartbeatServiceMock.publishAgentLivenessGauges).toHaveBeenCalledTimes(1);
      // BLO-21526 (Ally round 2 on #1933): FOUR publishers now. The suppressed
      // sibling test above pins this gauge against the suppression gate only —
      // it never starts recovery, so it cannot see the recovery gate at all.
      // This is the case the comment at index.ts claims and nothing asserted:
      // a tick fired while `heartbeatStartupRecoveryPending` is true must
      // still publish. It is the longer window of the two, because a boot
      // lasts minutes where a suppressed tick lasts one interval.
      expect(heartbeatServiceMock.publishCrashRecoveryCandidateIndexGauge).toHaveBeenCalledTimes(1);
      // Control that the recovery guard really is still closed. Without this the
      // test could pass for the trivial reason that recovery had already
      // drained, proving nothing about where the registrations sit.
      // `sweepExpiredRuntimeStatuses` is the first statement after that guard.
      expect(heartbeatServiceMock.sweepExpiredRuntimeStatuses).not.toHaveBeenCalled();
      expect(heartbeatServiceMock.reconcileFailedWakeDispatches).not.toHaveBeenCalled();
      // BLO-49303: the timer enqueue must NOT wait for recovery. BLO-45212 runs
      // this chain on every lease takeover, so a survivor that gated the enqueue
      // behind it ran zero timer checks for the chain's whole duration (~75 s
      // measured on the 2026-10-26 drill). Moving `tickTimers` back below the
      // recovery gate must fail here.
      await vi.waitFor(() => expect(heartbeatServiceMock.tickTimers).toHaveBeenCalledTimes(1));
      expect(heartbeatServiceMock.sweepExpiredRuntimeStatuses).not.toHaveBeenCalled();
    } finally {
      releaseRecovery();
      // `beforeEach` uses `clearAllMocks`, which keeps implementations.
      heartbeatServiceMock.reconcileWorkerCrashedRuns.mockImplementation(
        async () => ({ reconciledRunIds: [], retryRunIds: [], unresolvedRunIds: [] }),
      );
      setIntervalSpy.mockRestore();
    }
  });

  it("ticks the timer enqueue at once when a running follower takes the lease (BLO-49303)", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    let schedulerArms = 0;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((_callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) schedulerArms += 1;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    singletonLease.leader = false;
    try {
      await startServer();
      expect(schedulerArms).toBe(1);
      expect(heartbeatServiceMock.tickTimers).not.toHaveBeenCalled();

      // Takeover: the holder flips to leader and fires onAcquire. No interval
      // callback is invoked, so a tick here can only come from the kick —
      // without it the first enqueue waited out up to a full interval
      // (31 s measured on the 2026-10-27 rollout, against a 15 s AC).
      const { schedulerLeaseHolder } = await import("../services/scheduler-lease.js");
      const opts = vi.mocked(schedulerLeaseHolder).mock.calls.at(-1)?.[1] as { onAcquire?: () => void };
      singletonLease.leader = true;
      opts.onAcquire?.();

      await vi.waitFor(() => expect(heartbeatServiceMock.tickTimers).toHaveBeenCalledTimes(1));
      // Re-armed from the kick, so the next tick is a full interval away.
      expect(schedulerArms).toBe(2);
    } finally {
      singletonLease.leader = true;
      setIntervalSpy.mockRestore();
    }
  });

  it("keeps the recovery gate closed while takeover plugin resync is in flight (BLO-49303)", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation((() => 1 as unknown as ReturnType<typeof setInterval>) as typeof setInterval);
    // Never resolves: recovery (and the flag it sets) never starts.
    const resyncPluginsOnTakeover = vi.fn(() => new Promise<void>(() => {}));
    createAppMock.mockResolvedValueOnce(
      Object.assign(() => {}, { locals: { resyncPluginsOnTakeover } }) as never,
    );
    singletonLease.leader = false;
    try {
      await startServer();
      const { schedulerLeaseHolder } = await import("../services/scheduler-lease.js");
      const opts = vi.mocked(schedulerLeaseHolder).mock.calls.at(-1)?.[1] as { onAcquire?: () => void };
      singletonLease.leader = true;
      opts.onAcquire?.();

      expect(resyncPluginsOnTakeover).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(heartbeatServiceMock.tickTimers).toHaveBeenCalledTimes(1));
      expect(heartbeatServiceMock.sweepExpiredRuntimeStatuses).not.toHaveBeenCalled();
      expect(routineServiceMock.tickScheduledTriggers).not.toHaveBeenCalled();
      expect(heartbeatServiceMock.reconcileWorkerCrashedRuns).not.toHaveBeenCalled();
    } finally {
      singletonLease.leader = true;
      setIntervalSpy.mockRestore();
    }
  });

  it("does not replay hot-restart adoption when the orphan reaper retries", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    heartbeatServiceMock.reconcileHotRestartAdoption.mockRejectedValueOnce(new Error("partial adoption"));
    heartbeatServiceMock.reapOrphanedRuns
      .mockRejectedValueOnce(new Error("transient reap failure"))
      .mockResolvedValueOnce({ reaped: 0, runIds: [] });

    await startServer();

    expect(heartbeatServiceMock.reconcileHotRestartAdoption).toHaveBeenCalledTimes(1);
    expect(heartbeatServiceMock.reapOrphanedRuns).toHaveBeenCalledTimes(2);
  });

  it("sweeps stale locks before a later startup recovery phase fails", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    heartbeatServiceMock.reconcileStrandedAssignedIssues.mockRejectedValueOnce(
      new Error("unrelated recovery failure"),
    );

    await startServer();

    expect(heartbeatServiceMock.sweepStaleIssueLocks).toHaveBeenCalledTimes(1);
  });

  it("sweeps stale locks when external-runtime reattachment fails", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    heartbeatServiceMock.resumeRunningExternalRuntimeRuns.mockRejectedValueOnce(
      new Error("external-runtime reattachment failure"),
    );

    await startServer();

    expect(heartbeatServiceMock.sweepStaleIssueLocks).toHaveBeenCalledTimes(1);
  });

  it("continues startup recovery when the stale-lock sweep fails", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    heartbeatServiceMock.sweepStaleIssueLocks.mockRejectedValueOnce(
      new Error("stale-lock sweep failure"),
    );

    await startServer();

    expect(heartbeatServiceMock.promoteDueScheduledRetries).toHaveBeenCalledTimes(1);
    expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(1);
  });

  it("continues startup recovery when the detached-queued-run sweep fails", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    heartbeatServiceMock.reconcileDetachedQueuedRuns.mockRejectedValueOnce(
      new Error("detached-queued-run sweep failure"),
    );

    await startServer();

    expect(heartbeatServiceMock.promoteDueScheduledRetries).toHaveBeenCalledTimes(1);
    expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(1);
  });

  it("starts listening while queued-run recovery continues in the background", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let finishQueuedRunRecovery: (() => void) | null = null;
    heartbeatServiceMock.resumeQueuedRuns.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        finishQueuedRunRecovery = resolve;
      }),
    );

    const started = await startServer();

    expect(started.server).toBe(fakeServer);
    expect(fakeServer.listen).toHaveBeenCalledTimes(1);
    expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).not.toHaveBeenCalled();

    finishQueuedRunRecovery?.();
    await vi.waitFor(() => {
      expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1);
    });
  });

  it("runs the periodic stale-lock sweep independently of other recovery failures", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    try {
      await startServer();
      heartbeatServiceMock.sweepStaleIssueLocks.mockClear();
      heartbeatServiceMock.reconcileDetachedQueuedRuns.mockClear();
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockRejectedValueOnce(
        new Error("unrelated recovery failure"),
      );

      intervalCallback?.();
      // `vi.waitFor` rather than a fixed number of `await Promise.resolve()`
      // hops: the sweep is reached after several awaits inside the tick, and
      // counting microtasks makes this fail whenever a reconciler is added
      // ahead of it (BLO-20822 did exactly that). The property under test is
      // that both passes still run despite an unrelated recovery rejection —
      // not how many microtasks it takes to get there.
      await vi.waitFor(() => {
        expect(heartbeatServiceMock.sweepStaleIssueLocks).toHaveBeenCalledTimes(1);
        expect(heartbeatServiceMock.reconcileDetachedQueuedRuns).toHaveBeenCalledTimes(1);
      });
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-22984: the collector is the only consumer of `cleanup_eligible_at`, and
  // an uncalled collector is indistinguishable from one that finds nothing to
  // collect — which is exactly how the previous worktree reclamation was
  // believed to work for weeks while freeing zero bytes. Pin both call sites:
  // the startup recovery pass and the recurring tick. Folding it behind an
  // earlier reconciler's success must fail here.
  it("runs the execution-workspace collector at startup and on the periodic tick", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    try {
      await startServer();
      await vi.waitFor(() => {
        expect(
          executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup,
        ).toHaveBeenCalledTimes(1);
      });

      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockRejectedValueOnce(
        new Error("unrelated recovery failure"),
      );
      intervalCallback?.();

      // `vi.waitFor` rather than counted microtask hops, for the reason given on
      // the stale-lock sweep above: the collector sits deep in the tick chain and
      // any reconciler added ahead of it would break a fixed count.
      await vi.waitFor(() => {
        expect(
          executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup,
        ).toHaveBeenCalledTimes(2);
      });
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-22984: `executionWorkspaceCollectorInFlight` single-flights the
  // collector across ticks. A pass walks up to 50 candidates serially, each
  // costing an `fs.stat` plus up to three `runGit` calls at a 30 s timeout,
  // against a 30 s tick, so a pass routinely outlives the interval. Two
  // overlapping passes are mostly benign (double `git worktree remove` is
  // idempotent) except that the trailing pass's `deferCandidate` can land on a
  // row the leading pass already archived, corrupting the `retained_%` census.
  // The test above proves the collector runs periodically but cannot tell a
  // latched implementation from an unlatched one; this parks the first pass
  // and fires a second tick underneath it.
  it("does not start a second execution-workspace collector pass while the first is still in flight", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleCollect = { stamped: 0, scanned: 0, collected: 0, skipped: 0, failed: 0 };
    let releaseCollector: (() => void) | null = null;
    try {
      await startServer();
      // Drain the startup pass first: it holds the same latch, and a tick that
      // fires while it is pending early-returns anyway (see the tail test below).
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1));
      executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup.mockClear();
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();

      // Park the first periodic pass so it is still in flight when the next
      // tick fires.
      executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseCollector = () => resolve(idleCollect);
        }),
      );

      intervalCallback?.();
      await vi.waitFor(() =>
        expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1));

      // Second tick, first still parked. Pre-latch this started a concurrent
      // pass. `reconcileStrandedAssignedIssues` sits below the collector in the
      // tick, so its second call proves the tick got past the collector site.
      intervalCallback?.();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(2));
      expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1);

      // Once it drains, a later tick can run it again. Macrotask hops: the
      // first lets the two ticks above finish against the still-held latch, the
      // second lets the release's `.finally` clear it before the next fire.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1);
      releaseCollector?.();
      releaseCollector = null;
      await new Promise((resolve) => setTimeout(resolve, 0));
      intervalCallback?.();
      await vi.waitFor(() =>
        expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(2));
    } finally {
      releaseCollector?.();
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-22984: the latch clears only in the pass's `.finally`, so a pass that
  // HANGS rather than rejects (its `fs.stat` on a wedged mount has no timeout)
  // turns "retry next tick" into "never again", silently. Skipping while a
  // pass is merely slow must stay quiet; once it has been in flight past the
  // stall threshold the skip must warn, and must still not start a second pass.
  it("warns when an execution-workspace collector pass stays in flight across many ticks", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleCollect = { stamped: 0, scanned: 0, collected: 0, skipped: 0, failed: 0 };
    const stallWarnAfterMs = 10 * 30000;
    const stallMessage = /execution-workspace collector still in flight/;
    let releaseCollector: (() => void) | null = null;
    let dateNowSpy: { mockRestore(): void } | null = null;
    try {
      await startServer();
      // Drain the startup pass first, as in the test above: it holds the same latch.
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1));
      executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup.mockClear();
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();

      // Pin the clock so the periodic pass is stamped at a known start.
      const startedAt = Date.now();
      let clock = startedAt;
      dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);

      executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseCollector = () => resolve(idleCollect);
        }),
      );
      intervalCallback?.();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Still under the threshold: an ordinary skip, no warning.
      clock = startedAt + stallWarnAfterMs - 1;
      intervalCallback?.();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(2));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.anything(), expect.stringMatching(stallMessage));
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Past it: the skip reports the stall and still does not act on it.
      clock = startedAt + stallWarnAfterMs + 1;
      intervalCallback?.();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(3));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ inFlightMs: stallWarnAfterMs + 1, warnAfterMs: stallWarnAfterMs }),
        expect.stringMatching(stallMessage),
      );
      expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1);
    } finally {
      releaseCollector?.();
      dateNowSpy?.mockRestore();
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-22984: the startup collector must not be awaited inside the startup
  // recovery chain. `heartbeatStartupRecoveryPending` clears only in that
  // chain's `.finally`, and the tick early-returns on it above the runtime
  // status sweep, crash reconciliation, the stale-lock sweeper and everything
  // below - so an inline `await` on a collector stuck in git or a hung mount
  // suspended all periodic recovery for as long as it took. Park the STARTUP
  // call and prove a tick still runs its passes underneath it.
  it("does not hold periodic recovery on a slow startup execution-workspace collector", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleCollect = { stamped: 0, scanned: 0, collected: 0, skipped: 0, failed: 0 };
    let releaseStartupCollector: (() => void) | null = null;
    // The first call is the startup pass; park it before the server starts.
    executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseStartupCollector = () => resolve(idleCollect);
      }),
    );
    try {
      await startServer();
      await vi.waitFor(() =>
        expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1));
      expect(releaseStartupCollector).not.toBeNull();

      // Fire ticks until one gets past the pending gate. The gate clears in the
      // chain's `.finally`, which is a few microtasks behind the collector call
      // above; firing inside `waitFor` absorbs that. With the collector awaited
      // inline the gate never clears while it is parked and this times out.
      await vi.waitFor(() => {
        intervalCallback?.();
        expect(heartbeatServiceMock.sweepExpiredRuntimeStatuses).toHaveBeenCalled();
      });
      // The parked startup pass holds the collector latch, so no tick fired
      // above started a second pass under it. The macrotask hop lets every
      // fired tick finish first, so this is a count over completed ticks.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(1);

      // Released, the latch clears (second hop) and the next tick collects
      // again: 1 after startup, 2 after one tick, as the test above pins.
      releaseStartupCollector?.();
      releaseStartupCollector = null;
      await new Promise((resolve) => setTimeout(resolve, 0));
      intervalCallback?.();
      await vi.waitFor(() =>
        expect(executionWorkspaceCleanupServiceMock.reconcileExecutionWorkspaceCleanup).toHaveBeenCalledTimes(2));
    } finally {
      releaseStartupCollector?.();
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-20822: a startup-only pass misses a lease left by a recoverer that
  // died mid-cleanup on this replica's own previous life — a replica that
  // restarts immediately runs its startup pass before that lease expires and
  // skips the row, and nothing revisits it short of another full restart.
  // Pre-fix, `reconcileWorkerCrashedRuns` was called only once, from the
  // startup recovery sequence; this pins that it also runs on the recurring
  // scheduler tick.
  it("runs worker-crash reconciliation on the periodic scheduler tick, not just at startup", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    try {
      await startServer();
      expect(heartbeatServiceMock.reconcileWorkerCrashedRuns).toHaveBeenCalledTimes(1);
      heartbeatServiceMock.reconcileWorkerCrashedRuns.mockClear();

      intervalCallback?.();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileWorkerCrashedRuns).toHaveBeenCalledTimes(1),
      );
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-20822: the interval callback checks `heartbeatSchedulerStopped` before
  // awaiting `resolveSchedulingSuppression`, but the callback itself is handed
  // to `setInterval` and is NOT registered with `trackHeartbeatSchedulerWork`.
  // So while it is suspended in that await, shutdown can set the flag, clear
  // the interval, and find the in-flight set already empty — the drain barrier
  // reports idle and shutdown proceeds. Pre-fix, when the await then resolved
  // the callback took the single-flight latch and started crash reconciliation
  // *after* that barrier, mutating runs and issue locks during shutdown.
  it("does not start crash reconciliation when shutdown begins while the tick awaits suppression", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    // `startServer` installs a `process.on("SIGTERM")` handler. Isolate this
    // test's handler from any left by earlier tests in the file, and restore
    // the originals afterwards.
    const priorSigterm = process.listeners("SIGTERM");
    process.removeAllListeners("SIGTERM");

    try {
      await startServer();
      // Both also run once from the startup recovery sequence (index.ts:1257);
      // clear so the assertions below only see post-shutdown activity.
      heartbeatServiceMock.reconcileWorkerCrashedRuns.mockClear();
      heartbeatServiceMock.sweepStaleIssueLocks.mockClear();

      // Park the SECOND suppression resolve — the one gating the reconcile /
      // sweep pair. The first (timer tick) resolves normally so the tick gets
      // all the way to the reconcile gate, which is where the finding is.
      let releaseSuppression: (() => void) | null = null;
      resolveHeartbeatSchedulingSuppressionMock
        .mockImplementationOnce(() => ({ suppressed: false, reason: null }))
        .mockImplementationOnce(
          () => new Promise((resolve) => {
            releaseSuppression = () => resolve({ suppressed: false, reason: null });
          }),
        );

      intervalCallback?.();
      await vi.waitFor(() => expect(releaseSuppression).not.toBeNull());

      // Shutdown begins while the tick is parked. `fakeServer.close` never
      // invokes its callback, so the handler stops there — well after the
      // scheduler flag is set, the interval cleared and the idle barrier passed.
      process.emit("SIGTERM" as NodeJS.Signals);
      // BLO-49139: the listener must survive its first call. With `once`, a
      // library that re-raises SIGTERM finds no listener and the process dies
      // mid-drain under the default action.
      expect(process.listenerCount("SIGTERM")).toBe(1);
      await vi.waitFor(() => expect(fakeServer.close).toHaveBeenCalled());

      releaseSuppression?.();
      // Give the resumed tick more than enough turns to reach the latch.
      for (let i = 0; i < 25; i += 1) await Promise.resolve();

      expect(heartbeatServiceMock.reconcileWorkerCrashedRuns).not.toHaveBeenCalled();
      expect(heartbeatServiceMock.sweepStaleIssueLocks).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
      process.removeAllListeners("SIGTERM");
      for (const listener of priorSigterm) {
        process.on("SIGTERM", listener as (...args: unknown[]) => void);
      }
    }
  });

  // BLO-20822: the reconciliation → stale-lock-sweep pair must stay ordered
  // ACROSS ticks, not just within one. `setInterval` starts the next callback
  // on schedule whether or not the previous settled, and a reconciliation batch
  // can outlive the interval — so an in-tick `await` alone still lets tick N+1's
  // sweeper race tick N's reconciliation, which is the exact window (lock
  // cleared between terminalizing the crashed run and handing it to the retry)
  // that the ordering exists to close. The test above proves the pair runs
  // periodically but cannot tell a latched implementation from an unlatched one;
  // this discriminates by parking the first reconciliation and firing a second
  // tick underneath it.
  it("does not start a second reconciliation or sweep while the first is still in flight", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    let releaseReconciliation: (() => void) | null = null;
    try {
      await startServer();
      heartbeatServiceMock.reconcileWorkerCrashedRuns.mockClear();
      heartbeatServiceMock.sweepStaleIssueLocks.mockClear();

      // Park the first reconciliation so the pair is still in flight when the
      // next tick fires.
      heartbeatServiceMock.reconcileWorkerCrashedRuns.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseReconciliation = () =>
              resolve({ reconciledRunIds: [], retryRunIds: [], unresolvedRunIds: [] });
          }),
      );

      intervalCallback?.();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileWorkerCrashedRuns).toHaveBeenCalledTimes(1),
      );

      // Second tick, first still parked. Pre-latch this started a concurrent
      // reconciliation; the sweep must not run either, since it is what would
      // clear the lock out from under the parked reconciliation's hand-over.
      intervalCallback?.();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalled(),
      );
      expect(heartbeatServiceMock.reconcileWorkerCrashedRuns).toHaveBeenCalledTimes(1);
      expect(heartbeatServiceMock.sweepStaleIssueLocks).not.toHaveBeenCalled();

      // Once it drains, the pair completes and a later tick can run it again.
      releaseReconciliation?.();
      await vi.waitFor(() => expect(heartbeatServiceMock.sweepStaleIssueLocks).toHaveBeenCalledTimes(1));

      intervalCallback?.();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileWorkerCrashedRuns).toHaveBeenCalledTimes(2),
      );
    } finally {
      releaseReconciliation?.();
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-34207 / BLO-34471: `heartbeatRecoveryChainInFlight` single-flights the
  // lock-taking recovery tail across ticks. That latch is the whole mechanism
  // bounding the convoy — a tail pass walks 147 stranded candidates
  // sequentially, each taking the company-wide issue-graph advisory lock,
  // against a 30 s tick, so two overlapping passes contend with EACH OTHER and
  // starve `POSTGRES_POOL_MAX`. It had no regression guard, which is the
  // "test passes while missing the real failure mode" shape: every other test
  // in this file is satisfied by an unlatched implementation.
  //
  // Also pins the deliberate SPLIT. The dispatch chain above the tail is
  // unlatched on purpose (see the rationale at index.ts:1675), so a guard that
  // only proved "the tail is single-flighted" would be equally satisfied by
  // latching the whole tick — which reproduces the symptom the latch is
  // deployed against.
  it("single-flights the recovery tail across ticks while leaving dispatch unlatched", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleReconcile = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      successfulRunHandoffEscalated: 0,
      escalated: 0,
      skipped: 0,
      issueIds: [],
    };
    // The tail's release is observable only by a LATER tick running it again,
    // and the chain's trailing pass is a real (unmocked) import, so there is no
    // mock to await for "the `.finally` has run". Tick until it does; a latch
    // that never releases simply never satisfies this and times out.
    // Ticking inside the predicate means the tick count is however many times
    // `waitFor` happened to retry, so every call count downstream of the first
    // `tickUntilTailRuns` is nondeterministic: assert on the tail's own count
    // (which this waits for) and never add a `toHaveBeenCalledTimes` on the
    // unlatched passes after it.
    const tickUntilTailRuns = async (times: number) =>
      vi.waitFor(() => {
        intervalCallback?.();
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(times);
      });

    let releaseTail: (() => void) | null = null;
    try {
      await startServer();
      // Both also run once from the startup recovery sequence, which
      // `startServer()` does NOT await — it is a fire-and-forget IIFE
      // (index.ts:1173) only handed to `trackHeartbeatSchedulerWork` at :1351.
      // So wait for its `reconcileStrandedAssignedIssues` pass (:1273) rather
      // than relying on `startServer()` having more `await`s after :1173 than
      // the chain has before it. One wait orders BOTH clears: `resumeQueuedRuns`
      // (:1272) is awaited immediately before it in the same chain.
      //
      // Ordering matters because a tick returns early at :1435 while
      // `heartbeatStartupRecoveryPending` is true, so neither pass runs from a
      // tick until the chain finishes. A clear that lands early therefore makes
      // the first `vi.waitFor` below TIME OUT rather than fail on the latch — a
      // timeout here is a lost race, not a latch bug.
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();
      heartbeatServiceMock.resumeQueuedRuns.mockClear();

      // Park the tail so it is still in flight when the next tick fires.
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseTail = () => resolve(idleReconcile);
        }),
      );

      intervalCallback?.();
      await vi.waitFor(() => expect(releaseTail).not.toBeNull());
      await vi.waitFor(() => expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(1));

      // (a) Second tick with the tail still parked must NOT start a second
      // pass. This is the assertion the latch exists to make true, and the one
      // that fails when the `if (!heartbeatRecoveryChainInFlight)` guard is
      // reverted.
      intervalCallback?.();
      // (c) ...while the unlatched dispatch chain DOES run again. Awaiting it
      // also gives a would-be second tail pass more than enough turns to start,
      // so (a) below is not just observing an unresolved microtask.
      await vi.waitFor(() => expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(2));
      expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1);

      // (b1) `.finally` releases the latch when the tail RESOLVES.
      releaseTail?.();
      releaseTail = null;
      await tickUntilTailRuns(2);

      // (b2) ...and when it REJECTS. A failed pass 1 must not leave the latch
      // set, or recovery would be wedged estate-wide until restart.
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockRejectedValueOnce(
        new Error("recovery pass blew up"),
      );
      await tickUntilTailRuns(3);
      await tickUntilTailRuns(4);
    } finally {
      releaseTail?.();
      setIntervalSpy.mockRestore();
    }
  });

  // BLO-35878: the periodic orphan reap is single-flighted across ticks, and
  // ONLY the reap: a tick that finds one in flight must still drive
  // `resumeQueuedRuns`. Unlatched, a reap outliving the 30 s tick overlapped the
  // next one and the overlap compounded (~6 concurrent sweeps measured).
  it("single-flights the periodic orphan reap while dispatch keeps running", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        // Match by delay: lease-supervised singletons register timers too (BLO-46694).
        if (delay === 30000) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    // Ticks inside the predicate, so the count only has a lower bound.
    // PEN-4736: the periodic tick drives `reapOrphanedRunsPeriodic`; the
    // single-flight latch under test is the same one, just a rung up.
    const tickUntilReapCallsExceed = async (n: number) =>
      vi.waitFor(() => {
        intervalCallback?.();
        expect(heartbeatServiceMock.reapOrphanedRunsPeriodic.mock.calls.length).toBeGreaterThan(n);
      });

    let releaseReap: (() => void) | null = null;
    try {
      await startServer();
      // Ticks return early until the startup recovery sequence finishes.
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      heartbeatServiceMock.reapOrphanedRunsPeriodic.mockClear();
      heartbeatServiceMock.resumeQueuedRuns.mockClear();

      heartbeatServiceMock.reapOrphanedRunsPeriodic.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseReap = () => resolve({ reaped: 0, runIds: [] });
        }),
      );
      intervalCallback?.();
      await vi.waitFor(() => expect(releaseReap).not.toBeNull());

      // Second tick with the reap parked: skips the reap, still dispatches.
      intervalCallback?.();
      await vi.waitFor(() => expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(1));
      expect(heartbeatServiceMock.reapOrphanedRunsPeriodic).toHaveBeenCalledTimes(1);

      // Released on resolve...
      releaseReap?.();
      releaseReap = null;
      await tickUntilReapCallsExceed(1);
      // ...and on reject: the call after the rejected one must still happen.
      heartbeatServiceMock.reapOrphanedRunsPeriodic.mockRejectedValueOnce(new Error("reap blew up"));
      const beforeReject = heartbeatServiceMock.reapOrphanedRunsPeriodic.mock.calls.length;
      await tickUntilReapCallsExceed(beforeReject + 1);
    } finally {
      releaseReap?.();
      setIntervalSpy.mockRestore();
    }
  });

  // PEN-3314 review follow-up: the latch must be cleared BEFORE the settle
  // path's fallible recorders, so a throwing metrics call costs a sample rather
  // than the chain.
  //
  // The test above proves the latch releases when the pass resolves and when it
  // rejects. Both of those are the pass's own outcome. This one covers the third
  // way `.finally` can exit — a throw raised INSIDE the `.finally` body itself —
  // which neither of them reaches, because both recorders are called with real
  // values that never throw. That is exactly why the original ordering shipped
  // review-clean: no test made a recorder fail.
  //
  // The consequence being guarded is total and silent. `trackHeartbeatSchedulerWork`
  // maps both settlement arms to `undefined`, so a throw here produces no
  // unhandled rejection, no crash and no log; the only evidence would be every
  // later tick taking the skip branch for the life of the process, halting
  // orphan reaping, retry promotion, stranded-issue reconciliation and the
  // watchdogs until restart.
  //
  // ⚠️ Whole-file run only, same `setInterval`/`unref` reason as the test above.
  it("clears the recovery-chain latch even when a settle recorder throws", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    // Filter on the delay rather than taking the last registration: the
    // watchdog and the two config-gated sweepers also call `setInterval`, and
    // whether they register after the tick is outside this test's control.
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const durationMock = vi.mocked(recordHeartbeatRecoveryChainDuration);

    // Same shape as the test above: the release is observable only by a LATER
    // tick running the tail again, so tick until it does. A latch that never
    // releases simply never satisfies this and times out.
    const tickUntilTailRuns = async (times: number) =>
      vi.waitFor(() => {
        intervalCallback?.();
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(times);
      });

    try {
      await startServer();
      // Order against the startup recovery sequence before touching the latch —
      // a tick returns early while `heartbeatStartupRecoveryPending` is true.
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();
      durationMock.mockClear();

      // Fail the FIRST recorder on the settle path, which is the worst case: it
      // is the earliest fallible call, so an implementation that clears the latch
      // after any of them is caught here.
      durationMock.mockImplementationOnce(() => {
        throw new Error("prom-client registry blew up");
      });

      // Pass 1 runs and settles straight through the throwing recorder.
      await tickUntilTailRuns(1);
      await vi.waitFor(() => expect(durationMock).toHaveBeenCalledTimes(1));

      // Positive control. Without this the test would also pass if the recorder
      // were never called at all — in which case nothing was proved about a
      // throw, and the assertion below would be satisfied by an ordinary settle.
      expect(durationMock.mock.results[0]?.type).toBe("throw");

      // The assertion. The latch was cleared before the throw, so a later tick
      // starts a new pass. With the clears back after the recorders this times
      // out, because the chain is wedged for the life of the process.
      await tickUntilTailRuns(2);
    } finally {
      durationMock.mockReset();
      durationMock.mockImplementation(
        (await vi.importActual<typeof import("../services/metrics.js")>("../services/metrics.js"))
          .recordHeartbeatRecoveryChainDuration,
      );
      setIntervalSpy.mockRestore();
    }
  });

  // PEN-3314, from Ally's review of 0cbb0915 (Important): the counterpart to the
  // test above, at the one recorder call site the settle fix did not reach.
  //
  // The asymmetry it closes is not cosmetic. The skip branch runs ONLY while a
  // pass is already in flight — the degraded state this whole PR exists to make
  // observable — so an unguarded throw there inverts the feature: the
  // instrumentation added to keep a struggling worker visible becomes the thing
  // that kills it, in precisely the window it was built to report on.
  //
  // "Kills it" is literal, and NOT via Node's default `ERR_UNHANDLED_REJECTION`
  // as one might assume — `installWorkerCrashGuard()` arms an
  // `unhandledRejection` handler at the entrypoint, and that handler
  // terminalizes every in-flight run on the worker before exiting 1. So the
  // blast radius of an unguarded throw here is every run in flight, not just
  // this process.
  //
  // The `unhandledRejection` assertion is the one that would actually fail
  // before the fix: the scheduler tick's IIFE is `void`-ed with no `.catch()`,
  // so a throw from the recorder has nothing to receive it. The two assertions
  // above it are positive controls — without them this would pass for the wrong
  // reason if the recorder were never called, or if the skip branch were never
  // reached, in which case nothing about a throw would have been proved.
  it("survives a throwing skip recorder while a pass is in flight", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    // Delay-filtered as above. Since the watchdog moved to its own shorter
    // period this now selects the scheduler tick unambiguously rather than
    // relying on registration order.
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleReconcile = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      successfulRunHandoffEscalated: 0,
      escalated: 0,
      skipped: 0,
      issueIds: [],
    };

    const skippedMock = vi.mocked(recordHeartbeatRecoveryChainSkipped);
    const unhandledRejection = vi.fn();
    process.on("unhandledRejection", unhandledRejection);

    let releaseTail: (() => void) | null = null;
    try {
      await startServer();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();
      heartbeatServiceMock.resumeQueuedRuns.mockClear();
      skippedMock.mockClear();

      // Park the tail so the pass is still in flight when the next tick fires —
      // the only state in which the skip branch is reachable at all.
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseTail = () => resolve(idleReconcile);
        }),
      );

      // Tick 1 STARTS the pass. Not a skip, so the recorder must not be armed
      // to throw yet.
      intervalCallback?.();
      await vi.waitFor(() => expect(releaseTail).not.toBeNull());
      await vi.waitFor(() => expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(1));
      expect(skippedMock).not.toHaveBeenCalled();

      skippedMock.mockImplementationOnce(() => {
        throw new Error("prom-client registry blew up");
      });

      // Tick 2 finds the latch held and takes the skip branch.
      intervalCallback?.();
      await vi.waitFor(() => expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(skippedMock).toHaveBeenCalledTimes(1));

      // Positive control 1: the recorder really threw. Without this the
      // assertion below is satisfied by an ordinary, non-throwing skip.
      expect(skippedMock.mock.results[0]?.type).toBe("throw");
      // Positive control 2: the throw was caught HERE, rather than swallowed
      // somewhere incidental.
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        "failed to record heartbeat recovery chain skip",
      );

      // The assertion. Give the rejection a macrotask to surface if the guard
      // is ever removed; `process.on("unhandledRejection")` fires after the
      // microtask queue drains.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandledRejection).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandledRejection);
      releaseTail?.();
      skippedMock.mockReset();
      skippedMock.mockImplementation(
        (await vi.importActual<typeof import("../services/metrics.js")>("../services/metrics.js"))
          .recordHeartbeatRecoveryChainSkipped,
      );
      setIntervalSpy.mockRestore();
    }
  });

  // PEN-3314: the latch above is deployed and, until this, exported nothing.
  // That is the actual finding on that row — a recurrence of the heap leak the
  // latch was deployed against is currently UNDETECTABLE, because the only
  // evidence the chain is overrunning was a log line nobody alerts on.
  //
  // This asserts against the rendered `/metrics` body rather than a spy on the
  // recorder functions. A spy would pass with the metric registered but never
  // exported, which is precisely the failure being fixed: the question is not
  // "was the recorder called" but "does the series reach the endpoint an alert
  // reads". `../services/metrics.js` is deliberately left unmocked for that.
  //
  // ⚠️ Like every other `setInterval`-spying test in this file, this one only
  // passes as part of a whole-file run. The spy returns a bare number, and
  // `startEventLoopStallLogging` calls `.unref()` on what `setInterval` returns
  // — survivable only because an earlier, unmocked `startServer()` has already
  // latched that module's `activeStop` singleton (declared at the top of
  // event-loop-stall-log.ts; no line number, it moves),
  // so this call returns early and never reaches `unref`. Running this test
  // alone with `-t` makes the mocked call the first one and fails on
  // `timer.unref is not a function`. That is the harness, not a regression.
  it("exports recovery-chain skip, in-flight and duration series as the latch drives them", async () => {
    const schedulerIntervalMs = 30000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));
    // Delay-filtered for the same reason as the test above: this must be the
    // scheduler tick, not whichever timer happened to register last.
    let intervalCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleReconcile = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      successfulRunHandoffEscalated: 0,
      escalated: 0,
      skipped: 0,
      issueIds: [],
    };

    // Read one unlabeled series out of the exposition body. Returns null when
    // the series is absent, so "absent" and "zero" stay distinguishable — the
    // whole point of the zero-initialization these metrics rely on.
    const readSeries = async (metric: string): Promise<number | null> => {
      const { body } = await renderMetrics();
      const line = body
        .split("\n")
        .find((candidate) => candidate.startsWith(`${metric} `));
      return line ? Number(line.slice(metric.length + 1)) : null;
    };

    let releaseTail: (() => void) | null = null;
    try {
      await startServer();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();
      heartbeatServiceMock.resumeQueuedRuns.mockClear();

      // Every series must already exist. An alert of the documented form
      // ("inflight > heartbeatSchedulerIntervalMs") never evaluates against an
      // absent series, so a worker whose FIRST chain wedges would be silent
      // exactly when it matters most.
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_SKIPPED_METRIC)).not.toBeNull();
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_INFLIGHT_METRIC)).not.toBeNull();
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_DURATION_METRIC)).not.toBeNull();
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_STALLED_METRIC)).not.toBeNull();

      const skippedBefore = (await readSeries(HEARTBEAT_RECOVERY_CHAIN_SKIPPED_METRIC)) ?? 0;

      // Park the tail so it is still in flight when the next tick fires.
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseTail = () => resolve(idleReconcile);
        }),
      );

      intervalCallback?.();
      await vi.waitFor(() => expect(releaseTail).not.toBeNull());
      await vi.waitFor(() => expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(1));

      // A tick that STARTS a pass is not a skip. Without this the counter would
      // be satisfied by incrementing on every tick, which would make the
      // "chain is overrunning" signal indistinguishable from "the worker is up".
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_SKIPPED_METRIC)).toBe(skippedBefore);

      // Second tick with the tail still parked: this one IS a skip.
      intervalCallback?.();
      await vi.waitFor(() => expect(heartbeatServiceMock.resumeQueuedRuns).toHaveBeenCalledTimes(2));
      expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1);

      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_SKIPPED_METRIC)).toBe(skippedBefore + 1);
      // Still well inside the 10-tick stall threshold, so the skip must NOT be
      // reported as a stall. The two are both DURATION signals and differ only
      // in degree: a skip is one tick arriving while a pass is open, a stall is
      // that same pass still being open ten ticks later. Neither says the pass
      // will not settle — see the test below, which pins that a pass can cross
      // the stall threshold and still complete normally.
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_STALLED_METRIC)).toBe(0);

      // The pass settles: the in-flight gauge must return to 0, or the overlap
      // alert keeps firing against a worker that has already recovered.
      releaseTail?.();
      releaseTail = null;
      await vi.waitFor(async () => {
        expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_INFLIGHT_METRIC)).toBe(0);
      });
      const duration = await readSeries(HEARTBEAT_RECOVERY_CHAIN_DURATION_METRIC);
      expect(duration).not.toBeNull();
      expect(duration).toBeGreaterThanOrEqual(0);
    } finally {
      releaseTail?.();
      setIntervalSpy.mockRestore();
    }
  });

  // PEN-5259. `stalled_total` is a DURATION threshold on the live pass, not a
  // liveness verdict, and until this nothing pinned that. The metric's own help
  // used to claim non-zero meant "a pass stopped settling entirely" and that a
  // merely-slow pass "shows up as skips instead"; both are false, and both were
  // quoted verbatim to justify paging during the 2026-11-02 episode on
  // `paperclip-0`, where all 8 increments belonged to passes that COMPLETED and
  // wrote their duration (830.6 / 1170.7 / 947.3 / 670.6 / 685.8 / 760.4 /
  // 867.8 / 411.9 s) and the chain recovered with no restart.
  //
  // The watchdog increments the moment a pass passes `10 * interval`; it cannot
  // see whether that pass will return. So the behaviour to hold is: crossing
  // the threshold increments, and a LATER normal settle neither retracts the
  // increment nor is prevented by it. A reader who needs "slow" vs "halted"
  // must use the in-flight gauge, which this asserts returns to 0.
  it("counts a pass that crosses the stall threshold even when it then settles normally", async () => {
    const schedulerIntervalMs = 30000;
    // Mirrors the watchdog's own `max(1s, interval / 3)`.
    const watchdogIntervalMs = Math.max(1000, Math.floor(schedulerIntervalMs / 3));
    // The watchdog's threshold is `10 * interval`; overshoot it generously so
    // the assertion does not depend on wall-clock drift during the test.
    const pastStallMs = 10 * schedulerIntervalMs + 100000;
    // Strictly after the crossing: the pass settles while already past the
    // threshold, which is the whole point of the case.
    const settleAtMs = pastStallMs + 20000;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));

    let intervalCallback: (() => void) | null = null;
    let watchdogCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) intervalCallback = callback;
        if (delay === watchdogIntervalMs) watchdogCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleReconcile = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      successfulRunHandoffEscalated: 0,
      escalated: 0,
      skipped: 0,
      issueIds: [],
    };

    const readSeries = async (metric: string): Promise<number | null> => {
      const { body } = await renderMetrics();
      const line = body
        .split("\n")
        .find((candidate) => candidate.startsWith(`${metric} `));
      return line ? Number(line.slice(metric.length + 1)) : null;
    };

    let releaseTail: (() => void) | null = null;
    let nowSpy: { mockRestore: () => void } | null = null;
    try {
      await startServer();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();

      // The watchdog is registered on its own timer, not the scheduler's. If
      // this is null the delay filter above has drifted from the source.
      expect(watchdogCallback).not.toBeNull();
      const stalledBefore = (await readSeries(HEARTBEAT_RECOVERY_CHAIN_STALLED_METRIC)) ?? 0;

      // Pin the clock BEFORE the pass starts, so `heartbeatRecoveryChainStartedAt`
      // is stamped at a known origin and both the stall crossing and the settle
      // below land on exact, asserted values rather than on real elapsed
      // milliseconds. That matters most for the duration gauge: it is seeded
      // with 0 at registry init, so a `>= 0` floor would pass even if the settle
      // path never recorded at all.
      const startedAt = Date.now();
      let clock = startedAt;
      nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);

      // Park the chain's tail so a pass is genuinely outstanding.
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseTail = () => resolve(idleReconcile);
        }),
      );
      intervalCallback?.();
      await vi.waitFor(() => expect(releaseTail).not.toBeNull());

      // Jump the clock past the stall threshold and run one watchdog tick.
      clock = startedAt + pastStallMs;
      watchdogCallback?.();

      // The crossing is counted once, while the pass is still open, and the
      // in-flight gauge reports exactly how far past the threshold it is.
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_STALLED_METRIC)).toBe(stalledBefore + 1);
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_INFLIGHT_METRIC))
        .toBe(pastStallMs / 1000);

      // Now the pass settles, which is the case the old help text said could
      // not happen once this counter had moved. Settling later than the
      // crossing, so the duration asserted below cannot be confused with the
      // in-flight value read at the crossing.
      clock = startedAt + settleAtMs;
      releaseTail?.();
      releaseTail = null;
      await vi.waitFor(async () => {
        expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_INFLIGHT_METRIC)).toBe(0);
      });

      // A settle does NOT retract the increment -- the counter is monotonic, so
      // `stalled_total > 0` stays true forever and must not be used as an alert
      // condition. It also does not suppress the duration gauge: the pass
      // completed and is reported like any other. Asserted as the exact value
      // the settle path must have written, because the seeded 0 makes any
      // not-null / `>= 0` check vacuous.
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_STALLED_METRIC)).toBe(stalledBefore + 1);
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_DURATION_METRIC))
        .toBe(settleAtMs / 1000);
    } finally {
      nowSpy?.mockRestore();
      releaseTail?.();
      setIntervalSpy.mockRestore();
    }
  });

  // PEN-3314, from Ally's review of 38422e1 (Important): a detector sitting
  // downstream of the resource whose exhaustion it reports is silent in exactly
  // the case it exists for. The heartbeat tick reaches the recovery-chain latch
  // only after two `resolveSchedulingSuppression()` round-trips; when the pool
  // saturates — the BLO-34207 state, `active` pinned at POSTGRES_POOL_MAX with a
  // long `waiting` queue — every tick parks on those awaits and none arrives.
  //
  // The resulting signal is not merely missing, it is INVERTED: the in-flight
  // gauge would hold the `0` written by the last settle, so a wedged worker
  // exports a confident "no pass outstanding" for the duration of the incident.
  // This pins the fix — in-flight and stall are driven by their own timer, which
  // queries nothing and so cannot be starved by the pool.
  //
  // The skip assertion is the positive control, and it is load-bearing: without
  // it this test would pass for the wrong reason if the suppression hang failed
  // to actually starve the tick. Skips flat + in-flight climbing IS the
  // saturation signature.
  it("keeps reporting in-flight while pool saturation starves the heartbeat tick", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: 30000,
    }));
    // Every callback, not just the last: the point of this test is that more
    // than one timer is now involved, so a last-wins capture would silently
    // test the tick again and assert nothing new.
    const intervalCallbacks: Array<() => void> = [];
    let schedulerTick: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        intervalCallbacks.push(callback);
        if (delay === 30000) schedulerTick = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleReconcile = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      successfulRunHandoffEscalated: 0,
      escalated: 0,
      skipped: 0,
      issueIds: [],
    };

    const readSeries = async (metric: string): Promise<number | null> => {
      const { body } = await renderMetrics();
      const line = body
        .split("\n")
        .find((candidate) => candidate.startsWith(`${metric} `));
      return line ? Number(line.slice(metric.length + 1)) : null;
    };

    let releaseTail: (() => void) | null = null;
    try {
      await startServer();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();

      // Park the tail so a pass is genuinely outstanding when saturation hits.
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseTail = () => resolve(idleReconcile);
        }),
      );

      // Addressed by delay, not registration order: lease-supervised
      // singletons register timers too (BLO-46694).
      (schedulerTick as (() => void) | null)?.();
      await vi.waitFor(() => expect(releaseTail).not.toBeNull());

      const skippedBefore = (await readSeries(HEARTBEAT_RECOVERY_CHAIN_SKIPPED_METRIC)) ?? 0;

      // Saturate: the suppression lookups never come back, so no tick body can
      // reach the latch from here on.
      resolveHeartbeatSchedulingSuppressionMock.mockImplementation(
        () => new Promise(() => {}),
      );

      // Fire every timer. The scheduler parks on the hung lookup; the watchdog
      // does not await anything and reports regardless.
      for (const callback of intervalCallbacks) callback();

      await vi.waitFor(async () => {
        const inflight = await readSeries(HEARTBEAT_RECOVERY_CHAIN_INFLIGHT_METRIC);
        expect(inflight).not.toBeNull();
        expect(inflight).toBeGreaterThan(0);
      });

      // Positive control: the tick really was starved, so the one series the
      // tick still owns did NOT move. Were this to advance, the hang above
      // failed to reproduce saturation and the in-flight assertion proves
      // nothing about tick-independence.
      expect(await readSeries(HEARTBEAT_RECOVERY_CHAIN_SKIPPED_METRIC)).toBe(skippedBefore);
    } finally {
      releaseTail?.();
      setIntervalSpy.mockRestore();
    }
  });

  // PEN-3314, from Ally's review of 0cbb0915 (Suggestion): raising the stall
  // report to `error` was right, but it fired once per watchdog sample for as
  // long as the pass stayed open. "Keeps saying so" is the correct intent — the
  // pass is still outstanding — but unbounded at `error` it is a page storm
  // against a worker that may simply be slow (PEN-5259), and moving the
  // watchdog to a shorter sampling period than the scheduler interval would
  // have tripled it.
  //
  // This pins the compromise: the first crossing reports immediately, then at
  // most one line per re-log window, on its OWN clock rather than the sample
  // clock. The last assertion is what keeps the intent — without it a "log once
  // per pass" implementation would also pass, and a halt lasting hours would
  // leave a single line at the top of the incident and nothing after it.
  it("re-logs a stalled recovery chain on a coarse clock, not once per watchdog sample", async () => {
    const schedulerIntervalMs = 30000;
    // Mirrors the production derivation: `max(1000, floor(interval / 3))`.
    const watchdogIntervalMs = Math.max(1000, Math.floor(schedulerIntervalMs / 3));
    const stallAfterMs = 10 * schedulerIntervalMs;
    loadConfigMock.mockReturnValue(buildTestConfig({
      heartbeatSchedulerEnabled: true,
      heartbeatSchedulerIntervalMs: schedulerIntervalMs,
    }));

    // The watchdog and the scheduler tick now register at DIFFERENT delays, so
    // both are addressable without depending on registration order — which is
    // what this test needs, since it starts a pass on one and samples it on the
    // other.
    let schedulerCallback: (() => void) | null = null;
    let watchdogCallback: (() => void) | null = null;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === schedulerIntervalMs) schedulerCallback = callback;
        if (delay === watchdogIntervalMs) watchdogCallback = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);

    const idleReconcile = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      successfulRunHandoffEscalated: 0,
      escalated: 0,
      skipped: 0,
      issueIds: [],
    };

    const stallMessage =
      "periodic heartbeat recovery chain still in flight across many ticks; new recovery passes are skipped until it settles";
    const stallLogCount = () =>
      vi.mocked(logger.error).mock.calls.filter((call) => call[1] === stallMessage).length;

    let releaseTail: (() => void) | null = null;
    let dateNowSpy: { mockRestore(): void } | null = null;
    try {
      await startServer();
      await vi.waitFor(() =>
        expect(heartbeatServiceMock.reconcileStrandedAssignedIssues).toHaveBeenCalledTimes(1));
      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockClear();

      // Pin the clock BEFORE the pass starts so `heartbeatRecoveryChainStartedAt`
      // is stamped at a known origin and every offset below is exact.
      const startedAt = Date.now();
      let clock = startedAt;
      dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);

      heartbeatServiceMock.reconcileStrandedAssignedIssues.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseTail = () => resolve(idleReconcile);
        }),
      );
      schedulerCallback?.();
      await vi.waitFor(() => expect(releaseTail).not.toBeNull());
      vi.mocked(logger.error).mockClear();

      // In flight, but under the threshold: not yet a stall.
      clock = startedAt + stallAfterMs - 1;
      watchdogCallback?.();
      expect(stallLogCount()).toBe(0);

      // First crossing reports immediately. A page-worthy state must not wait
      // out a re-log window before it is ever said once.
      clock = startedAt + stallAfterMs + 1;
      watchdogCallback?.();
      expect(stallLogCount()).toBe(1);

      // Three more samples inside the window. Each of these logged before this
      // change, which at the watchdog's period is where the volume came from.
      for (let i = 1; i <= 3; i += 1) {
        clock = startedAt + stallAfterMs + 1 + i * watchdogIntervalMs;
        watchdogCallback?.();
      }
      expect(stallLogCount()).toBe(1);

      // Past the re-log window it says so again: the halt is unresolved, and an
      // operator reading the log hours in must still find it.
      clock = startedAt + stallAfterMs + 1 + stallAfterMs;
      watchdogCallback?.();
      expect(stallLogCount()).toBe(2);
      expect(logger.error).toHaveBeenLastCalledWith(
        expect.objectContaining({
          stallAfterMs,
          relogAfterMs: stallAfterMs,
          inFlightMs: expect.any(Number),
        }),
        stallMessage,
      );
    } finally {
      dateNowSpy?.mockRestore();
      releaseTail?.();
      setIntervalSpy.mockRestore();
    }
  });

  it("refuses authenticated public startup without an external database URL", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      deploymentExposure: "public",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "https://tenant.example.com",
      databaseMode: "embedded-postgres",
      databaseUrl: undefined,
    }));

    await expect(startServer()).rejects.toThrow(
      "authenticated public deployments require DATABASE_URL or config.database.connectionString",
    );
    expect(createDbMock).not.toHaveBeenCalled();
  });

  it("refuses authenticated public startup when DATABASE_URL is not a postgres URL", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      deploymentExposure: "public",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "https://tenant.example.com",
      databaseUrl: "secret://paperclip-cloud/stacks/alpha/database/runtime-url",
    }));

    await expect(startServer()).rejects.toThrow(
      "authenticated public deployments require DATABASE_URL to be a postgres/postgresql connection string",
    );
    expect(createDbMock).not.toHaveBeenCalled();
  });
});

describe("startServer authenticated auth origin setup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadConfigMock.mockReturnValue(buildTestConfig());
    createBetterAuthInstanceMock.mockReturnValue({});
    deriveAuthTrustedOriginsMock.mockReturnValue([]);
    process.env.BETTER_AUTH_SECRET = "test-secret";
  });

  it("derives trusted origins from the detected listen port before auth initializes", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({
      port: 3210,
      allowedHostnames: ["board.example.test"],
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "http://127.0.0.1:3210",
    }));
    detectPortMock.mockResolvedValueOnce(3211);
    deriveAuthTrustedOriginsMock.mockImplementation(
      (_config: { port: number; authPublicBaseUrl?: string }, opts?: { listenPort?: number }) => [
        `http://board.example.test:${opts?.listenPort ?? 0}`,
      ],
    );

    await startServer();

    expect(deriveAuthTrustedOriginsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        port: 3210,
        authPublicBaseUrl: "http://127.0.0.1:3211/",
      }),
      { listenPort: 3211 },
    );
    expect(createBetterAuthInstanceMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        port: 3210,
        authPublicBaseUrl: "http://127.0.0.1:3211/",
      }),
      ["http://board.example.test:3211"],
    );
    expect(createAppMock.mock.calls[0]?.[1]).toMatchObject({
      serverPort: 3211,
    });
  });
});

describe("startServer PAPERCLIP_API_URL handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadConfigMock.mockReturnValue(buildTestConfig());
    process.env.BETTER_AUTH_SECRET = "test-secret";
    delete process.env.PAPERCLIP_API_URL;
  });

  afterEach(() => {
    if (ORIGINAL_PAPERCLIP_API_URL === undefined) delete process.env.PAPERCLIP_API_URL;
    else process.env.PAPERCLIP_API_URL = ORIGINAL_PAPERCLIP_API_URL;

    if (ORIGINAL_PAPERCLIP_RUNTIME_API_URL === undefined) delete process.env.PAPERCLIP_RUNTIME_API_URL;
    else process.env.PAPERCLIP_RUNTIME_API_URL = ORIGINAL_PAPERCLIP_RUNTIME_API_URL;

    if (ORIGINAL_PAPERCLIP_RUNTIME_API_CANDIDATES_JSON === undefined) {
      delete process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON;
    } else {
      process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON = ORIGINAL_PAPERCLIP_RUNTIME_API_CANDIDATES_JSON;
    }

    if (ORIGINAL_PAPERCLIP_LISTEN_HOST === undefined) delete process.env.PAPERCLIP_LISTEN_HOST;
    else process.env.PAPERCLIP_LISTEN_HOST = ORIGINAL_PAPERCLIP_LISTEN_HOST;

    if (ORIGINAL_PAPERCLIP_LISTEN_PORT === undefined) delete process.env.PAPERCLIP_LISTEN_PORT;
    else process.env.PAPERCLIP_LISTEN_PORT = ORIGINAL_PAPERCLIP_LISTEN_PORT;
  });

  it("uses the externally set PAPERCLIP_API_URL when provided", async () => {
    process.env.PAPERCLIP_API_URL = "http://custom-api:3100";

    const started = await startServer();

    expect(started.apiUrl).toBe("http://custom-api:3100");
    expect(process.env.PAPERCLIP_API_URL).toBe("http://custom-api:3100");
    expect(JSON.parse(process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON ?? "[]")).toEqual(
      expect.arrayContaining(["http://custom-api:3100"]),
    );
    expect(JSON.parse(process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON ?? "[]")[0]).toBe("http://custom-api:3100");
  });

  it("falls back to host-based URL when PAPERCLIP_API_URL is not set", async () => {
    const started = await startServer();

    expect(started.apiUrl).toBe("http://127.0.0.1:3210");
    expect(process.env.PAPERCLIP_API_URL).toBe("http://127.0.0.1:3210");
  });

  it("keeps loopback as the runtime API URL when allowed hostnames are present", async () => {
    loadConfigMock.mockReturnValueOnce(buildTestConfig({
      allowedHostnames: ["192.168.1.50"],
    }));

    const started = await startServer();

    expect(started.apiUrl).toBe("http://127.0.0.1:3210");
    expect(process.env.PAPERCLIP_RUNTIME_API_URL).toBe("http://127.0.0.1:3210");
    expect(process.env.PAPERCLIP_API_URL).toBe("http://127.0.0.1:3210");
    expect(JSON.parse(process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON ?? "[]")).toEqual(
      expect.arrayContaining(["http://127.0.0.1:3210", "http://192.168.1.50:3210"]),
    );
  });

  it("rewrites explicit-port auth public URLs when detect-port selects a new port", async () => {
    loadConfigMock.mockReturnValueOnce(buildTestConfig({
      port: 3100,
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "http://my-host.ts.net:3100",
    }));
    detectPortMock.mockResolvedValueOnce(3110);

    const started = await startServer();

    expect(started.listenPort).toBe(3110);
    expect(started.apiUrl).toBe("http://my-host.ts.net:3110");
    expect(process.env.PAPERCLIP_RUNTIME_API_URL).toBe("http://my-host.ts.net:3110");
  });

  it("keeps no-port auth public URLs stable when detect-port selects a new port", async () => {
    loadConfigMock.mockReturnValueOnce(buildTestConfig({
      port: 3100,
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "https://paperclip.example",
    }));
    detectPortMock.mockResolvedValueOnce(3110);

    const started = await startServer();

    expect(started.listenPort).toBe(3110);
    expect(started.apiUrl).toBe("https://paperclip.example");
    expect(process.env.PAPERCLIP_RUNTIME_API_URL).toBe("https://paperclip.example");
  });
});

describe("startServer worker-tier singletons (BLO-46694)", () => {
  // Every singleton startServer gates on the scheduler lease. Adding a new
  // worker-tier singleton without gating it should add a name here.
  const GATED = [
    "database-backup",
    "merged-pr-reconciler",
    "stranded-blocked-issue-reconciler",
    "approval-enforcement-reconciler",
    "isolation-workspace-reaper",
    "human-gated-digest-sweep",
    "pr-review-state-reconciler",
    "approval-gate-reconciler",
    "terminal-gate-reconciler",
    "linear-tunnel",
    "bundled-plugin-auto-install",
  ];
  // PEN-6750: these four read GitHub, so their FIRST tick is deferred to a
  // chosen minute-of-hour instead of firing at whatever minute this pod
  // happened to acquire the lease at. They are supervised and lease-gated
  // exactly like the rest -- on the holder they log "deferred" rather than
  // "started" until their minute comes round. Sorted, because `singletonLog`
  // sorts.
  const PHASED = [
    "approval-gate-reconciler",
    "merged-pr-reconciler",
    "pr-review-state-reconciler",
    "terminal-gate-reconciler",
  ];
  const GATED_IMMEDIATE = GATED.filter((name) => !PHASED.includes(name));
  const ORIGINAL_GITHUB_TOKEN = process.env.GITHUB_TOKEN;
  const ORIGINAL_TICK_PHASE = process.env.PAPERCLIP_RECONCILER_TICK_PHASE_ENABLED;

  const singletonConfig = () =>
    buildTestConfig({
      paperclipNodeRole: "worker" as const,
      heartbeatSchedulerEnabled: true,
      databaseBackupEnabled: true,
      prReconcilerEnabled: true,
      prReconcilerIntervalMinutes: 60,
      prReconcilerWindowDays: 7,
      prReconcilerEnrichLoc: false,
      strandedBlockedIssueReconcilerEnabled: true,
      strandedBlockedIssueReconcilerIntervalMinutes: 5,
      approvalEnforcementReconcilerEnabled: true,
      approvalEnforcementReconcilerIntervalMinutes: 15,
      approvalEnforcementReconcilerGraceHours: 24,
      isolationWorkspaceReaperEnabled: true,
      isolationWorkspaceReaperIntervalMinutes: 60,
      isolationWorkspaceReaperMaxAgeDays: 14,
      isolationWorkspaceReaperMaxDeletesPerTick: 10,
      isolationWorkspaceReaperDryRun: true,
      humanGatedDigestEnabled: true,
      humanGatedDigestIntervalMinutes: 60,
      humanGatedDigestPeriodDays: 7,
      prReviewStateReconcilerEnabled: true,
      prReviewStateReconcilerIntervalMinutes: 15,
      prReviewStateMaxPullRequestsPerRepo: 50,
      approvalGateReconcilerEnabled: true,
      approvalGateReconcilerIntervalMinutes: 15,
      terminalGateReconcilerEnabled: true,
      terminalGateReconcilerIntervalMinutes: 15,
      linearOAuthClientId: "linear-client",
    });

  const singletonLog = (message: string) =>
    vi
      .mocked(logger.info)
      .mock.calls.filter((call) => call[1] === message)
      .map((call) => (call[0] as { singleton?: string }).singleton)
      .filter((name): name is string => Boolean(name))
      .sort();

  beforeEach(() => {
    vi.clearAllMocks();
    loadConfigMock.mockReturnValue(singletonConfig());
    process.env.BETTER_AUTH_SECRET = "test-secret";
    process.env.GITHUB_TOKEN = "test-token";
    // PEN-6750 kill switch. What these tests are for is that EVERY worker-tier
    // singleton is lease-gated, which is independent of the minute it first
    // ticks at; holding the phase off keeps that invariant asserted over the
    // whole GATED set, and leaves no real deferral timer armed behind the
    // test. The default -- phases on -- has its own test below.
    process.env.PAPERCLIP_RECONCILER_TICK_PHASE_ENABLED = "false";
  });

  afterEach(() => {
    singletonLease.leader = true;
    if (ORIGINAL_GITHUB_TOKEN === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = ORIGINAL_GITHUB_TOKEN;
    if (ORIGINAL_TICK_PHASE === undefined) {
      delete process.env.PAPERCLIP_RECONCILER_TICK_PHASE_ENABLED;
    } else {
      process.env.PAPERCLIP_RECONCILER_TICK_PHASE_ENABLED = ORIGINAL_TICK_PHASE;
    }
  });

  it("a follower starts none of them, and hands createApp a gate that reads false", async () => {
    singletonLease.leader = false;

    await startServer();

    for (const start of Object.values(singletonStarts)) {
      expect(start).not.toHaveBeenCalled();
    }
    expect(singletonLog("worker singleton started on the scheduler lease holder")).toEqual([]);
    // Positive control: each one was registered with the supervisor and
    // skipped, rather than never reached at all.
    expect(singletonLog("worker singleton skipped - not the scheduler lease holder")).toEqual(
      expect.arrayContaining(GATED),
    );
    const opts = createAppMock.mock.calls[0]?.[1] as { shouldRunWorkerSingletons?: () => boolean };
    expect(opts.shouldRunWorkerSingletons?.()).toBe(false);
  });

  it("the lease holder starts every one of them", async () => {
    await startServer();

    expect(singletonLog("worker singleton started on the scheduler lease holder")).toEqual(
      expect.arrayContaining(GATED),
    );
    expect(singletonStarts.reconcilerSweepTick).toHaveBeenCalledTimes(1);
    expect(singletonStarts.startIsolationWorkspaceReaper).toHaveBeenCalledTimes(1);
    expect(singletonStarts.startHumanGatedDigestSweep).toHaveBeenCalledTimes(1);
    const opts = createAppMock.mock.calls[0]?.[1] as { shouldRunWorkerSingletons?: () => boolean };
    expect(opts.shouldRunWorkerSingletons?.()).toBe(true);
  });

  // PEN-6750. The production default -- no kill switch -- defers the four
  // GitHub-reading reconcilers to a chosen minute instead of firing them at
  // whatever minute the lease was acquired at.
  it("by default the GitHub-reading reconcilers wait for their chosen tick phase", async () => {
    delete process.env.PAPERCLIP_RECONCILER_TICK_PHASE_ENABLED;
    // A deferred start parks on a REAL `setTimeout`, up to one phase period
    // out -- and the next :02-of-ten can be milliseconds away, which would
    // fire the start inside a later test. Record every timer armed here and
    // cancel it when this test ends.
    const armed: Array<ReturnType<typeof setTimeout>> = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((callback: () => void, delay?: number) => {
        const handle = realSetTimeout(callback, delay);
        armed.push(handle);
        return handle;
      }) as unknown as typeof setTimeout);
    try {
      await startServer();

      // Everything unphased still starts at once...
      expect(singletonLog("worker singleton started on the scheduler lease holder")).toEqual(
        expect.arrayContaining(GATED_IMMEDIATE),
      );
      // ...and the phased four are DEFERRED, not skipped: still supervised,
      // still lease-gated, waiting on their minute. Exactly these four, so a
      // phase cannot be hung on a fifth loop without this test saying so.
      expect(singletonLog("worker singleton start deferred to its chosen tick phase")).toEqual(
        PHASED,
      );
      // The sweep has therefore NOT run yet, which is the point of the phase.
      // What happens when the phase elapses belongs to
      // `worker-singleton-supervisor.test.ts`, which drives an injected clock.
      expect(singletonStarts.reconcilerSweepTick).not.toHaveBeenCalled();
    } finally {
      timeoutSpy.mockRestore();
      for (const handle of armed) clearTimeout(handle);
    }
  });

  // The supervisors re-check the lease on its renew interval.
  const captureLeaseChecks = () => {
    const checks: Array<() => void> = [];
    const spy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((callback: () => void, delay?: number) => {
        if (delay === SCHEDULER_LEASE_RENEW_INTERVAL_MS) checks.push(callback);
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    return { checks, restore: () => spy.mockRestore() };
  };

  it("a follower that takes the lease over starts every one of them, auto-install included", async () => {
    singletonLease.leader = false;
    const { checks, restore } = captureLeaseChecks();
    try {
      await startServer();
      expect(singletonLog("worker singleton started on the scheduler lease holder")).toEqual([]);

      singletonLease.leader = true;
      for (const check of checks) check();

      expect(singletonLog("worker singleton started on the scheduler lease holder")).toEqual(
        expect.arrayContaining(GATED),
      );
    } finally {
      restore();
    }
  });

  it("a demoted holder stops them, killing the Linear tunnel without deleting the shared webhook", async () => {
    const { checks, restore } = captureLeaseChecks();
    try {
      await startServer();
      stopLinearTunnelMock.mockClear();

      singletonLease.leader = false;
      for (const check of checks) check();
      await vi.waitFor(() => expect(stopLinearTunnelMock).toHaveBeenCalled());

      expect(stopLinearTunnelMock.mock.calls.every((call) => call[0] === undefined)).toBe(true);
    } finally {
      restore();
    }
  });
  // BLO-46711: createApp's lease-gated singletons (plugin job scheduler, plugin
  // event outbox) must stop before the lease is released, or the old pod's
  // outbox polls beside the survivor that just took the lease over.
  const shutdownOrder = async () => {
    const appStop = vi.fn(() => singletonLease.events.push("app-singletons-stop"));
    createAppMock.mockResolvedValueOnce(Object.assign(() => {}, { locals: { stopWorkerSingletons: appStop } }) as never);
    singletonLease.events.length = 0;
    const priorSigterm = process.listeners("SIGTERM");
    process.removeAllListeners("SIGTERM");
    try {
      await startServer();
      process.emit("SIGTERM" as NodeJS.Signals);
      // fakeServer.close never calls back, so the handler parks there, after the release.
      await vi.waitFor(() => expect(fakeServer.close).toHaveBeenCalled());
      return { appStop, events: [...singletonLease.events] };
    } finally {
      process.removeAllListeners("SIGTERM");
      for (const listener of priorSigterm) process.on("SIGTERM", listener as (...args: unknown[]) => void);
    }
  };

  it("the lease holder stops the app-tier singletons before releasing the lease", async () => {
    const { events } = await shutdownOrder();
    expect(events).toEqual(["app-singletons-stop", "lease-stop release=true"]);
  });

  it("with no lease, shutdown leaves the app-tier singletons to paperclipShutdown", async () => {
    loadConfigMock.mockReturnValue(buildTestConfig({ paperclipNodeRole: "worker" as const, heartbeatSchedulerEnabled: false }));
    const { appStop, events } = await shutdownOrder();
    expect(appStop).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});
