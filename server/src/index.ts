/// <reference path="./types/express.d.ts" />
import fs from "node:fs";
// Kicks off the OTel bootstrap as early as possible (no-op unless
// OTEL_EXPORTER_OTLP_ENDPOINT is set). startServer() awaits
// instrumentationReady before opening DB connections or constructing the
// HTTP server, so trace coverage does not depend on incidental timing.
import { instrumentationReady, shutdownInstrumentation } from "./instrumentation.js";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { resolve } from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import type { Request as ExpressRequest, RequestHandler } from "express";
import { and, eq } from "drizzle-orm";
import {
  createDb,
  POSTGRES_POOL_MAX,
  POSTGRES_WEBHOOK_POOL_MAX,
  ensurePostgresDatabase,
  formatEmbeddedPostgresError,
  getPostgresDataDirectory,
  inspectMigrations,
  applyPendingMigrations,
  ensurePendingConcurrentIndexes,
  createEmbeddedPostgresLogBuffer,
  prepareEmbeddedPostgresNativeRuntime,
  repairIssuesLastActivityDrift,
  startCostEventProjectAttributionRepair,
  reconcilePendingMigrationHistory,
  readInheritedTimeoutSettings,
  formatInheritedTimeoutSettings,
  inheritedTimeoutLogLevel,
  formatDatabaseBackupResult,
  runDatabaseBackup,
  authUsers,
  companies,
  companyMemberships,
  instanceUserRoles,
} from "@paperclipai/db";
import detectPort from "detect-port";
import { createApp, shouldEnablePrivateHostnameGuard } from "./app.js";
import { withAgentStartLockAbortableDb } from "./services/agent-start-lock-db.js";
import { loadConfig } from "./config.js";
import { dbInheritedTimeoutSeries } from "./db-inherited-timeouts.js";
import { setEventLoopStallListener, startEventLoopStallLogging } from "./event-loop-stall-log.js";
import { logger } from "./middleware/logger.js";
import { setupEnvironmentCustomImageTerminalWebSocketServer } from "./realtime/environment-custom-image-terminal-ws.js";
import { resolvePrivateHostnameAllowSet } from "./middleware/private-hostname-guard.js";
import { setupLiveEventsWebSocketServer } from "./realtime/live-events-ws.js";
import {
  feedbackService,
  backfillPrincipalAccessCompatibility,
  backfillLegacyToolOAuthTokens,
  bootstrapExecutionPolicyFromEnv,
  EXTERNAL_LIFECYCLE_COLD_BOOT_REATTACH_GRACE_MS,
  PRELAUNCH_OWNER_RENEW_MS,
  environmentCustomImageService,
  executionWorkspaceCleanupService,
  heartbeatService,
  instanceSettingsService,
  reconcileBuiltInAgentsOnStartup,
  reconcileCloudUpstreamRunsOnStartup,
  reconcileCodexLocalManagedHomesOnStartup,
  reconcilePersistedRuntimeServicesOnStartup,
  routineService,
  toolAccessService,
} from "./services/index.js";
import { resolveWorktreeRunExecutionActivationState } from "./services/instance-settings.js";
import { sweepExpiredRuntimePrompts } from "./services/runtime-prompt.js";
import {
  HEARTBEAT_TIMER_LEASE,
  SCHEDULER_LEASE_RENEW_INTERVAL_MS,
  SCHEDULER_LEASE_TTL_MS,
  leaseHolderUrlResolver,
  schedulerLeaseHolder,
  type SchedulerLeaseHolder,
} from "./services/scheduler-lease.js";
import {
  superviseWorkerSingleton,
  type WorkerSingletonStartPhase,
} from "./services/worker-singleton-supervisor.js";
import {
  APPROVAL_GATE_RECONCILER_TICK_PHASE,
  MERGED_PR_RECONCILER_TICK_PHASE,
  PR_REVIEW_STATE_RECONCILER_TICK_PHASE,
  TERMINAL_GATE_RECONCILER_TICK_PHASE,
} from "./services/reconciler-tick-phase.js";
import { setDbInheritedTimeouts } from "./services/metrics.js";
import { auditConfiguredHookCommandsOnBoot } from "./services/lifecycle-hook-command-audit.js";
import {
  parseAdapterRegistryEnv,
  reconcileAdapterAvailability,
} from "./services/adapter-registry-bootstrap.js";
import { createFeedbackTraceShareClientFromConfig } from "./services/feedback-share-client.js";
import { summarizeStrandedRecoveryHandBackPass } from "./services/recovery/service.js";
import { createRecoveryChainTimer } from "./services/recovery/chain-pass-timing.js";
import { buildRuntimeApiCandidateUrls, choosePrimaryRuntimeApiUrl } from "./runtime-api.js";
import { createPluginWorkerManager } from "./services/plugin-worker-manager.js";
import {
  recordHeartbeatRecoveryChainDuration,
  recordHeartbeatRecoveryChainInflight,
  recordHeartbeatRecoveryChainSkipped,
  recordHeartbeatRecoveryChainStalled,
  recordIssuesLastActivityDriftRepairPass,
} from "./services/metrics.js";
import { createApiTierPluginWorkerManagerStub } from "./services/plugin-worker-manager-stub.js";
import {
  HEAP_SNAPSHOT_SENTINEL_BASENAME,
  decideHeapSnapshot,
  describeSentinelOutcome,
  ensureHeapSnapshotDir,
  findConcurrentSnapshotWriters,
  heapSnapshotSweepKeep,
  listHeapSnapshots,
  listResidualHeapSnapshots,
  planHeapSnapshotStartup,
  pruneHeapSnapshots,
  seedLastAutoSnapshotAtMs,
  takeHeapSnapshot,
} from "./services/heap-snapshot.js";
import {
  CPU_PROFILE_SENTINEL_BASENAME,
  maybeDumpStallFlightRecording,
  maybeTakeCpuProfile,
  STALL_PROFILE_MIN_STALL_MS,
} from "./services/cpu-profile.js";
import { readOffCpuSamples, startOffCpuSampler, summarizeOffCpuSamples } from "./services/off-cpu-sampler.js";
import { createStorageServiceFromConfig } from "./storage/index.js";
import { printStartupBanner } from "./startup-banner.js";
import { getBoardClaimWarningUrl, initializeBoardClaimChallenge } from "./board-claim.js";
import {
  logShutdownSignal,
  writeShutdownBreadcrumb,
  writeShutdownBreadcrumbsBounded,
} from "./shutdown-log.js";
import { type ProcessCrashGuardHandle } from "./process-crash-guard.js";
import { installWorkerCrashGuard, registerCrashTimeRunMarker } from "./crash-run-marking.js";
import { maybePersistWorktreeRuntimePorts } from "./worktree-config.js";
import { plugins } from "@paperclipai/db";
import {
  autoConfigureAlertmanagerFromEnv,
  autoConfigureLinearFromEnv,
  installKkrooLocalPlugins,
} from "./bootstrap/kkroo-bundled-plugins.js";
import { BUNDLED_PLUGIN_PACKAGES } from "./bootstrap/bundled-plugin-packages.js";
import { initTelemetry, getTelemetryClient } from "./telemetry.js";
import { conflict } from "./errors.js";
import { githubReviewerAppSlug } from "./services/github-app-auth.js";
import { reconcileContendedPrReviewerWakes } from "./routes/github-webhook.js";
import { wakePlanAcceptancesDeferredByStaleClaims } from "./routes/issues.js";
import { closeServerBounded, coordinateHeartbeatSchedulerShutdown, HEARTBEAT_SCHEDULER_IDLE_WAIT_TIMEOUT_MS } from "./shutdown.js";
import type {
  InstanceDatabaseBackupRunResult,
  InstanceDatabaseBackupTrigger,
} from "./routes/instance-database-backups.js";

let mainProcessCrashGuard: ProcessCrashGuardHandle | undefined;

async function autoInstallBundledPlugins(
  _db: import("@paperclipai/db").Db,
  internalBootstrapToken: string,
) {
  // Wait for the server to be fully up before calling the install API
  const port = process.env.PAPERCLIP_LISTEN_PORT || process.env.PORT || "3100";
  const baseUrl = `http://127.0.0.1:${port}`;
  // The /api/plugins/install route requires assertInstanceAdmin. Loopback
  // requests carrying this token are accepted as instance admin (see
  // actorMiddleware -> internalBootstrapToken). Without it we'd 403 here.
  const internalHeaders = {
    "x-paperclip-internal-bootstrap": internalBootstrapToken,
  } as const;
  // Wrap fetch to auto-attach the bootstrap header for every loopback call
  // we make in this function. External calls (npm registry) should still use
  // plain fetch so we don't leak the token.
  const fetchInternal = (input: string | URL, init?: RequestInit) =>
    fetch(input, {
      ...init,
      headers: { ...(init?.headers ?? {}), ...internalHeaders },
    });

  // Install npm-based bundled plugins
  for (const pkg of BUNDLED_PLUGIN_PACKAGES) {
    try {
      const listRes = await fetchInternal(`${baseUrl}/api/plugins`);
      if (listRes.ok) {
        const plugins = (await listRes.json()) as Array<{ packageName: string; pluginKey: string; status: string }>;
        const existing = plugins.find((p) => p.packageName === pkg || p.pluginKey === pkg);
        // Treat disabled / pending-approval bundled plugins as already
        // installed. Re-posting them on every startup only produces a 400
        // "already installed" response and hides real bootstrap failures.
        if (existing && existing.status !== "error") continue;
      }

      logger.info({ package: pkg }, "auto-installing bundled plugin via API");
      const installRes = await fetchInternal(`${baseUrl}/api/plugins/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ packageName: pkg }),
      });

      if (installRes.ok) {
        const result = (await installRes.json()) as { pluginKey?: string; status?: string };
        logger.info({ pluginKey: result.pluginKey, status: result.status }, "bundled plugin installed and loaded");
      } else {
        const err = (await installRes.json()) as { error?: string };
        if (!err.error?.includes("already installed")) {
          logger.warn({ package: pkg, error: err.error }, "bundled plugin install failed");
        }
      }
    } catch (err) {
      logger.warn({ package: pkg, err }, "failed to auto-install bundled plugin");
    }
  }

  // Auto-upgrade bundled plugins if a newer version is available on npm
  // Set PAPERCLIP_AUTO_UPGRADE_PLUGINS=false to disable
  if (process.env.PAPERCLIP_AUTO_UPGRADE_PLUGINS === "false") {
    logger.info("auto-upgrade disabled via PAPERCLIP_AUTO_UPGRADE_PLUGINS=false");
  } else try {
    const listRes3 = await fetchInternal(`${baseUrl}/api/plugins`);
    if (listRes3.ok) {
      const allPlugins = (await listRes3.json()) as Array<{
        id: string; packageName: string; version: string; status: string;
      }>;
      for (const pkg of BUNDLED_PLUGIN_PACKAGES) {
        const installed = allPlugins.find((p) => p.packageName === pkg && p.status === "ready");
        if (!installed) continue;

        try {
          // Check npm for latest version (abbreviated metadata for speed)
          const npmRes = await fetch(
            `https://registry.npmjs.org/${encodeURIComponent(pkg)}`,
            { headers: { Accept: "application/vnd.npm.install-v1+json" } },
          );
          if (!npmRes.ok) continue;
          const npmData = (await npmRes.json()) as { "dist-tags"?: { latest?: string } };
          const latest = npmData["dist-tags"]?.latest;
          if (!latest || latest === installed.version) continue;

          // Simple semver comparison: split and compare numerically
          const parse = (v: string) => v.replace(/^v/, "").split("-")[0].split(".").map(Number);
          const cur = parse(installed.version);
          const lat = parse(latest);
          let isNewer = false;
          for (let i = 0; i < 3; i++) {
            if ((lat[i] ?? 0) > (cur[i] ?? 0)) { isNewer = true; break; }
            if ((lat[i] ?? 0) < (cur[i] ?? 0)) break;
          }
          if (!isNewer) continue;

          logger.info(
            { package: pkg, current: installed.version, latest },
            "auto-upgrading bundled plugin",
          );
          const upgradeRes = await fetchInternal(`${baseUrl}/api/plugins/${installed.id}/upgrade`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ version: latest }),
          });
          if (upgradeRes.ok) {
            logger.info({ package: pkg, latest }, "bundled plugin auto-upgraded");
          } else {
            const err = (await upgradeRes.json()) as { error?: string };
            // Capability escalation is expected — log but don't fail
            if (err.error?.includes("capability")) {
              logger.info({ package: pkg, latest }, "auto-upgrade pending capability approval");
            } else {
              logger.warn({ package: pkg, error: err.error }, "auto-upgrade failed");
            }
          }
        } catch (err) {
          logger.warn({ package: pkg, err }, "failed to check/upgrade bundled plugin");
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, "auto-upgrade check failed (non-fatal)");
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Kkroo-specific bundled-plugin bootstrap. Lives in a separate file so
  // future merges of paperclipai/master don't conflict on this function.
  // See server/src/bootstrap/kkroo-bundled-plugins.ts.
  // ──────────────────────────────────────────────────────────────────────────
  await installKkrooLocalPlugins({ baseUrl, fetchInternal });
  await autoConfigureLinearFromEnv({ baseUrl, fetchInternal });
  await autoConfigureAlertmanagerFromEnv({ baseUrl, fetchInternal });
}

type BetterAuthSessionUser = {
  id: string;
  email?: string | null;
  name?: string | null;
};

type BetterAuthSessionResult = {
  session: { id: string; userId: string } | null;
  user: BetterAuthSessionUser | null;
};

type EmbeddedPostgresInstance = {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
};

type EmbeddedPostgresCtor = new (opts: {
  databaseDir: string;
  user: string;
  password: string;
  port: number;
  persistent: boolean;
  initdbFlags?: string[];
  onLog?: (message: unknown) => void;
  onError?: (message: unknown) => void;
}) => EmbeddedPostgresInstance;


export interface StartedServer {
  server: ReturnType<typeof createServer>;
  host: string;
  listenPort: number;
  apiUrl: string;
  databaseUrl: string;
}

