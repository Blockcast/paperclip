/**
 * @fileoverview Plugin management REST API routes
 *
 * This module provides Express routes for managing the complete plugin lifecycle:
 * - Listing and filtering plugins by status
 * - Installing plugins from npm or local paths
 * - Uninstalling plugins (soft delete or hard purge)
 * - Enabling/disabling plugins
 * - Running health diagnostics
 * - Upgrading plugins
 * - Retrieving UI slot contributions for frontend rendering
 * - Discovering and executing plugin-contributed agent tools
 *
 * Most routes require board-level authentication, and sensitive instance-wide
 * mutations such as install/upgrade require instance-admin privileges.
 * Plugin tool discovery and execution routes allow both board and agent access.
 *
 * @module server/routes/plugins
 * @see doc/plugins/PLUGIN_SPEC.md for the full plugin specification
 */

import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Router } from "express";
import type { Request, Response } from "express";
import { and, desc, eq, gte, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  companies,
  heartbeatRuns,
  pluginLogs,
  plugins,
  pluginState,
  pluginWebhookDeliveries,
  projects,
} from "@paperclipai/db";
import type {
  PluginApiRouteDeclaration,
  PluginStatus,
  PaperclipPluginManifestV1,
  PluginBridgeErrorCode,
  PluginLauncherRenderContextSnapshot,
} from "@paperclipai/shared";
import {
  PLUGIN_STATUSES,
} from "@paperclipai/shared";
import { pluginRegistryService } from "../services/plugin-registry.js";
import { pluginLifecycleManager } from "../services/plugin-lifecycle.js";
import {
  getPluginUiContributionMetadata,
  listMissingDeclaredPluginEntrypoints,
  pluginLoader,
  REPO_ROOT,
} from "../services/plugin-loader.js";
import { logActivity } from "../services/activity-log.js";
import { logger } from "../middleware/logger.js";
import { maskHeaders } from "../middleware/http-log-policy.js";
import { recordPluginWebhookDeliveryRejected } from "../services/metrics.js";
import { sseRegistry, writeSseFrame } from "../services/sse-registry.js";
import { publishGlobalLiveEvent } from "../services/live-events.js";
import { issueService } from "../services/issues.js";
import type { PluginJobScheduler } from "../services/plugin-job-scheduler.js";
import type { PluginJobStore } from "../services/plugin-job-store.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import type { PluginStreamBus } from "../services/plugin-stream-bus.js";
import type { PluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { ToolGatewayHttpError, type ToolGatewayService } from "../services/tool-gateway.js";
import type { PluginPerformActionActorContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import {
  assertAuthenticated,
  assertBoard,
  assertBoardOrAgent,
  assertBoardOrgAccess,
  assertCompanyAccess,
  assertInstanceAdmin,
  getActorInfo,
} from "./authz.js";
import { validateInstanceConfig } from "../services/plugin-config-validator.js";
import {
  collectPluginConfigSecretValues,
  maskPluginConfigJson,
  mergeMaskedPluginConfig,
  redactSecretValuesDeep,
  redactSecretValuesFromText,
} from "../services/plugin-config-masking.js";
import {
  findLocalFolderDeclaration,
  getStoredLocalFolders,
  inspectPluginLocalFolder,
  requireLocalFolderDeclaration,
  setStoredLocalFolder,
} from "../services/plugin-local-folders.js";
import {
  extractSecretRefBindingsFromConfig,
} from "../services/plugin-secrets-handler.js";
import { secretService } from "../services/secrets.js";
import { badRequest, forbidden, notFound, unauthorized, unprocessable } from "../errors.js";
import { registerPluginHolderForwardRoutes, registerWorkerTierProxyRoutes } from "./worker-tier-proxy.js";

/** UI slot declaration extracted from plugin manifest */
type PluginUiSlotDeclaration = NonNullable<NonNullable<PaperclipPluginManifestV1["ui"]>["slots"]>[number];
/** Launcher declaration extracted from plugin manifest */
type PluginLauncherDeclaration = NonNullable<PaperclipPluginManifestV1["launchers"]>[number];

/**
 * Normalized UI contribution for frontend slot host consumption.
 * Only includes plugins in 'ready' state with non-empty slot declarations.
 */
type PluginUiContribution = {
  pluginId: string;
  pluginKey: string;
  displayName: string;
  version: string;
  updatedAt: string;
  /**
   * Relative path within the plugin's UI directory to the entry module
   * (e.g. `"index.js"`). The frontend constructs the full import URL as
   * `/_plugins/${pluginId}/ui/${uiEntryFile}`.
   */
  uiEntryFile: string;
  slots: PluginUiSlotDeclaration[];
  launchers: PluginLauncherDeclaration[];
};

/** Request body for POST /api/plugins/install */
interface PluginInstallRequest {
  /** npm package name (e.g., @paperclip/plugin-linear) or local path */
  packageName: string;
  /** Target version for npm packages (optional, defaults to latest) */
  version?: string;
  /** True if packageName is a local filesystem path */
  isLocalPath?: boolean;
  /**
   * Repoint an already-installed plugin to a new local path/packageName
   * (in-place metadata update, no worker restart). Only valid alongside
   * `isLocalPath: true`. Used by the kkroo bundled-plugin bootstrap to fix
   * packageName drift between an in-image bundle and the registry row.
   */
  force?: boolean;
}

interface AvailableBundledPlugin {
  packageName: string;
  pluginKey: string;
  displayName: string;
  description: string;
  localPath: string;
  tag: "example" | "first-party";
  experimental: boolean;
  hasBuiltEntrypoints: boolean;
}

/** Response body for GET /api/plugins/:pluginId/health */
interface PluginHealthCheckResult {
  pluginId: string;
  status: string;
  healthy: boolean;
  checks: Array<{
    name: string;
    passed: boolean;
    message?: string;
  }>;
  lastError?: string;
}

interface PluginErrorAlert {
  alertname: "PaperclipPluginError";
  severity: "page";
  pluginId: string;
  pluginKey: string;
  status: "error";
  lastError: string | null;
  summary: string;
  description: string;
  updatedAt: string;
}

/**
 * A scheduled plugin job whose most recent runs all failed (BLO-20957 AC #3).
 * The plugin worker itself may be perfectly healthy — `status: "ready"` — so
 * this is a distinct alert shape from {@link PluginErrorAlert} rather than a
 * variant of it, and it is the surfaced signal for a job that structurally
 * cannot obtain the company scope it needs (e.g. zero configured companies
 * for a plugin whose job requires one) instead of only an ERROR log line.
 */
interface PluginScheduledJobFailingAlert {
  alertname: "PaperclipPluginScheduledJobFailing";
  severity: "page";
  pluginId: string;
  pluginKey: string;
  jobId: string;
  jobKey: string;
  /**
   * The tenant whose runs are failing, or `null` for an instance-scoped run.
   * Streaks are computed per `(jobId, companyId)` since the BLO-20957
   * per-company fan-out, so an alert without this is not actionable: the
   * responder cannot tell which of six tenants is broken.
   */
  companyId: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  summary: string;
  description: string;
}

type PluginHealthAlert = PluginErrorAlert | PluginScheduledJobFailingAlert;

/**
 * Minimum number of consecutive `failed` runs a scheduled job needs before
 * `/plugins/alerts/plugin-health` reports it as firing (BLO-20957 AC #3).
 * 3 tolerates one transient blip (a timeout, a momentary DB hiccup) while
 * still catching a structurally broken job — one denied every tick — well
 * before an operator would notice it any other way.
 */
const SCHEDULED_JOB_FAILURE_STREAK_THRESHOLD = 3;

type RagHealthPluginError = {
  id: string;
  pluginKey: string;
  status: "error";
  lastError: string | null;
  updatedAt: string;
};

type RagHealthGbrainBucket = {
  status: string;
  count: number;
};

/** UUID v4 regex used for plugin ID route resolution. */
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PLUGIN_API_BODY_LIMIT_BYTES = 1_000_000;
const PLUGIN_ACTION_RPC_TIMEOUT_MS = 15 * 60 * 1_000;
const DEFAULT_RAG_HEALTH_WINDOW_DAYS = 7;
/**
 * `Retry-After` advertised when webhook ingestion rejects a delivery because the
 * plugin is not ready. Long enough that a stuck plugin is not hot-looped by its
 * senders, short enough that a normal restart re-delivers promptly.
 */
const WEBHOOK_NOT_READY_RETRY_AFTER_SECONDS = 30;

// Slack slash commands and interactions carry a short-lived reply address and trigger id,
// (and the legacy verification `token`), either as fields or inside a JSON string field. The worker still gets the real body.
const SENDER_REPLY_FIELD = /"(response_url|trigger_id|token)"\s*:\s*"(?:[^"\\]|\\.)*"/g;
export function maskDeliveryPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(payload), (key, value) =>
    key === "response_url" || key === "trigger_id" || (key === "token" && typeof value === "string")
      ? "[Redacted]"
      : typeof value === "string"
        ? value.replace(SENDER_REPLY_FIELD, '"$1":"[Redacted]"')
        : value,
  );
}
/**
 * Narrow an untrusted `handleWebhook` RPC result into the disposition fields the
 * 200 response body carries (BLO-38643).
 *
 * The value crosses a JSON-RPC boundary from a separate worker process, so it is
 * validated rather than trusted: anything that is not a well-formed
 * `PluginWebhookResult` yields `{}` and the response omits the fields entirely.
 *
 * That omission is deliberate and is the safe direction. A plugin that does not
 * report leaves its sender exactly as informed as before this change — whereas
 * defaulting to `{accepted: 0}` would report every such delivery as dropped, and
 * defaulting to `{accepted: 1}` would invent the acceptance this exists to make
 * trustworthy. Absent means unknown; it never means delivered.
 */
export function webhookDisposition(result: unknown): { accepted?: number; rejected?: string } {  if (!result || typeof result !== "object") return {};
  const { accepted, rejected } = result as Record<string, unknown>;
  if (typeof accepted !== "number" || !Number.isFinite(accepted) || accepted < 0) return {};
  // `rejected` is only valid alongside `accepted: 0` (PluginWebhookResult). A
  // reason contradicted by a non-zero count is dropped, never the count.
  if (typeof rejected === "string") return accepted === 0 ? { accepted, rejected } : { accepted };
  return { accepted };
}
/**
 * Non-`ready` plugin statuses webhook ingestion answers as *terminal* (410).
 * Everything else that is not `ready` is treated as recoverable and answers
 * 503 + `Retry-After`.
 *
 * This is a denylist on purpose, and the direction matters more than the
 * contents. `plugins.status` is `text().$type<PluginStatus>()`
 * (`packages/db/src/schema/plugins.ts`) — a compile-time brand over an
 * unconstrained column, with no PG enum and no CHECK behind it. So the set of
 * values that can actually arrive here is open, not closed: a rolling deploy
 * where a newer pod writes a status an older image has never heard of is
 * enough. An allowlist of retryable statuses would send every such unknown
 * down the 410 path and destroy the payload — reintroducing exactly the
 * BLO-28659 failure mode behind a narrower door. With a denylist, an
 * unrecognised status *delays* alerts instead of dropping them, and staying
 * safe requires no maintenance.
 *
 * `uninstalled` is terminal because soft delete keeps the row for 30 days
 * (`DELETE /plugins/:pluginId` without `purge`) and the resolution path does
 * not filter by status, so a catch-all `!== "ready"` would answer
 * `503 + Retry-After` for a deliberately removed plugin until the purge.
 * Senders would requeue forever with no action able to clear it. Getting back
 * to `ready` from `uninstalled` requires a *reinstall* — a new lifecycle, not
 * a retry — so the endpoint is genuinely gone and says so.
 *
 * `disabled` is deliberately *not* terminal: an operator disabling a plugin
 * for maintenance is exactly the person who wants the deliveries made during
 * the window to land once they re-enable it, and `enable` restores the same
 * row. The cost is honest — a plugin left disabled for a long time keeps
 * `AlertmanagerWebhookNotificationsFailing` lit — but that alarm has a real
 * operator action that clears it, which is the line this partition draws.
 *
 * Adding a status here converts delayed alerts into destroyed ones for that
 * status. Exported so the regression suite can pin the membership rather than
 * assert the enum against itself.
 *
 * @see BLO-28659 — why readiness is retryable at all
 */
export const WEBHOOK_TERMINAL_PLUGIN_STATUSES = new Set<PluginStatus>(["uninstalled"]);
const MEMORY_PLUGIN_KEYWORDS = ["gbrain", "hindsight", "memory", "plugin-secrets"] as const;

type RagHealthHour = { hour: string; runs: number; stateRows: number; succeeded: number };
type RagHealthBucketCacheEntry = {
  result: RagHealthGbrainBucket[];
  /** Per-hour coverage (check 3b), driven from heartbeat_runs so zero-row hours appear. */
  hourly?: RagHealthHour[];
  /** Skipped rows whose note says the agent has no gbrain OAuth client, per agent. */
  oauthNoClientSkips?: Array<{ agentId: string; count: number }>;
  ts: number;
  loading: boolean;
  /** Set by a failed refresh; holds off the next attempt for one TTL. */
  failedAt?: number;
};
export const ragHealthBucketCache = new Map<string, RagHealthBucketCacheEntry>();
const RAG_HEALTH_CACHE_TTL_MS = 5 * 60 * 1000;
// Two core statements of up to 180 s each, plus the wait for a pool connection; the no-client count gets the rest.
const RAG_HEALTH_REFRESH_DEADLINE_MS = 10 * 60 * 1000;
// Bounds a company's backlog. The default window is exempt, so a sweep of `days` cannot crowd it out.
const RAG_HEALTH_MAX_PENDING_WINDOWS = 4;
/** Each company's refresh chain: one aggregation at a time, other windows wait their turn. */
export const ragHealthRefreshQueue = new Map<string, { tail: Promise<void>; pending: number; resumeAt: number }>();
const PLUGIN_SCOPED_API_RESPONSE_HEADER_ALLOWLIST = new Set([
  "cache-control",
  "etag",
  "last-modified",
  "x-request-id",
]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXPERIMENTAL_BUNDLED_PLUGIN_PACKAGE_NAMES = new Set([
  "@paperclipai/plugin-llm-wiki",
  "@paperclipai/plugin-modal",
  "@paperclipai/plugin-workspace-diff",
]);
/**
 * Cached bundled-plugin discovery. Static metadata (name, key, display, paths)
 * is expensive to compute and never changes at runtime, so it is cached. The
 * `hasBuiltEntrypoints` flag is filesystem state that flips when a plugin is
 * auto-built on install, so it is recomputed per request in `listBundledPlugins`
 * rather than cached.
 */
type DiscoveredBundledPlugin = {
  entry: Omit<AvailableBundledPlugin, "hasBuiltEntrypoints">;
  packageRoot: string;
  pkgJson: Record<string, unknown>;
};
let bundledPluginsCache: Promise<DiscoveredBundledPlugin[]> | null = null;

function titleCasePluginName(packageName: string): string {
  const localName = packageName.split("/").pop() ?? packageName;
  return localName
    .replace(/^paperclip-plugin-/, "")
    .replace(/^plugin-/, "")
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

async function fileExists(filePath: string): Promise<boolean> {
  return access(filePath).then(() => true, () => false);
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function findPackageJsonFiles(root: string, maxDepth = 4): Promise<string[]> {
  if (!(await fileExists(root))) return [];

  const packageJsonFiles: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;

    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const entryPath = path.join(dir, entry.name);

      if (entry.isFile() && entry.name === "package.json") {
        packageJsonFiles.push(entryPath);
      } else if (entry.isDirectory()) {
        await walk(entryPath, depth + 1);
      }
    }
  };

  await walk(root, 0);
  return packageJsonFiles;
}

function manifestSourcePath(packageRoot: string, pkgJson: Record<string, unknown>): string | null {
  const paperclipPlugin = pkgJson.paperclipPlugin;
  if (
    !paperclipPlugin
    || typeof paperclipPlugin !== "object"
    || Array.isArray(paperclipPlugin)
  ) {
    return null;
  }

  const manifestPath = (paperclipPlugin as Record<string, unknown>).manifest;
  if (typeof manifestPath !== "string") return null;

  const sourcePath = manifestPath
    .replace(/^\.\/dist\//, "./src/")
    .replace(/\.js$/, ".ts");
  return path.resolve(packageRoot, sourcePath);
}

function firstStringLiteral(source: string, key: string): string | null {
  const match = source.match(
    new RegExp(`${key}:\\s*(?:"([^"]*)"|'([^']*)'|\`([^\`]*)\`)`, "s"),
  );
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

async function bundledPluginMetadata(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
): Promise<{ pluginKey?: string; displayName?: string; description?: string }> {
  const sourcePath = manifestSourcePath(packageRoot, pkgJson);
  if (!sourcePath || !(await fileExists(sourcePath))) return {};

  try {
    const source = await readFile(sourcePath, "utf8");
    const pluginId = source
      .match(/(?:export\s+)?const\s+PLUGIN_ID\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/)
      ?.slice(1)
      .find(Boolean)
      ?? firstStringLiteral(source, "id")
      ?? null;
    return {
      pluginKey: pluginId ?? undefined,
      displayName: firstStringLiteral(source, "displayName") ?? undefined,
      description: firstStringLiteral(source, "description") ?? undefined,
    };
  } catch {
    return {};
  }
}

function isExperimentalBundledPlugin(packageRoot: string, packageName: string): boolean {
  return (
    EXPERIMENTAL_BUNDLED_PLUGIN_PACKAGE_NAMES.has(packageName)
    || packageRoot.includes(`${path.sep}sandbox-providers${path.sep}`)
    || packageName.includes("sandbox")
  );
}

async function discoverBundledPlugins(): Promise<DiscoveredBundledPlugin[]> {
  const pluginRoot = path.resolve(REPO_ROOT, "packages/plugins");
  const bundledPlugins: DiscoveredBundledPlugin[] = [];
  for (const packageJsonPath of await findPackageJsonFiles(pluginRoot)) {
    const packageRoot = path.dirname(packageJsonPath);
    const pkgJson = await readJsonFile(packageJsonPath);
    const paperclipPlugin = pkgJson?.paperclipPlugin;
    if (
      !pkgJson
      || !paperclipPlugin
      || typeof paperclipPlugin !== "object"
      || Array.isArray(paperclipPlugin)
    ) {
      continue;
    }

    const packageName = pkgJson.name;
    if (typeof packageName !== "string" || packageName.length === 0) continue;

    const metadata = await bundledPluginMetadata(packageRoot, pkgJson);
    const tag = packageRoot.includes(`${path.sep}examples${path.sep}`) ? "example" : "first-party";
    bundledPlugins.push({
      entry: {
        packageName,
        pluginKey: metadata.pluginKey ?? packageName,
        displayName: metadata.displayName ?? titleCasePluginName(packageName),
        description: metadata.description
          ?? `Bundled Paperclip plugin from ${path.relative(REPO_ROOT, packageRoot)}.`,
        localPath: packageRoot,
        tag,
        experimental: isExperimentalBundledPlugin(packageRoot, packageName),
      },
      packageRoot,
      pkgJson,
    });
  }

  return bundledPlugins.sort((left, right) => {
    if (left.entry.tag !== right.entry.tag) return left.entry.tag === "first-party" ? -1 : 1;
    return left.entry.displayName.localeCompare(right.entry.displayName);
  });
}

async function listBundledPlugins(): Promise<AvailableBundledPlugin[]> {
  bundledPluginsCache ??= discoverBundledPlugins().catch((error: unknown) => {
    bundledPluginsCache = null;
    throw error;
  });
  const discovered = await bundledPluginsCache;
  // Recompute the filesystem-dependent flag per request so a plugin auto-built
  // during install is no longer reported as missing its entrypoints.
  return discovered.map(({ entry, packageRoot, pkgJson }) => ({
    ...entry,
    hasBuiltEntrypoints: listMissingDeclaredPluginEntrypoints(packageRoot, pkgJson).length === 0,
  }));
}

/**
 * Resolve a plugin by either database ID or plugin key.
 *
 * Lookup order:
 * - UUID-like IDs: getById first, then getByKey.
 * - All non-UUID values: getByKey only, never getById. The persisted plugin
 *   ID column is a PostgreSQL UUID, so probing it with keys such as
 *   "acme.plugin" raises a database cast error before a key lookup can happen.
 *
 * @param registry - The plugin registry service instance
 * @param pluginId - Either a database UUID or plugin key (manifest id)
 * @returns Plugin record or null if not found
 */
async function resolvePlugin(
  registry: ReturnType<typeof pluginRegistryService>,
  pluginId: string,
) {
  const isUuid = UUID_REGEX.test(pluginId);

  if (!isUuid) {
    return registry.getByKey(pluginId);
  }

  const byId = await registry.getById(pluginId);
  if (byId) return byId;

  return registry.getByKey(pluginId);
}

/**
 * Optional dependencies for plugin job scheduling routes.
 *
 * When provided, job-related routes (list jobs, list runs, trigger job) are
 * mounted. When omitted, the routes return 501 Not Implemented.
 */
export interface PluginRouteJobDeps {
  /** The job scheduler instance. */
  scheduler: PluginJobScheduler;
  /** The job persistence store. */
  jobStore: PluginJobStore;
}

/**
 * Optional dependencies for plugin webhook routes.
 *
 * When provided, the webhook ingestion route is enabled. When omitted,
 * webhook POST requests return 501 Not Implemented.
 */
export interface PluginRouteWebhookDeps {
  /** The worker manager for dispatching handleWebhook RPC calls. */
  workerManager: PluginWorkerManager;
}

/**
 * Optional dependencies for plugin tool routes.
 *
 * When provided, tool discovery and execution routes are enabled.
 * When omitted, the tool routes return 501 Not Implemented.
 */
export interface PluginRouteToolDeps {
  /** The tool dispatcher for listing and executing plugin tools. */
  toolDispatcher: PluginToolDispatcher;
}

/**
 * Optional dependencies for plugin UI bridge routes.
 *
 * When provided, the getData and performAction bridge proxy routes are enabled,
 * allowing plugin UI components to communicate with their worker backend via
 * `usePluginData()` and `usePluginAction()` hooks.
 *
 * @see PLUGIN_SPEC.md §13.8 — `getData`
 * @see PLUGIN_SPEC.md §13.9 — `performAction`
 * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
 */
export interface PluginRouteBridgeDeps {
  /** The worker manager for dispatching getData/performAction RPC calls. */
  workerManager: PluginWorkerManager;
  /** Optional stream bus for SSE push from worker to UI. */
  streamBus?: PluginStreamBus;
}

export interface PluginRouteToolGatewayDeps {
  toolGateway: ToolGatewayService;
}

interface PluginScopedApiRequest {
  routeKey: string;
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string | string[]>;
  body: unknown;
  actor: {
    actorType: "user" | "agent";
    actorId: string;
    agentId?: string | null;
    userId?: string | null;
    runId?: string | null;
  };
  companyId: string;
  headers: Record<string, string>;
}

interface PluginScopedApiResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

/** Request body for POST /api/plugins/tools/execute */
interface PluginToolExecuteRequest {
  /** Fully namespaced tool name (e.g., "acme.linear:search-issues"). */
  tool: string;
  /** Parameters matching the tool's declared JSON Schema. */
  parameters?: unknown;
  /**
   * Agent run context when invoked from an in-platform agent run. External
   * board/MCP callers may omit it or supply only a companyId.
   */
  runContext?: unknown;
}

/** Both lists exclude the hour the snapshot was taken in: it was partial then (BLO-37478), and runs bucket by started_at while state rows bucket by updated_at. */
export function ragHealthZeroHours(hourly: RagHealthHour[] | undefined, snapshotTs: number) {
  if (!hourly) return { zeroCoverageHours: null, zeroSuccessHours: null };
  const inflight = new Date(snapshotTs).toISOString().slice(0, 13).replace("T", " ");
  const done = hourly.filter((h) => h.hour < inflight);
  return {
    zeroCoverageHours: done.filter((h) => h.runs > 0 && h.stateRows === 0).map((h) => h.hour),
    zeroSuccessHours: done.filter((h) => h.stateRows > 0 && h.succeeded === 0).map((h) => h.hour),
  };
}

export function refreshRagHealthBuckets(
  db: Db,
  companyId: string,
  days: number,
  cacheKey: string,
): Promise<void> {
  const entry = ragHealthBucketCache.get(cacheKey);
  // `loading` covers queued as well as running, so a window is queued at most once.
  if (entry?.loading || Date.now() - (entry?.failedAt ?? 0) < RAG_HEALTH_CACHE_TTL_MS) return Promise.resolve();
  const queue = ragHealthRefreshQueue.get(companyId) ?? { tail: Promise.resolve(), pending: 0, resumeAt: 0 };
  // A skipped window is left unmarked, so a later request can queue it.
  if (queue.pending >= RAG_HEALTH_MAX_PENDING_WINDOWS && days !== DEFAULT_RAG_HEALTH_WINDOW_DAYS) {
    logger.info({ cacheKey }, "rag-health window refresh skipped: queue full");
    return Promise.resolve();
  }
  ragHealthBucketCache.set(cacheKey, { result: entry?.result ?? [], hourly: entry?.hourly, oauthNoClientSkips: entry?.oauthNoClientSkips, ts: entry?.ts ?? 0, loading: true });
  queue.pending += 1;
  queue.tail = queue.tail
    .then(async () => {
      // A failure pauses the whole company. Waiting windows keep their turn, so none is starved.
      const wait = queue.resumeAt - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (!(await loadRagHealthBuckets(db, companyId, days, cacheKey))) {
        queue.resumeAt = Date.now() + RAG_HEALTH_CACHE_TTL_MS;
      }
    })
    .finally(() => { queue.pending -= 1; });
  ragHealthRefreshQueue.set(companyId, queue);
  return queue.tail;
}

/** Never rejects: a rejection would stall the company's refresh chain. Returns false on failure. */
async function loadRagHealthBuckets(db: Db, companyId: string, days: number, cacheKey: string): Promise<boolean> {
  // Snapshot time = when the reads began, so an hour in flight at start is never judged complete.
  const startedAt = Date.now();
  const since = new Date(startedAt - days * 24 * 60 * 60 * 1000);
  // A query that never settles is abandoned here; its late result is ignored.
  let timer: NodeJS.Timeout | undefined;
  let abandoned = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      reject(new Error("rag-health refresh deadline exceeded"));
    }, RAG_HEALTH_REFRESH_DEADLINE_MS);
  });
  // The deadline cannot cancel the transaction, so stop it from starting another query.
  const stopIfAbandoned = () => {
    if (abandoned) throw new Error("rag-health refresh abandoned");
  };
  // Set once the core reads are in, so the optional no-client count cannot discard them.
  let core: {
    statusRows: Array<{ hour: string; status: string; count: number }>;
    runsPerHour: Array<{ hr: string; runs: number }>;
  } | undefined;
  try {
    const run = db.transaction(async (tx) => {
      stopIfAbandoned();
      // SET LOCAL overrides the role-level 30 s statement_timeout for this
      // transaction only. The TOAST'd value_json aggregation can take ~115 s
      // on large datasets; 180 s gives comfortable headroom.
      await tx.execute(sql`SET LOCAL statement_timeout = '180s'`);
      const gbrainStatus = sql<string>`coalesce(${pluginState.valueJson}->>'status', 'missing')`;
      const hour = sql<string>`to_char(${pluginState.updatedAt} at time zone 'UTC', 'YYYY-MM-DD HH24')`;
      const runsPerHour = await tx.execute(sql`
        select to_char(started_at at time zone 'UTC', 'YYYY-MM-DD HH24') as hr, count(*)::int as runs
        from heartbeat_runs where company_id = ${companyId} and started_at >= ${since.toISOString()}::timestamptz
        group by 1`);
      stopIfAbandoned();
      const statusRows = await tx
        .select({ hour, status: gbrainStatus, count: sql<number>`count(*)::int` })
        .from(pluginState)
        .innerJoin(heartbeatRuns, and(
          eq(pluginState.scopeKind, "run"),
          eq(pluginState.stateKey, "gbrain-context"),
          sql`${pluginState.scopeId}::uuid = ${heartbeatRuns.id}`,
        ))
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          gte(pluginState.updatedAt, since),
        ))
        .groupBy(hour, gbrainStatus)
        .orderBy(hour, gbrainStatus);
      core = { statusRows, runsPerHour: runsPerHour as unknown as Array<{ hr: string; runs: number }> };
      stopIfAbandoned();
      // A separate query so only the small skipped rows have their note read.
      const noClientRows = await tx.execute(sql`
        select ${heartbeatRuns.agentId} as agent_id, count(*)::int as count
        from ${pluginState}
        inner join ${heartbeatRuns} on ${pluginState.scopeId}::uuid = ${heartbeatRuns.id}
        where ${pluginState.stateKey} = 'gbrain-context' and ${pluginState.scopeKind} = 'run'
          and ${pluginState.valueJson}->>'status' = 'skipped'
          and ${pluginState.valueJson}->>'note' like '%gbrain OAuth: no client configured for agentId %'
          and ${pluginState.updatedAt} >= ${since.toISOString()}::timestamptz
          and ${heartbeatRuns.companyId} = ${companyId}
        group by 1 order by 1`);
      const oauthNoClientSkips = (noClientRows as unknown as Array<{ agent_id: string; count: number }>)
        .map((r) => ({ agentId: r.agent_id, count: Number(r.count) }));
      return { ...core, oauthNoClientSkips };
    });
    const rows = await Promise.race([deadline, run]).catch((err: unknown) => {
      if (!core) throw err;
      logger.warn({ err, cacheKey }, "rag-health no-client count failed");
      return { ...core, oauthNoClientSkips: undefined };
    });
    const totals = new Map<string, number>();
    const hours = new Map<string, RagHealthHour>();
    // Union of both sides: an hour with runs but zero state rows must still appear.
    for (const r of rows.runsPerHour) hours.set(r.hr, { hour: r.hr, runs: Number(r.runs), stateRows: 0, succeeded: 0 });
    for (const r of rows.statusRows) {
      const status = String(r.status);
      totals.set(status, (totals.get(status) ?? 0) + Number(r.count));
      const h = hours.get(r.hour) ?? { hour: r.hour, runs: 0, stateRows: 0, succeeded: 0 };
      h.stateRows += Number(r.count);
      if (status === "ok" || status === "empty" || status === "island") h.succeeded += Number(r.count);
      hours.set(r.hour, h);
    }
    ragHealthBucketCache.set(cacheKey, {
      result: [...totals].sort(([a], [b]) => (a < b ? -1 : 1)).map(([status, count]): RagHealthGbrainBucket => ({ status, count })),
      hourly: [...hours.values()].sort((a, b) => (a.hour < b.hour ? -1 : 1)),
      oauthNoClientSkips: rows.oauthNoClientSkips,
      ts: startedAt,
      loading: false,
      // A failed no-client count still publishes, but pauses like any failed refresh.
      failedAt: rows.oauthNoClientSkips === undefined ? Date.now() : undefined,
    });
    return true;
  } catch (err) {
    logger.warn({ err, cacheKey }, "rag-health bucket refresh failed");
    const cur = ragHealthBucketCache.get(cacheKey);
    if (cur) ragHealthBucketCache.set(cacheKey, { ...cur, loading: false, failedAt: Date.now() });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create Express router for plugin management API.
 *
 * Routes provided:
 *
 * | Method | Path | Description |
 * |--------|------|-------------|
 * | GET | /plugins | List all plugins (optional ?status= filter) |
 * | GET | /plugins/ui-contributions | Get UI slots from ready plugins |
 * | GET | /plugins/:pluginId | Get single plugin by ID or key |
 * | POST | /plugins/install | Install from npm or local path |
 * | DELETE | /plugins/:pluginId | Uninstall (optional ?purge=true) |
 * | POST | /plugins/:pluginId/enable | Enable a plugin |
 * | POST | /plugins/:pluginId/disable | Disable a plugin |
 * | GET | /plugins/:pluginId/health | Run health diagnostics |
 * | POST | /plugins/:pluginId/upgrade | Upgrade to newer version |
 * | GET | /plugins/:pluginId/jobs | List jobs for a plugin |
 * | GET | /plugins/:pluginId/jobs/:jobId/runs | List runs for a job |
 * | POST | /plugins/:pluginId/jobs/:jobId/trigger | Manually trigger a job |
 * | POST | /plugins/:pluginId/webhooks/:endpointKey | Receive inbound webhook |
 * | GET | /plugins/tools | List all available plugin tools |
 * | GET | /plugins/tools?pluginId=... | List tools for a specific plugin |
 * | POST | /plugins/tools/execute | Execute a plugin tool |
 * | GET | /plugins/:pluginId/config | Get current plugin config |
 * | POST | /plugins/:pluginId/config | Save (upsert) plugin config |
 * | POST | /plugins/:pluginId/config/test | Test config via validateConfig RPC |
 * | POST | /plugins/:pluginId/bridge/data | Proxy getData to plugin worker |
 * | POST | /plugins/:pluginId/bridge/action | Proxy performAction to plugin worker |
 * | POST | /plugins/:pluginId/data/:key | Proxy getData to plugin worker (key in URL) |
 * | POST | /plugins/:pluginId/actions/:key | Proxy performAction to plugin worker (key in URL) |
 * | GET | /plugins/:pluginId/bridge/stream/:channel | SSE stream from worker to UI |
 * | GET | /plugins/:pluginId/dashboard | Aggregated health dashboard data |
 *
 * **Route Ordering Note:** Static routes (like /ui-contributions, /tools) must be
 * registered before parameterized routes (like /:pluginId) to prevent Express from
 * matching them as a plugin ID.
 *
 * @param db - Database connection instance
 * @param jobDeps - Optional job scheduling dependencies
 * @param webhookDeps - Optional webhook ingestion dependencies
 * @param toolDeps - Optional tool dispatcher dependencies
 * @param bridgeDeps - Optional bridge proxy dependencies for getData/performAction
 * @param workerProxy - Optional API/worker-split routing. When the process
 *   runs as the API tier (`nodeRole === "api"`) and a worker-tier URL is
 *   configured, worker-dependent plugin routes reverse-proxy to the worker
 *   tier instead of hitting the throwing API-tier stub manager.
 * @returns Express router with plugin routes mounted
 */
export function pluginRoutes(
  db: Db,
  loader: ReturnType<typeof pluginLoader>,
  jobDeps?: PluginRouteJobDeps,
  webhookDeps?: PluginRouteWebhookDeps,
  toolDeps?: PluginRouteToolDeps,
  bridgeDeps?: PluginRouteBridgeDeps,
  workerProxy?: {
    nodeRole: "api" | "worker" | "all";
    workersInternalUrl: string | null;
    /** Worker tier: URL of the scheduler lease holder, or null to serve locally (BLO-47803). */
    resolvePluginHolderUrl?: () => Promise<string | null>;
  },
  toolGatewayDeps?: PluginRouteToolGatewayDeps,
) {
  const router = Router();

  // API tier: forward worker-dependent plugin routes to the worker tier
  // before any real handler is registered, so Express matches the proxy
  // first. Without this, plugin lifecycle/bridge routes hit the API-tier
  // stub pluginWorkerManager and 503. See routes/worker-tier-proxy.ts.
  if (
    workerProxy?.nodeRole === "api" &&
    workerProxy.workersInternalUrl
  ) {
    registerWorkerTierProxyRoutes(router, workerProxy.workersInternalUrl);
  } else if (workerProxy?.resolvePluginHolderUrl) {
    registerPluginHolderForwardRoutes(router, workerProxy.resolvePluginHolderUrl);
  }

  const registry = pluginRegistryService(db);
  const lifecycle = pluginLifecycleManager(db, {
    loader,
    workerManager: bridgeDeps?.workerManager ?? webhookDeps?.workerManager,
  });
  const issuesSvc = issueService(db);

  function matchScopedApiRoute(route: PluginApiRouteDeclaration, method: string, requestPath: string) {
    if (route.method !== method) return null;
    const normalize = (value: string) => value.replace(/\/+$/, "") || "/";
    const routeSegments = normalize(route.path).split("/").filter(Boolean);
    const requestSegments = normalize(requestPath).split("/").filter(Boolean);
    if (routeSegments.length !== requestSegments.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < routeSegments.length; i += 1) {
      const routeSegment = routeSegments[i]!;
      const requestSegment = requestSegments[i]!;
      if (routeSegment.startsWith(":")) {
        params[routeSegment.slice(1)] = decodeURIComponent(requestSegment);
        continue;
      }
      if (routeSegment !== requestSegment) return null;
    }
    return params;
  }

  function sanitizePluginRequestHeaders(req: Request): Record<string, string> {
    const safeHeaderNames = new Set([
      "accept",
      "content-type",
      "user-agent",
      "x-paperclip-run-id",
      "x-request-id",
    ]);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (!safeHeaderNames.has(lower)) continue;
      if (Array.isArray(value)) {
        headers[lower] = value.join(", ");
      } else if (typeof value === "string") {
        headers[lower] = value;
      }
    }
    return headers;
  }

  function applyPluginScopedApiResponseHeaders(
    res: Response,
    headers: Record<string, string> | undefined,
  ): void {
    for (const [name, value] of Object.entries(headers ?? {})) {
      const lower = name.toLowerCase();
      if (!PLUGIN_SCOPED_API_RESPONSE_HEADER_ALLOWLIST.has(lower)) continue;
      res.setHeader(lower, value);
    }
  }

  function normalizeQuery(query: Request["query"]): Record<string, string | string[]> {
    const normalized: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(query)) {
      if (typeof value === "string") {
        normalized[key] = value;
      } else if (Array.isArray(value)) {
        normalized[key] = value.map((entry) => String(entry));
      }
    }
    return normalized;
  }

  async function resolveScopedApiCompanyId(
    route: PluginApiRouteDeclaration,
    params: Record<string, string>,
    req: Request,
  ) {
    const resolution = route.companyResolution;
    if (!resolution) {
      if (req.actor.type === "agent" && req.actor.companyId) return req.actor.companyId;
      return null;
    }

    if (resolution.from === "body") {
      const body = req.body as Record<string, unknown> | undefined;
      const companyId = body?.[resolution.key ?? ""];
      return typeof companyId === "string" ? companyId : null;
    }

    if (resolution.from === "query") {
      const value = req.query[resolution.key ?? ""];
      return typeof value === "string" ? value : null;
    }

    const issueId = params[resolution.param ?? ""];
    if (!issueId) return null;
    const issue = await issuesSvc.getById(issueId);
    return issue?.companyId ?? null;
  }

  function assertScopedApiAuth(req: Request, route: PluginApiRouteDeclaration) {
    if (route.auth === "board") {
      assertBoard(req);
      return;
    }
    if (route.auth === "agent") {
      assertAuthenticated(req);
      if (req.actor.type !== "agent") throw forbidden("Agent access required");
      return;
    }
    if (route.auth === "webhook") {
      throw unprocessable("Webhook-scoped plugin API routes require a signature verifier and are not enabled");
    }
    assertAuthenticated(req);
    if (req.actor.type !== "board" && req.actor.type !== "agent") {
      throw forbidden("Board or agent access required");
    }
  }

  async function enforceScopedApiCheckout(
    req: Request,
    route: PluginApiRouteDeclaration,
    params: Record<string, string>,
    companyId: string,
  ) {
    const policy = route.checkoutPolicy ?? "none";
    if (policy === "none" || req.actor.type !== "agent") return;
    const issueId = params.issueId;
    if (!issueId) {
      throw unprocessable("Checkout-protected plugin API routes require an issueId route parameter");
    }
    const issue = await issuesSvc.getById(issueId);
    if (!issue || issue.companyId !== companyId) {
      throw notFound("Issue not found");
    }
    if (policy === "required-for-agent-in-progress") {
      if (issue.status !== "in_progress" || issue.assigneeAgentId !== req.actor.agentId) return;
    }
    const runId = req.actor.runId?.trim();
    if (!runId) {
      throw unauthorized("Agent run id required");
    }
    if (!req.actor.agentId) {
      throw forbidden("Agent authentication required");
    }
    await issuesSvc.assertCheckoutOwner(issueId, req.actor.agentId, runId);
  }

  async function resolvePluginAuditCompanyIds(req: Request): Promise<string[]> {
    if (typeof (db as { select?: unknown }).select === "function") {
      const rows = await db
        .select({ id: companies.id })
        .from(companies);
      return rows.map((row) => row.id);
    }

    if (req.actor.type === "agent" && req.actor.companyId) {
      return [req.actor.companyId];
    }

    if (req.actor.type === "board") {
      return req.actor.companyIds ?? [];
    }

    return [];
  }

  async function logPluginMutationActivity(
    req: Request,
    action: string,
    entityId: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    const companyIds = await resolvePluginAuditCompanyIds(req);
    if (companyIds.length === 0) return;

    const actor = getActorInfo(req);
    await Promise.all(companyIds.map((companyId) =>
      logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action,
        entityType: "plugin",
        entityId,
        details,
      })));
  }

  function assertPluginBridgeScope(req: Request, companyId: unknown): string | undefined {
    if (companyId === undefined || companyId === null) {
      assertInstanceAdmin(req);
      return undefined;
    }
    if (typeof companyId !== "string" || companyId.trim().length === 0) {
      throw badRequest('"companyId" must be a non-empty string when provided');
    }
    assertCompanyAccess(req, companyId);
    return companyId;
  }

  function requirePluginConfigCompanyId(req: Request, companyId: unknown): string {
    if (typeof companyId !== "string" || companyId.trim().length === 0) {
      throw badRequest('"companyId" is required and must be a non-empty string');
    }
    const scopedCompanyId = companyId.trim();
    assertCompanyAccess(req, scopedCompanyId);
    return scopedCompanyId;
  }

  async function validatePluginSecretRefsForCompany(
    companyId: string,
    refs: ReturnType<typeof extractSecretRefBindingsFromConfig>,
    // Callers inside a transaction pass the tx handle so the existence check
    // sees the same snapshot as the write it is guarding (BLO-26529).
    dbOrTx: Db = db,
  ): Promise<void> {
    if (refs.length === 0) return;
    const secretsSvc = secretService(dbOrTx);
    const checked = new Set<string>();
    for (const ref of refs) {
      if (checked.has(ref.secretId)) continue;
      checked.add(ref.secretId);
      const secret = await secretsSvc.getById(ref.secretId);
      if (!secret || secret.companyId !== companyId) {
        throw unprocessable("Plugin config references a secret outside the selected company");
      }
      if (secret.status === "deleted") {
        throw unprocessable("Plugin config references a deleted secret");
      }
    }
  }

  function performActionActorContext(req: Request, companyId: string | undefined): PluginPerformActionActorContext {
    const scopedCompanyId = companyId ?? null;
    if (req.actor.type === "agent") {
      return {
        type: "agent",
        userId: null,
        agentId: req.actor.agentId ?? null,
        runId: req.actor.runId ?? null,
        companyId: scopedCompanyId,
      };
    }
    if (req.actor.type === "board") {
      return {
        type: "user",
        userId: req.actor.userId ?? null,
        agentId: null,
        runId: req.actor.runId ?? null,
        companyId: scopedCompanyId,
      };
    }
    return {
      type: "system",
      userId: null,
      agentId: null,
      runId: req.actor.runId ?? null,
      companyId: scopedCompanyId,
    };
  }

  function actionParamsWithAuthorizedCompanyScope(
    params: Record<string, unknown> | undefined,
    companyId: string | undefined,
  ): Record<string, unknown> {
    const base = params ?? {};
    return companyId === undefined ? base : { ...base, companyId };
  }

  async function validateToolRunContextScope(runContext: ToolRunContext): Promise<string | null> {
    const [agent] = await db
      .select({ companyId: agents.companyId })
      .from(agents)
      .where(eq(agents.id, runContext.agentId))
      .limit(1);
    if (!agent || agent.companyId !== runContext.companyId) {
      return '"runContext.agentId" does not belong to "runContext.companyId"';
    }

    const [run] = await db
      .select({ companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runContext.runId))
      .limit(1);
    if (!run || run.companyId !== runContext.companyId) {
      return '"runContext.runId" does not belong to "runContext.companyId"';
    }
    if (run.agentId !== runContext.agentId) {
      return '"runContext.runId" does not belong to "runContext.agentId"';
    }

    const [project] = await db
      .select({ companyId: projects.companyId })
      .from(projects)
      .where(eq(projects.id, runContext.projectId))
      .limit(1);
    if (!project || project.companyId !== runContext.companyId) {
      return '"runContext.projectId" does not belong to "runContext.companyId"';
    }

    return null;
  }

  function normalizeToolRunContext(input: unknown): { context: Partial<ToolRunContext>; error?: string } {
    if (input === undefined || input === null) {
      return { context: {} };
    }
    if (typeof input !== "object" || Array.isArray(input)) {
      return { context: {}, error: '"runContext" must be an object when supplied' };
    }

    const raw = input as Record<string, unknown>;
    const context: Partial<ToolRunContext> = {};
    for (const key of ["agentId", "runId", "companyId", "projectId"] as const) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string") {
        return { context: {}, error: `"runContext.${key}" must be a string when supplied` };
      }
      const trimmed = value.trim();
      if (trimmed) {
        context[key] = trimmed;
      }
    }
    return { context };
  }

  function hasCompleteToolRunContext(runContext: Partial<ToolRunContext>): runContext is ToolRunContext {
    return Boolean(
      runContext.agentId
      && runContext.runId
      && runContext.companyId
      && runContext.projectId,
    );
  }

  function resolveRagHealthCompanyId(req: Request): string {
    assertBoardOrAgent(req);
    if (req.actor.type === "agent") {
      if (req.actor.companyId) return req.actor.companyId;
      throw forbidden("Agent key is missing company scope");
    }

    const rawCompanyId = req.query.companyId;
    if (typeof rawCompanyId === "string" && rawCompanyId.trim()) {
      return rawCompanyId.trim();
    }

    const companyIds = req.actor.companyIds ?? [];
    if (companyIds.length === 1) {
      return companyIds[0]!;
    }

    throw badRequest("companyId query parameter is required");
  }

  /**
   * GET /api/plugins
   *
   * List all installed plugins, optionally filtered by lifecycle status.
   *
   * Query params:
   * - `status` (optional): Filter by lifecycle status. Must be one of the
   *   values in `PLUGIN_STATUSES` (`installed`, `ready`, `error`,
   *   `upgrade_pending`, `uninstalled`). Returns HTTP 400 if the value is
   *   not a recognised status string.
   *
   * Response: `PluginRecord[]`
   */
  router.get("/plugins", async (req, res) => {
    assertBoardOrgAccess(req);
    const rawStatus = req.query.status;
    if (rawStatus !== undefined) {
      if (typeof rawStatus !== "string" || !(PLUGIN_STATUSES as readonly string[]).includes(rawStatus)) {
        res.status(400).json({
          error: `Invalid status '${String(rawStatus)}'. Must be one of: ${PLUGIN_STATUSES.join(", ")}`,
        });
        return;
      }
    }
    const status = rawStatus as PluginStatus | undefined;
    const plugins = status
      ? await registry.listByStatus(status)
      : await registry.listInstalled();
    res.json(plugins);
  });

  /**
   * GET /api/plugins/examples
   *
   * Return plugin packages bundled in this repo, if present.
   * These can be installed through the normal local-path install flow.
   */
  router.get("/plugins/examples", async (req, res) => {
    assertBoardOrgAccess(req);
    res.json(await listBundledPlugins());
  });

  /**
   * GET /api/plugins/alerts/plugin-health
   *
   * Polling endpoint for paging integrations (Prometheus JSON exporter,
   * Alertmanager webhook receiver, or direct on-call script). Two alert
   * shapes:
   *
   * - `PaperclipPluginError` — the plugin worker itself is in `error` state
   *   (crashed, failed to initialize, ...); ready/disabled/paused plugins
   *   are suppressed by the `listByStatus("error")` filter.
   * - `PaperclipPluginScheduledJobFailing` — the worker is healthy but one
   *   of its scheduled jobs has failed its last {@link SCHEDULED_JOB_FAILURE_STREAK_THRESHOLD}
   *   consecutive runs (BLO-20957 AC #3: a job that cannot obtain the
   *   company scope it needs must surface here, not only as an ERROR log
   *   line nobody greps for).
   *
   * Paging integration path: configure a Prometheus JSON exporter or
   * Alertmanager receiver to poll this route with a board token on a
   * 1–5 minute interval. When `status == "firing"` the `alerts[]` array
   * carries `pluginId`, `pluginKey`, `severity: "page"`, and `lastError`
   * in a shape compatible with Alertmanager label routing.
   *
   * @see doc/plugins/PLUGIN_HEALTH_ALERT_RUNBOOK.md for full integration
   *   steps, Alertmanager rule examples, and on-call response procedures.
   */
  router.get("/plugins/alerts/plugin-health", async (req, res) => {
    assertBoardOrgAccess(req);
    const erroredPlugins = await registry.listByStatus("error");
    const errorAlerts: PluginHealthAlert[] = erroredPlugins.map((plugin) => {
      const lastError = plugin.lastError ?? null;
      return {
        alertname: "PaperclipPluginError",
        severity: "page",
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        status: "error",
        lastError,
        summary: `Plugin ${plugin.pluginKey} is in error state`,
        description: lastError
          ? `Plugin ${plugin.pluginKey} (${plugin.id}) entered error state: ${lastError}`
          : `Plugin ${plugin.pluginKey} (${plugin.id}) entered error state without a recorded last_error.`,
        updatedAt: plugin.updatedAt.toISOString(),
      };
    });

    const jobAlerts: PluginHealthAlert[] = [];
    if (jobDeps) {
      const streaks = await jobDeps.jobStore.listJobsWithFailureStreak(
        SCHEDULED_JOB_FAILURE_STREAK_THRESHOLD,
      );
      for (const streak of streaks) {
        const plugin = await resolvePlugin(registry, streak.job.pluginId);
        if (!plugin) continue; // job's plugin was hard-deleted; nothing to page on
        const scopeLabel =
          streak.companyId === null
            ? "instance-scoped (no company)"
            : `company ${streak.companyId}`;
        jobAlerts.push({
          alertname: "PaperclipPluginScheduledJobFailing",
          severity: "page",
          pluginId: plugin.id,
          pluginKey: plugin.pluginKey,
          jobId: streak.job.id,
          jobKey: streak.job.jobKey,
          companyId: streak.companyId,
          consecutiveFailures: streak.consecutiveFailures,
          lastError: streak.lastError,
          summary: `Scheduled job "${streak.job.jobKey}" on plugin ${plugin.pluginKey} has failed its last ${streak.consecutiveFailures} runs for ${scopeLabel}`,
          description: streak.lastError
            ? `Job "${streak.job.jobKey}" (plugin ${plugin.pluginKey}, ${plugin.id}) has failed ${streak.consecutiveFailures} consecutive runs for ${scopeLabel}. Last error: ${streak.lastError}`
            : `Job "${streak.job.jobKey}" (plugin ${plugin.pluginKey}, ${plugin.id}) has failed ${streak.consecutiveFailures} consecutive runs for ${scopeLabel}.`,
        });
      }
    }

    const alerts = [...errorAlerts, ...jobAlerts];
    res.json({
      status: alerts.length > 0 ? "firing" : "ok",
      alerts,
      checkedAt: new Date().toISOString(),
    });
  });

  /**
   * GET /api/plugins/rag-health
   *
   * Narrow read-only health surface for agent-run RAG health routines. This
   * intentionally exposes only memory-plugin error rows and company-scoped
   * `gbrain-context` status buckets, not the broad plugin management API.
   *
   * The gbrainContextBuckets query aggregates TOAST'd value_json rows and can
   * take >30 s on large datasets. Results are served from a 5-minute in-memory
   * cache; stale or (before the first load) null data is returned immediately while a background task
   * refreshes using SET LOCAL statement_timeout = '180s' inside a transaction
   * to bypass the role-level 30 s timeout.
   */
  router.get("/plugins/rag-health", async (req, res) => {
    const companyId = resolveRagHealthCompanyId(req);
    assertCompanyAccess(req, companyId);

    const rawDays = req.query.days;
    const requestedDays = rawDays === undefined
      ? DEFAULT_RAG_HEALTH_WINDOW_DAYS
      : Number(rawDays);
    if (!Number.isFinite(requestedDays) || requestedDays <= 0 || requestedDays > 90) {
      throw badRequest("days must be a number between 1 and 90");
    }
    // Whole days only, so a company has at most 90 cache entries.
    const days = Math.ceil(requestedDays);

    const checkedAt = new Date().toISOString();

    const pluginErrors = await db
      .select({
        id: plugins.id,
        pluginKey: plugins.pluginKey,
        status: plugins.status,
        lastError: plugins.lastError,
        updatedAt: plugins.updatedAt,
      })
      .from(plugins)
      .where(and(
        eq(plugins.status, "error"),
        or(...MEMORY_PLUGIN_KEYWORDS.map((keyword) => sql`${plugins.pluginKey} ilike ${`%${keyword}%`}`)),
      ))
      .orderBy(desc(plugins.updatedAt));

    const cacheKey = `${companyId}:${days}`;
    const cached = ragHealthBucketCache.get(cacheKey);
    if (!cached || (Date.now() - cached.ts) > RAG_HEALTH_CACHE_TTL_MS) {
      void refreshRagHealthBuckets(db, companyId, days, cacheKey);
    }
    // ts stays 0 until a refresh succeeds: the placeholder's [] is not a real empty result.
    const gbrainContextBuckets = cached?.ts ? cached.result : null;
    // The window the served buckets cover, which ends at snapshotAt rather than at this request.
    const since = new Date((cached?.ts || Date.now()) - days * 24 * 60 * 60 * 1000);

    res.json({
      companyId,
      windowDays: days,
      since: since.toISOString(),
      checkedAt,
      pluginErrors: pluginErrors.map((plugin): RagHealthPluginError => ({
        id: plugin.id,
        pluginKey: plugin.pluginKey,
        status: "error",
        lastError: plugin.lastError ?? null,
        updatedAt: plugin.updatedAt.toISOString(),
      })),
      gbrainContextBuckets,
      // When the bucket and hourly data were read; it can be far older than checkedAt if refreshes fail.
      snapshotAt: cached?.ts ? new Date(cached.ts).toISOString() : null,
      // Subset of the `skipped` bucket: agents with no gbrain OAuth client. [] when none, null if not loaded.
      oauthNoClientSkips: cached?.oauthNoClientSkips ?? null,
      // Check 3b. zeroSuccessHours excludes the in-flight partial hour (BLO-37478).
      // zeroCoverageHours: runs>0 with no gbrain-context rows (prefetch never ran).
      // zeroSuccessHours: rows>0 but none ok/empty/island.
      gbrainHourlyCoverage: cached?.hourly ?? null,
      ...ragHealthZeroHours(cached?.hourly, cached?.ts ?? 0),
    });
  });

  // IMPORTANT: Static routes must come before parameterized routes
  // to avoid Express matching "ui-contributions" as a :pluginId

  /**
   * GET /api/plugins/ui-contributions
   *
   * Return UI contributions from all plugins in 'ready' state.
   * Used by the frontend to discover plugin UI slots and launcher metadata.
   *
   * The response is normalized for the frontend slot host:
   * - Only includes plugins with at least one declared UI slot or launcher
   * - Excludes plugins with null/missing manifestJson (defensive)
   * - Slots are extracted from manifest.ui.slots
   * - Launchers are aggregated from legacy manifest.launchers and manifest.ui.launchers
   *
   * Example response:
   * ```json
   * [
   *   {
   *     "pluginId": "plg_123",
   *     "pluginKey": "paperclip.claude-usage",
   *     "displayName": "Claude Usage",
   *     "version": "1.0.0",
   *     "uiEntryFile": "index.js",
   *     "slots": [],
   *     "launchers": [
   *       {
   *         "id": "claude-usage-toolbar",
   *         "displayName": "Claude Usage",
   *         "placementZone": "toolbarButton",
   *         "action": { "type": "openModal", "target": "ClaudeUsageView" },
   *         "render": { "environment": "hostOverlay", "bounds": "wide" }
   *       }
   *     ]
   *   }
   * ]
   * ```
   *
   * Response: PluginUiContribution[]
   */
  router.get("/plugins/ui-contributions", async (req, res) => {
    assertBoardOrgAccess(req);
    const plugins = await registry.listByStatus("ready");

    const contributions: PluginUiContribution[] = plugins
      .map((plugin) => {
        // Safety check: manifestJson should always exist for ready plugins, but guard against null
        const manifest = plugin.manifestJson;
        if (!manifest) return null;

        const uiMetadata = getPluginUiContributionMetadata(manifest);
        if (!uiMetadata) return null;

        return {
          pluginId: plugin.id,
          pluginKey: plugin.pluginKey,
          displayName: manifest.displayName,
          version: plugin.version,
          updatedAt: plugin.updatedAt.toISOString(),
          uiEntryFile: uiMetadata.uiEntryFile,
          slots: uiMetadata.slots,
          launchers: uiMetadata.launchers,
        };
      })
      .filter((item): item is PluginUiContribution => item !== null);
    res.json(contributions);
  });

  // ===========================================================================
  // Tool discovery and execution routes
  // ===========================================================================

  /**
   * GET /api/plugins/tools
   *
   * List all available plugin-contributed tools in an agent-friendly format.
   *
   * Query params:
   * - `pluginId` (optional): Filter to tools from a specific plugin
   *
   * Response: `AgentToolDescriptor[]`
   * Errors: 501 if tool dispatcher is not configured
   */
  router.get("/plugins/tools", async (req, res) => {
    assertBoardOrAgent(req);

    if (!toolDeps) {
      res.status(501).json({ error: "Plugin tool dispatch is not enabled" });
      return;
    }

    const pluginId = req.query.pluginId as string | undefined;
    if (req.actor.type === "agent" && toolGatewayDeps) {
      if (!req.actor.companyId || !req.actor.agentId) {
        res.status(401).json({ error: "Agent identity is required" });
        return;
      }
      const tools = await toolGatewayDeps.toolGateway.listPluginToolsForAgent({
        companyId: req.actor.companyId,
        agentId: req.actor.agentId,
      });
      res.json(pluginId ? tools.filter((tool) => tool.pluginId === pluginId || tool.name.startsWith(`${pluginId}:`)) : tools);
      return;
    }

    const filter = pluginId ? { pluginId } : undefined;
    const tools = toolDeps.toolDispatcher.listToolsForAgent(filter);
    res.json(tools);
  });

  /**
   * POST /api/plugins/tools/execute
   *
   * Execute a plugin-contributed tool by its namespaced name.
   *
   * This is the primary endpoint used by the agent service to invoke
   * plugin tools during an agent run.
   *
   * Request body:
   * - `tool`: Fully namespaced tool name (e.g., "acme.linear:search-issues")
   * - `parameters`: Parameters matching the tool's declared JSON Schema
   * - `runContext`: Optional. Agent-run calls include agentId, runId,
   *   companyId, and projectId. Board/MCP calls may omit it or supply only
   *   companyId.
   *
   * Response: `ToolExecutionResult`
   * Errors:
   * - 400 if request validation fails
   * - 404 if tool is not found
   * - 501 if tool dispatcher is not configured
   * - 502 if the plugin worker is unavailable or the RPC call fails
   */
  router.post("/plugins/tools/execute", async (req, res) => {
    assertBoardOrAgent(req);

    if (!toolDeps) {
      res.status(501).json({ error: "Plugin tool dispatch is not enabled" });
      return;
    }

    const body = (req.body as PluginToolExecuteRequest | undefined);
    if (!body) {
      res.status(400).json({ error: "Request body is required" });
      return;
    }

    const { tool, parameters } = body;

    // Validate required fields
    if (!tool || typeof tool !== "string") {
      res.status(400).json({ error: '"tool" is required and must be a string' });
      return;
    }

    const normalizedRunContext = normalizeToolRunContext(body.runContext);
    if (normalizedRunContext.error) {
      res.status(400).json({ error: normalizedRunContext.error });
      return;
    }
    const runContext = normalizedRunContext.context;

    const hasRunScopedField = Boolean(runContext.agentId || runContext.runId || runContext.projectId);
    if (hasRunScopedField && !hasCompleteToolRunContext(runContext)) {
      res.status(400).json({
        error:
          '"runContext" must include agentId, runId, companyId, and projectId when agentId, runId, or projectId is supplied',
      });
      return;
    }

    if (runContext.companyId) {
      assertCompanyAccess(req, runContext.companyId);
    }
    if (hasCompleteToolRunContext(runContext)) {
      const scopeError = await validateToolRunContextScope(runContext);
      if (scopeError) {
        res.status(403).json({ error: scopeError });
        return;
      }
    }

    if (req.actor.type === "agent" && toolGatewayDeps && hasCompleteToolRunContext(runContext)) {
      try {
        const result = await toolGatewayDeps.toolGateway.executePluginTool({
          actor: {
            type: "agent",
            agentId: req.actor.agentId,
            companyId: req.actor.companyId,
            runId: req.actor.runId ?? null,
          },
          tool,
          parameters: parameters ?? {},
          runContext,
        });
        res.json(result);
      } catch (err) {
        if (err instanceof ToolGatewayHttpError) {
          res.status(err.status).json({ error: err.message, reasonCode: err.reasonCode, ...err.details });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("not running") || message.includes("worker")) {
          res.status(502).json({ error: message });
        } else {
          res.status(500).json({ error: message });
        }
      }
      return;
    }

    // Verify the tool exists
    const registeredTool = toolDeps.toolDispatcher.getTool(tool);
    if (!registeredTool) {
      res.status(404).json({ error: `Tool "${tool}" not found` });
      return;
    }

    try {
      const result = await toolDeps.toolDispatcher.executeTool(
        tool,
        parameters ?? {},
        runContext as ToolRunContext,
      );
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      // Distinguish between "worker not running" (502) and other errors (500)
      if (message.includes("not running") || message.includes("worker")) {
        res.status(502).json({ error: message });
      } else {
        res.status(500).json({ error: message });
      }
    }
  });

  /**
   * POST /api/plugins/install
   *
   * Install a plugin from npm or a local filesystem path.
   *
   * Instance-wide plugin installation is restricted to instance admins because
   * the install flow fetches and inspects package contents on the host.
   *
   * Request body:
   * - packageName: npm package name or local path (required)
   * - version: Target version for npm packages (optional)
   * - isLocalPath: Set true if packageName is a local path
   *
   * The installer:
   * 1. Downloads from npm or loads from local path
   * 2. Validates the manifest (schema + capability consistency)
   * 3. Registers in the database
   * 4. Transitions to `ready` state if no new capability approval is needed
   *
   * Response: `PluginRecord`
   *
   * Errors:
   * - `400` — validation failure or install error (package not found, bad manifest, etc.)
   * - `500` — installation succeeded but manifest is missing (indicates a loader bug)
   */
  router.post("/plugins/install", async (req, res) => {
    assertInstanceAdmin(req);
    const { packageName, version, isLocalPath, force } = req.body as PluginInstallRequest;

    // Input validation
    if (!packageName || typeof packageName !== "string") {
      res.status(400).json({ error: "packageName is required and must be a string" });
      return;
    }

    if (version !== undefined && typeof version !== "string") {
      res.status(400).json({ error: "version must be a string if provided" });
      return;
    }

    if (isLocalPath !== undefined && typeof isLocalPath !== "boolean") {
      res.status(400).json({ error: "isLocalPath must be a boolean if provided" });
      return;
    }

    if (force !== undefined && typeof force !== "boolean") {
      res.status(400).json({ error: "force must be a boolean if provided" });
      return;
    }

    if (force === true && isLocalPath !== true) {
      res.status(400).json({ error: "force is only valid when isLocalPath is true" });
      return;
    }

    // Validate package name format
    const trimmedPackage = packageName.trim();
    if (trimmedPackage.length === 0) {
      res.status(400).json({ error: "packageName cannot be empty" });
      return;
    }

    // Basic security check for package name (prevent injection)
    if (!isLocalPath && /[<>:"|?*]/.test(trimmedPackage)) {
      res.status(400).json({ error: "packageName contains invalid characters" });
      return;
    }

    try {
      const installOptions = isLocalPath
        ? { localPath: trimmedPackage, ...(force === true ? { force: true } : {}) }
        : { packageName: trimmedPackage, version: version?.trim() };

      const discovered = await loader.installPlugin(installOptions);

      if (!discovered.manifest) {
        res.status(500).json({ error: "Plugin installed but manifest is missing" });
        return;
      }

      // Transition to ready state
      const existingPlugin = await registry.getByKey(discovered.manifest.id);
      if (existingPlugin) {
        // Skip lifecycle.load on a force repoint: registry.install has already
        // updated packageName/path in place while preserving status. Calling
        // load() here would try to start a worker for a plugin that may already
        // be running, conflicting with the existing handle. New metadata takes
        // effect on the next worker (re)start.
        if (force !== true) {
          await lifecycle.load(existingPlugin.id);
        }
        const updated = await registry.getById(existingPlugin.id);
        await logPluginMutationActivity(req, "plugin.installed", existingPlugin.id, {
          pluginId: existingPlugin.id,
          pluginKey: existingPlugin.pluginKey,
          packageName: updated?.packageName ?? existingPlugin.packageName,
          version: updated?.version ?? existingPlugin.version,
          source: isLocalPath ? "local_path" : "npm",
          force: force === true ? true : undefined,
        });
        publishGlobalLiveEvent({ type: "plugin.ui.updated", payload: { pluginId: existingPlugin.id, action: "installed" } });
        res.json(updated);
      } else {
        // This shouldn't happen since installPlugin already registers in the DB
        res.status(500).json({ error: "Plugin installed but not found in registry" });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  // ===========================================================================
  // UI Bridge proxy routes (getData / performAction)
  // ===========================================================================

  /** Request body for POST /api/plugins/:pluginId/bridge/data */
  interface PluginBridgeDataRequest {
    /** Plugin-defined data key (e.g. `"sync-health"`). */
    key: string;
    /** Optional company scope for authorizing company-context bridge calls. */
    companyId?: string;
    /** Optional context and query parameters from the UI. */
    params?: Record<string, unknown>;
    /** Optional host launcher/render metadata for the worker bridge call. */
    renderEnvironment?: PluginLauncherRenderContextSnapshot | null;
  }

  /** Request body for POST /api/plugins/:pluginId/bridge/action */
  interface PluginBridgeActionRequest {
    /** Plugin-defined action key (e.g. `"resync"`). */
    key: string;
    /** Optional company scope for authorizing company-context bridge calls. */
    companyId?: string;
    /** Optional parameters from the UI. */
    params?: Record<string, unknown>;
    /** Optional host launcher/render metadata for the worker bridge call. */
    renderEnvironment?: PluginLauncherRenderContextSnapshot | null;
  }

  /** Response envelope for bridge errors. */
  interface PluginBridgeErrorResponse {
    code: PluginBridgeErrorCode;
    message: string;
    details?: unknown;
  }

  /**
   * Map a worker RPC error to a bridge-level error code.
   *
   * JsonRpcCallError carries numeric codes from the plugin RPC error code space.
   * This helper maps them to the string error codes defined in PluginBridgeErrorCode.
   *
   * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
   */
  function mapRpcErrorToBridgeError(err: unknown): PluginBridgeErrorResponse {
    if (err instanceof JsonRpcCallError) {
      switch (err.code) {
        case PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE:
          return {
            code: "WORKER_UNAVAILABLE",
            message: err.message,
            details: err.data,
          };
        case PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED:
          return {
            code: "CAPABILITY_DENIED",
            message: err.message,
            details: err.data,
          };
        case PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED:
          return {
            code: "INVOCATION_SCOPE_DENIED",
            message: err.message,
            details: err.data,
          };
        case PLUGIN_RPC_ERROR_CODES.TIMEOUT:
          return {
            code: "TIMEOUT",
            message: err.message,
            details: err.data,
          };
        case PLUGIN_RPC_ERROR_CODES.WORKER_ERROR:
          return {
            code: "WORKER_ERROR",
            message: err.message,
            details: err.data,
          };
        default:
          return {
            code: "UNKNOWN",
            message: err.message,
            details: err.data,
          };
      }
    }

    const message = err instanceof Error ? err.message : String(err);

    // Worker not running — surface as WORKER_UNAVAILABLE
    if (message.includes("not running") || message.includes("not registered")) {
      return {
        code: "WORKER_UNAVAILABLE",
        message,
      };
    }

    return {
      code: "UNKNOWN",
      message,
    };
  }

  function attachPluginBridgeErrorContext(
    req: Request,
    res: Response,
    err: unknown,
    bridgeError: PluginBridgeErrorResponse,
    metadata: Record<string, unknown>,
  ): void {
    const rootError = err instanceof Error ? err : new Error(String(err));
    (res as any).__errorContext = {
      error: {
        message: bridgeError.message,
        stack: rootError.stack,
        name: rootError.name,
        details: {
          ...metadata,
          bridgeCode: bridgeError.code,
          bridgeDetails: bridgeError.details,
        },
      },
      method: req.method,
      url: req.originalUrl,
      reqBody: req.body,
      reqParams: req.params,
      reqQuery: req.query,
    };
    (res as any).err = rootError;
  }

  /**
   * POST /api/plugins/:pluginId/bridge/data
   *
   * Proxy a `getData` call from the plugin UI to the plugin worker.
   *
   * This is the server-side half of the `usePluginData(key, params)` bridge hook.
   * The frontend sends a POST with the data key and optional params; the host
   * forwards the call to the worker via the `getData` RPC method and returns
   * the result.
   *
   * Request body:
   * - `key`: Plugin-defined data key (e.g. `"sync-health"`)
   * - `params`: Optional query parameters forwarded to the worker handler
   *
   * Response: The raw result from the worker's `getData` handler
   *
   * Error response body follows the `PluginBridgeError` shape:
   * `{ code: PluginBridgeErrorCode, message: string, details?: unknown }`
   *
   * Errors:
   * - 400 if request validation fails
   * - 404 if plugin not found
   * - 501 if bridge deps are not configured
   * - 502 if the worker is unavailable or returns an error
   *
   * @see PLUGIN_SPEC.md §13.8 — `getData`
   * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
   */
  router.post("/plugins/:pluginId/bridge/data", async (req, res) => {
    assertBoardOrgAccess(req);

    if (!bridgeDeps) {
      res.status(501).json({ error: "Plugin bridge is not enabled" });
      return;
    }

    const { pluginId } = req.params;

    // Resolve plugin
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    // Validate plugin is in ready state
    if (plugin.status !== "ready") {
      const bridgeError: PluginBridgeErrorResponse = {
        code: "WORKER_UNAVAILABLE",
        message: `Plugin is not ready (current status: ${plugin.status})`,
      };
      attachPluginBridgeErrorContext(req, res, new Error(bridgeError.message), bridgeError, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        bridgeMethod: "getData",
      });
      res.status(502).json(bridgeError);
      return;
    }

    // Validate request body
    const body = req.body as PluginBridgeDataRequest | undefined;
    if (!body || !body.key || typeof body.key !== "string") {
      res.status(400).json({ error: '"key" is required and must be a string' });
      return;
    }

    const companyId = assertPluginBridgeScope(req, body.companyId);

    try {
      const result = await bridgeDeps.workerManager.call(
        plugin.id,
        "getData",
        {
          key: body.key,
          ...(companyId ? { companyId } : {}),
          params: body.params ?? {},
          renderEnvironment: body.renderEnvironment ?? null,
        },
      );
      res.json({ data: result });
    } catch (err) {
      const bridgeError = mapRpcErrorToBridgeError(err);
      attachPluginBridgeErrorContext(req, res, err, bridgeError, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        bridgeMethod: "getData",
        dataKey: body.key,
      });
      res.status(502).json(bridgeError);
    }
  });

  /**
   * POST /api/plugins/:pluginId/bridge/action
   *
   * Proxy a `performAction` call from the plugin UI to the plugin worker.
   *
   * This is the server-side half of the `usePluginAction(key)` bridge hook.
   * The frontend sends a POST with the action key and optional params; the host
   * forwards the call to the worker via the `performAction` RPC method and
   * returns the result.
   *
   * Request body:
   * - `key`: Plugin-defined action key (e.g. `"resync"`)
   * - `params`: Optional parameters forwarded to the worker handler
   *
   * Response: The raw result from the worker's `performAction` handler
   *
   * Error response body follows the `PluginBridgeError` shape:
   * `{ code: PluginBridgeErrorCode, message: string, details?: unknown }`
   *
   * Errors:
   * - 400 if request validation fails
   * - 404 if plugin not found
   * - 501 if bridge deps are not configured
   * - 502 if the worker is unavailable or returns an error
   *
   * @see PLUGIN_SPEC.md §13.9 — `performAction`
   * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
   */
  router.post("/plugins/:pluginId/bridge/action", async (req, res) => {
    assertAuthenticated(req);

    if (!bridgeDeps) {
      res.status(501).json({ error: "Plugin bridge is not enabled" });
      return;
    }

    const { pluginId } = req.params;

    // Resolve plugin
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    // Validate plugin is in ready state
    if (plugin.status !== "ready") {
      const bridgeError: PluginBridgeErrorResponse = {
        code: "WORKER_UNAVAILABLE",
        message: `Plugin is not ready (current status: ${plugin.status})`,
      };
      attachPluginBridgeErrorContext(req, res, new Error(bridgeError.message), bridgeError, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        bridgeMethod: "performAction",
      });
      res.status(502).json(bridgeError);
      return;
    }

    // Validate request body
    const body = req.body as PluginBridgeActionRequest | undefined;
    if (!body || !body.key || typeof body.key !== "string") {
      res.status(400).json({ error: '"key" is required and must be a string' });
      return;
    }

    const companyId = assertPluginBridgeScope(req, body.companyId);

    try {
      const result = await bridgeDeps.workerManager.call(
        plugin.id,
        "performAction",
        {
          key: body.key,
          params: actionParamsWithAuthorizedCompanyScope(body.params, companyId),
          actorContext: performActionActorContext(req, companyId),
          renderEnvironment: body.renderEnvironment ?? null,
        },
        PLUGIN_ACTION_RPC_TIMEOUT_MS,
      );
      res.json({ data: result });
    } catch (err) {
      const bridgeError = mapRpcErrorToBridgeError(err);
      attachPluginBridgeErrorContext(req, res, err, bridgeError, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        bridgeMethod: "performAction",
        actionKey: body.key,
      });
      res.status(502).json(bridgeError);
    }
  });

  // ===========================================================================
  // URL-keyed bridge routes (key as path parameter)
  // ===========================================================================

  /**
   * POST /api/plugins/:pluginId/data/:key
   *
   * Proxy a `getData` call from the plugin UI to the plugin worker, with the
   * data key specified as a URL path parameter instead of in the request body.
   *
   * This is a REST-friendly alternative to `POST /plugins/:pluginId/bridge/data`.
   * The frontend bridge hooks use this endpoint for cleaner URLs.
   *
   * Request body (optional):
   * - `params`: Optional query parameters forwarded to the worker handler
   *
   * Response: The raw result from the worker's `getData` handler wrapped as `{ data: T }`
   *
   * Error response body follows the `PluginBridgeError` shape:
   * `{ code: PluginBridgeErrorCode, message: string, details?: unknown }`
   *
   * Errors:
   * - 404 if plugin not found
   * - 501 if bridge deps are not configured
   * - 502 if the worker is unavailable or returns an error
   *
   * @see PLUGIN_SPEC.md §13.8 — `getData`
   * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
   */
  router.post("/plugins/:pluginId/data/:key", async (req, res) => {
    assertBoardOrgAccess(req);

    if (!bridgeDeps) {
      res.status(501).json({ error: "Plugin bridge is not enabled" });
      return;
    }

    const { pluginId, key } = req.params;

    // Resolve plugin
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    // Validate plugin is in ready state
    if (plugin.status !== "ready") {
      const bridgeError: PluginBridgeErrorResponse = {
        code: "WORKER_UNAVAILABLE",
        message: `Plugin is not ready (current status: ${plugin.status})`,
      };
      attachPluginBridgeErrorContext(req, res, new Error(bridgeError.message), bridgeError, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        bridgeMethod: "getData",
        dataKey: key,
      });
      res.status(502).json(bridgeError);
      return;
    }

    const body = req.body as {
      companyId?: string;
      params?: Record<string, unknown>;
      renderEnvironment?: PluginLauncherRenderContextSnapshot | null;
    } | undefined;

    const companyId = assertPluginBridgeScope(req, body?.companyId);

    try {
      const result = await bridgeDeps.workerManager.call(
        plugin.id,
        "getData",
        {
          key,
          ...(companyId ? { companyId } : {}),
          params: body?.params ?? {},
          renderEnvironment: body?.renderEnvironment ?? null,
        },
      );
      res.json({ data: result });
    } catch (err) {
      const bridgeError = mapRpcErrorToBridgeError(err);
      attachPluginBridgeErrorContext(req, res, err, bridgeError, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        bridgeMethod: "getData",
        dataKey: key,
      });
      res.status(502).json(bridgeError);
    }
  });

  /**
   * POST /api/plugins/:pluginId/actions/:key
   *
   * Proxy a `performAction` call from the plugin UI to the plugin worker, with
   * the action key specified as a URL path parameter instead of in the request body.
   *
   * This is a REST-friendly alternative to `POST /plugins/:pluginId/bridge/action`.
   * The frontend bridge hooks use this endpoint for cleaner URLs.
   *
   * Request body (optional):
   * - `params`: Optional parameters forwarded to the worker handler
   *
   * Response: The raw result from the worker's `performAction` handler wrapped as `{ data: T }`
   *
   * Error response body follows the `PluginBridgeError` shape:
   * `{ code: PluginBridgeErrorCode, message: string, details?: unknown }`
   *
   * Errors:
   * - 404 if plugin not found
   * - 501 if bridge deps are not configured
   * - 502 if the worker is unavailable or returns an error
   *
   * @see PLUGIN_SPEC.md §13.9 — `performAction`
   * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
   */
  router.post("/plugins/:pluginId/actions/:key", async (req, res) => {
    assertAuthenticated(req);

    if (!bridgeDeps) {
      res.status(501).json({ error: "Plugin bridge is not enabled" });
      return;
    }

    const { pluginId, key } = req.params;

    // Resolve plugin
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    // Validate plugin is in ready state
    if (plugin.status !== "ready") {
      const bridgeError: PluginBridgeErrorResponse = {
        code: "WORKER_UNAVAILABLE",
        message: `Plugin is not ready (current status: ${plugin.status})`,
      };
      attachPluginBridgeErrorContext(req, res, new Error(bridgeError.message), bridgeError, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        bridgeMethod: "performAction",
        actionKey: key,
      });
      res.status(502).json(bridgeError);
      return;
    }

    const body = req.body as {
      companyId?: string;
      params?: Record<string, unknown>;
      renderEnvironment?: PluginLauncherRenderContextSnapshot | null;
    } | undefined;

    const companyId = assertPluginBridgeScope(req, body?.companyId);

    try {
      const result = await bridgeDeps.workerManager.call(
        plugin.id,
        "performAction",
        {
          key,
          params: actionParamsWithAuthorizedCompanyScope(body?.params, companyId),
          actorContext: performActionActorContext(req, companyId),
          renderEnvironment: body?.renderEnvironment ?? null,
        },
        PLUGIN_ACTION_RPC_TIMEOUT_MS,
      );
      res.json({ data: result });
    } catch (err) {
      const bridgeError = mapRpcErrorToBridgeError(err);
      attachPluginBridgeErrorContext(req, res, err, bridgeError, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        bridgeMethod: "performAction",
        actionKey: key,
      });
      res.status(502).json(bridgeError);
    }
  });

  // ===========================================================================
  // SSE stream bridge route
  // ===========================================================================

  /**
   * GET /api/plugins/:pluginId/bridge/stream/:channel
   *
   * Server-Sent Events endpoint for real-time streaming from plugin worker to UI.
   *
   * The worker pushes events via `ctx.streams.emit(channel, event)` which arrive
   * as JSON-RPC notifications to the host, get published on the PluginStreamBus,
   * and are fanned out to all connected SSE clients matching (pluginId, channel,
   * companyId).
   *
   * Query parameters:
   * - `companyId` (required): Scope events to a specific company
   *
   * SSE event types:
   * - `message`: A data event from the worker (default)
   * - `open`: The worker opened the stream channel
   * - `close`: The worker closed the stream channel — client should disconnect
   *
   * Errors:
   * - 400 if companyId is missing
   * - 404 if plugin not found
   * - 501 if bridge deps or stream bus are not configured
   */
  router.get("/plugins/:pluginId/bridge/stream/:channel", async (req, res) => {
    assertBoardOrgAccess(req);

    if (!bridgeDeps?.streamBus) {
      res.status(501).json({ error: "Plugin stream bridge is not enabled" });
      return;
    }

    const { pluginId, channel } = req.params;
    const companyId = req.query.companyId as string | undefined;

    if (!companyId) {
      res.status(400).json({ error: '"companyId" query parameter is required' });
      return;
    }

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    assertCompanyAccess(req, companyId);

    // Set SSE headers
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();

    // Send initial comment to establish the connection
    res.write(":ok\n\n");
    sseRegistry.register(res);

    let unsubscribed = false;
    const safeUnsubscribe = () => {
      if (!unsubscribed) {
        unsubscribed = true;
        unsubscribe();
        sseRegistry.unregister(res);
      }
    };

    const unsubscribe = bridgeDeps.streamBus.subscribe(
      plugin.id,
      channel,
      companyId,
      (event, eventType) => {
        if (unsubscribed || !res.writable) return;
        // Backpressure: a wedged client whose un-drained socket backlog exceeds
        // the cap is force-closed (writeSseFrame ends the response) rather than
        // accumulating event frames off-heap without bound. The browser's
        // EventSource reconnects. See MAX_SSE_BACKLOG_BYTES.
        const prefix =
          eventType !== "message" ? `event: ${eventType}\n` : "";
        const ok = writeSseFrame(res, `${prefix}data: ${JSON.stringify(event)}\n\n`);
        if (!ok) safeUnsubscribe();
      },
    );

    req.on("close", safeUnsubscribe);
    res.on("error", safeUnsubscribe);
  });

  router.use("/plugins/:pluginId/api", async (req, res) => {
    if (!bridgeDeps) {
      res.status(501).json({ error: "Plugin scoped API routes are not enabled" });
      return;
    }

    const { pluginId } = req.params;
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }
    if (plugin.status !== "ready") {
      res.status(503).json({ error: `Plugin is not ready (current status: ${plugin.status})` });
      return;
    }
    const isWorkerRunning = typeof bridgeDeps.workerManager.isRunning === "function"
      ? bridgeDeps.workerManager.isRunning(plugin.id)
      : true;
    if (!isWorkerRunning) {
      res.status(503).json({ error: "Plugin worker is not running" });
      return;
    }
    if (!plugin.manifestJson.capabilities.includes("api.routes.register")) {
      res.status(404).json({ error: "Plugin does not expose scoped API routes" });
      return;
    }

    const requestPath = req.path || "/";
    const routes = plugin.manifestJson.apiRoutes ?? [];
    const match = routes
      .map((route) => ({ route, params: matchScopedApiRoute(route, req.method, requestPath) }))
      .find((candidate) => candidate.params !== null);
    if (!match || !match.params) {
      res.status(404).json({ error: "Plugin API route not found" });
      return;
    }

    try {
      assertScopedApiAuth(req, match.route);
      const companyId = await resolveScopedApiCompanyId(match.route, match.params, req);
      if (!companyId) {
        res.status(400).json({ error: "Unable to resolve company for plugin API route" });
        return;
      }
      assertCompanyAccess(req, companyId);
      await enforceScopedApiCheckout(req, match.route, match.params, companyId);
      if (req.method !== "GET" && req.headers["content-type"] && !req.is("application/json")) {
        res.status(415).json({ error: "Plugin API routes accept JSON requests only" });
        return;
      }
      // The 415 above skips GET, so a GET can still arrive with a non-JSON body.
      const requestBody = req.is("application/json") ? req.body ?? null : null;
      const bodySize = Buffer.byteLength(JSON.stringify(requestBody));
      if (bodySize > PLUGIN_API_BODY_LIMIT_BYTES) {
        res.status(413).json({ error: "Plugin API request body is too large" });
        return;
      }

      const actor = getActorInfo(req);
      const input: PluginScopedApiRequest = {
        routeKey: match.route.routeKey,
        method: req.method,
        path: requestPath,
        params: match.params,
        query: normalizeQuery(req.query),
        body: requestBody,
        actor: {
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          userId: actor.actorType === "user" ? actor.actorId : null,
          runId: actor.runId,
        },
        companyId,
        headers: sanitizePluginRequestHeaders(req),
      };

      const result = await bridgeDeps.workerManager.call(
        plugin.id,
        "handleApiRequest",
        input,
      ) as PluginScopedApiResponse;
      const status = Number.isInteger(result.status) && Number(result.status) >= 200 && Number(result.status) <= 599
        ? Number(result.status)
        : 200;
      applyPluginScopedApiResponseHeaders(res, result.headers);
      if (status === 204) {
        res.status(status).end();
      } else {
        res.status(status).json(result.body ?? null);
      }
    } catch (err) {
      const status = typeof (err as { status?: unknown }).status === "number"
        ? (err as { status: number }).status
        : err instanceof JsonRpcCallError && (
          err.code === PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED ||
          err.code === PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED
        )
          ? 403
          : err instanceof JsonRpcCallError && err.code === PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED
            ? 501
            : err instanceof JsonRpcCallError
              ? 502
              : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  /**
   * GET /api/plugins/:pluginId
   *
   * Get detailed information about a single plugin.
   *
   * The :pluginId parameter accepts either:
   * - Database UUID (e.g., "abc123-def456")
   * - Plugin key (e.g., "acme.linear")
   *
   * Response: PluginRecord
   * Errors: 404 if plugin not found
   */
  router.get("/plugins/:pluginId", async (req, res) => {
    assertBoardOrgAccess(req);
    const { pluginId } = req.params;
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    // Enrich with worker capabilities when available
    const worker = bridgeDeps?.workerManager.getWorker(plugin.id);
    const supportsConfigTest = worker
      ? worker.supportedMethods.includes("validateConfig")
      : false;

    res.json({ ...plugin, supportsConfigTest });
  });

  /**
   * DELETE /api/plugins/:pluginId
   *
   * Uninstall a plugin.
   *
   * Query params:
   * - purge: If "true", permanently delete all plugin data (hard delete)
   *          Otherwise, soft-delete with 30-day data retention
   *
   * Response: PluginRecord (the deleted record)
   * Errors: 404 if plugin not found, 400 for lifecycle errors
   */
  router.delete("/plugins/:pluginId", async (req, res) => {
    assertInstanceAdmin(req);
    const { pluginId } = req.params;
    const purge = req.query.purge === "true";

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    try {
      const result = await lifecycle.unload(plugin.id, purge);
      await logPluginMutationActivity(req, "plugin.uninstalled", plugin.id, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        purge,
      });
      publishGlobalLiveEvent({ type: "plugin.ui.updated", payload: { pluginId: plugin.id, action: "uninstalled" } });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  /**
   * POST /api/plugins/:pluginId/enable
   *
   * Enable a plugin that is currently disabled or in error state.
   *
   * Transitions the plugin to 'ready' state after loading and validation.
   *
   * Response: PluginRecord
   * Errors: 404 if plugin not found, 400 for lifecycle errors
   */
  router.post("/plugins/:pluginId/enable", async (req, res) => {
    assertInstanceAdmin(req);
    const { pluginId } = req.params;

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    try {
      const result = await lifecycle.enable(plugin.id);
      await logPluginMutationActivity(req, "plugin.enabled", plugin.id, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        version: result?.version ?? plugin.version,
      });
      publishGlobalLiveEvent({ type: "plugin.ui.updated", payload: { pluginId: plugin.id, action: "enabled" } });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  /**
   * POST /api/plugins/:pluginId/disable
   *
   * Disable a running plugin.
   *
   * Request body (optional):
   * - reason: Human-readable reason for disabling
   *
   * The plugin transitions to 'installed' state and stops processing events.
   *
   * Response: PluginRecord
   * Errors: 404 if plugin not found, 400 for lifecycle errors
   */
  router.post("/plugins/:pluginId/disable", async (req, res) => {
    assertInstanceAdmin(req);
    const { pluginId } = req.params;
    const body = req.body as { reason?: string } | undefined;
    const reason = body?.reason;

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    try {
      const result = await lifecycle.disable(plugin.id, reason);
      await logPluginMutationActivity(req, "plugin.disabled", plugin.id, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        reason: reason ?? null,
      });
      publishGlobalLiveEvent({ type: "plugin.ui.updated", payload: { pluginId: plugin.id, action: "disabled" } });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  /**
   * GET /api/plugins/:pluginId/health
   *
   * Run health diagnostics on a plugin.
   *
   * Performs the following checks:
   * 1. Registry: Plugin is registered in the database
   * 2. Manifest: Manifest is valid and parseable
   * 3. Status: Plugin is in 'ready' state
   * 4. Error state: Plugin has no unhandled errors
   *
   * Response: PluginHealthCheckResult
   * Errors: 404 if plugin not found
   */
  router.get("/plugins/:pluginId/health", async (req, res) => {
    assertBoardOrgAccess(req);
    const { pluginId } = req.params;

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const checks: PluginHealthCheckResult["checks"] = [];

    // Check 1: Plugin is registered
    checks.push({
      name: "registry",
      passed: true,
      message: "Plugin found in registry",
    });

    // Check 2: Manifest is valid
    const hasValidManifest = Boolean(plugin.manifestJson?.id);
    checks.push({
      name: "manifest",
      passed: hasValidManifest,
      message: hasValidManifest ? "Manifest is valid" : "Manifest is invalid or missing",
    });

    // Check 3: Plugin status
    const isHealthy = plugin.status === "ready";
    checks.push({
      name: "status",
      passed: isHealthy,
      message: `Current status: ${plugin.status}`,
    });

    // Check 4: No last error
    const hasNoError = !plugin.lastError;
    if (!hasNoError) {
      checks.push({
        name: "error_state",
        passed: false,
        message: plugin.lastError ?? undefined,
      });
    }

    const result: PluginHealthCheckResult = {
      pluginId: plugin.id,
      status: plugin.status,
      healthy: isHealthy && hasValidManifest && hasNoError,
      checks,
      lastError: plugin.lastError ?? undefined,
    };

    res.json(result);
  });

  /**
   * GET /api/plugins/:pluginId/logs
   *
   * Query recent log entries for a plugin.
   *
   * Query params:
   * - limit: Maximum number of entries (default 25, max 500)
   * - level: Filter by log level (info, warn, error, debug)
   * - since: ISO timestamp to filter logs newer than this time
   *
   * Response: Array of log entries, newest first.
   */
  router.get("/plugins/:pluginId/logs", async (req, res) => {
    assertBoardOrgAccess(req);
    const { pluginId } = req.params;

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 25, 1), 500);
    const level = req.query.level as string | undefined;
    const since = req.query.since as string | undefined;

    const conditions = [eq(pluginLogs.pluginId, plugin.id)];
    if (level) {
      conditions.push(eq(pluginLogs.level, level));
    }
    if (since) {
      const sinceDate = new Date(since);
      if (!isNaN(sinceDate.getTime())) {
        conditions.push(gte(pluginLogs.createdAt, sinceDate));
      }
    }

    const rows = await db
      .select()
      .from(pluginLogs)
      .where(and(...conditions))
      .orderBy(desc(pluginLogs.createdAt))
      .limit(limit);

    res.json(rows);
  });

  /**
   * POST /api/plugins/:pluginId/upgrade
   *
   * Upgrade a plugin to a newer version.
   *
   * Upgrades are restricted to instance admins because they fetch and inspect
   * new package contents on the host before activation.
   *
   * Request body (optional):
   * - version: Target version (defaults to latest)
   *
   * If the upgrade adds new capabilities, the plugin transitions to
   * 'upgrade_pending' state for board approval. Otherwise, it goes
   * directly to 'ready'.
   *
   * Response: PluginRecord
   * Errors: 404 if plugin not found, 400 for lifecycle errors
   */
  router.post("/plugins/:pluginId/upgrade", async (req, res) => {
    assertInstanceAdmin(req);
    const { pluginId } = req.params;
    const body = req.body as { version?: string; force?: boolean } | undefined;
    const version = body?.version;
    // `force=true` (instance admin only — already gated above) approves any
    // capability escalation in the new manifest. Without it, the loader
    // throws when the new manifest declares capabilities the old one didn't.
    const force = body?.force === true;

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    try {
      // Upgrade the plugin - this would typically:
      // 1. Download the new version
      // 2. Compare capabilities
      // 3. If new capabilities, mark as upgrade_pending
      // 4. Otherwise, transition to ready
      const result = await lifecycle.upgrade(plugin.id, version, { force });
      await logPluginMutationActivity(req, "plugin.upgraded", plugin.id, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        previousVersion: plugin.version,
        version: result?.version ?? plugin.version,
        targetVersion: version ?? null,
      });
      publishGlobalLiveEvent({ type: "plugin.ui.updated", payload: { pluginId: plugin.id, action: "upgraded" } });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  // ===========================================================================
  // Plugin configuration routes
  // ===========================================================================

  /**
   * GET /api/plugins/:pluginId/config
   *
   * Retrieve the current company-scoped configuration for a plugin.
   *
   * Returns the `PluginConfig` record if one exists, or `null` if the plugin
   * has not yet been configured.
   *
   * **Authority (BLO-20794):** instance admin, matching the POST write side.
   * This row holds live plugin credentials, so reading it is at least as
   * sensitive as writing it; the previous `assertBoardOrgAccess` gate let any
   * board actor with one company membership read every plugin's secrets.
   *
   * **Masking:** secret-bearing values are replaced with `__redacted__` before
   * the row leaves the process — defence in depth behind the authority gate,
   * and what keeps the secret off an admin's screen and out of a browser cache.
   * Secret *pointers* survive intact so the config form can still render the
   * binding. POST restores anything echoed back unchanged, so a read/write
   * round-trip is lossless (see `plugin-config-masking.ts`).
   *
   * Response: `PluginConfig | null`
   * Errors: 404 if plugin not found
   */
  router.get("/plugins/:pluginId/config", async (req, res) => {
    assertInstanceAdmin(req);
    const { pluginId } = req.params;
    const companyId = requirePluginConfigCompanyId(req, req.query.companyId);

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const config = await registry.getConfig(plugin.id, companyId);
    if (!config) {
      res.json(config);
      return;
    }

    const schema = plugin.manifestJson?.instanceConfigSchema;
    res.json({
      ...config,
      configJson: maskPluginConfigJson(config.configJson, schema),
    });
  });

  /**
   * POST /api/plugins/:pluginId/config
   *
   * Save (create or replace) the company-scoped configuration for a plugin.
   *
   * The caller provides the full `configJson` object. The server persists it
   * via `registry.upsertConfig()`.
   *
   * Request body:
   * - `companyId`: Company that owns this plugin config row
   * - `configJson`: Configuration values matching the plugin's `instanceConfigSchema`
   *
   * Response: `PluginConfig`
   * Errors:
   * - 400 if request validation fails
   * - 404 if plugin not found
   */
  router.post("/plugins/:pluginId/config", async (req, res) => {
    assertInstanceAdmin(req);
    const { pluginId } = req.params;

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const body = req.body as { companyId?: unknown; configJson?: Record<string, unknown> } | undefined;
    const companyId = requirePluginConfigCompanyId(req, body?.companyId);
    if (!body?.configJson || typeof body.configJson !== "object" || Array.isArray(body.configJson)) {
      res.status(400).json({ error: '"configJson" is required and must be an object' });
      return;
    }

    // Strip devUiUrl unless the caller is an instance admin. devUiUrl activates
    // a dev-proxy in the static file route that could be abused for SSRF if any
    // board-level user were allowed to set it.
    if (
      "devUiUrl" in body.configJson &&
      !(req.actor.type === "board" && req.actor.isInstanceAdmin)
    ) {
      delete body.configJson.devUiUrl;
    }

    const schema = plugin.manifestJson?.instanceConfigSchema;
    const postedConfigJson = body.configJson;

    try {
      // The mask-restore read and the whole-row write must be one atomic unit
      // (BLO-26529). Splitting them loses updates: request A rotates a secret
      // S0 -> S1 and commits inside the window between request B's
      // `getConfig()` snapshot and B's `upsertConfig()`, so B restores the
      // stale S0 from its own snapshot and silently reverts the rotation.
      //
      // `pg_advisory_xact_lock` rather than `SELECT ... FOR UPDATE` because the
      // `plugin_config` row does not exist before the first save, and a row
      // lock on a row that isn't there serialises nothing. The lock is held
      // until commit/rollback, so the restore always reads the newest committed
      // config and the sentinel resolves to whatever actually survives — which
      // is what makes a stale masked response unable to revert a rotation.
      const outcome = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:plugin-config:${plugin.id}:${companyId}`}, 0))`,
        );

        const txRegistry = pluginRegistryService(txDb);

        // Restore any value the caller echoed back as the mask sentinel from the
        // masked GET (BLO-20794). Must run before validation: `__redacted__` would
        // otherwise fail a `pattern`/`minLength` constraint on the secret field, and
        // must run before the secret-ref extraction so bindings are read from the
        // real stored pointers.
        const storedConfig = await txRegistry.getConfig(plugin.id, companyId);
        const merged = mergeMaskedPluginConfig(
          postedConfigJson,
          storedConfig && typeof storedConfig === "object" ? storedConfig.configJson : null,
          schema,
        );
        // A sentinel inside an array that was reordered or had entries removed
        // cannot be resolved without risking re-homing the credential onto a
        // different entry. Refuse the write and make the operator re-enter it.
        if (merged.unresolvedMaskPaths.length > 0) {
          return {
            ok: false as const,
            body: {
              error:
                "Masked secret values could not be matched to stored configuration because the surrounding array changed. Re-enter the affected secrets explicitly.",
              unresolvedMaskPaths: merged.unresolvedMaskPaths,
            },
          };
        }
        const configJson = merged.configJson;

        // Validate configJson against the plugin's instanceConfigSchema (if declared).
        // This ensures CLI/API callers get the same validation the UI performs client-side.
        if (schema && Object.keys(schema).length > 0) {
          const validation = validateInstanceConfig(configJson, schema);
          if (!validation.valid) {
            return {
              ok: false as const,
              body: {
                error: "Configuration does not match the plugin's instanceConfigSchema",
                fieldErrors: validation.errors,
              },
            };
          }
        }

        // Secret-ref bindings are synchronised inside the same transaction so
        // they commit with — and roll back with — the config version that wins.
        const secretRefs = extractSecretRefBindingsFromConfig(configJson, schema);
        await validatePluginSecretRefsForCompany(companyId, secretRefs, txDb);
        await secretService(txDb).syncSecretRefsForTarget(
          companyId,
          { targetType: "plugin", targetId: plugin.id },
          secretRefs,
          { replaceAll: true },
        );

        const result = await txRegistry.upsertConfig(plugin.id, companyId, {
          companyId,
          configJson,
        });
        return { ok: true as const, result, configJson, secretRefs };
      });

      if (!outcome.ok) {
        res.status(400).json(outcome.body);
        return;
      }

      const { result, configJson, secretRefs } = outcome;

      await logPluginMutationActivity(req, "plugin.config.updated", plugin.id, {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        companyId,
        secretRefCount: secretRefs.length,
        configKeyCount: Object.keys(configJson).length,
      });

      // Worker notification runs after the transaction commits: it is a network
      // round-trip to another process, and holding the config lock across it
      // would stall every other admin save for the duration of an RPC timeout.
      // Notify the running worker about the config change (PLUGIN_SPEC §25.4.4).
      // If the worker implements onConfigChanged, send the new config via RPC.
      // If it doesn't (METHOD_NOT_IMPLEMENTED), restart the worker so it picks
      // up the new config on re-initialize. If no worker is running, skip.
      if (bridgeDeps?.workerManager.isRunning(plugin.id)) {
        try {
          await bridgeDeps.workerManager.call(
            plugin.id,
            "configChanged",
            { config: configJson, companyId },
          );
        } catch (rpcErr) {
          if (
            rpcErr instanceof JsonRpcCallError &&
            rpcErr.code === PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED
          ) {
            // Worker doesn't handle live config — restart it.
            try {
              await lifecycle.restartWorker(plugin.id);
            } catch {
              // Restart failure is non-fatal for the config save response.
            }
          }
          // Other RPC errors (timeout, unavailable) are non-fatal — config is
          // already persisted and will take effect on next worker restart.
        }
      }

      // Mask the echo for the same reason the GET is masked — the persisted row
      // holds plaintext and this response would otherwise hand it straight back.
      res.json(
        result
          ? { ...result, configJson: maskPluginConfigJson(result.configJson, schema) }
          : result,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  /**
   * DELETE /api/plugins/:pluginId/config?companyId=...
   *
   * Remove one company's configuration row for a plugin — the inverse of the
   * POST above, and the only way to un-configure a single company without
   * uninstalling the plugin for every company.
   *
   * Why this exists (BLO-19568, BLO-42285): `listConfigCompanyIds()` counts
   * `plugin_config` ROWS, not installs. A row copied onto a company that never
   * really installed the plugin therefore makes the install permanently
   * "multi-company" — public webhook URLs 400 because a sender such as Slack
   * cannot append `?companyId=`, and the job scheduler fans every tick out onto
   * a company whose secrets can never bind. `registry.deleteConfig()` has
   * existed since the company-scoping work but had no caller, so the only
   * available repair was raw SQL against the production database.
   *
   * Scope: `plugin_config` and its secret-ref bindings only. A
   * `plugin_company_settings` row for the same (plugin, company) pair is
   * deliberately left alone — `listConfigCompanyIds()` reads `plugin_config`
   * only, so it does not keep the install multi-company.
   *
   * Response: `{ deleted: true }`
   * Errors:
   * - 400 if `companyId` is missing
   * - 404 if the plugin, or that company's config row, does not exist
   */
  router.delete("/plugins/:pluginId/config", async (req, res) => {
    assertInstanceAdmin(req);
    const { pluginId } = req.params;
    const companyId = requirePluginConfigCompanyId(req, req.query.companyId);

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    // Same advisory lock, and the same key, as the POST (BLO-26529). Without
    // it a concurrent save can interleave: the save writes its secret-ref
    // bindings, this transaction deletes the row, and the bindings outlive the
    // config they belong to.
    const deleted = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:plugin-config:${plugin.id}:${companyId}`}, 0))`,
      );

      // Delete the row first and stop if there was none. The binding sync
      // below is an unconditional delete, so running it ahead of this check
      // would commit a destructive write on the 404 path: an operator probing
      // candidate companyIds for the phantom row would wipe each probed
      // company's plugin secret-ref bindings while every probe reported 404.
      const row = await pluginRegistryService(txDb).deleteConfig(plugin.id, companyId);
      if (!row) return null;

      // `syncSecretRefsForTarget` with an empty set and `replaceAll` is the
      // same call the POST makes, so the delete leaves exactly the state a save
      // of an empty config would.
      await secretService(txDb).syncSecretRefsForTarget(
        companyId,
        { targetType: "plugin", targetId: plugin.id },
        [],
        { replaceAll: true },
      );
      return row;
    });

    if (!deleted) {
      res.status(404).json({ error: "Plugin config not found" });
      return;
    }

    await logPluginMutationActivity(req, "plugin.config.deleted", plugin.id, {
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      companyId,
    });

    // Deliberately no worker RPC. The two readers that matter — this file's
    // webhook company resolution and the job scheduler's fan-out — both call
    // `listConfigCompanyIds()` against the database per request and per tick,
    // so they observe the delete immediately. A worker still holding config in
    // memory for a company nothing dispatches to any more is inert.
    res.json({ deleted: true });
  });

  /**
   * POST /api/plugins/:pluginId/config/test
   *
   * Test a plugin configuration without persisting it by calling the plugin
   * worker's `validateConfig` RPC method.
   *
   * Only works when the plugin's worker implements `onValidateConfig`.
   * If the worker does not implement the method, returns
   * `{ valid: false, supported: false, message: "..." }` with HTTP 200.
   *
   * Request body:
   * - `configJson`: Configuration values to validate
   *
   * Response: `{ valid: boolean; message?: string; supported?: boolean }`
   * Errors:
   * - 400 if request validation fails
   * - 404 if plugin not found
   * - 501 if bridge deps (worker manager) are not configured
   * - 502 if the worker is unavailable
   */
  router.post("/plugins/:pluginId/config/test", async (req, res) => {
    // Instance admin, matching GET and POST on this resource (BLO-20794). This
    // handler restores masked-out stored secrets before handing the config to
    // the worker, so a lesser actor could otherwise post `__redacted__` and have
    // the real credential exercised against a destination of their choosing.
    assertInstanceAdmin(req);

    if (!bridgeDeps) {
      res.status(501).json({ error: "Plugin bridge is not enabled" });
      return;
    }

    const { pluginId } = req.params;

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    if (plugin.status !== "ready") {
      res.status(400).json({
        error: `Plugin is not ready (current status: ${plugin.status})`,
      });
      return;
    }

    const body = req.body as { companyId?: unknown; configJson?: Record<string, unknown> } | undefined;
    const companyId = requirePluginConfigCompanyId(req, body?.companyId);
    if (!body?.configJson || typeof body.configJson !== "object" || Array.isArray(body.configJson)) {
      res.status(400).json({ error: '"configJson" is required and must be an object' });
      return;
    }

    const schema = plugin.manifestJson?.instanceConfigSchema;
    // Preserve values discarded while canonicalizing the submitted config. The
    // worker receives the normalized value below, while this pre-merge set
    // keeps diagnostics redacted if they reflect discarded request material.
    const submittedSecretValues = collectPluginConfigSecretValues(body.configJson, schema);

    // Same masked round-trip as the save path: testing an unmodified config
    // read back from the masked GET must exercise the stored secret, not the
    // sentinel.
    const storedTestConfig = await registry.getConfig(plugin.id, companyId);
    const mergedTest = mergeMaskedPluginConfig(
      body.configJson,
      storedTestConfig && typeof storedTestConfig === "object" ? storedTestConfig.configJson : null,
      plugin.manifestJson?.instanceConfigSchema,
    );
    if (mergedTest.unresolvedMaskPaths.length > 0) {
      res.status(400).json({
        error:
          "Masked secret values could not be matched to stored configuration because the surrounding array changed. Re-enter the affected secrets explicitly.",
        unresolvedMaskPaths: mergedTest.unresolvedMaskPaths,
      });
      return;
    }
    const testConfigJson = mergedTest.configJson;

    // Fast schema-level rejection before hitting the worker RPC.
    if (schema && Object.keys(schema).length > 0) {
      const validation = validateInstanceConfig(testConfigJson, schema);
      if (!validation.valid) {
        res.status(400).json({
          error: "Configuration does not match the plugin's instanceConfigSchema",
          fieldErrors: validation.errors,
        });
        return;
      }
    }

    // The worker is handed restored plaintext, and both its diagnostics and any
    // error it throws are author-controlled strings that flow back to the
    // client. Scrub the secrets out of everything this handler emits, so a
    // worker cannot echo a credential through the endpoint whose whole job is
    // to mask it (BLO-20871).
    const testSecretValues = [
      ...new Set([
        ...submittedSecretValues,
        ...collectPluginConfigSecretValues(testConfigJson, schema),
      ]),
    ];

    try {
      const secretRefs = extractSecretRefBindingsFromConfig(testConfigJson, schema);
      await validatePluginSecretRefsForCompany(companyId, secretRefs);

      const result = await bridgeDeps.workerManager.call(
        plugin.id,
        "validateConfig",
        { config: testConfigJson },
      );

      // The worker returns PluginConfigValidationResult { ok, warnings?, errors? }
      // Map to the frontend-expected shape { valid, message? }
      if (result.ok) {
        const warningText = result.warnings?.length
          ? `Warnings: ${result.warnings.join("; ")}`
          : undefined;
        res.json({ valid: true, message: redactSecretValuesFromText(warningText, testSecretValues) });
      } else {
        const errorText = result.errors?.length
          ? result.errors.join("; ")
          : "Configuration validation failed.";
        res.json({ valid: false, message: redactSecretValuesFromText(errorText, testSecretValues) });
      }
    } catch (err) {
      // If the worker does not implement validateConfig, return a structured response
      if (
        err instanceof JsonRpcCallError &&
        err.code === PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED
      ) {
        res.json({
          valid: false,
          supported: false,
          message: "This plugin does not support configuration testing.",
        });
        return;
      }

      // Worker unavailable or other RPC errors. Both `message` and the
      // free-form `details` come from the worker, so redact across the whole
      // payload — structurally, not by stringify/replace/parse, which would
      // miss a credential containing a quote or backslash.
      const bridgeError = redactSecretValuesDeep(
        mapRpcErrorToBridgeError(err),
        testSecretValues,
      );
      res.status(502).json(bridgeError);
    }
  });

  // ===========================================================================
  // Job scheduling routes
  // ===========================================================================

  /**
   * GET /api/plugins/:pluginId/jobs
   *
   * List all scheduled jobs for a plugin.
   *
   * Query params:
   * - `status` (optional): Filter by job status (`active`, `paused`, `failed`)
   *
   * Response: PluginJobRecord[]
   * Errors: 404 if plugin not found
   */
  router.get("/plugins/:pluginId/jobs", async (req, res) => {
    assertBoardOrgAccess(req);
    if (!jobDeps) {
      res.status(501).json({ error: "Job scheduling is not enabled" });
      return;
    }

    const { pluginId } = req.params;
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const rawStatus = req.query.status as string | undefined;
    const validStatuses = ["active", "paused", "failed"];
    if (rawStatus !== undefined && !validStatuses.includes(rawStatus)) {
      res.status(400).json({
        error: `Invalid status '${rawStatus}'. Must be one of: ${validStatuses.join(", ")}`,
      });
      return;
    }

    try {
      const jobs = await jobDeps.jobStore.listJobs(
        plugin.id,
        rawStatus as "active" | "paused" | "failed" | undefined,
      );
      res.json(jobs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  /**
   * GET /api/plugins/:pluginId/jobs/:jobId/runs
   *
   * List execution history for a specific job.
   *
   * Query params:
   * - `limit` (optional): Maximum number of runs to return (default: 50)
   *
   * Response: PluginJobRunRecord[]
   * Errors: 404 if plugin not found
   */
  router.get("/plugins/:pluginId/jobs/:jobId/runs", async (req, res) => {
    assertBoardOrgAccess(req);
    if (!jobDeps) {
      res.status(501).json({ error: "Job scheduling is not enabled" });
      return;
    }

    const { pluginId, jobId } = req.params;
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const job = await jobDeps.jobStore.getJobByIdForPlugin(plugin.id, jobId);
    if (!job) {
      res.status(404).json({ error: "Job not found" });
      return;
    }

    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 25;
    if (isNaN(limit) || limit < 1 || limit > 500) {
      res.status(400).json({ error: "limit must be a number between 1 and 500" });
      return;
    }

    try {
      const runs = await jobDeps.jobStore.listRunsByJob(jobId, limit);
      res.json(runs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  /**
   * POST /api/plugins/:pluginId/jobs/:jobId/trigger
   *
   * Manually trigger a job execution outside its cron schedule.
   *
   * Creates a run with `trigger: "manual"` and dispatches immediately.
   * The response returns before the job completes (non-blocking).
   *
   * Response: `{ runId: string, jobId: string }`
   * Errors:
   * - 404 if plugin not found
   * - 400 if job not found, not active, already running, or worker unavailable
   */
  router.post("/plugins/:pluginId/jobs/:jobId/trigger", async (req, res) => {
    assertInstanceAdmin(req);
    if (!jobDeps) {
      res.status(501).json({ error: "Job scheduling is not enabled" });
      return;
    }

    const { pluginId, jobId } = req.params;
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const job = await jobDeps.jobStore.getJobByIdForPlugin(plugin.id, jobId);
    if (!job) {
      res.status(404).json({ error: "Job not found" });
      return;
    }

    try {
      const result = await jobDeps.scheduler.triggerJob(jobId, "manual");
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  });

  // ===========================================================================
  // Webhook ingestion route
  // ===========================================================================

  /**
   * POST /api/plugins/:pluginId/webhooks/:endpointKey
   *
   * Receive an inbound webhook delivery for a plugin.
   *
   * This route is called by external systems (e.g. GitHub, Linear, Stripe) to
   * deliver webhook payloads to a plugin. The host validates that:
   * 1. The plugin exists and is in 'ready' state
   * 2. The plugin declares the `webhooks.receive` capability
   * 3. The `endpointKey` matches a declared webhook in the manifest
   *
   * The delivery is recorded in the `plugin_webhook_deliveries` table and
   * dispatched to the worker via the `handleWebhook` RPC method.
   *
   * **Note:** This route does NOT require board authentication — webhook
   * endpoints must be publicly accessible for external callers. Signature
   * verification is the plugin's responsibility.
   *
   * Response: `{ deliveryId: string, status: string }`
   * Errors:
   * - 404 if plugin not found or endpointKey not declared
   * - 400 if the manifest is missing, lacks the webhooks.receive capability,
   *   or an explicit companyId is required for a multi-company plugin
   * - 404 if an explicit companyId is not configured
   * - 503 (with `Retry-After`) if no company is configured yet
   * - 410 if the plugin has been uninstalled (the endpoint is gone for good)
   * - 503 (with `Retry-After`) if the plugin is not ready but can recover
   * - 502 if the worker is unavailable or the RPC call fails
   *
   * Readiness is a *transient, server-side* condition, so it answers 503 and
   * not 4xx: a conforming sender treats 4xx as permanent and discards the
   * payload outright. Alertmanager did exactly that during the 2026-08-18
   * outage ("notify retry canceled due to unrecoverable error ... status code
   * 400"), destroying every alert that fired across a 5.8h window. Keep this
   * retryable; delayed alerts are recoverable, dropped ones are not.
   *
   * "Not ready" is a *partition*, not a negation — see
   * {@link WEBHOOK_TERMINAL_PLUGIN_STATUSES}. Only statuses named terminal
   * answer 410 (`uninstalled`: telling a sender to retry a plugin that no
   * longer exists trades dropped payloads for an unclearable alarm and an
   * unbounded retry loop); everything else non-ready retries.
   *
   * The sibling readiness guard on the plugin-scoped API route above is still
   * a plain `!== "ready"` catch-all, so it answers 503 for `uninstalled` where
   * this route answers 410. That drift is known and deliberate for now: its
   * callers are plugin-authored clients rather than Alertmanager, so the
   * payload-loss stakes differ. It is the next guard to partition.
   *
   * Both arms of that guard increment
   * {@link PLUGIN_WEBHOOK_DELIVERY_REJECTED_METRIC} before responding, so the
   * volume Paperclip turned away stays answerable from the scraped registry
   * rather than only from the sender's logs (BLO-28803). Deferral makes this
   * necessary: since deliveries are retried rather than destroyed, a plugin
   * bouncing every batch for hours is otherwise indistinguishable from one
   * receiving none.
   */
  router.post("/plugins/:pluginId/webhooks/:endpointKey", async (req, res) => {
    if (!webhookDeps) {
      res.status(501).json({ error: "Webhook ingestion is not enabled" });
      return;
    }

    const { pluginId, endpointKey } = req.params;

    // Step 1: Resolve the plugin
    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    // Step 2: Validate the plugin is in 'ready' state.
    //
    // Partition, not negation — and the unknown case falls to the safe side.
    // Only statuses named terminal answer 410; every other non-ready status,
    // including one this build has never heard of, answers 503 + Retry-After.
    // The request is well-formed and the fault is ours.
    if (plugin.status !== "ready") {
      // Record before responding, on both arms. The insert at Step 6 is far
      // below this guard, so without this a rejected delivery leaves no trace
      // anywhere in Paperclip and the only evidence of a bounced batch lives in
      // the sender's logs — which is exactly how the 2026-08-18 blackout
      // (BLO-20813) became unreconstructable from here. Labels come from the
      // resolved row, never from `pluginId`; see BLO-28803 for the bound.
      const rejection = {
        pluginKey: plugin.pluginKey,
        pluginId,
        endpointKey,
        pluginStatus: plugin.status,
      };
      if (WEBHOOK_TERMINAL_PLUGIN_STATUSES.has(plugin.status as PluginStatus)) {
        recordPluginWebhookDeliveryRejected({
          ...rejection,
          responseClass: "terminal",
          httpStatus: 410,
        });
        res.status(410).json({
          error: `Plugin has been uninstalled (current status: ${plugin.status})`,
        });
        return;
      }
      recordPluginWebhookDeliveryRejected({
        ...rejection,
        responseClass: "retryable",
        httpStatus: 503,
      });
      res.setHeader("Retry-After", String(WEBHOOK_NOT_READY_RETRY_AFTER_SECONDS));
      res.status(503).json({
        error: `Plugin is not ready (current status: ${plugin.status})`,
      });
      return;
    }

    // Step 3: Validate the plugin has webhooks.receive capability
    const manifest = plugin.manifestJson;
    if (!manifest) {
      res.status(400).json({ error: "Plugin manifest is missing" });
      return;
    }

    const capabilities = manifest.capabilities ?? [];
    if (!capabilities.includes("webhooks.receive")) {
      res.status(400).json({
        error: "Plugin does not have the webhooks.receive capability",
      });
      return;
    }

    // Step 4: Validate the endpointKey exists in the manifest's webhook declarations
    const declaredWebhooks = manifest.webhooks ?? [];
    const webhookDecl = declaredWebhooks.find(
      (w) => w.endpointKey === endpointKey,
    );
    if (!webhookDecl) {
      res.status(404).json({
        error: `Webhook endpoint '${endpointKey}' is not declared by this plugin`,
      });
      return;
    }

    // Step 4b: Slack-style url_verification handshake.
    //
    // Slack tests Events API URLs with a one-time POST that carries
    // { type: "url_verification", challenge: "<token>" } and expects the
    // response body to echo the challenge. Answered host-side because the
    // challenge is a transport convention, not plugin logic — a worker that
    // reports a disposition (BLO-38643) still has no way to choose the whole
    // response shape.
    const verifBody = req.body as { type?: unknown; challenge?: unknown } | undefined;
    if (
      verifBody?.type === "url_verification" &&
      typeof verifBody.challenge === "string"
    ) {
      res.status(200).json({ challenge: verifBody.challenge });
      return;
    }

    // Public webhook routes predate company-scoped plugin config. Preserve
    // existing single-company URLs by inferring the only configured company,
    // while requiring an explicit query parameter when the plugin is
    // configured for more than one company. The selected company is attached
    // to the worker invocation so nested config, secret, state, and entity
    // calls remain protected by the normal invocation-scope guards.
    const requestedCompanyId =
      typeof req.query.companyId === "string" && req.query.companyId.trim().length > 0
        ? req.query.companyId.trim()
        : null;
    const configuredCompanyIds = await registry.listConfigCompanyIds(plugin.id);
    let companyId: string;
    if (requestedCompanyId) {
      if (!configuredCompanyIds.includes(requestedCompanyId)) {
        res.status(404).json({ error: "Plugin is not configured for that company" });
        return;
      }
      companyId = requestedCompanyId;
    } else if (configuredCompanyIds.length === 1) {
      companyId = configuredCompanyIds[0]!;
    } else if (configuredCompanyIds.length === 0) {
      // Company configuration is operator-controlled and may be written after
      // the plugin reaches ready. Treat that transient state like readiness so
      // senders retain the payload instead of classifying it as permanent.
      res.setHeader("Retry-After", String(WEBHOOK_NOT_READY_RETRY_AFTER_SECONDS));
      res.status(503).json({
        error: "Plugin must be configured for a company before receiving webhooks",
      });
      return;
    } else {
      res.status(400).json({
        error: '"companyId" query parameter is required for a multi-company plugin',
      });
      return;
    }

    // Step 5: Extract request data
    const requestId = randomUUID();
    const rawHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") {
        rawHeaders[key] = value;
      } else if (Array.isArray(value)) {
        rawHeaders[key] = value.join(", ");
      }
    }

    // Use the raw buffer stashed by the express.json() `verify` callback.
    // This preserves the exact bytes the provider signed, whereas
    // JSON.stringify(req.body) would re-serialize and break HMAC verification.
    const stashedRaw = (req as unknown as { rawBody?: Buffer }).rawBody;
    const rawBody = stashedRaw ? stashedRaw.toString("utf-8") : "";
    // An unparsed body is a Buffer, which both the jsonb insert and the worker RPC would
    // serialize byte by byte. The worker still gets the body, decoded as UTF-8, in `rawBody`.
    const unparsed = Buffer.isBuffer(req.body);
    const parsedBody = unparsed ? undefined : req.body as unknown;
    const payload: Record<string, unknown> = unparsed
      ? { unparsedBytes: (req.body as Buffer).length }
      : (req.body as Record<string, unknown> | undefined) ?? {};

    // Step 6: Record the delivery in the database
    const startedAt = new Date();
    const [delivery] = await db
      .insert(pluginWebhookDeliveries)
      .values({
        pluginId: plugin.id,
        companyId,
        webhookKey: endpointKey,
        status: "pending",
        payload: maskDeliveryPayload(payload),
        headers: maskHeaders(rawHeaders),
        startedAt,
      })
      .returning({ id: pluginWebhookDeliveries.id });

    // Step 7: Dispatch to the worker via handleWebhook RPC
    try {
      const handlerResult = await webhookDeps.workerManager.call(plugin.id, "handleWebhook", {
        companyId,
        endpointKey,
        headers: req.headers as Record<string, string | string[]>,
        rawBody,
        parsedBody,
        requestId,
      });

      // Step 8: Update delivery record to success
      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();
      await db
        .update(pluginWebhookDeliveries)
        .set({
          status: "success",
          durationMs,
          finishedAt,
        })
        .where(eq(pluginWebhookDeliveries.id, delivery.id));

      // `status: "success"` describes the TRANSPORT — the worker was reached and
      // did not throw. It is true of a deliberate drop too, so on its own it is
      // an affirmative claim of success over a destroyed payload. The plugin's
      // disposition is spread in beside it so a sender can tell the two apart
      // from the response alone (BLO-38643).
      res.status(200).json({
        deliveryId: delivery.id,
        status: "success",
        ...webhookDisposition(handlerResult),
      });
    } catch (err) {
      // Step 8 (error): Update delivery record to failed
      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();
      const errorMessage = (err instanceof Error ? err.message : String(err)).replace(
        SENDER_REPLY_FIELD,
        '"$1":"[Redacted]"',
      );

      await db
        .update(pluginWebhookDeliveries)
        .set({
          status: "failed",
          durationMs,
          error: errorMessage,
          finishedAt,
        })
        .where(eq(pluginWebhookDeliveries.id, delivery.id));

      res.status(502).json({
        deliveryId: delivery.id,
        status: "failed",
        error: errorMessage,
      });
    }
  });

  // ===========================================================================
  // Company-scoped trusted local folders
  // ===========================================================================

  router.get("/plugins/:pluginId/companies/:companyId/local-folders", async (req, res) => {
    assertBoardOrgAccess(req);
    const { pluginId, companyId } = req.params;
    assertCompanyAccess(req, companyId);

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const settings = await registry.getCompanySettings(plugin.id, companyId);
    const storedFolders = getStoredLocalFolders(settings?.settingsJson);
    const declarations = plugin.manifestJson.localFolders ?? [];
    const folderKeys = declarations.map((declaration) => declaration.folderKey);

    const statuses = await Promise.all(folderKeys.map((folderKey) =>
      inspectPluginLocalFolder({
        folderKey,
        declaration: findLocalFolderDeclaration(declarations, folderKey),
        storedConfig: storedFolders[folderKey] ?? null,
      })));

    res.json({
      pluginId: plugin.id,
      companyId,
      declarations,
      folders: statuses,
    });
  });

  router.get("/plugins/:pluginId/companies/:companyId/local-folders/:folderKey/status", async (req, res) => {
    assertBoardOrgAccess(req);
    const { pluginId, companyId, folderKey } = req.params;
    assertCompanyAccess(req, companyId);

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const settings = await registry.getCompanySettings(plugin.id, companyId);
    const storedFolders = getStoredLocalFolders(settings?.settingsJson);
    const declarations = plugin.manifestJson.localFolders ?? [];
    const declaration = requireLocalFolderDeclaration(declarations, folderKey);
    const status = await inspectPluginLocalFolder({
      folderKey,
      declaration,
      storedConfig: storedFolders[folderKey] ?? null,
    });
    res.json(status);
  });

  router.post("/plugins/:pluginId/companies/:companyId/local-folders/:folderKey/validate", async (req, res) => {
    assertBoardOrgAccess(req);
    const { pluginId, companyId, folderKey } = req.params;
    assertCompanyAccess(req, companyId);

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const body = req.body as {
      path?: unknown;
      access?: "read" | "readWrite";
      requiredDirectories?: string[];
      requiredFiles?: string[];
    } | undefined;
    if (typeof body?.path !== "string" || body.path.trim().length === 0) {
      res.status(400).json({ error: '"path" is required and must be a non-empty string' });
      return;
    }

    const declaration = requireLocalFolderDeclaration(plugin.manifestJson.localFolders ?? [], folderKey);
    const status = await inspectPluginLocalFolder({
      folderKey,
      declaration,
      overrideConfig: {
        path: body.path,
      },
    });
    res.json(status);
  });

  router.put("/plugins/:pluginId/companies/:companyId/local-folders/:folderKey", async (req, res) => {
    assertBoardOrgAccess(req);
    const { pluginId, companyId, folderKey } = req.params;
    assertCompanyAccess(req, companyId);

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    const body = req.body as {
      path?: unknown;
      access?: "read" | "readWrite";
      requiredDirectories?: string[];
      requiredFiles?: string[];
    } | undefined;
    if (typeof body?.path !== "string" || body.path.trim().length === 0) {
      res.status(400).json({ error: '"path" is required and must be a non-empty string' });
      return;
    }

    const existing = await registry.getCompanySettings(plugin.id, companyId);
    const declaration = requireLocalFolderDeclaration(plugin.manifestJson.localFolders ?? [], folderKey);
    const status = await inspectPluginLocalFolder({
      folderKey,
      declaration,
      storedConfig: getStoredLocalFolders(existing?.settingsJson)[folderKey] ?? null,
      overrideConfig: {
        path: body.path,
      },
    });

    const nextSettings = setStoredLocalFolder(existing?.settingsJson, folderKey, {
      path: body.path,
      access: status.access,
      requiredDirectories: status.requiredDirectories,
      requiredFiles: status.requiredFiles,
    });
    await registry.upsertCompanySettings(plugin.id, companyId, {
      enabled: existing?.enabled ?? true,
      settingsJson: nextSettings,
      lastError: status.healthy ? null : status.problems.map((item: { message: string }) => item.message).join("; "),
    });
    await logPluginMutationActivity(req, "plugin.local_folder.configured", plugin.id, {
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      companyId,
      folderKey,
      healthy: status.healthy,
    });

    res.json(status);
  });

  // ===========================================================================
  // Plugin health dashboard — aggregated diagnostics for the settings page
  // ===========================================================================

  /**
   * GET /api/plugins/:pluginId/dashboard
   *
   * Aggregated health dashboard data for a plugin's settings page.
   *
   * Returns worker diagnostics (status, uptime, crash history), recent job
   * runs, recent webhook deliveries, and the current health check result —
   * all in a single response to avoid multiple round-trips.
   *
   * Response: PluginDashboardData
   * Errors: 404 if plugin not found
   */
  router.get("/plugins/:pluginId/dashboard", async (req, res) => {
    assertBoardOrgAccess(req);
    const { pluginId } = req.params;

    const plugin = await resolvePlugin(registry, pluginId);
    if (!plugin) {
      res.status(404).json({ error: "Plugin not found" });
      return;
    }

    // --- Worker diagnostics ---
    let worker: {
      status: string;
      pid: number | null;
      uptime: number | null;
      consecutiveCrashes: number;
      totalCrashes: number;
      pendingRequests: number;
      lastCrashAt: number | null;
      nextRestartAt: number | null;
    } | null = null;

    // Try bridgeDeps first (primary source for worker manager), fallback to webhookDeps
    const wm = bridgeDeps?.workerManager ?? webhookDeps?.workerManager ?? null;
    if (wm) {
      const handle = wm.getWorker(plugin.id);
      if (handle) {
        const diag = handle.diagnostics();
        worker = {
          status: diag.status,
          pid: diag.pid,
          uptime: diag.uptime,
          consecutiveCrashes: diag.consecutiveCrashes,
          totalCrashes: diag.totalCrashes,
          pendingRequests: diag.pendingRequests,
          lastCrashAt: diag.lastCrashAt,
          nextRestartAt: diag.nextRestartAt,
        };
      }
    }

    // --- Recent job runs (last 10, newest first) ---
    let recentJobRuns: Array<{
      id: string;
      jobId: string;
      jobKey?: string;
      trigger: string;
      status: string;
      durationMs: number | null;
      error: string | null;
      startedAt: string | null;
      finishedAt: string | null;
      createdAt: string;
    }> = [];

    if (jobDeps) {
      try {
        const runs = await jobDeps.jobStore.listRunsByPlugin(plugin.id, undefined, 10);
        // Also fetch job definitions so we can include jobKey
        const jobs = await jobDeps.jobStore.listJobs(plugin.id);
        const jobKeyMap = new Map(jobs.map((j) => [j.id, j.jobKey]));

        recentJobRuns = runs
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
          .map((r) => ({
            id: r.id,
            jobId: r.jobId,
            jobKey: jobKeyMap.get(r.jobId) ?? undefined,
            trigger: r.trigger,
            status: r.status,
            durationMs: r.durationMs,
            error: r.error,
            startedAt: r.startedAt ? new Date(r.startedAt).toISOString() : null,
            finishedAt: r.finishedAt ? new Date(r.finishedAt).toISOString() : null,
            createdAt: new Date(r.createdAt).toISOString(),
          }));
      } catch {
        // Job data unavailable — leave empty
      }
    }

    // --- Recent webhook deliveries (last 10, newest first) ---
    let recentWebhookDeliveries: Array<{
      id: string;
      webhookKey: string;
      status: string;
      durationMs: number | null;
      error: string | null;
      startedAt: string | null;
      finishedAt: string | null;
      createdAt: string;
    }> = [];

    try {
      const deliveries = await db
        .select({
          id: pluginWebhookDeliveries.id,
          webhookKey: pluginWebhookDeliveries.webhookKey,
          status: pluginWebhookDeliveries.status,
          durationMs: pluginWebhookDeliveries.durationMs,
          error: pluginWebhookDeliveries.error,
          startedAt: pluginWebhookDeliveries.startedAt,
          finishedAt: pluginWebhookDeliveries.finishedAt,
          createdAt: pluginWebhookDeliveries.createdAt,
        })
        .from(pluginWebhookDeliveries)
        .where(eq(pluginWebhookDeliveries.pluginId, plugin.id))
        .orderBy(desc(pluginWebhookDeliveries.createdAt))
        .limit(10);

      recentWebhookDeliveries = deliveries.map((d) => ({
        id: d.id,
        webhookKey: d.webhookKey,
        status: d.status,
        durationMs: d.durationMs,
        error: d.error,
        startedAt: d.startedAt ? d.startedAt.toISOString() : null,
        finishedAt: d.finishedAt ? d.finishedAt.toISOString() : null,
        createdAt: d.createdAt.toISOString(),
      }));
    } catch {
      // Webhook data unavailable — leave empty
    }

    // --- Health check (same logic as GET /health) ---
    const checks: PluginHealthCheckResult["checks"] = [];

    checks.push({
      name: "registry",
      passed: true,
      message: "Plugin found in registry",
    });

    const hasValidManifest = Boolean(plugin.manifestJson?.id);
    checks.push({
      name: "manifest",
      passed: hasValidManifest,
      message: hasValidManifest ? "Manifest is valid" : "Manifest is invalid or missing",
    });

    const isHealthy = plugin.status === "ready";
    checks.push({
      name: "status",
      passed: isHealthy,
      message: `Current status: ${plugin.status}`,
    });

    const hasNoError = !plugin.lastError;
    if (!hasNoError) {
      checks.push({
        name: "error_state",
        passed: false,
        message: plugin.lastError ?? undefined,
      });
    }

    const health: PluginHealthCheckResult = {
      pluginId: plugin.id,
      status: plugin.status,
      healthy: isHealthy && hasValidManifest && hasNoError,
      checks,
      lastError: plugin.lastError ?? undefined,
    };

    res.json({
      pluginId: plugin.id,
      worker,
      recentJobRuns,
      recentWebhookDeliveries,
      health,
      checkedAt: new Date().toISOString(),
    });
  });

  return router;
}