export async function startServer(): Promise<StartedServer> {
  // Tracing must be active (or have failed and logged) before the first DB
  // connection or the HTTP server exists — see instrumentation.ts.
  await instrumentationReady;
  // Scrape-independent stall evidence (BLO-32668). The disposer is discarded
  // deliberately: the sampler is idempotent and unref'd, so repeated in-process
  // `startServer()` calls start exactly one, and it cannot outlive the process.
  startEventLoopStallLogging();
  let config = loadConfig();
  if (config.githubPrReviewerAgentIds.length > 0) {
    if (!githubReviewerAppSlug(config.prReviewerBotLogin)) {
      logger.warn(
        { configuredLogin: config.prReviewerBotLogin || null },
        "PAPERCLIP_PR_REVIEWER_BOT_LOGIN must use an App identity such as <slug>[bot] or app/<slug>; bare user logins cannot verify PR-review evidence",
      );
    } else {
      const missingGithubAppCredentialNames = [
        !config.githubAppId?.trim() ? "GITHUB_APP_ID" : null,
        !config.githubAppInstallationId?.trim() ? "GITHUB_APP_INSTALLATION_ID" : null,
        !config.githubAppPrivateKey?.trim() ? "GITHUB_APP_PRIVATE_KEY" : null,
      ].filter((value): value is string => Boolean(value));
      if (missingGithubAppCredentialNames.length > 0) {
        logger.warn(
          {
            configuredLogin: config.prReviewerBotLogin,
            missingCredentials: missingGithubAppCredentialNames,
          },
          "GitHub App credentials are required to verify PR-review evidence; missing credentials will fail reviewer completion closed",
        );
      }
    }
  }
  initTelemetry({ enabled: config.telemetryEnabled });
  if (process.env.PAPERCLIP_SECRETS_PROVIDER === undefined) {
    process.env.PAPERCLIP_SECRETS_PROVIDER = config.secretsProvider;
  }
  if (process.env.PAPERCLIP_SECRETS_STRICT_MODE === undefined) {
    process.env.PAPERCLIP_SECRETS_STRICT_MODE = config.secretsStrictMode ? "true" : "false";
  }
  if (process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE === undefined) {
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = config.secretsMasterKeyFilePath;
  }
  
  type MigrationSummary =
    | "skipped"
    | "already applied"
    | "applied (empty database)"
    | "applied (pending migrations)";
  
  function formatPendingMigrationSummary(migrations: string[]): string {
    if (migrations.length === 0) return "none";
    return migrations.length > 3
      ? `${migrations.slice(0, 3).join(", ")} (+${migrations.length - 3} more)`
      : migrations.join(", ");
  }
  
  async function promptApplyMigrations(migrations: string[]): Promise<boolean> {
    if (process.env.PAPERCLIP_MIGRATION_AUTO_APPLY === "true") return true;
    if (process.env.PAPERCLIP_MIGRATION_PROMPT === "never") return false;
    if (!stdin.isTTY || !stdout.isTTY) return true;
  
    const prompt = createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await prompt.question(
        `Apply pending migrations (${formatPendingMigrationSummary(migrations)}) now? (y/N): `,
      )).trim().toLowerCase();
      return answer === "y" || answer === "yes";
    } finally {
      prompt.close();
    }
  }
  
  type EnsureMigrationsOptions = {
    autoApply?: boolean;
  };
  
  async function ensureMigrations(
    connectionString: string,
    label: string,
    opts?: EnsureMigrationsOptions,
  ): Promise<MigrationSummary> {
    const summary = await applyMigrationsForLabel(connectionString, label, opts);

    // Runs on every startup, including "already applied": a migration can
    // record complete on a populated database without building its deferred
    // index (BLO-21526 — migration 0226), so an unchanged migration state is
    // not evidence the index exists. Failure here fails startup, so a deploy
    // that skips the online build fails visibly instead of silently.
    // Logged unconditionally, including "already-valid" (BLO-21526): logging
    // only when the guard *changed* something reproduces the very defect this
    // guard replaced — a healthy verified index and a step that never ran both
    // emit nothing, so the deployed index state is unreadable. One line per
    // startup per listed index makes `kubectl logs` a standing index-presence
    // receipt, which is the only runtime check available to an identity with no
    // database query channel.
    const indexResults = await ensurePendingConcurrentIndexes(connectionString);
    for (const result of indexResults) {
      logger.info(
        { index: result.name, table: result.table, action: result.action },
        `${label}: deferred index ${result.name} is ${result.action}`,
      );
    }

    return summary;
  }

  async function applyMigrationsForLabel(
    connectionString: string,
    label: string,
    opts?: EnsureMigrationsOptions,
  ): Promise<MigrationSummary> {
    const autoApply = opts?.autoApply === true;
    let state = await inspectMigrations(connectionString);
    if (state.status === "needsMigrations" && state.reason === "pending-migrations") {
      const repair = await reconcilePendingMigrationHistory(connectionString);
      if (repair.repairedMigrations.length > 0) {
        logger.warn(
          { repairedMigrations: repair.repairedMigrations },
          `${label} had drifted migration history; repaired migration journal entries from existing schema state.`,
        );
        state = await inspectMigrations(connectionString);
        if (state.status === "upToDate") return "already applied";
      }
    }
    if (state.status === "upToDate") return "already applied";
    if (state.status === "needsMigrations" && state.reason === "no-migration-journal-non-empty-db") {
      logger.warn(
        { tableCount: state.tableCount },
        `${label} has existing tables but no migration journal. Run migrations manually to sync schema.`,
      );
      const apply = autoApply ? true : await promptApplyMigrations(state.pendingMigrations);
      if (!apply) {
        throw new Error(
          `${label} has pending migrations (${formatPendingMigrationSummary(state.pendingMigrations)}). ` +
            "Refusing to start against a stale schema. Run pnpm db:migrate or set PAPERCLIP_MIGRATION_AUTO_APPLY=true.",
        );
      }

      logger.info({ pendingMigrations: state.pendingMigrations }, `Applying ${state.pendingMigrations.length} pending migrations for ${label}`);
      await applyPendingMigrations(connectionString, {
        prepareOnlineIndexes: true,
        log: (message) => logger.info({ migration: label }, message),
      });
      return "applied (pending migrations)";
    }

    const apply = autoApply ? true : await promptApplyMigrations(state.pendingMigrations);
    if (!apply) {
      throw new Error(
        `${label} has pending migrations (${formatPendingMigrationSummary(state.pendingMigrations)}). ` +
          "Refusing to start against a stale schema. Run pnpm db:migrate or set PAPERCLIP_MIGRATION_AUTO_APPLY=true.",
      );
    }

    logger.info({ pendingMigrations: state.pendingMigrations }, `Applying ${state.pendingMigrations.length} pending migrations for ${label}`);
    await applyPendingMigrations(connectionString, {
      prepareOnlineIndexes: true,
      log: (message) => logger.info({ migration: label }, message),
    });
    return "applied (pending migrations)";
  }
  
  function isLoopbackHost(host: string): boolean {
    const normalized = host.trim().toLowerCase();
    return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
  }

  function isPostgresConnectionString(connectionString: string): boolean {
    try {
      const parsed = new URL(connectionString);
      return parsed.protocol === "postgres:" || parsed.protocol === "postgresql:";
    } catch {
      return false;
    }
  }

  function assertCloudDatabaseContract(): void {
    if (config.deploymentMode !== "authenticated" || config.deploymentExposure !== "public") {
      return;
    }
    if (!config.databaseUrl) {
      throw new Error(
        "authenticated public deployments require DATABASE_URL or config.database.connectionString; refusing embedded PostgreSQL fallback",
      );
    }
    if (!isPostgresConnectionString(config.databaseUrl)) {
      throw new Error(
        "authenticated public deployments require DATABASE_URL to be a postgres/postgresql connection string",
      );
    }
  }

  function rewriteLocalUrlPort(rawUrl: string | undefined, port: number): string | undefined {
    if (!rawUrl) return undefined;
    try {
      const parsed = new URL(rawUrl);
      // The URL API normalizes default ports like :80/:443 to "", so treat them as stable URLs.
      if (!parsed.port) return rawUrl;
      parsed.port = String(port);
      return parsed.toString();
    } catch {
      return rawUrl;
    }
  }
  
  const LOCAL_BOARD_USER_ID = "local-board";
  const LOCAL_BOARD_USER_EMAIL = "local@paperclip.local";
  const LOCAL_BOARD_USER_NAME = "Board";
  
  async function ensureLocalTrustedBoardPrincipal(db: any): Promise<void> {
    const now = new Date();
    const existingUser = await db
      .select({ id: authUsers.id })
      .from(authUsers)
      .where(eq(authUsers.id, LOCAL_BOARD_USER_ID))
      .then((rows: Array<{ id: string }>) => rows[0] ?? null);
  
    if (!existingUser) {
      await db.insert(authUsers).values({
        id: LOCAL_BOARD_USER_ID,
        name: LOCAL_BOARD_USER_NAME,
        email: LOCAL_BOARD_USER_EMAIL,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  
    const role = await db
      .select({ id: instanceUserRoles.id })
      .from(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, LOCAL_BOARD_USER_ID), eq(instanceUserRoles.role, "instance_admin")))
      .then((rows: Array<{ id: string }>) => rows[0] ?? null);
    if (!role) {
      await db.insert(instanceUserRoles).values({
        userId: LOCAL_BOARD_USER_ID,
        role: "instance_admin",
      });
    }
  
    const companyRows = await db.select({ id: companies.id }).from(companies);
    for (const company of companyRows) {
      const membership = await db
        .select({ id: companyMemberships.id })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, company.id),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, LOCAL_BOARD_USER_ID),
          ),
        )
        .then((rows: Array<{ id: string }>) => rows[0] ?? null);
      if (membership) continue;
      await db.insert(companyMemberships).values({
        companyId: company.id,
        principalType: "user",
        principalId: LOCAL_BOARD_USER_ID,
        status: "active",
        membershipRole: "owner",
      });
    }
  }
  
  let db;
  let pluginMigrationDb;
  let githubWebhookDb;
  let embeddedPostgres: EmbeddedPostgresInstance | null = null;
  let embeddedPostgresStartedByThisProcess = false;
  let migrationSummary: MigrationSummary = "skipped";
  let activeDatabaseConnectionString: string;
  let resolvedEmbeddedPostgresPort: number | null = null;
  let startupDbInfo:
    | { mode: "external-postgres"; connectionString: string }
    | { mode: "embedded-postgres"; dataDir: string; port: number };
  assertCloudDatabaseContract();
  if (config.databaseUrl) {
    const migrationUrl = config.databaseMigrationUrl ?? config.databaseUrl;
    migrationSummary = await ensureMigrations(migrationUrl, "PostgreSQL");
  
    // BLO-47034: on the API tier the webhook router gets its own pool, carved
    // out of the main one so the per-process total stays POSTGRES_POOL_MAX.
    // The worker keeps the whole pool: its scheduler and plugin jobs are what
    // need it, and webhooks land on the API tier.
    const splitWebhookPool = config.paperclipNodeRole === "api";
    db = withAgentStartLockAbortableDb(
      createDb(
        config.databaseUrl,
        splitWebhookPool ? POSTGRES_POOL_MAX - POSTGRES_WEBHOOK_POOL_MAX : POSTGRES_POOL_MAX,
      ),
    );
    githubWebhookDb = splitWebhookPool
      ? withAgentStartLockAbortableDb(createDb(config.databaseUrl, POSTGRES_WEBHOOK_POOL_MAX))
      : undefined;
    pluginMigrationDb = config.databaseMigrationUrl ? createDb(config.databaseMigrationUrl) : db;
    logger.info("Using external PostgreSQL via DATABASE_URL/config");
    activeDatabaseConnectionString = config.databaseUrl;
    startupDbInfo = { mode: "external-postgres", connectionString: config.databaseUrl };
  } else {
    const moduleName = "embedded-postgres";
    let EmbeddedPostgres: EmbeddedPostgresCtor;
    try {
      const mod = await import(moduleName);
      EmbeddedPostgres = mod.default as EmbeddedPostgresCtor;
    } catch {
      throw new Error(
        "Embedded PostgreSQL mode requires dependency `embedded-postgres`. Reinstall dependencies (without omitting required packages), or set DATABASE_URL for external Postgres.",
      );
    }
    await prepareEmbeddedPostgresNativeRuntime();
  
    const dataDir = resolve(config.embeddedPostgresDataDir);
    const configuredPort = config.embeddedPostgresPort;
    let port = configuredPort;
    const logBuffer = createEmbeddedPostgresLogBuffer(120);
    const verboseEmbeddedPostgresLogs = process.env.PAPERCLIP_EMBEDDED_POSTGRES_VERBOSE === "true";
    const appendEmbeddedPostgresLog = (message: unknown) => {
      logBuffer.append(message);
      if (!verboseEmbeddedPostgresLogs) {
        return;
      }
      const lines = typeof message === "string"
        ? message.split(/\r?\n/)
        : message instanceof Error
          ? [message.message]
          : [String(message ?? "")];
      for (const lineRaw of lines) {
        const line = lineRaw.trim();
        if (!line) continue;
        logger.info({ embeddedPostgresLog: line }, "embedded-postgres");
      }
    };
    const logEmbeddedPostgresFailure = (phase: "initialise" | "start", err: unknown) => {
      const recentLogs = logBuffer.getRecentLogs();
      if (recentLogs.length > 0) {
        logger.error(
          {
            phase,
            recentLogs,
            err,
          },
          "Embedded PostgreSQL failed; showing buffered startup logs",
        );
      }
    };
  
    if (config.databaseMode === "postgres") {
      logger.warn("Database mode is postgres but no connection string was set; falling back to embedded PostgreSQL");
    }
  
    const clusterVersionFile = resolve(dataDir, "PG_VERSION");
    const clusterAlreadyInitialized = existsSync(clusterVersionFile);
    const postmasterPidFile = resolve(dataDir, "postmaster.pid");
    const isPidRunning = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
  
    const getRunningPid = (): number | null => {
      if (!existsSync(postmasterPidFile)) return null;
      try {
        const pidLine = readFileSync(postmasterPidFile, "utf8").split("\n")[0]?.trim();
        const pid = Number(pidLine);
        if (!Number.isInteger(pid) || pid <= 0) return null;
        if (!isPidRunning(pid)) return null;
        return pid;
      } catch {
        return null;
      }
    };
  
    const runningPid = getRunningPid();
    if (runningPid) {
      logger.warn(`Embedded PostgreSQL already running; reusing existing process (pid=${runningPid}, port=${port})`);
    } else {
      const configuredAdminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${configuredPort}/postgres`;
      try {
        const actualDataDir = await getPostgresDataDirectory(configuredAdminConnectionString);
        if (
          typeof actualDataDir !== "string" ||
          resolve(actualDataDir) !== resolve(dataDir)
        ) {
          throw new Error("reachable postgres does not use the expected embedded data directory");
        }
        await ensurePostgresDatabase(configuredAdminConnectionString, "paperclip");
        logger.warn(
          `Embedded PostgreSQL appears to already be reachable without a pid file; reusing existing server on configured port ${configuredPort}`,
        );
      } catch {
        const detectedPort = await detectPort(configuredPort);
        if (detectedPort !== configuredPort) {
          logger.warn(`Embedded PostgreSQL port is in use; using next free port (requestedPort=${configuredPort}, selectedPort=${detectedPort})`);
        }
        port = detectedPort;
        logger.info(`Using embedded PostgreSQL because no DATABASE_URL set (dataDir=${dataDir}, port=${port})`);
        embeddedPostgres = new EmbeddedPostgres({
          databaseDir: dataDir,
          user: "paperclip",
          password: "paperclip",
          port,
          persistent: true,
          initdbFlags: ["--encoding=UTF8", "--locale=C", "--lc-messages=C"],
          onLog: appendEmbeddedPostgresLog,
          onError: appendEmbeddedPostgresLog,
        });

        if (!clusterAlreadyInitialized) {
          try {
            await embeddedPostgres.initialise();
          } catch (err) {
            logEmbeddedPostgresFailure("initialise", err);
            throw formatEmbeddedPostgresError(err, {
              fallbackMessage: `Failed to initialize embedded PostgreSQL cluster in ${dataDir} on port ${port}`,
              recentLogs: logBuffer.getRecentLogs(),
            });
          }
        } else {
          logger.info(`Embedded PostgreSQL cluster already exists (${clusterVersionFile}); skipping init`);
        }

        if (existsSync(postmasterPidFile)) {
          logger.warn("Removing stale embedded PostgreSQL lock file");
          rmSync(postmasterPidFile, { force: true });
        }
        try {
          await embeddedPostgres.start();
        } catch (err) {
          logEmbeddedPostgresFailure("start", err);
          throw formatEmbeddedPostgresError(err, {
            fallbackMessage: `Failed to start embedded PostgreSQL on port ${port}`,
            recentLogs: logBuffer.getRecentLogs(),
          });
        }
        embeddedPostgresStartedByThisProcess = true;
      }
    }
  
    const embeddedAdminConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/postgres`;
    const dbStatus = await ensurePostgresDatabase(embeddedAdminConnectionString, "paperclip");
    if (dbStatus === "created") {
      logger.info("Created embedded PostgreSQL database: paperclip");
    }
  
    const embeddedConnectionString = `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`;
    const shouldAutoApplyFirstRunMigrations = !clusterAlreadyInitialized || dbStatus === "created";
    if (shouldAutoApplyFirstRunMigrations) {
      logger.info("Detected first-run embedded PostgreSQL setup; applying pending migrations automatically");
    }
    migrationSummary = await ensureMigrations(embeddedConnectionString, "Embedded PostgreSQL", {
      autoApply: shouldAutoApplyFirstRunMigrations,
    });
  
    db = withAgentStartLockAbortableDb(createDb(embeddedConnectionString));
    pluginMigrationDb = db;
    logger.info("Embedded PostgreSQL ready");
    activeDatabaseConnectionString = embeddedConnectionString;
    resolvedEmbeddedPostgresPort = port;
    startupDbInfo = { mode: "embedded-postgres", dataDir, port };
  }

  // Report the timeout environment the application pool inherits from the
  // server. `createDb` bounds idle-in-transaction itself, but leaves
  // `statement_timeout` to whatever the server imposes — a hand-applied `ALTER
  // ROLE` that lives only as prose in `Blockcast/onprem-k8s` and is re-created
  // by no manifest or migration (PEN-3598), so it would vanish silently on a
  // role rebuild. A `statement_timeout` of `disabled` here means one blocked
  // query can hang a recovery pass indefinitely (PEN-3365); that is the reading
  // the explicit-timeout decision is gated on. Probing is strictly diagnostic,
  // so it must never prevent the server from starting.
  //
  // The reading is published as a gauge as well as logged. The log line alone
  // proved unreadable: it is emitted once at startup, and by 2026-09-26 no pod
  // had restarted in over two days, leaving it ~390k lines behind a tail-only
  // log reader with `kubectl logs` 403 from an agent seat. The gauge makes the
  // gating reading answerable by query at any time instead of only in the
  // minutes after a restart nobody controls.
  //
  // The level comes from `inheritedTimeoutLogLevel` rather than being decided
  // here, so that the severity cannot drift away from the verdict the message
  // states — see its TSDoc. It warns on a *loosening* as well as on a disabled
  // `statement_timeout`; the two are orthogonal.
  try {
    const inheritedTimeouts = await readInheritedTimeoutSettings(activeDatabaseConnectionString);
    const unbounded = inheritedTimeouts.statementTimeout.valueMs === null;
    logger[inheritedTimeoutLogLevel(inheritedTimeouts)](
      `Database timeout environment: ${formatInheritedTimeoutSettings(inheritedTimeouts)}` +
        (unbounded
          ? " — statement_timeout is disabled, so a blocked query is bounded by nothing server-side (PEN-3365)"
          : ""),
    );
    // Includes the pool's own value, so the `LOOSENED:` verdict above is also a
    // one-series PromQL comparison rather than only a startup log line.
    setDbInheritedTimeouts(dbInheritedTimeoutSeries(inheritedTimeouts));
  } catch (error) {
    // "read or publish": the gauge write is inside this guard too, so a throw
    // from the registry path lands here as well. Naming only the read would
    // point an operator at the database when the read had in fact succeeded
    // and printed its line immediately above.
    logger.warn(
      `Could not read or publish the database timeout environment: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  
  if (config.deploymentMode === "local_trusted" && !isLoopbackHost(config.host)) {
    throw new Error(
      `local_trusted mode requires loopback host binding (received: ${config.host}). ` +
        "Use authenticated mode for non-loopback deployments.",
    );
  }
  
  if (config.deploymentMode === "local_trusted" && config.deploymentExposure !== "private") {
    throw new Error("local_trusted mode only supports private exposure");
  }
  
  if (config.deploymentMode === "authenticated") {
    if (config.authBaseUrlMode === "explicit" && !config.authPublicBaseUrl) {
      throw new Error("auth.baseUrlMode=explicit requires auth.publicBaseUrl");
    }
    if (config.deploymentExposure === "public") {
      if (config.authBaseUrlMode !== "explicit") {
        throw new Error("authenticated public exposure requires auth.baseUrlMode=explicit");
      }
      if (!config.authPublicBaseUrl) {
        throw new Error("authenticated public exposure requires auth.publicBaseUrl");
      }
    }
  }

  const requestedListenPort = config.port;
  const listenPort = await detectPort(requestedListenPort);
  if (config.authBaseUrlMode === "explicit" && config.authPublicBaseUrl) {
    config.authPublicBaseUrl = rewriteLocalUrlPort(config.authPublicBaseUrl, listenPort);
  }
  
  let authReady = config.deploymentMode === "local_trusted";
  let authCapabilities: import("./auth/capabilities.js").AuthCapabilities = {
    emailPasswordEnabled: true,
    oidcProviders: [],
  };
  let betterAuthHandler: RequestHandler | undefined;
  let resolveSession:
    | ((req: ExpressRequest) => Promise<BetterAuthSessionResult | null>)
    | undefined;
  let resolveSessionFromHeaders:
    | ((headers: Headers) => Promise<BetterAuthSessionResult | null>)
    | undefined;
  if (config.deploymentMode === "local_trusted") {
    await ensureLocalTrustedBoardPrincipal(db as any);
  }
  const accessBackfill = await backfillPrincipalAccessCompatibility(db as any);
  if (accessBackfill.agentMembershipsInserted > 0 || accessBackfill.humanGrantsInserted > 0) {
    logger.info(accessBackfill, "Backfilled principal access compatibility records");
  }
  const toolOAuthBackfill = await backfillLegacyToolOAuthTokens(db as any);
  if (toolOAuthBackfill.sanitizedConnections > 0 || toolOAuthBackfill.migratedConnections > 0) {
    logger.info(toolOAuthBackfill, "Backfilled legacy tool OAuth credentials into company secrets");
  }
  if (config.deploymentMode === "authenticated") {
    const {
      createBetterAuthHandler,
      createBetterAuthInstance,
      deriveAuthTrustedOrigins,
      loadAuthCapabilities,
      resolveBetterAuthSession,
      resolveBetterAuthSessionFromHeaders,
    } = await import("./auth/better-auth.js");
    const derivedTrustedOrigins = deriveAuthTrustedOrigins(config, { listenPort });
    const envTrustedOrigins = (process.env.BETTER_AUTH_TRUSTED_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const effectiveTrustedOrigins = Array.from(new Set([...derivedTrustedOrigins, ...envTrustedOrigins]));
    logger.info(
      {
        authBaseUrlMode: config.authBaseUrlMode,
        authPublicBaseUrl: config.authPublicBaseUrl ?? null,
        trustedOrigins: effectiveTrustedOrigins,
        trustedOriginsSource: {
          derived: derivedTrustedOrigins.length,
          env: envTrustedOrigins.length,
        },
      },
      "Authenticated mode auth origin configuration",
    );
    const auth = createBetterAuthInstance(db as any, config, effectiveTrustedOrigins);
    authCapabilities = loadAuthCapabilities();
    betterAuthHandler = createBetterAuthHandler(auth);
    resolveSession = (req) => resolveBetterAuthSession(auth, req);
    resolveSessionFromHeaders = (headers) => resolveBetterAuthSessionFromHeaders(auth, headers);
    await initializeBoardClaimChallenge(db as any, { deploymentMode: config.deploymentMode });
    authReady = true;
  }

  if (resolvedEmbeddedPostgresPort !== null && resolvedEmbeddedPostgresPort !== config.embeddedPostgresPort) {
    config.embeddedPostgresPort = resolvedEmbeddedPostgresPort;
  }
  maybePersistWorktreeRuntimePorts({
    serverPort: listenPort,
    databasePort: resolvedEmbeddedPostgresPort,
  });

  const uiMode = config.uiDevMiddleware ? "vite-dev" : config.serveUi ? "static" : "none";
  const storageService = createStorageServiceFromConfig(config);
  const feedback = feedbackService(db as any, {
    shareClient: createFeedbackTraceShareClientFromConfig(config),
  });
  const backupSettingsSvc = instanceSettingsService(db);
  const databaseBackupMaxAgeHours = Math.max(
    1,
    Number(process.env.PAPERCLIP_DB_BACKUP_MAX_AGE_HOURS) ||
      Math.max(26, Math.ceil((config.databaseBackupIntervalMinutes / 60) * 2)),
  );
  const databaseBackupAlertFile =
    process.env.PAPERCLIP_DB_BACKUP_ALERT_FILE ||
    resolve(config.databaseBackupDir, "..", "health", "db-backup-to-s3.failure");
  const databaseBackupAlertFiles = [
    databaseBackupAlertFile,
    resolve(config.databaseBackupDir, "db-backup-to-s3.failure"),
    resolve(config.databaseBackupDir, "..", "db-backup-to-s3.failure"),
  ];
  let databaseBackupInFlight = false;
  const runServerDatabaseBackup = async (
    trigger: InstanceDatabaseBackupTrigger,
  ): Promise<InstanceDatabaseBackupRunResult | null> => {
    if (databaseBackupInFlight) {
      const message = "Database backup already in progress";
      if (trigger === "scheduled") {
        logger.warn("Skipping scheduled database backup because a previous backup is still running");
        return null;
      }
      throw conflict(message);
    }

    databaseBackupInFlight = true;
    const startedAt = new Date();
    const startedAtMs = Date.now();
    const label = trigger === "scheduled" ? "Automatic" : "Manual";
    try {
      logger.info({ backupDir: config.databaseBackupDir, trigger }, `${label} database backup starting`);
      // Read retention from Instance Settings (DB) so changes take effect without restart.
      const generalSettings = await backupSettingsSvc.getGeneral();
      const retention = generalSettings.backupRetention;

      const result = await runDatabaseBackup({
        connectionString: activeDatabaseConnectionString,
        backupDir: config.databaseBackupDir,
        retention,
        filenamePrefix: "paperclip",
      });
      const finishedAt = new Date();
      const response: InstanceDatabaseBackupRunResult = {
        ...result,
        trigger,
        backupDir: config.databaseBackupDir,
        retention,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: Date.now() - startedAtMs,
      };
      logger.info(
        {
          backupFile: result.backupFile,
          sizeBytes: result.sizeBytes,
          prunedCount: result.prunedCount,
          backupDir: config.databaseBackupDir,
          retention,
          trigger,
          durationMs: response.durationMs,
        },
        `${label} database backup complete: ${formatDatabaseBackupResult(result)}`,
      );
      return response;
    } catch (err) {
      logger.error({ err, backupDir: config.databaseBackupDir, trigger }, `${label} database backup failed`);
      throw err;
    } finally {
      databaseBackupInFlight = false;
    }
  };
  // PAPERCLIP_NODE_ROLE=api uses a stub manager that throws on operations and
  // returns safe-empty for read queries. All other roles ("worker", "all")
  // get the real subprocess-spawning manager.
  const pluginWorkerManager =
    config.paperclipNodeRole === "api"
      ? createApiTierPluginWorkerManagerStub()
      : createPluginWorkerManager();
  // One-shot token used by autoInstallBundledPlugins to authenticate its
  // loopback HTTP calls to /api/plugins/install (which require instance admin).
  // Lives only in this Node process — never written to disk or logged.
  const internalBootstrapToken = randomBytes(32).toString("hex");
  /**
   * BLO-43292. Leader election for the periodic scheduler tick, so a second
   * replica can take the loop over when this one stops renewing.
   *
   * Declared out here, next to the interval handle it gates, because
   * `shutdown()` has to release the lease: a graceful release is what keeps a
   * rolling restart from costing a full lease TTL of dispatch silence.
   *
   * Null when leader election is switched off (see
   * `PAPERCLIP_SCHEDULER_LEASE_ENABLED` at its construction below), in which
   * case the tick behaves exactly as it did before this change.
   */
  let schedulerLease: SchedulerLeaseHolder | null = null;
  /**
   * BLO-46694. Whether this process may run the worker-tier singletons (DB
   * backup, the reconcilers, the isolation reaper, the digest, the Linear
   * tunnel, the plugin job scheduler and event outbox). Same lease, and the
   * same switch, as the heartbeat timer: one holder runs every singleton.
   *
   * With no lease (scheduler disabled on this process, or the
   * PAPERCLIP_SCHEDULER_LEASE_ENABLED=false kill-switch) the answer is "yes",
   * which is the pre-lease single-replica behaviour. When the lease WILL exist
   * but has not been constructed yet, the answer is "no": the supervisors
   * re-check every renew interval and pick the loops up once it is held.
   */
  const workerSingletonsLeased =
    config.heartbeatSchedulerEnabled && process.env.PAPERCLIP_SCHEDULER_LEASE_ENABLED !== "false";
  const shouldRunWorkerSingletons = () =>
    !workerSingletonsLeased || (schedulerLease?.shouldRunLoop() ?? false);
  // Stop handles, so shutdown can stop every singleton before it releases the
  // lease rather than leave this process running them beside the next holder.
  const workerSingletonStops: Array<() => void> = [];
  /**
   * PEN-6750. `startPhase` pins a loop's FIRST tick -- and so, since
   * `setInterval` preserves phase, every subsequent tick -- to a chosen minute,
   * rather than to whatever minute this pod happened to acquire the lease at.
   * Omit it and the loop starts immediately, exactly as before.
   *
   * Kill switch: `PAPERCLIP_RECONCILER_TICK_PHASE_ENABLED=false` restores the
   * immediate start for every loop without reverting the chosen minutes. It
   * exists because a phase costs up to one alignment period of delay before the
   * first tick after a restart, and an operator mid-incident should be able to
   * buy that back without a deploy.
   */
  const reconcilerTickPhaseEnabled =
    process.env.PAPERCLIP_RECONCILER_TICK_PHASE_ENABLED !== "false";
  const superviseLeased = (
    name: string,
    start: () => (() => void) | void,
    { startPhase }: { startPhase?: WorkerSingletonStartPhase } = {},
  ) => {
    workerSingletonStops.push(
      superviseWorkerSingleton(name, shouldRunWorkerSingletons, start, {
        startPhase: reconcilerTickPhaseEnabled ? (startPhase ?? null) : null,
      }),
    );
  };
  // BLO-47803: a follower worker forwards plugin routes to the lease holder.
  const resolvePluginHolderUrl = leaseHolderUrlResolver(db as any, {
    name: HEARTBEAT_TIMER_LEASE,
    port: listenPort,
    lease: () => schedulerLease,
  });
  const app = await createApp(db as any, {
    uiMode,
    serverPort: listenPort,
    storageService,
    feedbackExportService: feedback,
    internalBootstrapToken,
    databaseBackupService: {
      runManualBackup: async () => {
        const result = await runServerDatabaseBackup("manual");
        if (!result) {
          throw conflict("Database backup already in progress");
        }
        return result;
      },
    },
    databaseBackupHealth: config.databaseBackupEnabled
      ? {
          enabled: config.databaseBackupEnabled,
          backupDir: config.databaseBackupDir,
          maxAgeHours: databaseBackupMaxAgeHours,
          alertFile: databaseBackupAlertFile,
          alertFiles: databaseBackupAlertFiles,
        }
      : undefined,
    deploymentMode: config.deploymentMode,
    deploymentExposure: config.deploymentExposure,
    allowedHostnames: config.allowedHostnames,
    bindHost: config.host,
    authReady,
    authCapabilities,
    companyDeletionEnabled: config.companyDeletionEnabled,
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    pluginMigrationDb: pluginMigrationDb as any,
    githubWebhookDb: githubWebhookDb as any,
    betterAuthHandler,
    resolveSession,
    pluginWorkerManager,
    shouldRunWorkerSingletons,
    resolvePluginHolderUrl,
  });
  // BLO-46711: createApp's own lease-gated singletons (plugin job scheduler,
  // plugin event outbox) join the list shutdown stops before the release.
  // Only when there is a lease to hand over: without one, paperclipShutdown
  // stops them as before, so the outbox still delivers events the drain emits.
  workerSingletonStops.push(() => {
    if (!schedulerLease) return;
    (app as { locals?: { stopWorkerSingletons?: () => void } }).locals?.stopWorkerSingletons?.();
  });
  const server = createServer(app as unknown as Parameters<typeof createServer>[0]);

  // Increase keep-alive timeouts to safely outlive default idle timeouts
  // of common reverse proxies and load balancers (like AWS ALB, Nginx, or Traefik).
  // This prevents intermittent 502/ECONNRESET errors caused by Node's 5s default.
  server.keepAliveTimeout = 185000;
  server.headersTimeout = 186000;
  
  if (listenPort !== requestedListenPort) {
    logger.warn(`Requested port is busy; using next free port (requestedPort=${requestedListenPort}, selectedPort=${listenPort})`);
  }
  
  const runtimeListenHost = config.host;
  const runtimeApiUrl = choosePrimaryRuntimeApiUrl({
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    allowedHostnames: config.allowedHostnames,
    bindHost: runtimeListenHost,
    port: listenPort,
  });
  const configuredApiUrl = process.env.PAPERCLIP_API_URL?.trim() || runtimeApiUrl;
  const runtimeApiCandidates = buildRuntimeApiCandidateUrls({
    preferredApiUrl: configuredApiUrl,
    authPublicBaseUrl: config.authPublicBaseUrl ?? null,
    allowedHostnames: config.allowedHostnames,
    bindHost: runtimeListenHost,
    port: listenPort,
  });
  process.env.PAPERCLIP_LISTEN_HOST = runtimeListenHost;
  process.env.PAPERCLIP_LISTEN_PORT = String(listenPort);
  process.env.PAPERCLIP_RUNTIME_API_URL = runtimeApiUrl;
  process.env.PAPERCLIP_RUNTIME_API_CANDIDATES_JSON = JSON.stringify(runtimeApiCandidates);
  process.env.PAPERCLIP_API_URL = configuredApiUrl;
  
  setupEnvironmentCustomImageTerminalWebSocketServer(server, db as any, {
    pluginWorkerManager,
  });
  setupLiveEventsWebSocketServer(server, db as any, {
    deploymentMode: config.deploymentMode,
    resolveSessionFromHeaders,
    app,
    privateHostnames: shouldEnablePrivateHostnameGuard(config)
      ? resolvePrivateHostnameAllowSet({ allowedHostnames: config.allowedHostnames, bindHost: config.host })
      : undefined,
    publicUrls: [config.authPublicBaseUrl, process.env.PAPERCLIP_PUBLIC_URL],
  });

  void reconcilePersistedRuntimeServicesOnStartup(db as any)
    .then((result) => {
      if (result.reconciled > 0) {
        logger.warn(
          { reconciled: result.reconciled },
          "reconciled persisted runtime services from a previous server process",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of persisted runtime services failed");
    });

  void reconcileCloudUpstreamRunsOnStartup(db as any)
    .then((result) => {
      if (result.reconciled > 0) {
        logger.warn(
          { reconciled: result.reconciled },
          "reconciled cloud upstream runs from a previous server process",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of cloud upstream runs failed");
    });

  // Backfill auth.json into any already-isolated codex_local managed home that
  // was created by the #8272 isolation guard before the Phase 1 seeding fix.
  // Idempotent; the Phase 1 execute-time seeding covers new strandings.
  void reconcileCodexLocalManagedHomesOnStartup(db)
    .then((result) => {
      if (result.seeded > 0 || result.failed > 0) {
        logger.warn(
          { seeded: result.seeded, failed: result.failed, scanned: result.scanned },
          "reconciled codex_local managed homes (backfilled missing auth)",
        );
      }
      if (result.sourceAuthMissing > 0) {
        logger.warn(
          { sourceAuthMissing: result.sourceAuthMissing, scanned: result.scanned },
          "could not backfill codex_local managed homes because shared Codex auth is missing",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of codex_local managed homes failed");
    });

  void reconcileBuiltInAgentsOnStartup(db as any)
    .then((result) => {
      if (result.reconciled > 0 || result.unknown > 0 || result.duplicates > 0 || result.autoEnsured > 0) {
        logger.warn(
          result,
          "startup reconciliation of built-in agents complete",
        );
      }
    })
    .catch((err) => {
      logger.error({ err }, "startup reconciliation of built-in agents failed");
    });

  // Force the instance onto the Kubernetes sandbox provider when configured via
  // env (PAPERCLIP_EXECUTION_MODE=kubernetes). Runs BEFORE the heartbeat resumes
  // queued runs so the policy + managed k8s environments are in place. A bad
  // PAPERCLIP_EXECUTION_MODE / PAPERCLIP_K8S_* value throws and fails startup
  // (fail-loud) rather than silently allowing local execution.
  try {
    const policyResult = await bootstrapExecutionPolicyFromEnv(db as any);
    if (policyResult) {
      logger.warn(
        {
          executionMode: policyResult.executionMode,
          companiesConfigured: policyResult.companiesConfigured,
        },
        "forced execution policy applied at startup",
      );
    }
  } catch (err) {
    logger.error({ err }, "failed to apply forced execution policy from environment");
    throw err;
  }

  let drainHeartbeatRunsForShutdown: ((signal: "SIGINT" | "SIGTERM") => Promise<unknown>) | null = null;
  let prepareHotRestartShutdown: ((signal: "SIGINT" | "SIGTERM") => Promise<{ skipDrain: boolean }>) | null = null;
  let workerHeartbeat: ReturnType<typeof heartbeatService> | null = null;
  let heartbeatSchedulerStopped = false;
  let nextRuntimePromptSweepAt = 0;
  let heartbeatStartupRecoveryPending = false;
  /**
   * BLO-49303. Holds the recovery gate closed from `onAcquire` until the
   * plugin resync hands off to `runLeaderRecovery`, which only then sets
   * `heartbeatStartupRecoveryPending`. Without it the takeover kick's tick
   * passes the gate during resync. Separate flag: reusing the other one would
   * trip `runLeaderRecovery`'s single-flight.
   */
  let takeoverRecoveryPending = false;
  let heartbeatSchedulerInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * BLO-45212. Runs the one-shot recovery chain (crash reconciliation,
   * external-run reattach, full orphan reap, ...). Null
   * when scheduling is suppressed for this instance. Called only by the process
   * that runs the gated loop — see the lease construction below for why.
   */
  let runLeaderRecovery: (() => void) | null = null;
  /**
   * BLO-49303. Runs one heartbeat scheduler tick now and restarts the interval
   * from here, so a lease takeover enqueues at once instead of waiting out the
   * remainder of a `heartbeatSchedulerIntervalMs` it spent as a follower.
   * Null until the interval is armed (a boot-time acquisition keeps the
   * startup ordering) and after shutdown disarms it.
   */
  let kickHeartbeatScheduler: (() => void) | null = null;
  // PEN-3314. Separate timer from `heartbeatSchedulerInterval` on purpose — see
  // the watchdog registration below for why the recovery-chain detector must
  // not ride the heartbeat tick.
  let heartbeatRecoveryChainWatchdogInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * PEN-3631. The heap-snapshot poll, declared out here so `shutdown()` can
   * clear it the way it clears `heartbeatSchedulerInterval`.
   *
   * Leaking the timer would be harmless on its own — shutdown ends in
   * `process.exit`. What is not harmless is what the callback *does* during the
   * drain that precedes it. It is deliberately synchronous and
   * `writeHeapSnapshot` is stop-the-world, so a trigger observed after SIGTERM
   * blocks the event loop for the length of a multi-gigabyte write while
   * `shutdown()` is still awaiting `drainInFlightRunSetup`, per-company secret
   * queries and `embeddedPostgres.stop()`. Outlast the remaining
   * `terminationGracePeriodSeconds` and the pod is SIGKILLed mid-drain with
   * in-flight runs never terminalized — precisely the outcome the drain exists
   * to prevent. With a threshold set the heap sits above it by definition (that
   * is the PEN-3314 posture) and `lastAutoSnapshotAtMs` is null after a restart,
   * so the first post-SIGTERM poll fires unconditionally; any pod on the shared
   * claim touching the sentinel reaches the same place on demand.
   *
   * `unref()` would not do: it stops the timer holding the loop open, not an
   * already-fired callback from blocking the drain.
   */
  let heapSnapshotPollInterval: ReturnType<typeof setInterval> | null = null;
  let heapSnapshotPollStopped = false;
  /**
   * BLO-19123. Last time the hand-back drain actually ran, so its cadence is decoupled from
   * the scheduler's.
   *
   * The drain rides the heartbeat tick, which is 30s by default. A per-pass *count* alone is
   * therefore not a rate: at 10 rows per 30s a ~90-row backlog returns in under five minutes,
   * which is a bulk move with extra steps. The count bounds the blast radius of a single pass;
   * this bounds how often that pass happens, and only the two together make the drain
   * something an operator can watch the destination queue against and stop mid-way.
   *
   * Deliberately in-memory and not persisted: on restart the drain runs one pass early, which
   * costs at most one extra bounded batch and keeps the mechanism free of schema.
   */
  let lastStrandedRecoveryHandBackAt = 0;
  // Single-flight latch for the crash-reconciliation → stale-lock-sweep pair
  // (BLO-20822). Awaiting one before the other inside a single tick does NOT
  // serialize them across ticks: `setInterval` starts the next callback on
  // schedule regardless of whether the previous one has settled, and a
  // reconciliation batch can easily outlive the interval. Without this latch,
  // tick N+1's sweeper runs concurrently with tick N's reconciliation and can
  // clear an issue lock in the window between reconciliation terminalizing the
  // crashed run and handing that lock to the retry — exactly the interleaving
  // the in-tick `await` was added to remove.
  let crashReconcileSweepInFlight = false;
  // BLO-34207: the same latch, for the reap → retry-promotion → queued-resume →
  // stranded-reconcile → … chain below. That chain is sequential over every
  // stranded candidate in the estate (147 distinct issues per pass, measured
  // 2026-09-16) and each candidate takes the company-wide issue-graph advisory
  // lock. One slow candidate makes the pass outlive the 30 s interval, the next
  // tick starts a second pass, and the passes then contend with EACH OTHER on
  // that lock: 8 waiters against `POSTGRES_POOL_MAX=10` starved the pool, so
  // the holder could not get the second connection it needed to finish and only
  // a waiter's 15 s `lock_timeout` broke the cycle. Every pass in the chain is
  // idempotent, so a tick that finds one still running skips it.
  //
  // The latch inherits `crashReconcileSweepInFlight`'s failure mode: a pass that
  // HANGS rather than rejects never clears it, and periodic recovery then stops
  // estate-wide until restart with no output at all — the symptom is an absence.
  // `heartbeatRecoveryChainStartedAt` makes that absence visible. It is not a
  // timeout: clearing the latch without cancelling the work would re-admit the
  // overlap the latch exists to remove, so this reports and does not act.
  let heartbeatRecoveryChainInFlight = false;
  // BLO-35878: the periodic orphan reap, single-flighted across ticks. The reap
  // is fleet-wide and costs per-run k8s reads; once one outlives the 30 s tick,
  // the next tick's reap overlaps it, they contend on the one in-pod k8s client
  // and DB pool, each gets slower, and overlap compounds. Measured 2026-10-14:
  // ~6 sweeps in flight at once, mean sweep 2 s -> 50-77 s within 45 min of a
  // restart, pinning start-lock callers at their 120 s reap wait bound. Only the
  // reap step is latched: the rest of the dispatch chain still runs every tick.
  let periodicOrphanReapInFlight = false;
  let heartbeatRecoveryChainStartedAt = 0;
  // PEN-3314: latches the stall COUNTER to once per stalled pass. A counter
  // that ticked with the log would conflate "how many passes stalled" with "how
  // long one of them has been stalled", and the first is the alertable
  // quantity. Reset when a new pass starts, not when one ends, so a pass that
  // never settles cannot re-arm it.
  let heartbeatRecoveryChainStallCounted = false;
  // PEN-3314, from Ally's review of 0cbb0915: the stall report re-logs while the
  // halt is unresolved — an unresolved halt should keep saying so — but at
  // `error` and one line per watchdog sample that is unbounded, and the watchdog
  // now samples faster than the scheduler interval (see
  // HEARTBEAT_RECOVERY_CHAIN_WATCHDOG_INTERVAL_MS), which would have tripled it.
  // Re-log on its own coarse clock instead: the first crossing logs
  // immediately, then at most one line per HEARTBEAT_RECOVERY_CHAIN_RELOG_MS.
  // `0` means "not currently logged as stalled"; reset with the counter latch on
  // pass start so a later stall reports immediately rather than inheriting the
  // previous pass's clock.
  let heartbeatRecoveryChainStallLoggedAt = 0;
  // BLO-22984: the same latch, for the execution-workspace collector. It is
  // its own tracked pass (below), and `setInterval` fires the next callback on
  // schedule whether or not the previous one settled, so without this a slow
  // pass (50 candidates, up to three `runGit` calls at 30 s each) overlaps the
  // next tick's and the trailing pass's `deferCandidate` can land on a row the
  // leading pass already archived. Every collector pass is idempotent, so a
  // tick that finds one running skips it. The startup pass sets it too.
  //
  // It inherits the hang-not-reject failure mode described on
  // `heartbeatRecoveryChainInFlight` above, and the collector is where a hang
  // is reachable: its `fs.stat` on a candidate path has no timeout, and one
  // wedged mount stops collection for the life of the process with no output.
  // `executionWorkspaceCollectorStartedAt` makes that absence visible. Like
  // the chain's stamp it reports and does not act.
  let executionWorkspaceCollectorInFlight = false;
  let executionWorkspaceCollectorStartedAt = 0;
  // BLO-65713: the productivity sweep has its own slot. Inside the recovery chain
  // it ran once per whole chain (6 min and up), too slowly to cover its queue
  // within the 1 h churn window.
  const PRODUCTIVITY_SWEEP_MIN_INTERVAL_MS = 5 * 60_000;
  let productivitySweepInFlight = false;
  let productivitySweepStartedAt = 0;
  let stalePlanClaimSweepInFlight = false;
  let stalePlanClaimSweepStartedAt = 0;
  // PEN-5346: the same latch, for the cancelled-monitor handoff pass. Unlike
  // its sibling `reconcileUndeliverableIssueMonitors` — which only CASes
  // columns and is safe to overlap — this pass CREATES ROWS and ENQUEUES
  // WAKES, and `setInterval` starts tick N+1 whether or not tick N settled.
  //
  // It is not the duplicate-carrier guard: `issues_active_stranded_issue_recovery_uq`
  // (packages/db/src/schema/issues.ts) is a partial unique index on
  // (companyId, originKind, originId) for exactly this origin kind, so two
  // overlapping passes cannot both commit a carrier for one source — the
  // loser takes a 23505. The latch is here because the loser takes that 23505
  // as a `failed`, having already done the selection and the emit work twice,
  // and a backfill tick running 25 candidates serially is the one that can
  // outlive the 30 s interval. Overlap is wasted work and a misleading
  // counter, not corruption. Every pass is idempotent and re-drivable from
  // persisted state, so a tick that finds one running skips it with no loss.
  // The startup pass holds it too, so the first periodic tick cannot double it.
  //
  // PEN-5457: both claims above are pinned by tests rather than asserted here.
  // `server/src/__tests__/heartbeat-cancelled-monitor-recovery.test.ts`, under
  // "two passes over one obligation", drives the carrier-reuse branch and the
  // unique index's 23505-recorded-as-`failed` branch deterministically. The
  // suite's only concurrency case used to assert a disjunction that those two
  // branches AND a swallowed throw all satisfied, so it could not tell which
  // mechanism it was exercising — which is the whole of what this comment says.
  let cancelledMonitorRecoveryInFlight = false;
  // PEN-6556: the park half of the same cancel. Latched separately rather than sharing
  // the monitor half's flag: the two passes select on different columns and neither
  // blocks the other, so one slow pass must not skip the sibling that had nothing to do
  // with it.
  let destroyedParkRecoveryInFlight = false;
  // 10 scheduler intervals. Above the normal case (a sweep routinely outlives
  // one interval — that is what the latch is for) and far below the hours a
  // wedged chain would otherwise sit silent. Deliberately scaled to the
  // SCHEDULER interval, not the watchdog's sampling period below: it describes
  // how long a pass may legitimately run, which is a property of the work, not
  // of how often we look at it. Naming it `…_STALL_MS` rather than
  // `…_STALL_WARN_MS` keeps it honest now that its two readers log at different
  // levels — `error` for the recovery chain, `warn` for the execution-workspace
  // collector.
  const HEARTBEAT_RECOVERY_CHAIN_STALL_MS = 10 * config.heartbeatSchedulerIntervalMs;
  // PEN-3314: how often a still-stalled pass re-logs. One line per stall
  // threshold keeps the "keeps saying so" property bounded at ~288 lines/day per
  // wedged worker instead of one per watchdog sample.
  const HEARTBEAT_RECOVERY_CHAIN_RELOG_MS = HEARTBEAT_RECOVERY_CHAIN_STALL_MS;
  // PEN-3314, from Ally's review of 0cbb0915: sample at a FRACTION of the
  // scheduler interval, not at the interval itself. The documented alert is
  // `inflight > heartbeatSchedulerIntervalMs`, so sampling at that same period
  // lets the gauge lag the actual overlap crossing by up to a full interval —
  // the one quantity the alert thresholds on. This callback reads two in-memory
  // variables, awaits nothing and touches no database, so a faster period costs
  // nothing. Floored so a pathologically small configured interval cannot spin
  // the timer.
  const HEARTBEAT_RECOVERY_CHAIN_WATCHDOG_INTERVAL_MS = Math.max(
    1_000,
    Math.floor(config.heartbeatSchedulerIntervalMs / 3),
  );
  const heartbeatSchedulerInFlight = new Set<Promise<void>>();
  const trackHeartbeatSchedulerWork = (work: Promise<unknown>) => {
    let tracked: Promise<void>;
    tracked = Promise.resolve(work)
      .then(() => undefined, () => undefined)
      .finally(() => {
        heartbeatSchedulerInFlight.delete(tracked);
      });
    heartbeatSchedulerInFlight.add(tracked);
  };
  const waitForHeartbeatSchedulerIdle = async () => {
    while (heartbeatSchedulerInFlight.size > 0) {
      await Promise.allSettled([...heartbeatSchedulerInFlight]);
    }
  };

  // Sentinel-triggered CPU profile (BLO-45336): attributes event-loop stalls
  // that no log line names. Not behind heapSnapshotEnabled — a profile holds
  // call frames, not heap values. See services/cpu-profile.ts. Registered
  // before the heartbeat scheduler so the scheduler stays the last timer
  // startServer registers (server-startup-feedback-export.test.ts relies on
  // it); `unref?.()` because those tests stub setInterval to return a number.
  if (config.paperclipNodeRole !== "api") {
    setInterval(() => {
      maybeTakeCpuProfile({ dir: config.heapSnapshotDir, durationMs: 60_000, keep: 3 })
        .then((res) => {
          if (res) logger.warn({ file: res.file, ...res.summary }, "CPU profile written");
        })
        .catch((err) =>
          logger.error(
            // Fields, not path.join: a handler that throws would turn one
            // failed capture into an unhandled rejection.
            { err, dir: config.heapSnapshotDir, sentinel: CPU_PROFILE_SENTINEL_BASENAME },
            "CPU profile capture failed",
          ),
        );
    }, 60_000).unref?.();
    // The CPU flight recorder is deliberately not started (BLO-58781): its rotation
    // stalled the loop for seconds every 15 min and it could not see off-CPU stalls.
    // maybeDumpStallFlightRecording below then resolves null; the off-CPU summary still logs.
    // The profile cannot see a stall spent blocked in the kernel; this names it (BLO-58777).
    startOffCpuSampler();
    setEventLoopStallListener((stallMs) => {
      const to = Date.now();
      // The listener fires up to one sample interval after the stall ends, so widen the window.
      const offCpu =
        stallMs >= STALL_PROFILE_MIN_STALL_MS
          ? readOffCpuSamples(to - stallMs - 2_000, to).then((s) => (s ? summarizeOffCpuSamples(s) : null))
          : Promise.resolve(null);
      Promise.all([maybeDumpStallFlightRecording(stallMs, { dir: config.heapSnapshotDir, keep: 3 }), offCpu])
        .then(([res, off]) => {
          if (res) logger.warn({ file: res.file, triggerStallMs: stallMs, ...res.summary, offCpu: off }, "CPU profile written");
          // Profile is on cooldown, but the off-CPU summary is cheap and per-stall.
          else if (off?.samples) logger.warn({ triggerStallMs: stallMs, offCpu: off }, "event-loop stall off-CPU samples");
        })
        .catch((err) =>
          logger.error({ err, dir: config.heapSnapshotDir }, "stall-triggered CPU profile capture failed"),
        );
    });
  }

  if (config.heartbeatSchedulerEnabled) {
    const heartbeat = heartbeatService(db as any, {
      pluginWorkerManager,
      paperclipNodeRole: config.paperclipNodeRole,
      coldBootReattachGraceMs: EXTERNAL_LIFECYCLE_COLD_BOOT_REATTACH_GRACE_MS,
      productivityReviewMonitorSchedulerIntervalMs: config.heartbeatSchedulerIntervalMs,
    });
    workerHeartbeat = heartbeat;
    // BLO-54719: every worker, not just the lease leader -- the peer's reaper
    // reads these stamps to tell a live pre-launch owner from an orphan.
    setInterval(() => {
      heartbeat.renewPrelaunchReservationOwnership().catch((err) =>
        logger.warn({ err }, "failed to renew pre-launch reservation ownership"),
      );
    }, PRELAUNCH_OWNER_RENEW_MS).unref?.();
    // BLO-19722 AC 2/3: hand the entrypoint crash guard a way to terminalize
    // this worker's in-flight runs before the process dies. Registered here
    // rather than passed at install time because the guard is installed before
    // this service exists (see `markInFlightRunsForWorkerCrash`).
    registerCrashTimeRunMarker((reason) => heartbeat.markRunsInterruptedByWorkerCrash({ reason }));
    drainHeartbeatRunsForShutdown = heartbeat.drainRunningRunsForShutdown;
    prepareHotRestartShutdown = heartbeat.prepareHotRestartShutdown;
    const environmentCustomImages = environmentCustomImageService(db as any, { pluginWorkerManager });
    const executionWorkspaceCleanup = executionWorkspaceCleanupService(db as any);
    const routines = routineService(db as any, { pluginWorkerManager });
    const tools = toolAccessService(db as any, {
      deploymentMode: config.deploymentMode,
      deploymentExposure: config.deploymentExposure,
      trustedLocalStdioRuntimeHost: process.env.PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST
        ?? process.env.PAPERCLIP_TOOL_RUNTIME_TRUSTED_HOST
        ?? null,
    });
    const worktreeRunExecutionActivation = await resolveWorktreeRunExecutionActivationState({
      getExperimental: () => instanceSettingsService(db).getExperimental(),
    });
    logger.info(
      {
        state: worktreeRunExecutionActivation.armed ? "armed" : "disarmed",
        cutoff: worktreeRunExecutionActivation.cutoff,
      },
      "worktree run-execution cutoff state",
    );
    const heartbeatSchedulingSuppression = await heartbeat.resolveSchedulingSuppression();

    // Reap orphaned runs before timer ticks start so wakeups cannot coalesce
    // into a dead "running" row during startup recovery.
    if (heartbeatSchedulingSuppression.suppressed) {
      logger.warn(
        { reason: heartbeatSchedulingSuppression.reason },
        "heartbeat scheduling suppressed for this runtime instance",
      );
    } else {
      // BLO-45212: hot-restart adoption is process-local. It adopts the local
      // child processes this process's predecessor left alive, judged by pids
      // that only mean anything in this pod's namespace. So it runs at boot in
      // every unsuppressed process, NOT on lease acquisition: a restarted
      // follower must still adopt its own children, and a peer that wins the
      // lease cannot adopt another pod's. Never rejects.
      const hotRestartAdoption = (async () => {
        try {
          const hotRestart = await heartbeat.reconcileHotRestartAdoption();
          if (hotRestart.mode === "reported") {
            logger.info(
              hotRestart,
              "startup hot-restart adoption reconciliation complete",
            );
          }
        } catch (err) {
          logger.error(
            { err },
            "startup hot-restart adoption reconciliation failed - orphan reaper will serve as degraded backstop",
          );
        }
      })();
      trackHeartbeatSchedulerWork(hotRestartAdoption);
      runLeaderRecovery = () => {
        // Single-flight: a lease re-acquired while a previous recovery is still
        // running must not start a second one beside it.
        if (heartbeatStartupRecoveryPending || heartbeatSchedulerStopped) return;
        heartbeatStartupRecoveryPending = true;
        const startupHeartbeatRecovery = (async () => {
          // BLO-19722: finish any worker-crash recovery a previous crash could
          // not. These rows are already terminal (`interrupted` /
          // `worker_crashed`), so the orphan reaper below can never find them —
          // it only scans `running`. Without this pass nothing would ever
          // release the issue execution locks they still hold.
          //
          // First, deliberately: a crash-marked run may still own an issue's
          // execution lock, and both the reattach and reap passes below make
          // ownership decisions that should see the post-recovery state. This
          // orders passes WITHIN the chain only — it is not a guarantee that no
          // reap precedes it: the timer enqueue runs ahead of this chain on a
          // takeover (BLO-49303), so a dispatch-time start-lock reap can come
          // first. Job liveness and the reservation shields cover that. It is
          // bounded by batch size, and each run is claimed with a durable,
          // expiring lease, so a slow or partly-failing backlog cannot stall
          // startup — whatever is left is picked up next start.
          try {
            const crashRecovery = await heartbeat.reconcileWorkerCrashedRuns();
            if (crashRecovery.reconciledRunIds.length > 0 || crashRecovery.unresolvedRunIds.length > 0) {
              logger.warn(
                crashRecovery,
                "startup worker-crash recovery reconciliation complete",
              );
            }
          } catch (err) {
            logger.error(
              { err },
              "startup worker-crash recovery reconciliation failed - crash-marked runs stay unrecovered until the next start",
            );
          }

          try {
            const reattachedExternalRuns = await heartbeat.resumeRunningExternalRuntimeRuns();
            if (reattachedExternalRuns > 0) {
              logger.info({ reattachedExternalRuns }, "reattached running external-runtime Jobs after restart");
            }
          } catch (err) {
            logger.error(
              { err },
              "startup external-runtime Job reattachment failed - orphan reaper will serve as degraded backstop",
            );
          }

          // Started at boot, not here; see `hotRestartAdoption` above. Awaited
          // so the reap below still sees the runs this process adopted. Keep
          // this await isolated as well: the adoption promise is currently
          // self-guarded, but a future change must not let it skip the reap.
          try {
            await hotRestartAdoption;
          } catch (err) {
            logger.error({ err }, "startup hot-restart adoption wait failed");
          }

          // BLO-49596 (Ally on #3048): this chain also runs on lease takeover, so a
          // SIGTERM can land mid-chain. Stop between passes once shutdown starts, so
          // the 20 s idle-wait backstop only ever covers the one in-flight step.
          if (heartbeatSchedulerStopped) return;
          for (let attempt = 1; attempt <= 2; attempt++) {
            try {
              const result = await heartbeat.reapOrphanedRuns();
              logger.info(
                { reaped: result.reaped, runIds: result.runIds },
                "startup reap of orphaned heartbeat runs complete",
              );
              break;
            } catch (err) {
              if (attempt < 2) {
                logger.warn({ err, attempt }, "startup reap failed, retrying");
              } else {
                logger.error(
                  { err },
                  "startup reap of orphaned heartbeat runs failed after retry - periodic reaper will serve as degraded backstop",
                );
              }
            }
          }

          // Lock cleanup must not be starved by failures in the broader recovery
          // sequence: stale checkout ownership can prevent every later run.
          if (heartbeatSchedulerStopped) return;
          try {
            const swept = await heartbeat.sweepStaleIssueLocks();
            if (swept.cleared > 0) {
              logger.warn({ ...swept }, "startup stale-lock sweeper cleared issue locks");
            }
          } catch (err) {
            logger.error({ err }, "startup stale-lock sweeper failed");
          }

          // BLO-21621: terminalize queued runs whose issue lock has already
          // moved on or gone empty, so a detached run cannot sit invisible to
          // every other recovery sweep indefinitely.
          if (heartbeatSchedulerStopped) return;
          try {
            const detached = await heartbeat.reconcileDetachedQueuedRuns();
            if (detached.terminalized > 0) {
              logger.warn({ ...detached }, "startup detached-queued-run sweeper terminalized stale runs");
            }
          } catch (err) {
            logger.error({ err }, "startup detached-queued-run sweeper failed");
          }

          // PEN-3582: the dispatch pair is isolated from the recovery passes that
          // follow it, exactly like `sweepStaleIssueLocks` and
          // `reconcileDetachedQueuedRuns` above. `resumeQueuedRuns` completes its
          // pass and then rethrows by design (BLO-12990 contract; see the
          // rationale beside it in heartbeat.ts), and this startup sequence is
          // serial under the single terminal `.catch()` at the end of this IIFE —
          // so an unwrapped rejection here skipped `reconcileStrandedAssignedIssues`
          // and every pass after it. Suppressing stranded-issue repair is worst
          // precisely at startup, when a just-restarted control plane is most
          // likely to be holding strandings.
          //
          // Grouped rather than wrapped individually on purpose: a
          // `promoteDueScheduledRetries` rejection already skips `resumeQueuedRuns`
          // in the periodic chain, so this leaves both chains' dispatch semantics
          // identical and only changes what happens AFTER the pair.
          let promotion: Awaited<ReturnType<typeof heartbeat.promoteDueScheduledRetries>> | null = null;
          if (heartbeatSchedulerStopped) return;
          try {
            promotion = await heartbeat.promoteDueScheduledRetries();
            await heartbeat.resumeQueuedRuns();
          } catch (err) {
            logger.error({ err }, "startup heartbeat dispatch resumption failed");
          }
          // PEN-3810 (carried from Ally's non-blocking review 2 on PR #2234).
          // Every pass below this point was a bare `await` under the single
          // terminal `.catch()` at the end of this IIFE, so the first one to
          // reject skipped all of the others. PR #2234 moved that trigger off the
          // pass that rejects BY DESIGN (`resumeQueuedRuns`); it did not remove
          // the coupling behind it.
          //
          // Shape chosen, not pattern-matched from #2234:
          //
          //   - A single guard around the whole run would NOT fix this. The harm
          //     is "one rejection skips every later pass", and inside one guard
          //     that cascade is unchanged — it would only spare the collector at
          //     the end. Per-pass isolation is the only shape that removes it.
          //   - #2234 grouped its pair for a reason that does not generalise:
          //     a `promoteDueScheduledRetries` rejection already skips
          //     `resumeQueuedRuns` in the periodic chain, so grouping kept both
          //     chains' dispatch semantics identical. These passes have no such
          //     pairing — they are independent, and no result below is read by
          //     any pass but its own logging block.
          //   - It matches the six passes AHEAD of the dispatch pair, which each
          //     already carry their own `try`/`catch` and their own named error
          //     log. One idiom in one block.
          //
          // Each handler names its own pass, so a failure stays attributable
          // rather than collapsing into the terminal "startup heartbeat recovery
          // failed" line, which cannot say which pass died.
          //
          // The periodic chain (see the `trackHeartbeatSchedulerWork` chain
          // further down this file) isolates its passes too (BLO-65713,
          // BLO-66008). It matters more here: this sequence runs exactly once,
          // so a pass skipped here does not get another startup run.
          if (heartbeatSchedulerStopped) return;
          try {
            const reconciled = await heartbeat.reconcileStrandedAssignedIssues({
              shouldStop: () => heartbeatSchedulerStopped,
            });
            if (
              (promotion?.promoted ?? 0) > 0 ||
              reconciled.assignmentDispatched > 0 ||
              reconciled.dispatchRequeued > 0 ||
              reconciled.continuationRequeued > 0 ||
              reconciled.successfulRunHandoffEscalated > 0 ||
              reconciled.reviewWaitingParked > 0 ||
              reconciled.waitingOnReviewResolved > 0 ||
              reconciled.escalated > 0
            ) {
              logger.warn(
                {
                  // `null`, not 0, when the pair above rejected: a fabricated zero
                  // would read as "measured, nothing promoted".
                  promotedScheduledRetries: promotion?.promoted ?? null,
                  promotedScheduledRetryRunIds: promotion?.runIds ?? null,
                  ...reconciled,
                },
                "startup heartbeat recovery changed assigned issue state",
              );
            }
          } catch (err) {
            logger.error({ err }, "startup stranded-assigned-issue reconciliation failed");
          }

          if (heartbeatSchedulerStopped) return;
          try {
            const issueGraphReconciled = await heartbeat.reconcileIssueGraphLiveness();
            if (
              issueGraphReconciled.escalationsCreated > 0 ||
              issueGraphReconciled.dependencyWakesHealed > 0 ||
              issueGraphReconciled.staleEscalationsAutoResolved > 0
            ) {
              logger.warn(
                { ...issueGraphReconciled },
                "startup issue-graph liveness reconciliation changed issue graph state",
              );
            }
          } catch (err) {
            logger.error({ err }, "startup issue-graph liveness reconciliation failed");
          }

          if (heartbeatSchedulerStopped) return;
          try {
            const taskWatchdogsReconciled = await heartbeat.reconcileTaskWatchdogs();
            if (taskWatchdogsReconciled.triggered > 0) {
              logger.warn(
                { ...taskWatchdogsReconciled },
                "startup task-watchdog reconciliation triggered watchdog work",
              );
            }
          } catch (err) {
            logger.error({ err }, "startup task-watchdog reconciliation failed");
          }

          if (heartbeatSchedulerStopped) return;
          try {
            const scanned = await heartbeat.scanSilentActiveRuns();
            if (scanned.created > 0 || scanned.escalated > 0) {
              logger.warn({ ...scanned }, "startup active-run output watchdog created review work");
            }
          } catch (err) {
            logger.error({ err }, "startup active-run output watchdog failed");
          }

          if (heartbeatSchedulerStopped) return;
          // A periodic sweep still running after a lease re-acquire would evaluate the same rows.
          const startupSweepOwnsLatch = !productivitySweepInFlight;
          if (startupSweepOwnsLatch) {
            productivitySweepInFlight = true;
            productivitySweepStartedAt = Date.now();
          }
          try {
            if (startupSweepOwnsLatch) {
            // Short budget: the chain behind this pass waits on it; the periodic sweep takes the rest.
            const reviewed = await heartbeat.reconcileProductivityReviews({
              loopBudgetMs: Math.min(60_000, Number(process.env.PRODUCTIVITY_REVIEW_LOOP_BUDGET_MS) || 60_000),
              shouldStop: () => heartbeatSchedulerStopped,
            });
            // BLO-30303 AC4: log the funnel counters unconditionally. Gating this
            // on `created|updated|failed > 0` discarded the one record that
            // explains a zero — which is how a fleet-wide hard zero looked
            // identical to a healthy fleet for 23 days. `scanned` plus the
            // suppression breakdown is what tells those two apart.
            logger.info({ ...reviewed }, "startup productivity reconciliation funnel");
            if (reviewed.created > 0 || reviewed.updated > 0 || reviewed.failed > 0) {
              logger.warn({ ...reviewed }, "startup productivity reconciliation created or updated review work");
            }
            }
          } catch (err) {
            logger.error({ err }, "startup productivity reconciliation failed");
          } finally {
            if (startupSweepOwnsLatch) productivitySweepInFlight = false;
          }

          if (heartbeatSchedulerStopped) return;
          try {
            const blockerDependentsSwept = await heartbeat.reconcileResolvedBlockerDependents();
            if (blockerDependentsSwept.woken > 0 || blockerDependentsSwept.failed > 0) {
              logger.warn({ ...blockerDependentsSwept }, "startup resolved-blocker-dependents sweep enqueued wakes");
            }
          } catch (err) {
            logger.error({ err }, "startup resolved-blocker-dependents sweep failed");
          }

          if (heartbeatSchedulerStopped) return;
          try {
            // PEN-4385: drain any dependency-blocked `queued` rows this process
            // inherited before waiting a full tick. These age without bound, so
            // a restart is the cheapest moment to clear the standing backlog.
            const reapedQueued = await heartbeat.reapUnclaimableQueuedRuns();
            if (reapedQueued.reaped > 0 || reapedQueued.failed > 0) {
              logger.warn(
                { ...reapedQueued },
                "startup unclaimable-queued-run reap cancelled dependency-blocked queued runs (PEN-4385)",
              );
            }
          } catch (err) {
            logger.error({ err }, "startup unclaimable-queued-run reap failed");
          }

          if (heartbeatSchedulerStopped) return;
          try {
            const deadMonitors = await heartbeat.reconcileUndeliverableIssueMonitors();
            if (deadMonitors.cleared > 0 || deadMonitors.failed > 0) {
              logger.warn(
                { ...deadMonitors },
                "startup undeliverable-monitor reconciliation cleared monitors armed on ineligible issues (BLO-33539)",
              );
            }
          } catch (err) {
            logger.error({ err }, "startup undeliverable-monitor reconciliation failed");
          }

          // PEN-5346: hand back the obligation a `cancelled` clear destroyed.
          // Ordered AFTER the clear above so a row demoted by a cancel is
          // already carrying the residue this pass selects on, and the whole
          // post-condition lands in one startup pass rather than two.
          if (heartbeatSchedulerStopped) return;
          if (!cancelledMonitorRecoveryInFlight) {
            cancelledMonitorRecoveryInFlight = true;
            try {
              const handedBack = await heartbeat.reconcileCancelledIssueMonitorRecoveries();
              // `autoDischarged` is in the gate (PEN-5346): draining the
              // historical backfill is the one outcome a pass can produce
              // entirely on its own, so leaving it out would make the drain
              // the only thing this line cannot report.
              if (
                handedBack.recovered > 0 || handedBack.cleared > 0 || handedBack.unowned > 0
                || handedBack.autoDischarged > 0 || handedBack.failed > 0
              ) {
                logger.warn(
                  { ...handedBack },
                  "startup cancelled-monitor recovery handed back wakes destroyed by a cancel (PEN-5346)",
                );
              }
            } catch (err) {
              logger.error({ err }, "startup cancelled-monitor recovery reconciliation failed");
            } finally {
              cancelledMonitorRecoveryInFlight = false;
            }
          }

          // PEN-6556: hand back the obligation a `cancelled` row's PARK cannot deliver.
          // Ordered after the monitor half so a source whose cancel destroyed both edges
          // reuses the carrier that pass just built, rather than racing it for one.
          if (heartbeatSchedulerStopped) return;
          if (!destroyedParkRecoveryInFlight) {
            destroyedParkRecoveryInFlight = true;
            try {
              const parksHandedBack = await heartbeat.reconcileDestroyedIssueParkRecoveries();
              if (
                parksHandedBack.recovered > 0 || parksHandedBack.unowned > 0
                || parksHandedBack.failed > 0
              ) {
                logger.warn(
                  { ...parksHandedBack },
                  "startup destroyed-park recovery handed back parks a cancel made undeliverable (PEN-6556)",
                );
              }
            } catch (err) {
              logger.error({ err }, "startup destroyed-park recovery reconciliation failed");
            } finally {
              destroyedParkRecoveryInFlight = false;
            }
          }

          if (heartbeatSchedulerStopped) return;
          try {
            const failedWakeDispatches = await heartbeat.reconcileFailedWakeDispatches();
            if (failedWakeDispatches.recovered > 0 || failedWakeDispatches.exhausted > 0) {
              logger.warn(
                { ...failedWakeDispatches },
                "startup failed-wake-dispatch reconciliation retried durable wake failures (BLO-14395)",
              );
            }
          } catch (err) {
            logger.error({ err }, "startup failed-wake-dispatch reconciliation failed");
          }

          // BLO-22984: the only consumer of `execution_workspaces.cleanup_eligible_at`.
          // Logged unconditionally — a collector that never runs is indistinguishable
          // from one that runs and finds nothing, and the previous code was believed
          // to collect for weeks while reclaiming zero bytes.
          // Not awaited: this must not hold `heartbeatStartupRecoveryPending` and
          // starve every periodic pass on a slow git/fs (prior:19b276c important 2
          // principle). It gates nothing below it; it is tracked for the shutdown
          // drain and holds the collector latch so the first tick does not double it.
          // Tested, not assumed (BLO-45212): this chain also runs on a lease
          // takeover, and a process that held the lease earlier may still have a
          // periodic collector pass in flight.
          if (heartbeatSchedulerStopped) return;
          if (!executionWorkspaceCollectorInFlight) {
            executionWorkspaceCollectorInFlight = true;
            executionWorkspaceCollectorStartedAt = Date.now();
            trackHeartbeatSchedulerWork(executionWorkspaceCleanup
              .reconcileExecutionWorkspaceCleanup()
              .then((workspacesCollected) => {
                logger.info({ ...workspacesCollected }, "startup execution-workspace collector");
              })
              .catch((err) => {
                logger.error({ err }, "startup execution-workspace collector failed");
              })
              .finally(() => {
                executionWorkspaceCollectorInFlight = false;
                executionWorkspaceCollectorStartedAt = 0;
              }));
          }
        })();
        trackHeartbeatSchedulerWork(startupHeartbeatRecovery.catch((err) => {
          logger.error({ err }, "startup heartbeat recovery failed");
        }).finally(() => {
          heartbeatStartupRecoveryPending = false;
        }));
      };
    }

    const setupCleanup = await environmentCustomImages.cleanupExpiredSetupSessions();
    if (setupCleanup.timedOut > 0 || setupCleanup.failed > 0) {
      logger.warn({ ...setupCleanup }, "startup environment customImage setup cleanup changed sessions");
    }

    const toolHealthSweep = await tools.sweepConnectionHealth();
    if (toolHealthSweep.failed > 0) {
      logger.warn({ ...toolHealthSweep }, "startup tool connection health sweep found failing connections");
    }

    // PEN-3314. Deliberately its OWN timer, not part of the heartbeat tick
    // below. The tick reaches the recovery-chain latch only after two
    // `resolveSchedulingSuppression()` round-trips and a suppression branch, so
    // it is downstream of the very resource whose exhaustion this detector
    // exists to report: when the pool saturates — `active` pinned at
    // POSTGRES_POOL_MAX with a long `waiting` queue, the BLO-34207 state — every
    // tick parks on those awaits and none arrives here. Reporting from there
    // would therefore go SILENT exactly when the chain is wedged, and worse than
    // silent: the in-flight gauge would hold the `0` written by the last settle,
    // so the worker would export a confident "no pass outstanding" throughout
    // the incident. That is the same fabricated-health failure the tick body's
    // own comment above says this code exists to remove.
    //
    // This callback reads two in-memory variables and writes two metrics. It
    // touches no database, takes no lock, and awaits nothing, so nothing the
    // chain can do to the pool can starve it.
    heartbeatRecoveryChainWatchdogInterval = setInterval(() => {
      try {
        if (heartbeatSchedulerStopped) return;
        if (!heartbeatRecoveryChainInFlight) {
          // No pass outstanding. Written every tick rather than only on settle
          // so the series stays live even if a settle path is ever missed.
          recordHeartbeatRecoveryChainInflight(0);
          return;
        }
        const inFlightMs = Math.max(0, Date.now() - heartbeatRecoveryChainStartedAt);
        recordHeartbeatRecoveryChainInflight(inFlightMs);
        if (inFlightMs > HEARTBEAT_RECOVERY_CHAIN_STALL_MS) {
          if (!heartbeatRecoveryChainStallCounted) {
            // Latch before the record, matching the log's own ordering: a
            // throwing recorder must not re-arm a once-per-pass signal.
            heartbeatRecoveryChainStallCounted = true;
            recordHeartbeatRecoveryChainStalled();
          }
          // A chain in flight across many ticks is not normal. Reported, not
          // acted on — see the latch declaration for why clearing it would
          // re-admit the overlap the latch exists to remove.
          //
          // ⚠ Crossing this threshold does NOT mean the pass has stopped
          // settling, and neither this log nor the counter beside it can tell
          // the two apart: both fire on DURATION, from a watchdog that cannot
          // see the future of the pass it is describing. Measured 2026-11-02
          // (PEN-5259), all 8 crossings of one episode belonged to passes that
          // went on to complete. A reader who needs "slow" vs "halted" must
          // read the in-flight gauge: it returns to 0 on a pass that settles
          // and climbs without bound on one that does not.
          //
          // `error` rather than `warn` because a pass over ten ticks is worth
          // an operator's attention either way, and because it lets a log-based
          // alert reach the same conclusion as a metric-based one.
          //
          // Re-logged on its own coarse clock rather than once per sample.
          // While the pass is outstanding it must keep saying so; but at
          // `error`, and at a watchdog period deliberately shorter than the
          // scheduler interval, one line per sample is an unbounded page storm
          // against a worker that may simply be slow. Nothing is lost by the
          // suppressed lines: `inFlightMs` is monotonic for the life of the
          // pass, so each line that does survive already says how far into the
          // same outstanding pass it is.
          const now = Date.now();
          if (
            heartbeatRecoveryChainStallLoggedAt === 0 ||
            now - heartbeatRecoveryChainStallLoggedAt >= HEARTBEAT_RECOVERY_CHAIN_RELOG_MS
          ) {
            heartbeatRecoveryChainStallLoggedAt = now;
            logger.error(
              {
                inFlightMs,
                stallAfterMs: HEARTBEAT_RECOVERY_CHAIN_STALL_MS,
                relogAfterMs: HEARTBEAT_RECOVERY_CHAIN_RELOG_MS,
              },
              "periodic heartbeat recovery chain still in flight across many ticks; new recovery passes are skipped until it settles",
            );
          }
        }
      } catch (err) {
        // An uncaught throw from a bare timer callback takes the process down,
        // and this watchdog runs precisely when the worker is already degraded.
        // Losing a metric sample is survivable; losing the worker is the outage.
        logger.warn({ err }, "heartbeat recovery chain watchdog tick failed");
      }
    }, HEARTBEAT_RECOVERY_CHAIN_WATCHDOG_INTERVAL_MS);

    // BLO-43292. Leader election for the periodic tick below, so that raising
    // `replicas` above 1 does not double-enqueue every heartbeat.
    //
    // Default ON, deliberately. A flag defaulted off would make the safety of
    // the (separate, later, Platform/SRE-owned) `replicas` bump depend on
    // somebody remembering to flip it in the same change — which is exactly
    // the accident the sequencing requirement exists to prevent. With the
    // lease always armed, the bump is safe whenever it lands.
    //
    // `=false` is the incident kill-switch: it restores pre-BLO-43292
    // behaviour (this process always runs the loop) without a code change, for
    // the case where the lease itself is implicated in an outage. It is NOT a
    // normal operating mode, and setting it with more than one replica running
    // reintroduces the double-enqueue.
    if (process.env.PAPERCLIP_SCHEDULER_LEASE_ENABLED !== "false") {
      // BLO-45212: the recovery chain above is gated on the same lease, and
      // runs on ACQUISITION rather than on boot. Not on boot, because a
      // follower running it would write shared recovery rows beside a live
      // leader — and `resumeRunningExternalRuntimeRuns` would start driving
      // every live external run the leader is driving, since its "already
      // mine" test is this process's in-memory set. On acquisition, because
      // the periodic tick's reattach + 5-minute reap do not cover what a
      // takeover needs at once: crash reconciliation and the threshold-0 reap
      // of the dead holder's rows. (Hot-restart adoption is the exception and
      // runs at boot — see `hotRestartAdoption`.) This also re-runs when the
      // same process re-wins the lease after its own renewals lapsed; the
      // reap's in-process guards keep that safe beside its own live runs.
      schedulerLease = schedulerLeaseHolder(db as any, {
        name: HEARTBEAT_TIMER_LEASE,
        ttlMs: SCHEDULER_LEASE_TTL_MS,
        renewIntervalMs: SCHEDULER_LEASE_RENEW_INTERVAL_MS,
        // BLO-47803: bring the warm-standby plugin set up to date first, so
        // recovery drives external runs through current plugin code/config.
        onAcquire: () => {
          // BLO-49303: close the recovery gate BEFORE the kick, so the kicked
          // tick cannot pass it while resync is still in flight; then kick —
          // the timer enqueue sits ahead of that gate, so it need not wait.
          const resync = (app as { locals?: { resyncPluginsOnTakeover?: () => Promise<void> } })
            .locals?.resyncPluginsOnTakeover;
          if (resync) takeoverRecoveryPending = true;
          kickHeartbeatScheduler?.();
          if (!resync) return runLeaderRecovery?.();
          void resync()
            .catch((err) => logger.error({ err }, "plugin resync on lease takeover failed"))
            .finally(() => {
              takeoverRecoveryPending = false;
              runLeaderRecovery?.();
            });
        },
      });
      // Awaited so the first tick already has a verdict rather than skipping
      // on a not-yet-acquired lease. A failure here is logged by the holder
      // and leaves this process a follower; the renew timer retries.
      const leader = await schedulerLease.start();
      // Fail-open (lease table unreachable, never acquired): `onAcquire` never
      // fired, but this process runs the loop, so it runs recovery too.
      if (leader && !schedulerLease.isLeader()) runLeaderRecovery?.();
      logger.info(
        {
          lease: HEARTBEAT_TIMER_LEASE,
          holder: schedulerLease.identity.holderId,
          leader,
          ttlMs: SCHEDULER_LEASE_TTL_MS,
          renewIntervalMs: SCHEDULER_LEASE_RENEW_INTERVAL_MS,
        },
        leader
          ? "heartbeat timer lease acquired at startup"
          : "heartbeat timer lease held elsewhere - running as follower",
      );
    } else {
      logger.warn(
        { lease: HEARTBEAT_TIMER_LEASE },
        "heartbeat timer leader election DISABLED by PAPERCLIP_SCHEDULER_LEASE_ENABLED=false "
        + "- this process always runs the timer loop; do not run more than one replica",
      );
      runLeaderRecovery?.();
    }

    const heartbeatSchedulerTick = () => {
      // Async so the suppression checks below can honor the override-aware
      // resolver (e.g. worktree run-execution opt-in). The gated work is still
      // wrapped in trackHeartbeatSchedulerWork with its own error handling.
      void (async () => {
        if (heartbeatSchedulerStopped) return;

        // All four gauge publishers are registered above BOTH gates — the
        // startup-recovery gate further below and the scheduling-suppression
        // gate further down (BLO-31335, extended by BLO-21526).
        //
        // The startup-recovery gate matters as much as the suppression one, and
        // for the same reason. The three BLO-31335 gauges are zero-initialized
        // at registration, so a replica that early-returned here would not
        // render "No data" while recovery ran — it would export a confident
        // `0`. That chain (crash reconciliation, orphan reaping, reattach,
        // issue-graph liveness, watchdogs, silent-run scan, productivity,
        // blocker dependents, wake dispatches) is long and serial, so the
        // exposure is "recovery duration + one tick", not "one tick", and it
        // lands hardest on a replica crash-looping through startup. Fabricated
        // health is the defect this issue exists to remove; time-boxing it to
        // boot does not make it a different defect.
        //
        // The candidate-index gauge fails the other way — it is labeled, so it
        // renders nothing until probed — and it still belongs above this gate:
        // an unpublished series makes its `== 0` alert structurally silent, and
        // recovery is exactly when a database that just came back without the
        // index is being reconciled against.
        //
        // Publishing during recovery is safe: all four are read-only queries
        // plus a full-rewrite metric set, so a value observed mid-recovery is
        // self-correcting on the next tick rather than sticky.
        //
        // All four registrations are synchronous and precede this callback's
        // first `await`, so hoisting them above the recovery gate does not open
        // a BLO-20822 shutdown-drain window: `heartbeatSchedulerStopped` is
        // still checked first, and the work is registered with
        // `trackHeartbeatSchedulerWork` before anything can suspend.
        trackHeartbeatSchedulerWork(heartbeat
          .publishAgentLivenessGauges(new Date())
          .catch((err) => {
            // Defensive only. The publisher wraps its whole body in try/catch
            // and logs there, so this handler is currently unreachable; it is
            // kept so a future refactor that lets the body throw still lands in
            // the scheduler's error path rather than as an unhandled rejection.
            logger.error({ err }, "periodic agent-liveness gauge publication failed");
          }));

        // Same decoupling for the two wake-dispatch gauges (BLO-31335). They
        // used to publish from the tail of `reconcileFailedWakeDispatches`,
        // which made them fragile twice over: that pass's periodic call site
        // sits *below* the suppression gate, so a suppressed replica emitted
        // neither gauge, and it is a late link of a long sequential `.then`
        // chain, so any earlier reconciliation rejection skipped both silently.
        // A stale gauge and a healthy-but-unchanged gauge render identically,
        // so neither failure was visible on the dashboard.
        //
        // Registered as two independent units, not one, mirroring the liveness
        // registration above: each publisher gets its own scheduler-tracked
        // unit so neither one's lifecycle is coupled to the other's.
        //
        // One timestamp for both, preserving the shared `now` they had as
        // consecutive statements — both derive age windows from it.
        const wakeDispatchGaugeNow = new Date();
        trackHeartbeatSchedulerWork(heartbeat
          .publishGithubReviewDeadLetterGauge(wakeDispatchGaugeNow)
          .catch((err) => {
            // Defensive only, as above.
            logger.error({ err }, "periodic github-review dead-letter gauge publication failed");
          }));
        trackHeartbeatSchedulerWork(heartbeat
          .publishAgentWakeupTerminalFailedGauge(wakeDispatchGaugeNow)
          .catch((err) => {
            // Defensive only, as above.
            logger.error({ err }, "periodic wake-terminal-failed gauge publication failed");
          }));

        // BLO-21526: the crash-recovery candidate-index gauge, for the same
        // reason and in the same place. Its only publisher used to be the
        // gate read inside the periodic reconciliation below, which sits under
        // the suppression gate AND the `crashReconcileSweepInFlight` latch, so
        // the series went dark on a suppressed replica and was never published
        // at all during startup recovery. `database_restore_in_progress`
        // suppresses the scheduler and is a leading way to end up WITHOUT the
        // index, so that was blindness precisely where the risk concentrates —
        // and a cleared series makes the `== 0` Missing alert structurally
        // silent, leaving only Unobservable, whose remediation then names
        // three things that all look healthy under a restore.
        //
        // The gate below keeps its own read: it must act on the value it
        // publishes, not on a value this unit read at some other moment.
        trackHeartbeatSchedulerWork(heartbeat
          .publishCrashRecoveryCandidateIndexGauge()
          .catch((err) => {
            // Defensive only: the probe wraps its own body in try/catch, clears
            // the gauge and returns false rather than throwing.
            logger.error({ err }, "periodic crash-recovery candidate-index gauge publication failed");
          }));

        // BLO-43292: everything below this line enqueues runs or reconciles
        // shared rows, so exactly one process in the estate may reach it.
        //
        // Placed BELOW the four gauge publishers above on purpose, and for the
        // same reason those sit below the two gates they sit below: all four
        // are read-only, and a follower that published nothing would not
        // render "No data" — the three unlabelled ones are zero-initialized at
        // registration, so it would export a confident `0` for the fleet it
        // can see perfectly well. Fabricated health is the defect those
        // publishers were hoisted to remove; a follower is not a licence to
        // reintroduce it.
        //
        // `isLeader()` is an in-memory deadline comparison with no database
        // access, so it cannot be starved by the pool exhaustion that stops a
        // tick reaching anything further down.
        if (schedulerLease && !schedulerLease.shouldRunLoop()) return;
        const timerSuppression = await heartbeat.resolveSchedulingSuppression();
        // Re-check AFTER the await, not just before it (BLO-20822). This
        // callback is handed to `setInterval` and is not itself registered with
        // `trackHeartbeatSchedulerWork`, so while it is suspended here shutdown
        // can set the flag, clear the interval, and find `heartbeatSchedulerInFlight`
        // already empty — `waitForHeartbeatSchedulerIdle` then returns and the
        // drain barrier is considered passed. When the await resolves we would
        // register fresh work *after* that barrier, mutating runs and issue
        // locks during shutdown. The pre-await check cannot cover this window.
        if (heartbeatSchedulerStopped) return;
        if (!timerSuppression.suppressed) {
          trackHeartbeatSchedulerWork(heartbeat
            .tickTimers(new Date())
            .then((result) => {
              if (result.enqueued > 0) {
                logger.info({ ...result }, "heartbeat timer tick enqueued runs");
              }
            })
            .catch((err) => {
              logger.error({ err }, "heartbeat timer tick failed");
            }));
        }

        // BLO-49303: the timer enqueue runs AHEAD of the recovery gate. That
        // gate is held for the whole one-shot recovery chain, which BLO-45212
        // runs on every lease ACQUISITION, not only at boot — so with the
        // enqueue below it, a survivor that took the lease ran zero timer
        // checks until the chain drained: ~75 s on the 2026-10-26 drill, ~11
        // min on the 2026-10-24 failover, against a 60 s takeover budget.
        // Safe beside recovery: worker-tier work already runs while this gate
        // is held — the lease-supervised reconcilers further down and
        // plugin-driven wakes never consult it — and in steady state
        // `tickTimers` already runs concurrently with the periodic reap. The
        // chain also runs beside this process's own live runs whenever it
        // re-wins the lease (see the lease construction above). NOT a
        // precedent: API-tier wakes, which return at the API-tier fence before
        // any reap. Everything left below still waits for recovery, unchanged —
        // including the plugin resync that precedes it on a takeover.
        // A re-acquire after lapsed renewals can overlap a tick still suspended
        // above; that is the same overlap a slow `tickTimers` already has in
        // steady state, and the passes below carry their own in-flight latches.
        if (heartbeatStartupRecoveryPending || takeoverRecoveryPending) return;
        const sweptRuntimeStatuses = heartbeat.sweepExpiredRuntimeStatuses();
        if (sweptRuntimeStatuses > 0) {
          logger.info(
            { swept: sweptRuntimeStatuses },
            "heartbeat runtime-status sweeper cleared expired entries",
          );
        }

        if (heartbeatSchedulerStopped) return;
        if (Date.now() >= nextRuntimePromptSweepAt) {
          nextRuntimePromptSweepAt = Date.now() + 60_000;
          trackHeartbeatSchedulerWork(sweepExpiredRuntimePrompts(db).catch((err) => {
            logger.error({ err }, "runtime prompt expiry sweep failed");
          }));
        }
        trackHeartbeatSchedulerWork(routines
          .tickScheduledTriggers(new Date())
          .then((result) => {
            if (result.triggered > 0) {
              logger.info({ ...result }, "routine scheduler tick enqueued runs");
            }
          })
          .catch((err) => {
            logger.error({ err }, "routine scheduler tick failed");
          }));

        if (heartbeatSchedulerStopped) return;
        // BLO-19123. Deliberately its own tracked pass rather than a link in the long serial
        // recovery chain below: that chain begins with provider-facing work, and an outage
        // there must not starve the drain that returns mis-owned rows to their real owners.
        // The pass is internally serialized, so a slow tick cannot overlap itself. Opt-in —
        // see the flag's rationale in config.ts.
        //
        // The limit is passed explicitly rather than left to the service-side default: that
        // default (500) bounds the candidates a pass *works*, which was never a rate. It let
        // the first tick after the flag flipped return the whole backlog in one sweep, moving
        // hundreds of rows onto a destination queue in a single irreversible step. Metering
        // here keeps the return observable and reversible, and defers — not drops — the rest.
        //
        // Count and cadence are both required, and neither substitutes for the other. This
        // block runs on the heartbeat tick (30s by default), so a count alone would still
        // drain ~90 rows in under five minutes. The elapsed-time gate is what turns "10 rows"
        // into "10 rows per hour" — slow enough that an operator who sees the destination
        // queue degrade can unset the flag having lost one batch rather than the backlog.
        if (
          config.strandedRecoveryHandBackDrainEnabled &&
          Date.now() - lastStrandedRecoveryHandBackAt >=
            config.strandedRecoveryHandBackIntervalMinutes * 60_000
        ) {
          // Stamped before the await, not after: the pass is async and the next tick fires in
          // 30s, so stamping on completion would let several passes start inside one interval.
          lastStrandedRecoveryHandBackAt = Date.now();
          trackHeartbeatSchedulerWork(heartbeat
            .reconcileStrandedRecoveryHandBacks({ limit: config.strandedRecoveryHandBackMaxPerPass })
            .then((result) => {
              // The all-skipped pass is reported too: its residual is the repair list, and
              // dropping it left operators no way to recover what stayed mis-owned or why.
              // This line carries a bounded sample; the complete per-row inventory is written
              // durably by the pass onto `issue_recovery_actions.hand_back_residual_reason`,
              // so nothing here depends on the return value surviving the promise.
              const summary = summarizeStrandedRecoveryHandBackPass(result);
              if (summary) logger[summary.level](summary.payload, summary.message);
            })
            .catch((err) => {
              logger.error({ err }, "stranded-recovery hand-back pass failed");
            }));
        }

        if (heartbeatSchedulerStopped) return;
        trackHeartbeatSchedulerWork(environmentCustomImages
          .cleanupExpiredSetupSessions()
          .then((result) => {
            if (result.timedOut > 0 || result.failed > 0) {
              logger.warn({ ...result }, "environment customImage setup cleanup changed sessions");
            }
          })
          .catch((err) => {
            logger.error({ err }, "environment customImage setup cleanup failed");
          }));

        if (heartbeatSchedulerStopped) return;
        trackHeartbeatSchedulerWork(tools
          .sweepConnectionHealth()
          .then((swept) => {
            if (swept.failed > 0) {
              logger.warn({ ...swept }, "periodic tool connection health sweep found failing connections");
            }
          })
          .catch((err) => {
            logger.error({ err }, "periodic tool connection health sweep failed");
          }));

        if (heartbeatSchedulerStopped) return;
        const reconcileSuppression = await heartbeat.resolveSchedulingSuppression();
        // Same post-await re-check as the timer tick above (BLO-20822), and it
        // matters more here: what follows takes the single-flight latch and
        // starts crash reconciliation, which terminalizes runs and hands over
        // issue locks. Starting that after `waitForHeartbeatSchedulerIdle` has
        // already reported idle is precisely the mutation-during-shutdown the
        // drain exists to prevent.
        if (heartbeatSchedulerStopped) return;
        if (!reconcileSuppression.suppressed) {
          // BLO-20822: a startup-only pass misses a lease left by a recoverer
          // that died mid-cleanup on *this* replica's previous life — an
          // immediately-restarting replacement's own startup pass runs
          // before that lease expires and skips the row (see
          // `reconcileWorkerCrashedRuns`'s poison-row filter), and nothing
          // else revisits it short of another full restart. Running this on
          // the same tick as the other periodic reconcilers below closes
          // that gap without waiting on a restart.
          //
          // Serialized with the stale-lock sweeper, deliberately.
          // Reconciliation terminalizes the crashed run and then hands its
          // issue lock to the retry as two separate statements; the sweeper
          // treats any lock held by a terminal run as cleanable, so run
          // concurrently it can clear that lock in between. The hand-over is
          // guarded and now reports having matched zero rows, but the cheaper
          // fix is not to create the window: neither pass is latency-sensitive
          // and both are idempotent, so ordering one after the other removes
          // the interleaving entirely.
          //
          // That ordering has to hold ACROSS ticks, not just within one.
          // `setInterval` fires the next callback on schedule whether or not
          // the previous one settled, and a reconciliation batch can outlive
          // the interval — so an in-tick `await` alone still let tick N+1's
          // sweeper race tick N's reconciliation, recreating the exact window
          // the ordering exists to close. `crashReconcileSweepInFlight` is the
          // latch that actually enforces it; a tick that finds the pair still
          // running simply skips it, because both passes are idempotent and
          // the next tick will pick the work up.
          //
          // The pair is NOT awaited by the tick. Reconciliation drains a
          // capped batch serially and each row can spend minutes in a provider
          // release, so awaiting it here would let one provider outage starve
          // orphan reaping, stale-lock cleanup and queued-run resumption below
          // for hours. Those passes are independent of it and must keep their
          // own cadence. It is still registered with
          // `trackHeartbeatSchedulerWork` so shutdown drains it.
          if (!crashReconcileSweepInFlight) {
            crashReconcileSweepInFlight = true;
            trackHeartbeatSchedulerWork((async () => {
              try {
                const result = await heartbeat.reconcileWorkerCrashedRuns({
                  // BLO-21526: skip this pass until the candidate index exists.
                  // Migration 0226 leaves it unbuilt on a populated table (an
                  // inline build would hold ACCESS EXCLUSIVE for its duration),
                  // so until the online CREATE INDEX CONCURRENTLY step has run,
                  // this query is a sequential scan plus a sort — tolerable once
                  // at startup, not every tick on every replica. Startup
                  // recovery above is deliberately NOT gated.
                  requireCandidateIndex: true,
                });
                if (result.reconciledRunIds.length > 0 || result.unresolvedRunIds.length > 0) {
                  logger.warn({ ...result }, "periodic worker-crash recovery reconciliation complete");
                }
              } catch (err) {
                logger.error({ err }, "periodic worker-crash recovery reconciliation failed");
              }

              if (heartbeatSchedulerStopped) return;
              try {
                const swept = await heartbeat.sweepStaleIssueLocks();
                if (swept.cleared > 0) {
                  logger.warn({ ...swept }, "periodic stale-lock sweeper cleared issue locks");
                }
              } catch (err) {
                logger.error({ err }, "periodic stale-lock sweeper failed");
              }
            })().finally(() => {
              crashReconcileSweepInFlight = false;
            }));
          }

          if (heartbeatSchedulerStopped) return;

          // BLO-21621: same cadence as the stale-lock sweeper above — a
          // detached queued run is only reachable once its lock has already
          // gone stale, so the two run back to back.
          trackHeartbeatSchedulerWork(heartbeat
            .reconcileDetachedQueuedRuns()
            .then((detached) => {
              if (detached.terminalized > 0) {
                logger.warn({ ...detached }, "periodic detached-queued-run sweeper terminalized stale runs");
              }
            })
            .catch((err) => {
              logger.error({ err }, "periodic detached-queued-run sweeper failed");
            }));

          if (heartbeatSchedulerStopped) return;

          // BLO-22984: the only consumer of `execution_workspaces.cleanup_eligible_at`.
          // Deliberately its own tracked pass rather than a link in the recovery
          // chain below: that chain is single-flighted, so a slow or stuck pass
          // holds back every link after it. A collector that never runs is
          // indistinguishable from one that runs and finds nothing — which is how the previous worktree
          // reclamation was believed to work for weeks while freeing zero bytes.
          // It depends on no upstream pass; the stamps it selects on are written
          // at run end and by its own backfill.
          //
          // Single-flighted by `executionWorkspaceCollectorInFlight`, for the
          // reason given on `crashReconcileSweepInFlight` above: a pass can
          // outlive the interval and the next tick must skip it, not double it.
          if (!executionWorkspaceCollectorInFlight) {
            executionWorkspaceCollectorInFlight = true;
            executionWorkspaceCollectorStartedAt = Date.now();
            trackHeartbeatSchedulerWork(executionWorkspaceCleanup
              .reconcileExecutionWorkspaceCleanup()
              .then((workspacesCollected) => {
                // Unconditional: the zero row is the evidence that it ran at all.
                logger.info({ ...workspacesCollected }, "periodic execution-workspace collector");
              })
              .catch((err) => {
                logger.error({ err }, "periodic execution-workspace collector failed");
              })
              .finally(() => {
                executionWorkspaceCollectorInFlight = false;
                executionWorkspaceCollectorStartedAt = 0;
              }));
          } else if (
            Date.now() - executionWorkspaceCollectorStartedAt >
            HEARTBEAT_RECOVERY_CHAIN_STALL_MS
          ) {
            // Skipping is normal and silent; a pass in flight for many ticks is
            // not. Reported, not acted on: see the latch declaration.
            logger.warn(
              {
                inFlightMs: Date.now() - executionWorkspaceCollectorStartedAt,
                warnAfterMs: HEARTBEAT_RECOVERY_CHAIN_STALL_MS,
              },
              "periodic execution-workspace collector still in flight across many ticks; workspaces are not being collected",
            );
          }

          if (heartbeatSchedulerStopped) return;

          // BLO-33539: producer-agnostic backstop for a monitor armed on an
          // issue the scheduler can never select. Transition-time guards each
          // cover one demotion path; this pass covers the rest, including
          // recovery parks that have no guard of their own.
          //
          // Deliberately NOT a link in the long recovery chain below. That
          // chain is serial and single-flighted, so a slow or stuck pass holds
          // back every later one — and the conditions that stall an unrelated
          // recovery pass are exactly the conditions that strand monitors. A backstop that only runs when
          // nothing else is broken is not a backstop. It needs no ordering
          // against those passes either: the clear is a CAS on the eligibility
          // tuple, so a concurrent status or assignee change loses the race and
          // is skipped rather than clobbered.
          trackHeartbeatSchedulerWork(heartbeat
            .reconcileUndeliverableIssueMonitors()
            .then((deadMonitors) => {
              if (deadMonitors.cleared > 0 || deadMonitors.failed > 0) {
                logger.warn(
                  { ...deadMonitors },
                  "periodic undeliverable-monitor reconciliation cleared monitors armed on ineligible issues",
                );
              }
            })
            .catch((err) => {
              logger.error({ err }, "periodic undeliverable-monitor reconciliation failed");
            }));

          // PEN-5346: the handoff half of the same post-condition, and
          // deliberately an INDEPENDENT pass rather than a `.then` off the
          // clear above — for the same backstop reason that comment gives. A
          // handoff that only runs when the clear succeeded is not a handoff:
          // the conditions that make the clear throw are exactly the conditions
          // that strand obligations. Running the two concurrently means a row
          // cleared this tick is normally picked up on the next one, which is
          // the cost of that independence and is paid in one tick interval.
          // It needs no ordering for safety either: this pass reads the
          // persisted residue and CASes on it, so a clear landing mid-pass is
          // simply seen next time.
          //
          // Single-flighted by `cancelledMonitorRecoveryInFlight` (declared
          // above with the reason): this pass creates rows and enqueues wakes,
          // so an overlapping tick is duplicated work and a `failed` counter
          // that reads like a defect.
          if (!cancelledMonitorRecoveryInFlight) {
            cancelledMonitorRecoveryInFlight = true;
            // The latch is released in a `finally` INSIDE the async body, not
            // in a `.finally()` chained off the call expression. Chaining only
            // releases the latch if the chain gets built, and a synchronous
            // throw from the call itself means it never is — the latch would
            // then stay `true` for the life of the process and every later tick
            // would skip this pass at the `if` above. The one reachable
            // synchronous throw is the method being absent, which is exactly
            // the shape CI hit on this branch, so the failure mode is not
            // hypothetical. This also makes the periodic site read like the
            // startup one, which has always been `try/catch/finally`.
            trackHeartbeatSchedulerWork(
              (async () => {
                try {
                  const handedBack = await heartbeat.reconcileCancelledIssueMonitorRecoveries();
                  if (
                    handedBack.recovered > 0 ||
                    handedBack.cleared > 0 ||
                    handedBack.unowned > 0 ||
                    // See the startup pass: a tick that only drains the
                    // backfill is still the tick worth reading.
                    handedBack.autoDischarged > 0 ||
                    handedBack.failed > 0
                  ) {
                    logger.warn(
                      { ...handedBack },
                      "periodic cancelled-monitor recovery handed back wakes destroyed by a cancel",
                    );
                  }
                } catch (err) {
                  logger.error({ err }, "periodic cancelled-monitor recovery reconciliation failed");
                } finally {
                  cancelledMonitorRecoveryInFlight = false;
                }
              })(),
            );
          }

          // PEN-6556: the park half, single-flighted on its own latch. Ordered after the
          // monitor half for the same reason the startup pass is: a source whose cancel
          // destroyed both edges reuses the carrier that pass just built.
          if (!destroyedParkRecoveryInFlight) {
            destroyedParkRecoveryInFlight = true;
            // The latch is released in a `finally` INSIDE the async body, never in a
            // `.finally()` chained off the call expression — see the sibling pass above
            // for the synchronous-throw failure that convention exists to survive.
            trackHeartbeatSchedulerWork(
              (async () => {
                try {
                  const parksHandedBack = await heartbeat.reconcileDestroyedIssueParkRecoveries();
                  if (
                    parksHandedBack.recovered > 0 ||
                    parksHandedBack.unowned > 0 ||
                    parksHandedBack.failed > 0
                  ) {
                    logger.warn(
                      { ...parksHandedBack },
                      "periodic destroyed-park recovery handed back parks a cancel made undeliverable",
                    );
                  }
                } catch (err) {
                  logger.error({ err }, "periodic destroyed-park recovery reconciliation failed");
                } finally {
                  destroyedParkRecoveryInFlight = false;
                }
              })(),
            );
          }

          // Periodically reap orphaned runs (5-min staleness threshold) and make sure
          // persisted queued work is still being driven forward.
          //
          // Deliberately NOT under `heartbeatRecoveryChainInFlight`. These four
          // passes are the dispatch path — `resumeQueuedRuns` is what actually
          // starts a queued run — and they do not iterate the stranded
          // candidate set under `lockIssueParentMutationCompany`, which is the
          // contention the latch exists to remove.
          //
          // They are NOT lock-free, and an earlier wording of this comment
          // claimed they were (BLO-34471). `reapOrphanedRuns` ->
          // `releaseIssueExecutionAndPromote` takes that lock whenever a
          // promotion comes back `blocked`, via
          // `recovery.escalateStrandedAssignedIssue` /
          // `escalateStrandedRecoveryIssueInPlace`; `startNextQueuedRunForAgent`
          // reaches the same helper on the cancel paths. What makes them safe
          // to leave unlatched is the BOUND, not the absence: that exposure is
          // one escalation per reaped or cancelled run, against the 147
          // candidates a single tail pass walks sequentially (measured
          // 2026-09-16). It cannot build the convoy the latch removes.
          //
          // The split does admit one race: `reapOrphanedRuns` can finalize a
          // run after an in-flight tail pass has already sampled its candidate
          // set, so a newly-eligible issue waits for the next tick. That is
          // bounded latency, not a correctness defect — every pass in the tail
          // is idempotent and repeating — and the pre-latch code already let
          // tick N's tail overlap tick N+1's dispatch, so it is not a new
          // concurrency class.
          //
          // Gating them on the latched tail would couple
          // dispatch to that tail's slowest pass: it ends in
          // `reconcileContendedPrReviewerWakes`, which crosses the
          // plugin-worker RPC bridge that logged ~976 x 30 s timeouts in the
          // BLO-34207 incident. Resumption would then run once per whole chain
          // instead of once per 30 s tick, reproducing the very symptom the
          // latch is deployed against ("runs sat in `running` 15-20 min before
          // their k8s Job was created").
          //
          // `reapOrphanedRunsPeriodic` (not `reapOrphanedRuns`) is deliberate:
          // it suppresses the per-row post-reap dispatch, which on this chain is
          // redundant with the `resumeQueuedRuns` two steps below and used to
          // make every acted-on row await a fresh fleet-wide sweep (PEN-4736).
          // Its docstring carries the measurement and the residual scope.
          trackHeartbeatSchedulerWork(heartbeat
            .resumeRunningExternalRuntimeRuns()
            .then(async () => {
              if (periodicOrphanReapInFlight) return;
              periodicOrphanReapInFlight = true;
              try {
                await heartbeat.reapOrphanedRunsPeriodic({ staleThresholdMs: 5 * 60 * 1000 });
              } finally {
                periodicOrphanReapInFlight = false;
              }
            })
            .then(() => heartbeat.promoteDueScheduledRetries())
            .then(async (promotion) => {
              await heartbeat.resumeQueuedRuns();
              if (promotion.promoted > 0) {
                logger.warn(
                  { promotedScheduledRetries: promotion.promoted, promotedScheduledRetryRunIds: promotion.runIds },
                  "periodic heartbeat dispatch promoted due scheduled retries",
                );
              }
            })
            .catch((err) => {
              logger.error({ err }, "periodic heartbeat dispatch resumption failed");
            }));

          if (heartbeatSchedulerStopped) return;

          if (!stalePlanClaimSweepInFlight && Date.now() - stalePlanClaimSweepStartedAt >= PRODUCTIVITY_SWEEP_MIN_INTERVAL_MS) {
            stalePlanClaimSweepInFlight = true;
            stalePlanClaimSweepStartedAt = Date.now();
            trackHeartbeatSchedulerWork(wakePlanAcceptancesDeferredByStaleClaims(db as any, heartbeat)
              .then((woken) => {
                if (woken > 0) logger.warn({ woken }, "woke plan acceptances deferred by stale decomposition claims");
              })
              .catch((err) => logger.error({ err }, "stale plan claim sweep failed"))
              .finally(() => {
                stalePlanClaimSweepInFlight = false;
              }));
          }

          // Single-flighted like the chain below, and rate-limited: a tick is far
          // more often than the queue needs covering.
          if (!productivitySweepInFlight) {
            if (Date.now() - productivitySweepStartedAt >= PRODUCTIVITY_SWEEP_MIN_INTERVAL_MS) {
              productivitySweepInFlight = true;
              productivitySweepStartedAt = Date.now();
              trackHeartbeatSchedulerWork(heartbeat
                .reconcileProductivityReviews({ shouldStop: () => heartbeatSchedulerStopped })
                .then((reviewed) => {
                  // BLO-30303 AC4: unconditional — see the startup pass above.
                  logger.info(
                    { ...reviewed, durationMs: Date.now() - productivitySweepStartedAt },
                    "periodic productivity reconciliation funnel",
                  );
                  if (reviewed.created > 0 || reviewed.updated > 0 || reviewed.failed > 0) {
                    logger.warn({ ...reviewed }, "periodic productivity reconciliation created or updated review work");
                  }
                })
                .catch((err) => {
                  logger.error(
                    { err, durationMs: Date.now() - productivitySweepStartedAt },
                    "periodic productivity reconciliation failed",
                  );
                })
                .finally(() => {
                  productivitySweepInFlight = false;
                }));
            }
          } else if (Date.now() - productivitySweepStartedAt > HEARTBEAT_RECOVERY_CHAIN_STALL_MS) {
            logger.warn(
              { inFlightMs: Date.now() - productivitySweepStartedAt },
              "periodic productivity sweep still in flight across many ticks; reviews are not being evaluated",
            );
          }

          // The lock-taking tail, single-flighted across ticks. Block form (not
          // an early `return`) so a pass appended after it still runs while a
          // chain is in flight — at 147 sequential candidates against a 30 s
          // tick, "in flight" is the steady state, so an early return would
          // make any later sibling silently dead. Matches
          // `crashReconcileSweepInFlight` above.
          if (!heartbeatRecoveryChainInFlight) {
            heartbeatRecoveryChainInFlight = true;
            heartbeatRecoveryChainStartedAt = Date.now();
            heartbeatRecoveryChainStallCounted = false;
            // Same reset scope as the counter latch: a new pass must be able to
            // report its own stall immediately rather than waiting out the
            // previous pass's re-log clock.
            heartbeatRecoveryChainStallLoggedAt = 0;
            // PEN-4381: per-pass timing for the whole chain, on one join key.
            // Pass 1 already had `pass-timing.ts` measuring INSIDE it and the
            // chain had a gauge measuring the TOTAL; nothing measured passes
            // 2-8, which by 2026-10-19 were 60% of a 135 s chain. The two
            // existing instruments could only be joined by timestamp proximity,
            // which fails precisely when the chain overruns its 30 s tick and
            // overlaps the next one. Not only diagnostic: `shouldSkip` and
            // `onPassError` decide which passes run.
            // BLO-65713: one failing pass must not starve the ones after it.
            const onPassError = (err: unknown, pass: string) =>
              logger.error({ err, pass }, "periodic heartbeat recovery pass failed");
            const chainTimer = createRecoveryChainTimer({
              log: (fields, message) => logger.info(fields, message),
              // BLO-49596: stop at the next pass boundary on shutdown.
              shouldSkip: () => heartbeatSchedulerStopped,
              onPassError,
            });
            trackHeartbeatSchedulerWork(chainTimer
              // Pass 1's span is the sweep call alone, so it stays directly
              // comparable with the `stranded assigned issue sweep phase
              // timing` line the sweep emits from inside itself.
              .time(1, "reconcileStrandedAssignedIssues", () => heartbeat.reconcileStrandedAssignedIssues({
                recoveryChainId: chainTimer.chainId,
                shouldStop: () => heartbeatSchedulerStopped,
              }))
              .then(async (reconciled) => {
                if (
                  reconciled.assignmentDispatched > 0 ||
                  reconciled.dispatchRequeued > 0 ||
                  reconciled.continuationRequeued > 0 ||
                  reconciled.successfulRunHandoffEscalated > 0 ||
                  reconciled.reviewWaitingParked > 0 ||
                  reconciled.waitingOnReviewResolved > 0 ||
                  reconciled.escalated > 0
                ) {
                  logger.warn({ ...reconciled }, "periodic heartbeat recovery changed assigned issue state");
                }
              })
              // BLO-66008: pass 1 is `time()`, not `pass()`, so it is caught here.
              .catch((err) => onPassError(err, "reconcileStrandedAssignedIssues"))
              .then(chainTimer.pass(2, "reconcileIssueGraphLiveness", async () => {
                const reconciled = await heartbeat.reconcileIssueGraphLiveness({
                  recoveryChainId: chainTimer.chainId,
                });
                // BLO-29601: auto-resolving a dead escalation is a change to the issue
                // graph too. Without it in this gate the drain runs silently and the only
                // evidence it happened at all is the cancelled rows themselves.
                if (
                  reconciled.escalationsCreated > 0 ||
                  reconciled.dependencyWakesHealed > 0 ||
                  reconciled.staleEscalationsAutoResolved > 0 ||
                  // PEN-3976, same reason as the BLO-29601 clause above: discharging a
                  // recovery action whose remedy already landed changes the issue graph
                  // (the row stops being wake-degraded), and without it in this gate the
                  // drain runs silently.
                  reconciled.restoredExecutionRecoveryActionsDischarged > 0
                ) {
                  logger.warn({ ...reconciled }, "periodic issue-graph liveness reconciliation changed issue graph state");
                }
              }))
              .then(chainTimer.pass(3, "reconcileTaskWatchdogs", async () => {
                const reconciled = await heartbeat.reconcileTaskWatchdogs();
                if (reconciled.triggered > 0) {
                  logger.warn({ ...reconciled }, "periodic task-watchdog reconciliation triggered watchdog work");
                }
              }))
              .then(chainTimer.pass(4, "scanSilentActiveRuns", async () => {
                const scanned = await heartbeat.scanSilentActiveRuns();
                if (scanned.created > 0 || scanned.escalated > 0) {
                  logger.warn({ ...scanned }, "periodic active-run output watchdog created review work");
                }
              }))
              .then(chainTimer.pass(5, "reconcileResolvedBlockerDependents", async () => {
                const swept = await heartbeat.reconcileResolvedBlockerDependents();
                if (swept.woken > 0 || swept.failed > 0) {
                  logger.warn({ ...swept }, "periodic resolved-blocker-dependents sweep enqueued wakes");
                }
              }))
              .then(chainTimer.pass(6, "reconcileFailedWakeDispatches", async () => {
                const failedWakeDispatches = await heartbeat.reconcileFailedWakeDispatches();
                if (failedWakeDispatches.recovered > 0 || failedWakeDispatches.exhausted > 0) {
                  logger.warn(
                    { ...failedWakeDispatches },
                    "periodic failed-wake-dispatch reconciliation retried durable wake failures (BLO-14395)",
                  );
                }
              }))
              .then(chainTimer.pass(7, "reconcileContendedPrReviewerWakes", async () => {
                // BLO-21995: replay PR-reviewer wakes that lost their PR-scope
                // advisory lock at webhook time. GitHub never redelivers a 200,
                // so this pass is the only path back for a sanctioned review
                // request that lost that race.
                const contendedReviewerWakes = await reconcileContendedPrReviewerWakes(db as any, {
                  webhookSecret: config.githubWebhookSecret || null,
                  pluginWorkerManager,
                  heartbeatOptions: { paperclipNodeRole: config.paperclipNodeRole },
                  prReviewerAgentIds: config.githubPrReviewerAgentIds,
                  prReviewerBotLogin: config.prReviewerBotLogin || null,
                });
                if (
                  contendedReviewerWakes.recovered > 0 ||
                  contendedReviewerWakes.exhausted > 0
                ) {
                  logger.warn(
                    { ...contendedReviewerWakes },
                    "periodic contended PR-reviewer wake reconciliation replayed lock-contended review requests (BLO-21995)",
                  );
                }
              }))
              .then(chainTimer.pass(8, "reapUnclaimableQueuedRuns", async () => {
                // PEN-4385: cancel `queued` runs whose issue is
                // dependency-blocked. Nothing else reaps them -- every dispatch
                // lane pages past an unclaimable row and the only disposition
                // for one was gated behind a claim that never arrives -- so they
                // age in `queued` without bound, occupy the dispatch scan's
                // window, and inflate the queued-age measurand.
                const reapedQueued = await heartbeat.reapUnclaimableQueuedRuns();
                if (reapedQueued.reaped > 0 || reapedQueued.failed > 0) {
                  logger.warn(
                    { ...reapedQueued },
                    "periodic unclaimable-queued-run reap cancelled dependency-blocked queued runs (PEN-4385)",
                  );
                }
              }))
              .catch((err) => {
                logger.error({ err }, "periodic heartbeat recovery failed");
              })
              .finally(() => {
                // Read the duration BEFORE clearing the start stamp. A backwards
                // clock must not produce a negative value on a gauge that only
                // ever means "how long did this take". Captured into a local
                // rather than recorded here, because the latch must be cleared
                // first — see below.
                const elapsedMs = Math.max(0, Date.now() - heartbeatRecoveryChainStartedAt);
                // Clear the latch BEFORE any fallible call. Both recorders route
                // through `ensureRegistry()` and prom-client validates on `.set()`,
                // so either can throw; a throw between here and the clear would
                // leave the latch set and every later tick would take the skip
                // branch for the life of the process — orphan reaping, retry
                // promotion, stranded-issue reconciliation and the watchdogs all
                // halted until restart. The rejection is swallowed by
                // `trackHeartbeatSchedulerWork`, so that wedge would be silent.
                // Same reasoning as the watchdog's own `try`/`catch` above:
                // losing a metric sample is survivable, losing the chain is the
                // outage.
                heartbeatRecoveryChainInFlight = false;
                heartbeatRecoveryChainStartedAt = 0;
                // PEN-4381: emitted BEFORE the metric recorders, and infallible
                // by construction (it swallows its own logging errors), so the
                // per-pass reconciliation survives a prom-client failure that
                // would cost the gauge sample. This is the line that makes the
                // chain total joinable to the passes: the gauge carries no
                // labels, so without it the only join is timestamp proximity.
                chainTimer.settle(elapsedMs);
                try {
                  recordHeartbeatRecoveryChainDuration(elapsedMs);
                  // No pass is outstanding now. Leaving the previous value behind
                  // would keep the overlap alert firing against a worker that has
                  // already recovered.
                  recordHeartbeatRecoveryChainInflight(0);
                } catch (err) {
                  logger.error(
                    { err },
                    "failed to record heartbeat recovery chain settle metrics; chain latch already cleared",
                  );
                }
              }));
          } else {
            // Every skipped tick, not just the stalled ones: a sustained skip
            // rate is how "the chain is outrunning the interval" becomes
            // visible, and that is observable hours before the heap ceiling.
            //
            // PEN-3314: this is the ONLY recovery-chain signal that belongs on
            // the tick, because it is the only one whose subject *is* the tick —
            // "a tick reached the latch and had to skip". The in-flight gauge and
            // the stall report deliberately live on the watchdog timer instead;
            // both describe the pass rather than the tick, and both must keep
            // reporting when no tick gets this far. That split is also what makes
            // a flat skip counter readable: paired with a climbing in-flight
            // gauge it now means "ticks are not arriving", which is a distinct
            // and worse condition than "the chain is keeping up".
            try {
              recordHeartbeatRecoveryChainSkipped();
            } catch (err) {
              // Same hazard the settle path above guards, at the one call site
              // that fix did not reach: this recorder routes through the same
              // `ensureRegistry()` and can throw for the same reasons.
              //
              // It matters more here than the line count suggests. This branch
              // runs ONLY while a pass is already in flight — the degraded
              // state these metrics exist to make visible — so an unguarded
              // throw would take the worker down in precisely the window the
              // instrumentation was added to report on.
              //
              // "Takes the worker down" is literal, and it is not Node's
              // default `ERR_UNHANDLED_REJECTION`. This IIFE is `void`-ed with
              // no `.catch()`, so the rejection reaches the
              // `unhandledRejection` handler that `installWorkerCrashGuard()`
              // arms at the entrypoint — which terminalizes every in-flight run
              // on this worker and exits 1. Losing a metric sample is
              // survivable; losing the worker and every run on it is the
              // outage.
              logger.error({ err }, "failed to record heartbeat recovery chain skip");
            }
          }
        }
      })();
    };
    heartbeatSchedulerInterval = setInterval(heartbeatSchedulerTick, config.heartbeatSchedulerIntervalMs);
    kickHeartbeatScheduler = () => {
      if (heartbeatSchedulerStopped || !heartbeatSchedulerInterval) return;
      clearInterval(heartbeatSchedulerInterval);
      heartbeatSchedulerInterval = setInterval(heartbeatSchedulerTick, config.heartbeatSchedulerIntervalMs);
      heartbeatSchedulerTick();
    };
  }
  
  // Database backup is a singleton scheduled task (writes one file per
  // interval; multiple replicas racing would clobber the same target).
  // Worker tier owns this; API tier skips it entirely. BLO-46694: only the
  // scheduler lease holder runs it. A manual backup (API route) stays per-pod.
  if (config.databaseBackupEnabled && config.paperclipNodeRole !== "api") {
    const backupIntervalMs = config.databaseBackupIntervalMinutes * 60 * 1000;

    logger.info(
      {
        intervalMinutes: config.databaseBackupIntervalMinutes,
        retentionSource: "instance-settings-db",
        backupDir: config.databaseBackupDir,
      },
      "Automatic database backups enabled",
    );
    superviseLeased("database-backup", () => {
      const timer = setInterval(() => {
        void runServerDatabaseBackup("scheduled").catch(() => {
          // runServerDatabaseBackup already logs the failure with context.
        });
      }, backupIntervalMs);
      return () => clearInterval(timer);
    });
  }

  // Merged-PR reconciler (BLO-9150). Worker-tier singleton (API tier skips it):
  // enumerates each discovered repo's merged PRs over a trailing window and
  // stores the no-ref tail, which is what flips the efficiency coverage % from a
  // vacuous forward-only 100% to a measured number. Kicks off once on startup
  // (so coverage is honest without waiting a full interval) then runs on interval.
  if (config.prReconcilerEnabled && config.paperclipNodeRole !== "api") {
    const reconcilerEnvToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? null;
    const { githubAppCredentialsConfigured, getInstallationToken } = await import(
      "./services/github-app-auth.js"
    );
    // PEN-6413: fall back to the App installation token. See the block comment
    // on resolveReconcilerToken -- neither GITHUB_TOKEN nor GH_TOKEN is set in
    // this deployment, so gating on them alone skipped the whole subsystem.
    if (!reconcilerEnvToken && !githubAppCredentialsConfigured()) {
      logger.warn(
        "Merged-PR reconciler enabled but no GITHUB_TOKEN/GH_TOKEN and no GitHub App credentials; private repos would 404. Skipping reconciler.",
      );
    } else {
      const reconcilerIntervalMs = config.prReconcilerIntervalMinutes * 60 * 1000;
      logger.info(
        {
          intervalMinutes: config.prReconcilerIntervalMinutes,
          windowDays: config.prReconcilerWindowDays,
          enrichLoc: config.prReconcilerEnrichLoc,
          tokenSource: reconcilerEnvToken ? "env" : "github_app",
        },
        "Merged-PR reconciler enabled",
      );
      const { reconcilerSweepTick, resolveReconcilerToken } = await import(
        "./services/pr-reconciler-sweep.js"
      );
      const runReconcilerSweepTick = () =>
        void (async () => {
          // Resolved per tick, not once at startup: an installation token lives
          // ~1h and the interval defaults to 6h.
          const resolved = await resolveReconcilerToken({
            envToken: reconcilerEnvToken,
            appCredentialsConfigured: githubAppCredentialsConfigured,
            getInstallationToken: () => getInstallationToken(),
          });
          if (!resolved.ok) {
            // Skip the tick rather than sweep unauthenticated, which would 404
            // on every private target and report them all as failures.
            logger.warn({ reason: resolved.reason }, "Merged-PR reconciler: no usable token this tick; skipping");
            return;
          }
          await reconcilerSweepTick(db, {
            windowDays: config.prReconcilerWindowDays,
            token: resolved.token,
            enrichLoc: config.prReconcilerEnrichLoc,
          });
        })().catch((err) => {
          logger.error({ err }, "Merged-PR reconciler sweep failed");
        });
      // BLO-46694: lease holder only.
      superviseLeased(
        "merged-pr-reconciler",
        () => {
          runReconcilerSweepTick();
          const timer = setInterval(runReconcilerSweepTick, reconcilerIntervalMs);
          return () => clearInterval(timer);
        },
        // PEN-6750: a stated minute-of-hour, not the lease minute.
        { startPhase: MERGED_PR_RECONCILER_TICK_PHASE },
      );
    }
  }

  // Stranded-blocked-issue reconciler (BLO-21523 phase 1). Worker-tier
  // singleton, same rationale as the merged-PR reconciler above: drains
  // issues left `status = 'blocked'` after their last blocker cleared, which
  // are otherwise permanently unreachable (no dispatch, no wake path). Kicks
  // off once on startup, then on interval; each pass re-checks its own
  // predicate at UPDATE time, so it's safe to run from every worker replica.
  if (config.strandedBlockedIssueReconcilerEnabled && config.paperclipNodeRole !== "api") {
    const { startStrandedBlockedIssueReconciler } = await import(
      "./services/stranded-blocked-issue-reconciler.js"
    );
    logger.info(
      { intervalMinutes: config.strandedBlockedIssueReconcilerIntervalMinutes },
      "Stranded-blocked-issue reconciler enabled (BLO-21523)",
    );
    // BLO-46694: lease holder only.
    superviseLeased("stranded-blocked-issue-reconciler", () =>
      startStrandedBlockedIssueReconciler(
        db,
        config.strandedBlockedIssueReconcilerIntervalMinutes * 60 * 1000,
      ),
    );
  }

  // Approval-enforcement reconciler (BLO-24631). Worker-tier singleton, same
  // rationale as the reconcilers above: an approved decision that never
  // reaches the object enforcing it is invisible — the board reads it as
  // approved and the requester reads it as resolved, indefinitely. Read-only
  // with respect to approvals and budget policies; it raises a deduped issue
  // rather than silently re-applying a stale decided figure. Kicks off once on
  // startup, then on interval.
  if (config.approvalEnforcementReconcilerEnabled && config.paperclipNodeRole !== "api") {
    const { startApprovalEnforcementReconciler } = await import(
      "./services/approval-enforcement-reconciler.js"
    );
    logger.info(
      {
        intervalMinutes: config.approvalEnforcementReconcilerIntervalMinutes,
        graceHours: config.approvalEnforcementReconcilerGraceHours,
      },
      "Approval-enforcement reconciler enabled (BLO-24631)",
    );
    // BLO-46694: lease holder only.
    superviseLeased("approval-enforcement-reconciler", () =>
      startApprovalEnforcementReconciler(
        db,
        config.approvalEnforcementReconcilerIntervalMinutes * 60 * 1000,
        { graceHours: config.approvalEnforcementReconcilerGraceHours },
      ),
    );
  }

  // Isolation-workspace reaper (BLO-31222). Worker-tier singleton, opt-IN.
  //
  // `buildK8sRunIsolationDescriptor` mounts every workspace-isolated run under
  // `data/k8s-isolation/workspaces/<executionWorkspaceId>` and nothing has ever
  // removed one. That tree reached 406.7 GiB on the CephFS volume whose pool
  // produced BLO-31222's write-block incident. Opt-in rather than default-on
  // for the same reason as `strandedRecoveryHandBack`: this deletes files
  // irreversibly, so "deploy the code" and "perform the deletion" must not be
  // the same act. Enable with `dryRun` first if the tree has not been audited.
  if (config.isolationWorkspaceReaperEnabled && config.paperclipNodeRole !== "api") {
    const { startIsolationWorkspaceReaper } = await import(
      "./services/isolation-workspace-reaper.js"
    );
    logger.info(
      {
        intervalMinutes: config.isolationWorkspaceReaperIntervalMinutes,
        maxAgeDays: config.isolationWorkspaceReaperMaxAgeDays,
        maxDeletesPerTick: config.isolationWorkspaceReaperMaxDeletesPerTick,
        dryRun: config.isolationWorkspaceReaperDryRun,
      },
      "Isolation-workspace reaper enabled (BLO-31222)",
    );
    // BLO-46694: lease holder only.
    superviseLeased("isolation-workspace-reaper", () =>
      startIsolationWorkspaceReaper(
        db,
        config.isolationWorkspaceReaperIntervalMinutes * 60 * 1000,
        {
          maxAgeDays: config.isolationWorkspaceReaperMaxAgeDays,
          maxDeletesPerTick: config.isolationWorkspaceReaperMaxDeletesPerTick,
          dryRun: config.isolationWorkspaceReaperDryRun,
        },
      ),
    );
  }

  // Foreign-claim isolation reclaimer (PEN-5151). Worker-tier singleton, opt-IN.
  //
  // The reaper above walks the isolation tree on the claim THIS pod mounts. A
  // per-agent claim (PEN-4932 stage 4b) or an environment `workspaceVolumeClaim`
  // is a different volume that no server process has mounted, so that tree has
  // never been swept by anything -- which is what
  // `paperclip_isolation_workspace_reaper_unreachable_agents` counts. This
  // block is the other half: the same `{home, session}` allowlist and the same
  // `lastUsedAt` predicate, executed by a Job that holds the foreign claim.
  //
  // `maxAgeDays` and `maxDeletesPerTick` are deliberately the REAPER's
  // settings, not twins of them. The requirement is that a foreign claim is
  // swept by the same predicate as a mounted one; two independently tunable
  // thresholds would make that true only by coincidence, and silently false
  // the first time an operator tuned one.
  //
  // Opt-in for the reaper's own stated reason: this deletes files irreversibly,
  // so "deploy the code" and "perform the deletion" must not be the same act.
  // Enable with `dryRun` first.
  if (config.isolationReclaimSweepEnabled && config.paperclipNodeRole !== "api") {
    const [{ readInClusterReclaimSelfPodIdentity, resolveSelfPodName }, { createInClusterIsolationReclaimJobPort }] =
      await Promise.all([
        import("./services/isolation-reclaim-self.js"),
        import("./services/isolation-reclaim-job-port.js"),
      ]);
    // Same namespace convention as the agent Jobs this server already creates
    // (`k8s-job-liveness.ts`), which is also where the RBAC Role that permits
    // these creates is bound.
    const namespace = process.env.PAPERCLIP_K8S_NAMESPACE ?? "paperclip";
    const podName = resolveSelfPodName(process.env, () => os.hostname());
    const port = createInClusterIsolationReclaimJobPort();
    // Every branch below declines to START, and names its own reason rather
    // than a shared one. A server that cannot name its own claim must not
    // sweep: `selfClaimName` is what keeps the sweep off the volume the reaper
    // is already walking, so guessing it is the one failure that reaches the
    // wrong filesystem.
    const self = podName && port.ok
      ? await readInClusterReclaimSelfPodIdentity({ podName, namespace })
      : null;
    if (!podName) {
      logger.warn(
        "Foreign-claim isolation reclaimer NOT started: could not determine this pod's name (PEN-5151)",
      );
    } else if (!port.ok) {
      logger.warn(
        { reason: port.reason },
        "Foreign-claim isolation reclaimer NOT started: no in-cluster kube client (PEN-5151)",
      );
    } else if (!self || !self.ok) {
      logger.warn(
        { reason: self?.reason },
        "Foreign-claim isolation reclaimer NOT started: cannot identify this pod (PEN-5151)",
      );
    } else {
      const { startIsolationReclaimSweep } = await import("./services/isolation-reclaim-sweep.js");
      logger.info(
        {
          intervalMinutes: config.isolationReclaimSweepIntervalMinutes,
          maxClaimsPerTick: config.isolationReclaimSweepMaxClaimsPerTick,
          maxAgeDays: config.isolationWorkspaceReaperMaxAgeDays,
          maxDeletes: config.isolationWorkspaceReaperMaxDeletesPerTick,
          dryRun: config.isolationReclaimSweepDryRun,
          namespace,
          selfClaimName: self.identity.claimName,
          image: self.identity.image,
        },
        "Foreign-claim isolation reclaimer enabled (PEN-5151)",
      );
      // BLO-46694: lease holder only -- load-bearing rather than boilerplate,
      // because the worker tier is a StatefulSet of more than one pod and
      // `paperclipNodeRole !== "api"` alone admits every worker.
      //
      // What the lease gives is STEADY-STATE exclusion: one holder ticks. It
      // is NOT a guarantee that two holders never drive a claim at once, and
      // the comment here used to say it was (PEN-5151, Ally). The stop handle
      // `startIsolationReclaimSweep` returns only clears the interval timer --
      // it neither awaits nor aborts an in-flight drive, and a drive is a Job
      // run to completion, so it can be ~25 minutes long. On a lease handoff
      // mid-tick the old holder keeps driving while the new holder ticks
      // immediately with a fresh invocation id and a null cursor; because Job
      // names embed the invocation id, neither adopts the other's Job and both
      // can have executors against the same claim.
      //
      // That window is bounded, which is why it is documented rather than
      // closed here: both holders apply the SAME `{home, session}` allowlist
      // and the SAME `lastUsedAt` predicate, so nothing outside the eligible
      // set is reachable either way. The cost is duplicated MDS unlink load
      // and ENOENT races between the two executors, not wider deletion. Closing
      // it properly means an abort flag the per-claim loop checks between
      // claims, which belongs in the sweep rather than in this call site:
      // tracked as PEN-5216, which also carries what the executor reports on
      // an ENOENT race with a second executor -- read as a failure, that would
      // make a successful reclaim look broken.
      superviseLeased("isolation-reclaim-sweep", () =>
        startIsolationReclaimSweep(
          db,
          config.isolationReclaimSweepIntervalMinutes * 60 * 1000,
          {
            template: {
              namespace,
              image: self.identity.image,
              // No `serviceAccountName`: the executor needs no API access, and
              // the manifest already sets `automountServiceAccountToken: false`.
              // The rest is inherited from a pod that is demonstrably
              // schedulable here -- without the selector, the toleration and
              // the pull secret the Job is admitted and then sits Pending until
              // its deadline, which reports as a timeout rather than as the
              // manifest problem it is.
              ...(self.identity.imagePullPolicy
                ? { imagePullPolicy: self.identity.imagePullPolicy }
                : {}),
              ...(self.identity.imagePullSecrets
                ? { imagePullSecrets: self.identity.imagePullSecrets }
                : {}),
              ...(self.identity.nodeSelector ? { nodeSelector: self.identity.nodeSelector } : {}),
              ...(self.identity.tolerations ? { tolerations: self.identity.tolerations } : {}),
            },
            port: port.port,
            selfClaimName: self.identity.claimName,
            maxAgeDays: config.isolationWorkspaceReaperMaxAgeDays,
            maxClaimsPerTick: config.isolationReclaimSweepMaxClaimsPerTick,
            maxDeletes: config.isolationWorkspaceReaperMaxDeletesPerTick,
            dryRun: config.isolationReclaimSweepDryRun,
          },
        ),
      );
    }
  }

  // Terminal-run pod-log sweeper (BLO-48193). Worker-tier singleton. Reaps
  // `<runId>.pod.ndjson` the adapter never unlinked because its owner died
  // (restart, eviction, OOM). Default-on: it deletes only files the adapter
  // would itself have deleted, and only those written after its backlog
  // cutoff — see the module header for the three gates.
  if (config.paperclipNodeRole !== "api") {
    const { startPodLogSweeper } = await import("./services/pod-log-sweeper.js");
    superviseLeased("pod-log-sweeper", () => startPodLogSweeper(db as any, 60 * 60 * 1000));
  }

  // issues.last_activity_at drift repair (BLO-51379). Moved out of migration
  // 0270, where it held activity_log's insert lock for ~35 min in prod. One
  // pass of short autocommit batches per lease acquisition; idempotent.
  // ponytail: re-scans every issue each time the lease is (re)acquired; add a
  // completion marker if that scan ever shows up in DB load.
  if (config.paperclipNodeRole !== "api") {
    superviseLeased("issues-last-activity-drift-repair", () => {
      let stopped = false;
      void repairIssuesLastActivityDrift(db as any, {
        shouldStop: () => stopped,
        onBatchError: (err, afterId) =>
          logger.warn({ err, afterId }, "issues.last_activity_at drift repair batch failed; skipped"),
      })
        .then((result) => {
          // PEN-5385: this log line was, until now, the ONLY record that a pass
          // ran — emitted once at lease acquisition, so on a long-lived leader
          // it sits at the head of the log where `--tail` cannot reach it, and
          // confirming a single pass took a Loki head query. Publish the same
          // result as a scrape; `repaired` is the drifted-row count at the
          // moment the pass began.
          //
          // Logged FIRST and the metric write contained: this `.then` shares a
          // `.catch` with the repair itself, so an exception from the metrics
          // registry would otherwise be reported as "drift repair pass failed"
          // — the one misreading that would send a reader hunting a repair
          // that in fact succeeded.
          logger.info(result, "issues.last_activity_at drift repair pass finished");
          // Only a pass that ran to completion is published. The repair's loop
          // exits BOTH on exhausting the table and on `shouldStop()`, and it
          // returns the same shape either way -- so a pass cut short by lease
          // loss would otherwise publish its partial counts beside a fresh
          // completion timestamp. That is exactly the fail-open the help text
          // on these gauges tells a reader they prevent: `repaired 0` from a
          // pass that covered a tenth of the table, carrying a timestamp that
          // says it finished a moment ago, is indistinguishable from a real
          // all-clear. Leaving the previous pass's values standing is correct
          // -- they are stale, and the completion timestamp says so.
          //
          // `stopped` is read here rather than at the loop's exit, so a pass
          // that finished the table moments before the lease went away is also
          // withheld. That race is resolved deliberately in this direction:
          // under-publishing costs one stale timestamp, over-publishing costs
          // the distinction the whole family is built on.
          try {
            if (!recordIssuesLastActivityDriftRepairPass(result, { stopped })) {
              logger.info(
                result,
                "issues.last_activity_at drift repair pass stopped early; metrics not published",
              );
            }
          } catch (err) {
            logger.warn({ err }, "issues.last_activity_at drift repair metrics publish failed");
          }
        })
        .catch((err) => logger.error({ err }, "issues.last_activity_at drift repair pass failed"));
      return () => {
        stopped = true;
      };
    });
  }

  // cost_events run->project attribution repair (PEN-5937). Fills the column
  // `costs/by-project` now reads instead of rebuilding attribution from
  // `activity_log` per request. Deliberately NOT in the
  // `cost_events_run_project_attribution` migration: the
  // derivation reads activity_log, so in a migration transaction it is the
  // BLO-51377 shape that froze activity_log writes for ~35 min. Short
  // autocommit batches, idempotent via the `attributed_project_at` watermark.
  //
  // PERIODIC, not once per lease acquisition. The forward writer
  // (`resolveLedgerScopeForRun`) covers only the rows it writes, and rows that
  // never get a watermark keep arriving: `POST /companies/:id/cost-events`
  // takes a `heartbeatRunId` and writes no attribution, a replica on the old
  // image writes none during a roll, and this repair itself defers rows whose
  // run is still in flight. Each of those is MISATTRIBUTED by `by-project`
  // until a pass reaches it: since PEN-6084 a NULL effective project is
  // bucketed as unattributed rather than dropped, so the spend is still
  // reported -- just against no project instead of the one that incurred it.
  // At once-per-lease those rows would sit in that bucket until the next
  // deploy or failover. A drained pass is one scan of
  // `cost_events_unattributed_idx`, the partial
  // index that holds exactly the rows still awaiting a watermark, and reads no
  // activity_log row at all.
  if (config.paperclipNodeRole !== "api") {
    superviseLeased("cost-events-project-attribution-repair", () =>
      startCostEventProjectAttributionRepair(db as any, 15 * 60 * 1000, {
        onBatchError: (err, afterId) =>
          logger.warn({ err, afterId }, "cost_events project attribution batch failed; skipped"),
        onPassComplete: (result) =>
          logger.info(result, "cost_events project attribution pass finished"),
        onPassError: (err) =>
          logger.error({ err }, "cost_events project attribution pass failed"),
      }),
    );
  }

  // Human-gated ageing digest (BLO-29420). Worker-tier singleton. BLO-19130's
  // ageing module shipped as 683 lines of tested pure functions with zero
  // production importers, so the escalation it describes had never fired once;
  // this block is the seam that runs it. Each pass recomputes the digest from
  // the human clock and refreshes one durable, human-assigned row in place —
  // no row per fire, and an unchanged body writes nothing.
  if (config.humanGatedDigestEnabled && config.paperclipNodeRole !== "api") {
    const { startHumanGatedDigestSweep } = await import(
      "./services/human-gated-ageing-digest.js"
    );
    logger.info(
      {
        intervalMinutes: config.humanGatedDigestIntervalMinutes,
        periodDays: config.humanGatedDigestPeriodDays,
      },
      "Human-gated ageing digest enabled (BLO-29420)",
    );
    // BLO-46694: lease holder only.
    superviseLeased("human-gated-digest-sweep", () =>
      startHumanGatedDigestSweep(db, config.humanGatedDigestIntervalMinutes * 60 * 1000, {
        periodDays: config.humanGatedDigestPeriodDays,
      }),
    );
  }

  // Open-PR review-state reconciler (BLO-30259). Worker-tier singleton. Feeds
  // the digest's second producer: it polls each discovered repo's open PRs for
  // pending review requests and submitted reviews and persists them, so the
  // producer itself is a pure DB read. The split is required, not stylistic —
  // producer collection runs inside the per-company digest transaction with the
  // advisory lock held, and a GitHub call there would serialise every company's
  // digest behind GitHub latency and rate limits.
  //
  // Gated on GitHub App credentials for the same reason as the approval-gate
  // reconciler below: without them every probe is unreadable and the sweep is a
  // no-op that would otherwise log once per pass.
  if (config.prReviewStateReconcilerEnabled && config.paperclipNodeRole !== "api") {
    const { githubAppCredentialsConfigured } = await import("./services/github-app-auth.js");
    if (!githubAppCredentialsConfigured()) {
      logger.warn(
        "Open-PR review-state reconciler disabled: GitHub App credentials are not configured (BLO-30259)",
      );
    } else {
      const { startPrReviewStateReconciler } = await import(
        "./services/pr-review-state-reconciler.js"
      );
      logger.info(
        {
          intervalMinutes: config.prReviewStateReconcilerIntervalMinutes,
          maxPullRequestsPerRepo: config.prReviewStateMaxPullRequestsPerRepo,
        },
        "Open-PR review-state reconciler enabled (BLO-30259)",
      );
      // BLO-46694: lease holder only.
      superviseLeased(
        "pr-review-state-reconciler",
        () =>
          startPrReviewStateReconciler(
            db,
            config.prReviewStateReconcilerIntervalMinutes * 60 * 1000,
            { maxPullRequests: config.prReviewStateMaxPullRequestsPerRepo },
          ),
        // PEN-6750: the other 360-minute GitHub reader. A different minute from
        // `merged-pr-reconciler` on purpose -- same interval, so a shared minute
        // is a shared tick instant for the life of the process.
        { startPhase: PR_REVIEW_STATE_RECONCILER_TICK_PHASE },
      );
    }
  }

  // Approval-gate reconciler (BLO-29359). Closes board approval cards whose
  // external GitHub gate has terminated and announces the death on every linked
  // issue. Worker-tier only and idempotent: each close re-checks that the card is
  // still undecided, so a human decision landing mid-sweep always wins. Requires
  // GitHub App credentials — without them every lookup defers and the sweep is a
  // no-op, so it is gated on them rather than logging once per pass.
  if (config.approvalGateReconcilerEnabled && config.paperclipNodeRole !== "api") {
    const { githubAppCredentialsConfigured } = await import("./services/github-app-auth.js");
    if (!githubAppCredentialsConfigured()) {
      logger.warn(
        "Approval-gate reconciler disabled: GitHub App credentials are not configured (BLO-29359)",
      );
    } else {
      const { startApprovalGateReconciler } = await import("./services/approval-gate-reconciler.js");
      logger.info(
        { intervalMinutes: config.approvalGateReconcilerIntervalMinutes },
        "Approval-gate reconciler enabled (BLO-29359)",
      );
      // BLO-46694: lease holder only.
      superviseLeased(
        "approval-gate-reconciler",
        () =>
          startApprovalGateReconciler(db, config.approvalGateReconcilerIntervalMinutes * 60 * 1000),
        // PEN-6750: a 10-minute loop cannot dodge the exhausted band -- six
        // ticks an hour put two of them inside any 20-minute window -- so this
        // buys stagger against `terminal-gate-reconciler`, not budget.
        { startPhase: APPROVAL_GATE_RECONCILER_TICK_PHASE },
      );
    }
  }
  // Terminal-gate reconciler (BLO-27515). Worker-tier singleton. Re-reads the
  // pull-request gates a *terminated* monitor declared (`gateSignals`), so a
  // gate that resolves after the monitor's last poll — because the convergence
  // guard stopped re-arming, or because an outage killed the run that would
  // have — is observed board-side instead of waiting for an assignee run that
  // may never be dispatched. Records the outcome as a comment; deliberately
  // dispatches nothing and closes nothing.
  //
  // Gated on GitHub App credentials for the same reason as the two reconcilers
  // above: without them every gate read fails closed as `gate_read_failed` and
  // nothing can ever resolve, while the candidate scan still runs every pass —
  // and unlike the siblings it logs nothing on the unresolved path, so an inert
  // sweep would be silent.
  if (config.terminalGateReconcilerEnabled && config.paperclipNodeRole !== "api") {
    const { githubAppCredentialsConfigured } = await import("./services/github-app-auth.js");
    if (!githubAppCredentialsConfigured()) {
      logger.warn(
        "Terminal-gate reconciler disabled: GitHub App credentials are not configured (BLO-27515)",
      );
    } else {
      const { startTerminalGateReconciler } = await import(
        "./services/terminal-gate-reconciler.js"
      );
      logger.info(
        { intervalMinutes: config.terminalGateReconcilerIntervalMinutes },
        "Terminal-gate reconciler enabled (BLO-27515)",
      );
      // BLO-46694: lease holder only.
      superviseLeased(
        "terminal-gate-reconciler",
        () =>
          startTerminalGateReconciler(
            db,
            config.terminalGateReconcilerIntervalMinutes * 60 * 1000,
          ),
        // PEN-6750: staggered against `approval-gate-reconciler`.
        { startPhase: TERMINAL_GATE_RECONCILER_TICK_PHASE },
      );
    }
  }

  // Heap-snapshot diagnostics (PEN-3631). Worker tier only, for the same reason
  // backups are: this writes one large file per trigger, and replicas racing
  // would multiply both the stop-the-world pause and the disk cost.
  //
  // The trigger is a sentinel file rather than an HTTP route because the volume
  // this writes to is already shared read-write with every agent pod, so it
  // works as the control channel too — no new listener, no new auth surface.
  //
  // NOTE the gate: the tier check is the outer condition and
  // `heapSnapshotEnabled` only guards *capture*. Retention runs either way.
  // A snapshot serialises every reachable string, including the secrets
  // loadConfig() reads out of the environment, and the worker shares both the
  // volume and its uid with every agent pod — so no file mode separates the
  // readers and the file's lifetime is the only control left. When the prune
  // lived inside the feature flag (as this first shipped), switching capture
  // off stopped the sweep with it: the moment an operator believes the exposure
  // ended was the moment it became permanent. (CTO review, PEN-3631.)
  //
  // BLO-46694: deliberately NOT lease-gated. Capture is per-process by nature
  // (each pod snapshots its own heap), and the retention prune is idempotent
  // deletes over a shared directory, so two pods pruning at once only race to
  // remove the same files; `keep` stays a directory-wide cap either way.
  if (config.paperclipNodeRole !== "api") {
    // Config carries each of these in the unit its env var is written in, so
    // the bounds key can match the field name (see NUMERIC_SETTING_BOUNDS).
    // The conversion to the ms/bytes the service works in happens here.
    const heapSnapshotConfig = {
      dir: config.heapSnapshotDir,
      keep: config.heapSnapshotKeep,
      minFreeBytes: config.heapSnapshotMinFreeGb * 1024 * 1024 * 1024,
      autoThresholdBytes: config.heapSnapshotThresholdMb * 1024 * 1024,
      autoMinIntervalMs: config.heapSnapshotAutoMinIntervalMinutes * 60 * 1000,
      sentinelMinIntervalMs: config.heapSnapshotSentinelMinIntervalMinutes * 60 * 1000,
      maxAgeMs: config.heapSnapshotMaxAgeMinutes * 60 * 1000,
    };
    const heapSnapshotPollIntervalMs = config.heapSnapshotPollIntervalSeconds * 1000;
    // Resolved before the state literal so the failure has somewhere to be
    // reported from. `seedLastAutoSnapshotAtMs` never throws, which is the whole
    // reason it exists: this read is the only one on this path that runs ABOVE
    // the `config.heapSnapshotEnabled` branch below, so it is reached on every
    // worker boot including every deployment that never enabled the feature.
    // Read bare, an unreadable snapshot directory rejected startServer() — which
    // is invoked as `void startServer().catch(() => process.exit(1))` — and so
    // crash-looped the worker tier over a switched-off diagnostic.
    //
    // The seed is directory-wide, not this-replica's-history: it reads the
    // newest stamp any writer left, so a peer replica's capture — or this
    // replica's own sentinel-driven one — also spaces THIS replica's automatic
    // trigger. The claim is ReadWriteMany, so that is reachable, and it is the
    // behaviour we want: `keep` is a directory-wide cap for the same reason, and
    // the thing being rate-limited is captures landing on one volume, not
    // captures originating in one process. "Cross-restart spacing" below names
    // the route this was written for, not the only one it covers. Inert in the
    // shipped config, where the threshold is unset and the automatic arm never
    // reaches the spacing check at all. (Ally review suggestion, PEN-3631.)
    const autoSnapshotSeed = seedLastAutoSnapshotAtMs(heapSnapshotConfig.dir);
    if (autoSnapshotSeed.readError !== null) {
      logger.error(
        { err: autoSnapshotSeed.readError, snapshotDir: heapSnapshotConfig.dir },
        "Heap snapshot directory could not be read at startup — the automatic trigger's cross-restart spacing is " +
          "unseeded for this boot, so the first automatic capture after a restart is unthrottled and may land close " +
          "enough to its predecessor that the retained pair is not hours apart",
      );
    }

    const heapSnapshotState: {
      lastAutoSnapshotAtMs: number | null;
      lastSentinelSnapshotAtMs: number | null;
    } = {
      // Seeded from the volume, not from null. This limiter is the only thing
      // holding the retained pair hours apart, and it lives in process memory —
      // so a worker that OOM-restarts and re-grows past the threshold inside
      // `autoMinIntervalMs` would otherwise capture again immediately and, at
      // `keep: 2`, prune the hours-older half it was accumulating. The crash
      // cycle would set the spacing instead of the interval, silently: only
      // `prunedCount` moves, and `findConcurrentSnapshotWriters` cannot see it
      // because a restart's predecessor wrote before our start and the
      // successor shares no pid with it. (Ally review, PEN-3631.)
      //
      // The seed reads the whole directory, so on the ReadWriteMany claim a peer
      // replica's capture throttles this one's first automatic capture too. That
      // is intended rather than incidental: `keep` is a directory-wide cap, so
      // peer captures are what this replica's would be pruned against, and
      // spacing only against our own would let two replicas restart into a pair
      // minutes apart — the exact outcome the seed exists to prevent.
      lastAutoSnapshotAtMs: autoSnapshotSeed.stampMs,
      // Left null deliberately: a human request after a restart should be
      // honoured promptly. See `newestHeapSnapshotStampMs`.
      lastSentinelSnapshotAtMs: null,
    };

    const sweepHeapSnapshots = (): void => {
      // Capture off ⇒ retain nothing. Ageing out via maxAgeMs bounds the window
      // while it is open; disabling the flag is the operator closing it, and the
      // snapshots go then. DEVELOPING.md carries the ordering this imposes:
      // retrieve the pair BEFORE flipping the flag off.
      const keep = heapSnapshotSweepKeep(config.heapSnapshotEnabled, heapSnapshotConfig.keep);
      try {
        const removed = pruneHeapSnapshots(
          heapSnapshotConfig.dir,
          keep,
          heapSnapshotConfig.maxAgeMs,
        );
        if (removed.length > 0) {
          logger.warn(
            {
              snapshotDir: heapSnapshotConfig.dir,
              removed,
              keep,
              maxAgeMs: heapSnapshotConfig.maxAgeMs,
              captureEnabled: config.heapSnapshotEnabled,
            },
            "Pruned heap snapshots",
          );
        }
      } catch (err) {
        logger.error({ err, snapshotDir: heapSnapshotConfig.dir }, "Heap snapshot prune failed");
      }
    };

    if (config.heapSnapshotEnabled) {
      // Create the directory now so the sentinel has somewhere to land; otherwise
      // there would be no way to request the first snapshot. Only when capture is
      // on — a disabled feature should not materialise a directory, and the sweep
      // below treats a missing one as nothing to do.
      //
      // Guarded for the same reason the sweep is: this runs inside startServer(),
      // which is invoked as `void startServer().catch(() => process.exit(1))`, so
      // an unhandled EACCES/EIO/ESTALE here is not a failed diagnostic — it is a
      // boot crash-loop. The shared CephFS claim every agent pod also mounts rw
      // makes a transient one entirely ordinary. Capture will fail later and say
      // so; nothing in this block may reject startup.
      try {
        ensureHeapSnapshotDir(heapSnapshotConfig.dir);
      } catch (err) {
        logger.error(
          { err, snapshotDir: heapSnapshotConfig.dir },
          "Heap snapshot directory could not be created — capture is enabled but the sentinel has nowhere to land, " +
            "so requests will not be honoured until this is resolved",
        );
      }

      logger.warn(
        {
          snapshotDir: heapSnapshotConfig.dir,
          sentinel: path.join(heapSnapshotConfig.dir, HEAP_SNAPSHOT_SENTINEL_BASENAME),
          keep: heapSnapshotConfig.keep,
          maxAgeMs: heapSnapshotConfig.maxAgeMs,
          autoThresholdBytes: heapSnapshotConfig.autoThresholdBytes,
          sentinelMinIntervalMs: heapSnapshotConfig.sentinelMinIntervalMs,
          pollIntervalMs: heapSnapshotPollIntervalMs,
        },
        "Heap snapshot diagnostics ENABLED — each trigger pauses this process for seconds and writes a multi-gigabyte file " +
          "containing EVERY STRING ON THIS PROCESS'S HEAP IN PLAINTEXT, including the secrets read from the environment " +
          "(GitHub App private key, agent JWT signing secret, database URL, webhook and provider tokens). Anyone who can read " +
          "the snapshot directory can recover them, and where that directory is a shared volume no file mode prevents it. " +
          "Treat every capture as a credential-exposure event with a rotation decision attached.",
      );

      if (heapSnapshotConfig.maxAgeMs <= heapSnapshotConfig.autoMinIntervalMs) {
        logger.warn(
          {
            maxAgeMs: heapSnapshotConfig.maxAgeMs,
            autoMinIntervalMs: heapSnapshotConfig.autoMinIntervalMs,
          },
          "PAPERCLIP_HEAP_SNAPSHOT_MAX_AGE_MINUTES is not greater than the automatic snapshot interval — the older half of a " +
            "diff pair can expire before the newer half is taken, leaving nothing to diff",
        );
      }
    }

    // Sweep once at startup, whether or not capture is enabled, then on every
    // poll. This is what makes "flag off" end the exposure rather than freeze it.
    sweepHeapSnapshots();

    // Measured after the sweep, so the count reported and the decision to keep
    // polling both reflect what actually survived it.
    //
    // Counts `.partial` leftovers as well as completed files. A partial holds
    // the same plaintext secrets (writeHeapSnapshot serialises incrementally),
    // and an OOM *during* the write is this feature's own documented failure
    // mode — so the case most likely to strand one was the case this check used
    // to be blind to. (Ally review Important 1, PEN-3631.)
    //
    // Guarded like the sweep above it. This is on the *default* path — the
    // branch runs only when capture is disabled — and is reached on every boot
    // once the directory exists, i.e. after the documented enable → capture →
    // retrieve → disable cycle. Read bare, a directory this process cannot read
    // turned a switched-off diagnostic into a rejected startServer() and so into
    // a crash-loop. On failure the residual state is *unknown*, which is
    // deliberately resolved towards keeping the poll armed: the poll's own sweep
    // is itself guarded, so retrying costs nothing, while assuming the volume is
    // clear would silently abandon credential-bearing files. (Ally review,
    // PEN-3631.)
    let residualSnapshots: { completed: string[]; partial: string[] } = {
      completed: [],
      partial: [],
    };
    let residualSnapshotsUnreadable = false;
    if (!config.heapSnapshotEnabled) {
      try {
        residualSnapshots = listResidualHeapSnapshots(heapSnapshotConfig.dir);
      } catch (err) {
        residualSnapshotsUnreadable = true;
        logger.error(
          { err, snapshotDir: heapSnapshotConfig.dir },
          "Heap snapshot directory could not be read at startup — residual snapshot state is unknown. Assuming files " +
            "may remain and keeping the sweep poll armed; these would contain this process's secrets in plaintext",
        );
      }
    }
    const residualSnapshotCount =
      residualSnapshots.completed.length + residualSnapshots.partial.length;
    const heapSnapshotPlan = planHeapSnapshotStartup({
      captureEnabled: config.heapSnapshotEnabled,
      // Unknown is treated as "something may be there", so the poll stays armed
      // and keeps retrying the sweep rather than concluding the volume is clear.
      residualSnapshotCount: residualSnapshotsUnreadable ? 1 : residualSnapshotCount,
    });

    if (heapSnapshotPlan.warnResidualSnapshots && !residualSnapshotsUnreadable) {
      logger.warn(
        {
          snapshotDir: heapSnapshotConfig.dir,
          count: residualSnapshotCount,
          completed: residualSnapshots.completed,
          partial: residualSnapshots.partial,
          // Each list is newest-first, so its last entry is its oldest. Reported
          // per category rather than as one "oldest" across both, which could
          // only be right by accident — the two are retired by different bounds.
          oldestCompleted: residualSnapshots.completed[residualSnapshots.completed.length - 1],
          oldestPartial: residualSnapshots.partial[residualSnapshots.partial.length - 1],
        },
        "Heap snapshot capture is DISABLED and snapshot files remain on disk — these contain this process's secrets in " +
          "plaintext, and an unfinished '.partial' contains them just as a completed one does. With capture off the sweep " +
          "retains no completed snapshot, so any listed under 'completed' survived an unlink; a '.partial' may instead have " +
          "been spared because it is still inside its abandonment window, and the poll below will collect it once it ages " +
          "out. The poll keeps retrying either way, but remove them by hand if this warning persists.",
      );
    }

    if (heapSnapshotPlan.poll) {
      heapSnapshotPollInterval = setInterval(() => {
        // Checked before anything else, including the sweep. Clearing the handle
        // in shutdown() covers the common case; this covers a callback that had
        // already entered the queue when the signal arrived, and keeps the
        // guarantee local rather than resting on there being no `await` between
        // the signal handler and the clear. See heapSnapshotPollInterval.
        if (heapSnapshotPollStopped) return;
        // Deliberately synchronous. writeHeapSnapshot is stop-the-world anyway, so
        // there is nothing to yield to, and keeping it on one tick means a poll can
        // never overlap its own predecessor.
        //
        // Retention first and unconditionally: when capture is off this poll is
        // running *only* to retry a deletion the startup sweep could not make.
        sweepHeapSnapshots();
        if (!heapSnapshotPlan.capture) return;
        try {
          const decision = decideHeapSnapshot(heapSnapshotConfig, heapSnapshotState);

          // Emit before the early return below. A sentinel that was claimed and
          // then declined has already *deleted* the request file, and that file
          // is the only feedback this interface has — so without this the
          // operator sees their request vanish with no snapshot and no log, and
          // cannot tell it apart from one that was honoured.
          const sentinelLog = describeSentinelOutcome(
            decision,
            heapSnapshotConfig,
            heapSnapshotState,
          );
          if (sentinelLog !== null) {
            logger[sentinelLog.level](sentinelLog.data, sentinelLog.message);
          }

          if (decision.trigger === null) return;

          // Stamp the trigger before attempting, not after, for the same reason
          // the sentinel is consumed before attempting: a snapshot that fails for
          // a persistent reason (a full volume, a dying heap) would otherwise be
          // retried on every single poll.
          if (decision.trigger === "threshold") {
            heapSnapshotState.lastAutoSnapshotAtMs = Date.now();
          } else {
            heapSnapshotState.lastSentinelSnapshotAtMs = Date.now();
          }

          const result = takeHeapSnapshot(heapSnapshotConfig, decision.trigger);

          // `keep` is a cap over the directory, not over this process, and the
          // directory is on a volume every pod mounts. A second live writer
          // means each round fills every slot and the prune above has just
          // taken the previous round out — so the pair stops spanning hours and
          // becomes one instant across processes, which is not a diff. It fails
          // silently otherwise: only `prunedCount` moves. Checked here rather
          // than at startup because this is the moment the eviction actually
          // happens. (Ally review, PEN-3631.)
          //
          // Above the skipped-guard below, not after it, because multiple
          // writers against the shared claim are exactly what fills the volume:
          // once that happens every capture returns `insufficient-free-space`,
          // and a detector on the success path alone would go quiet at the one
          // moment it has something to say. The operator would see repeated
          // "Heap snapshot skipped" with no hint a peer is responsible. Its
          // input is `listHeapSnapshots`, equally readable after a refusal.
          //
          // `performance.timeOrigin` is this process's start as epoch ms. A
          // dead predecessor cannot have written after it, which is what keeps
          // a restart-spanning diff pair — the deliverable — out of the
          // warning without assuming anything about how far apart its halves
          // land. It sees only *foreign* pids: the single-process routes to the
          // same collapsed pair are bounded in `decideHeapSnapshot` and by the
          // startup seed of `lastAutoSnapshotAtMs` instead.
          try {
            const concurrent = findConcurrentSnapshotWriters(listHeapSnapshots(heapSnapshotConfig.dir), {
              pid: process.pid,
              startedAtMs: performance.timeOrigin,
            });
            if (concurrent !== null) {
              logger.warn(
                {
                  snapshotDir: heapSnapshotConfig.dir,
                  pids: concurrent.pids,
                  newestStampAt: new Date(concurrent.newestStampMs).toISOString(),
                  selfPid: process.pid,
                  keep: heapSnapshotConfig.keep,
                },
                "Another process wrote heap snapshots into this directory while this one was running — 'keep' is a " +
                  "directory-wide cap, so each round evicts the previous one and the retained snapshots are different processes " +
                  "at one instant rather than one process hours apart, which cannot be diffed. Raise " +
                  "PAPERCLIP_HEAP_SNAPSHOT_KEEP to at least writers x desired-pairs, or give each writer its own directory",
              );
            }
          } catch (err) {
            // Advisory only — never let the detector fail the capture it is
            // reporting on, nor the poll that has retention work still to do.
            logger.debug({ err }, "Concurrent heap snapshot writer check failed");
          }

          if ("skipped" in result) {
            logger.error({ ...result, trigger: decision.trigger }, "Heap snapshot skipped");
            return;
          }
          logger.warn(
            {
              snapshotFile: result.filePath,
              sizeBytes: result.sizeBytes,
              heapUsedBytes: result.heapUsedBytes,
              durationMs: result.durationMs,
              prunedCount: result.prunedCount,
              trigger: result.trigger,
              expiresAtMs: Date.now() + heapSnapshotConfig.maxAgeMs,
            },
            "Heap snapshot written — contains this process's secrets in plaintext; retrieve, then treat as a credential exposure",
          );
        } catch (err) {
          logger.error({ err, snapshotDir: heapSnapshotConfig.dir }, "Heap snapshot failed");
        }
      }, heapSnapshotPollIntervalMs);
    }
  }
  
  // Wait for external adapters to finish loading before accepting requests.
  // Without this, adapter type validation (assertKnownAdapterType) would
  // reject valid external adapter types during the startup loading window.
  const { waitForExternalAdapters } = await import("./adapters/registry.js");
  await waitForExternalAdapters();

  // Reconcile the agent-creation picker to the declaratively-configured adapter
  // set (PAPERCLIP_ADAPTERS). Must run after external adapters are loaded so the
  // known-adapter list is complete. Fail loud on misconfig (a declared adapter
  // with no implementation), consistent with the execution-policy bootstrap:
  // log the structured error, then rethrow to fail startup.
  try {
    reconcileAdapterAvailability(parseAdapterRegistryEnv());
  } catch (err) {
    logger.error({ err }, "failed to reconcile adapter availability from PAPERCLIP_ADAPTERS");
    throw err;
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off("error", onError);
      rejectListen(err);
    };

    server.once("error", onError);
    server.listen(listenPort, config.host, () => {
      server.off("error", onError);
      logger.info(`Server listening on ${config.host}:${listenPort}`);
      if (process.env.PAPERCLIP_OPEN_ON_LISTEN === "true") {
        const openHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
        const url = `http://${openHost}:${listenPort}`;
        void import("open")
          .then((mod) => mod.default(url))
          .then(() => {
            logger.info(`Opened browser at ${url}`);
          })
          .catch((err) => {
            logger.warn({ err, url }, "Failed to open browser on startup");
          });
      }
        printStartupBanner({
          bind: config.bind,
          host: config.host,
          deploymentMode: config.deploymentMode,
        deploymentExposure: config.deploymentExposure,
        authReady,
        requestedPort: requestedListenPort,
        listenPort,
        uiMode,
        db: startupDbInfo,
        migrationSummary,
        heartbeatSchedulerEnabled: config.heartbeatSchedulerEnabled,
        heartbeatSchedulerIntervalMs: config.heartbeatSchedulerIntervalMs,
        databaseBackupEnabled: config.databaseBackupEnabled,
        databaseBackupIntervalMinutes: config.databaseBackupIntervalMinutes,
        databaseBackupRetentionDays: config.databaseBackupRetentionDays,
        databaseBackupDir: config.databaseBackupDir,
      });

      const boardClaimUrl = getBoardClaimWarningUrl(config.host, listenPort);
      if (boardClaimUrl) {
        const red = "\x1b[41m\x1b[30m";
        const yellow = "\x1b[33m";
        const reset = "\x1b[0m";
        console.log(
          [
            `${red}  BOARD CLAIM REQUIRED  ${reset}`,
            `${yellow}This instance was previously local_trusted and still has local-board as the only admin.${reset}`,
            `${yellow}Sign in with a real user and open this one-time URL to claim ownership:${reset}`,
            `${yellow}${boardClaimUrl}${reset}`,
            `${yellow}If you are connecting over Tailscale, replace the host in this URL with your Tailscale IP/MagicDNS name.${reset}`,
          ].join("\n"),
        );
      }

      resolveListen();
    });
  });

  // Audit the configured lifecycle hook commands against this image (BLO-28782).
  // These commands live in instance settings, not code, so a refactor that
  // deletes the module they point at leaves build + tests green and the hook
  // silently dead — that is exactly how `quotaExhaustedCmd` spent 44+ days
  // firing MODULE_NOT_FOUND across 11 agents. Non-fatal and post-listen: a
  // dead hook must not stop the instance serving, it must stop being silent.
  //
  // Workers tier only, matching every other boot reconciler here. Two reasons
  // (BLO-28872 review): the worker is the tier that actually spawns the hook, so
  // its filesystem view is the authoritative one for a volume-mounted path; and
  // running on every replica of every tier multiplied the per-company activity
  // writes by the replica count on every boot — flooding, on a crashloop, the
  // exact operator surface this audit exists to make legible.
  if (config.paperclipNodeRole !== "api") {
    void auditConfiguredHookCommandsOnBoot({
      db: db as any,
      getGeneral: () => instanceSettingsService(db).getGeneral(),
      listCompanyIds: () => instanceSettingsService(db).listCompanyIds(),
    }).catch((err) => {
      logger.warn({ err }, "lifecycle hook command audit failed (non-fatal)");
    });
  }

  // Auto-install bundled plugins (idempotent — skips if already installed).
  // Skipped on the API tier: /api/plugins/install hits pluginWorkerManager
  // which is stubbed; the workers tier owns plugin installs.
  // BLO-46694: lease holder only, so two workers do not install concurrently.
  // Supervised, not checked once: on a rolling deploy the new pod boots as a
  // follower, and only a re-run on takeover installs a newly bundled plugin or
  // applies the upgrade half. The install is idempotent, so re-runs are safe.
  if (config.paperclipNodeRole !== "api") {
    superviseLeased("bundled-plugin-auto-install", () => {
      void autoInstallBundledPlugins(db as any, internalBootstrapToken).catch((err) => {
        logger.warn({ err }, "auto-install of bundled plugins failed (non-fatal)");
      });
    });
  } else {
    logger.info(
      { role: config.paperclipNodeRole },
      "skipping auto-install of bundled plugins (API tier — workers tier owns plugin lifecycle)",
    );
  }

  // Start Linear tunnel if Linear is connected and cloudflared is available.
  // The tunnel is a singleton outbound cloudflared process; running multiple
  // copies (one per API replica) would point Linear's webhooks at whichever
  // tunnel won the race. Worker tier owns this. BLO-46694: and only the
  // scheduler lease holder; a holder that loses the lease stops its tunnel.
  if (config.linearOAuthClientId && config.paperclipNodeRole !== "api") {
    superviseLeased("linear-tunnel", () => {
      // On lease loss only the tunnel is killed. The webhook is NOT deleted:
      // registration upserts one shared webhook id, so this holder deleting it
      // could delete the one the next holder has already repointed. The next
      // holder's upsert repoints it instead.
      let stopped = false;
      void (async () => {
        try {
          const { secretService } = await import("./services/index.js");
          const svc = secretService(db as any);
          const allCompanies = await (db as any).select().from(companies);
          const { findLinearTunnelTarget } = await import("./routes/linear-auth.js");
          const target = await findLinearTunnelTarget(
            db as any,
            allCompanies.map((company: { id: string }) => company.id),
            async (companyId) => {
              const linearSecret = await svc.getByName(companyId, "linear-oauth-token");
              return linearSecret ? svc.resolveSecretValue(companyId, linearSecret.id, "latest") : null;
            },
          );
          if (target && !stopped) {
            const { startLinearTunnel, stopLinearTunnel } = await import("./linear-tunnel.js");
            await startLinearTunnel({ port: listenPort, ...target });
            // Lost the lease while the tunnel was coming up.
            if (stopped) await stopLinearTunnel();
          }
        } catch (err) {
          logger.warn({ err }, "[linear-tunnel] skipped (not connected or cloudflared unavailable)");
        }
      })();
      return () => {
        stopped = true;
        void import("./linear-tunnel.js")
          .then(({ stopLinearTunnel }) => stopLinearTunnel())
          .catch((err) => logger.warn({ err }, "[linear-tunnel] stop on lease loss failed"));
      };
    });
  }

  {
    const shutdown = async (signal: "SIGINT" | "SIGTERM") => {
      logShutdownSignal(signal);
      logger.info({ signal }, "Shutdown signal received — beginning graceful drain");

      try {
        workerHeartbeat?.stopDispatch();
      } catch (err) {
        writeShutdownBreadcrumb(`heartbeat dispatch quiesce failed: ${err instanceof Error ? err.message : String(err)}`);
        logger.warn({ err }, "shutdown: failed to quiesce heartbeat dispatch");
      }

      heartbeatSchedulerStopped = true;
      if (heartbeatSchedulerInterval) {
        clearInterval(heartbeatSchedulerInterval);
        heartbeatSchedulerInterval = null;
      }
      if (heartbeatRecoveryChainWatchdogInterval) {
        clearInterval(heartbeatRecoveryChainWatchdogInterval);
        heartbeatRecoveryChainWatchdogInterval = null;
      }

      // Disarmed alongside the scheduler, and before the drain below, because a
      // heap snapshot is a synchronous multi-gigabyte stop-the-world write: one
      // fired during the drain can push the pod past its termination grace and
      // get it SIGKILLed with runs still in flight. The flag is set as well as
      // the handle cleared — see heapSnapshotPollInterval. (PEN-3631.)
      heapSnapshotPollStopped = true;
      if (heapSnapshotPollInterval) {
        clearInterval(heapSnapshotPollInterval);
        heapSnapshotPollInterval = null;
      }

      const heartbeatShutdown = await coordinateHeartbeatSchedulerShutdown({
        signal,
        prepareHotRestartShutdown,
        waitForHeartbeatSchedulerIdle,
        idleWaitTimeoutMs: HEARTBEAT_SCHEDULER_IDLE_WAIT_TIMEOUT_MS,
      });
      if (heartbeatShutdown.idleWaitTimedOut) {
        logger.warn(
          { signal, timeoutMs: HEARTBEAT_SCHEDULER_IDLE_WAIT_TIMEOUT_MS },
          "shutdown: heartbeat scheduler work still in flight at idle-wait deadline; releasing scheduler lease anyway (BLO-49596)",
        );
      }
      const skipHeartbeatDrain = heartbeatShutdown.hotRestart?.skipDrain === true;

      // BLO-43292. Released only AFTER the scheduler's in-flight work has
      // drained (`waitedForSchedulerIdle`), not when the tick is disarmed: the
      // last tick's gated work (sweeps, reconciliations, enqueues) is still
      // writing until then, and releasing earlier lets a survivor's next poll
      // acquire and tick concurrently — two writers, the thing this lease
      // exists to prevent. The renew timer keeps the lease held through that
      // drain, so nobody can take it over mid-write.
      //
      // The release is what makes a rolling restart cost one follower poll
      // rather than a full TTL: the replacement process is a new holder (the
      // holder id carries a per-process nonce) and would otherwise wait the
      // lease out. When the idle wait was skipped (hot restart), do NOT
      // release — let the TTL expire, trading handover speed for exclusion.
      // Best-effort either way: the holder logs and swallows a failed release.
      //
      // BLO-49596: the idle wait is bounded. Unbounded, a 145 s recovery pass
      // outlived the 120 s grace, the pod was SIGKILLed before this line, and
      // failover cost grace + TTL (~160 s). The chain now stops at SIGTERM, and
      // on the backstop timeout the lease is released anyway (speed over
      // exclusion for whatever single step is still running).
      // BLO-46694: stop the worker singletons before the lease can pass on.
      for (const stop of workerSingletonStops.splice(0)) stop();
      if (schedulerLease) {
        await schedulerLease.stop({
          release: heartbeatShutdown.waitedForSchedulerIdle || heartbeatShutdown.idleWaitTimedOut,
        });
        schedulerLease = null;
      }
      if (skipHeartbeatDrain) {
        logger.info(
          { signal, hotRestart: heartbeatShutdown.hotRestart },
          "hot-restart shutdown prepared; skipping heartbeat scheduler idle wait and graceful run drain",
        );
      } else if (heartbeatShutdown.preparationError) {
        logger.error(
          { err: heartbeatShutdown.preparationError, signal },
          "hot-restart shutdown preparation failed; falling back to graceful heartbeat run drain",
        );
      }

      if (!skipHeartbeatDrain) {
        try {
          const drainResult = await workerHeartbeat?.drainInFlightRunSetup?.();
          if (drainResult) {
            logger.info({ ...drainResult }, "shutdown: in-flight run setup drain complete");
          }
        } catch (err) {
          writeShutdownBreadcrumb(`drainInFlightRunSetup failed: ${err instanceof Error ? err.message : String(err)}`);
          logger.warn({ err }, "shutdown: drainInFlightRunSetup failed");
        }
      }

      // BLO-49139: step breadcrumbs (sync stderr, so they survive a SIGKILL at
      // the grace deadline) — the 10-28 rollout went silent after the setup
      // drain on paperclip-0 and nothing said which step hung.
      writeShutdownBreadcrumb(`step: sse drain (signal=${signal})`);
      try {
        const { sseRegistry } = await import("./services/sse-registry.js");
        await sseRegistry.drain({ timeoutMs: 25_000, reason: `shutdown:${signal}` });
      } catch (err) {
        writeShutdownBreadcrumb(`sseRegistry.drain failed: ${err instanceof Error ? err.message : String(err)}`);
        logger.warn({ err }, "sseRegistry.drain failed");
      }

      writeShutdownBreadcrumb(`step: server.close (signal=${signal})`);
      const closeErr = await closeServerBounded(server, 10_000, () =>
        writeShutdownBreadcrumb("server.close exceeded 10s; closing all connections"),
      );
      if (closeErr) logger.warn({ err: closeErr }, "server.close error");
      writeShutdownBreadcrumb(`step: server.close done (signal=${signal})`);

      const telemetryClient = getTelemetryClient();
      if (telemetryClient) {
        writeShutdownBreadcrumb(`step: telemetry flush (signal=${signal})`);
        telemetryClient.stop();
        await telemetryClient.flush();
      }

      if (!skipHeartbeatDrain && drainHeartbeatRunsForShutdown) {
        writeShutdownBreadcrumb(`step: heartbeat run drain (signal=${signal})`);
        try {
          const drain = await drainHeartbeatRunsForShutdown(signal);
          logger.info({ signal, drain }, "graceful heartbeat run drain complete");
        } catch (err) {
          logger.error({ err, signal }, "graceful heartbeat run drain failed");
        }
      }

      try {
        const { stopLinearTunnel } = await import("./linear-tunnel.js");
        let cleanupToken: string | undefined;
        // BLO-46694: under the lease the webhook is shared with the next
        // holder, which may already have repointed it; only kill the tunnel.
        if (!workerSingletonsLeased) try {
          const { secretService } = await import("./services/index.js");
          const svc = secretService(db as any);
          const allCompanies = await (db as any).select().from(companies);
          for (const company of allCompanies) {
            const secret = await svc.getByName(company.id, "linear-oauth-token");
            if (secret) {
              cleanupToken = await svc.resolveSecretValue(company.id, secret.id, "latest");
              break;
            }
          }
        } catch {
          // Best-effort cleanup token lookup.
        }
        await stopLinearTunnel(cleanupToken);
      } catch {
        // Best-effort tunnel shutdown.
      }

      const appShutdown = (app as { locals?: { paperclipShutdown?: () => void | Promise<void> } }).locals?.paperclipShutdown;
      await appShutdown?.();

      if (embeddedPostgres && embeddedPostgresStartedByThisProcess) {
        writeShutdownBreadcrumb(`stopping embedded PostgreSQL (signal=${signal})`);
        logger.info({ signal }, "Stopping embedded PostgreSQL");
        try {
          await embeddedPostgres?.stop();
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          writeShutdownBreadcrumb(`embedded PostgreSQL stop failed: ${errMsg}`);
          logger.error({ err }, "Failed to stop embedded PostgreSQL cleanly");
        }
      }

      await writeShutdownBreadcrumbsBounded([`handler complete; exiting (signal=${signal})`]);
      logger.info({ signal }, "Shutdown handler complete; exiting");

      // Flush pino's async buffer before process.exit. Otherwise the trailing
      // log lines (and any straggler writes from the drain/close steps) are
      // dropped when libuv stops, making post-mortem debugging blind.
      try {
        (logger as unknown as { flush?: (cb?: () => void) => void }).flush?.();
      } catch { /* best effort */ }
      // Flush buffered OTel spans before the process goes away; without this
      // await the exporter's final batch is dropped on exit.
      await shutdownInstrumentation();

      // A fatal error can arrive while shutdown is draining. Once active, the
      // crash guard owns process exit; wait for its bounded breadcrumb path so
      // this graceful continuation cannot truncate the crash stack or exit line.
      const crashExit = mainProcessCrashGuard?.waitForCrashExit();
      if (crashExit) {
        await crashExit;
        return;
      }
      process.exit(process.exitCode ?? 0);
    };

    // `on`, not `once`, plus a guard (BLO-49139). With `once`, a library that
    // re-raises the signal finds no listener left and the default action kills
    // the process mid-drain. The vendored k8s adapters did exactly that, so the
    // worker never got past the first await of this handler.
    let shutdownStarted = false;
    const onShutdownSignal = (signal: "SIGINT" | "SIGTERM") => {
      if (shutdownStarted) {
        writeShutdownBreadcrumb(`${signal} received again; shutdown already in progress`);
        return;
      }
      shutdownStarted = true;
      void shutdown(signal);
    };
    // SIGINT stays `once` so a second Ctrl-C in dev still force-quits.
    process.once("SIGINT", () => onShutdownSignal("SIGINT"));
    process.on("SIGTERM", () => onShutdownSignal("SIGTERM"));
  }

  return {
    server,
    host: config.host,
    listenPort,
    apiUrl: configuredApiUrl,
    databaseUrl: activeDatabaseConnectionString,
  };
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(resolve(entry)).href === metaUrl;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  // BLO-19722: install the crash guard at the process entrypoint, before
  // `startServer()` is even called.
  //
  // Why here and not inside `startServer()`. Without a handler, an unhandled
  // async throw killed the worker with a bare stack — the motivating case is
  // the postgres.js null-socket write (porsager/postgres#1154), thrown from a
  // `setImmediate` callback inside the driver, where no `try`/`catch` of ours
  // can reach it. One transient null socket took down the whole supervisor.
  //
  // `startServer()` is the wrong home for it on two counts. It is exported and
  // called repeatedly in-process by the test suite (16 times in
  // `server-startup-feedback-export.test.ts` alone), so installing there
  // accumulates a `process` listener pair per call — and, far worse, arms a
  // real `process.exit(1)` inside the test runner, where a single late-handled
  // promise rejection would kill the worker mid-suite and surface as an
  // unrelated flake. Installing under `isMainModule` means tests that import
  // this module never arm it, while the deployed worker (`node dist/index.js`)
  // always does. It also covers strictly more: everything `startServer()` does
  // before its own body reached the old install point is now guarded too.
  //
  // `installWorkerCrashGuard` attaches crash-time run marking, so this worker's
  // in-flight runs are terminalized with a reason naming the crash instead of
  // being rediscovered minutes later as `job_missing` (BLO-19722 AC 2/3). The
  // hook resolves the heartbeat service lazily — it does not exist yet at this
  // point — which is why `process-crash-guard.ts` keeps no dependency edge on
  // the heartbeat service and receives the behaviour by injection instead.
  mainProcessCrashGuard = installWorkerCrashGuard();

  void startServer().catch((err) => {
    logger.error({ err }, "Paperclip server failed to start");
    process.exit(1);
  });
}
