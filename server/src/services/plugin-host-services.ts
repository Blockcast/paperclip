import { conflict, forbidden, notFound } from "../errors.js";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agentTaskSessions as agentTaskSessionsTable,
  agentWakeupRequests,
  agents as agentsTable,
  approvals as approvalsTable,
  authUsers,
  budgetIncidents,
  costEvents,
  financeEvents,
  heartbeatRuns,
  invites,
  issues as issuesTable,
  labels as labelsTable,
  pluginLogs,
  pluginManagedResources,
  principalPermissionGrants,
  projects as projectsTable,
} from "@paperclipai/db";
import { eq, and, like, desc, inArray, sql, isNull, isNotNull, gt, lte } from "drizzle-orm";
import type {
  HostServices,
  Company,
  Agent,
  Project,
  Issue,
  Goal,
  PluginWorkspace,
  IssueComment,
  PluginIssueAssigneeSummary,
  PluginIssueOrchestrationSummary,
  PluginExecutionWorkspaceMetadata,
} from "@paperclipai/plugin-sdk";
import { CapabilityDeniedError, PLUGIN_ISSUE_PATCH_KEYS } from "@paperclipai/plugin-sdk";
import type { CreateIssueThreadInteraction, InviteJoinType, IssueDocumentSummary, PermissionKey, PrincipalType } from "@paperclipai/shared";
import {
  isClosedExecutionWorkspace,
  pluginOperationIssueOriginKind,
  resolveCreateIssueStatusDefault,
  createGoalSchema,
  createProjectSchema,
  updateGoalSchema,
  updateProjectSchema,
  updateCompanyMemberSchema,
} from "@paperclipai/shared";
import { companyService } from "./companies.js";
import { recordPluginMetric, recordPluginMetricObservation } from "./metrics.js";
import {
  ADAPTER_OVERRIDE_APPLY_SOURCE,
  ADAPTER_OVERRIDE_CLEAR_SOURCE,
  agentService,
  type AdapterOverrideRecord,
} from "./agents.js";
import { projectService } from "./projects.js";
import { executionWorkspaceService } from "./execution-workspaces.js";
import { issueService } from "./issues.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { goalService } from "./goals.js";
import { createMilestonesService } from "./milestones.js";
import { documentService } from "./documents.js";
import { heartbeatService, type HeartbeatServiceOptions, type WakeupDispatchOutcome } from "./heartbeat.js";
import { budgetService } from "./budgets.js";
import { financeService } from "./finance.js";
import { issueApprovalService } from "./issue-approvals.js";
import { subscribeCompanyLiveEvents } from "./live-events.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { pluginRegistryService } from "./plugin-registry.js";
import { pluginStateStore } from "./plugin-state-store.js";
import { pluginDatabaseService } from "./plugin-database.js";
import {
  assertPluginFencingGeneration,
  resolvePluginFencingPrecondition,
  type PluginFencingPreconditionInput,
  type ResolvedPluginFencingPrecondition,
} from "./plugin-fencing.js";
import { pluginManagedAgentService } from "./plugin-managed-agents.js";
import { pluginManagedRoutineService } from "./plugin-managed-routines.js";
import { routineService } from "./routines.js";
import { pluginManagedSkillService } from "./plugin-managed-skills.js";
import {
  assertConfiguredLocalFolder,
  assertWritableConfiguredLocalFolder,
  getStoredLocalFolders,
  deletePluginLocalFolderFile,
  inspectPluginLocalFolder,
  listPluginLocalFolderEntries,
  preparePluginLocalFolder,
  readPluginLocalFolderText,
  requireLocalFolderDeclaration,
  setStoredLocalFolder,
  writePluginLocalFolderTextAtomic,
} from "./plugin-local-folders.js";
import { createPluginSecretsHandler } from "./plugin-secrets-handler.js";
import { secretService } from "./secrets.js";
import { logActivity } from "./activity-log.js";
import type { PluginEventBus } from "./plugin-event-bus.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { PluginLifecycleManager } from "./plugin-lifecycle.js";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage, RequestOptions as HttpRequestOptions } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { logger } from "../middleware/logger.js";
import { isPrivateOrReservedIp } from "./remote-http-endpoint-guard.js";
import { getTelemetryClient } from "../telemetry.js";
import { accessService } from "./access.js";
import { principalGrantColumns } from "./access-columns.js";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { resolveApprovalWithSideEffects } from "./approval-resolution.js";
import { containsRedactedMarker, sanitizeRecord } from "../redaction.js";
import { redactInviteRecord } from "../routes/invite-response.js";
import {
  collectIssueHostCommandPaths,
  collectProjectExecutionWorkspaceCommandPaths,
  collectRemovedCommandPaths,
  projectHoldsBoardCommands,
} from "../routes/workspace-command-authz.js";
import { assertEnvironmentSelectionForCompany } from "../routes/environment-selection.js";
import { environmentService } from "./environments.js";
import { parseProjectExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import { type AgentExecutionConfig, refuseHostExecutionChange } from "./agent-host-execution.js";

/** A plugin may write on behalf of an agent, so these stay with the board. */
function assertNoPluginHostCommands(paths: string[]) {
  if (paths.length === 0) return;
  throw forbidden(`Plugins cannot set fields that can decide what the server runs (${paths.join(", ")}).`);
}

// A project, goal or issue patch is written to the row as given, so only listed keys get through.
const PLUGIN_PROJECT_PATCH_KEYS = [
  "name", "description", "status", "goalId", "goalIds", "leadAgentId", "targetDate", "color", "icon",
  "executionWorkspacePolicy", "archivedAt",
];
const PLUGIN_GOAL_PATCH_KEYS = ["title", "description", "level", "status", "parentId", "ownerAgentId", "targetDate"];

function assertPluginPatchKeys(patch: Record<string, unknown>, allowed: readonly string[]) {
  const refused = Object.keys(patch).filter((key) => !allowed.includes(key));
  if (refused.length > 0) throw forbidden(`Plugins cannot set these fields (${refused.join(", ")}).`);
}

/** The only env names a plugin may change on a pod agent: the model API endpoints (PEN-255). A broader pattern would let it redirect other tools' traffic. */
const PLUGIN_REPOINT_ENV_NAMES = new Set(["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"]);

/** The same for an agent's configuration, which also decides which program runs. */
function assertNoPluginHostExecutionChange(stored: AgentExecutionConfig, next: AgentExecutionConfig, outcome = "") {
  // A plugin may repoint a pod agent's API endpoint (PEN-255); other env stays with the board.
  const refusal = refuseHostExecutionChange("Plugins", stored, next, {
    envNameAllowed: (name) => PLUGIN_REPOINT_ENV_NAMES.has(name),
  });
  if (refusal) throw forbidden(outcome + refusal);
}

// ---------------------------------------------------------------------------
// Agent adapter-override (plugin host method `agents.updateAdapterOverrides`)
// ---------------------------------------------------------------------------

/**
 * Keys a plugin override may set on an agent's `adapterConfig`. The repoint use
 * case (PEN-255: route a company agent's traffic through api.penstock.run as a
 * canary) needs the endpoint + routing metadata only — NEVER raw credentials.
 * Per the adapter-registry contract, secrets travel via envKeys/process-env and
 * MUST NOT live in adapterConfig, so this allowlist intentionally excludes any
 * token/apiKey/authorization field. An override carrying a disallowed key is
 * rejected rather than silently dropped.
 */
const ADAPTER_OVERRIDE_ALLOWED_KEYS = new Set(["url", "baseUrl", "headers", "env", "model"]);

/** Split an override payload into allowlisted keys and rejected (disallowed) keys. */
function partitionAdapterOverrideKeys(overrides: Record<string, unknown>): {
  allowed: Record<string, unknown>;
  rejected: string[];
} {
  const allowed: Record<string, unknown> = {};
  const rejected: string[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (ADAPTER_OVERRIDE_ALLOWED_KEYS.has(key)) {
      allowed[key] = value;
    } else {
      rejected.push(key);
    }
  }
  return { allowed, rejected };
}

// Never leaves the database, which already holds the raw config, so no key is needed.
const adapterValueFingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify([value])).digest("hex");

// ---------------------------------------------------------------------------
// SSRF protection for plugin HTTP fetch
// ---------------------------------------------------------------------------

/** Maximum time (ms) a plugin fetch request may take before being aborted. */
const PLUGIN_FETCH_TIMEOUT_MS = 30_000;

/** Maximum time (ms) to wait for a DNS lookup before aborting. */
const DNS_LOOKUP_TIMEOUT_MS = 5_000;

/** Only these protocols are allowed for plugin HTTP requests. */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const TELEMETRY_EVENT_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Validate a URL for plugin fetch: protocol whitelist + private IP blocking.
 *
 * SSRF Prevention Strategy:
 * 1. Parse and validate the URL syntax
 * 2. Enforce protocol whitelist (http/https only)
 * 3. Resolve the hostname to IP(s) via DNS
 * 4. Validate that ALL resolved IPs are non-private
 * 5. Pin the first safe IP into the URL so fetch() does not re-resolve DNS
 *
 * This prevents DNS rebinding attacks where an attacker controls DNS to
 * resolve to a safe IP during validation, then to a private IP when fetch() runs.
 *
 * @returns Request-routing metadata used to connect directly to the resolved IP
 *          while preserving the original hostname for HTTP Host and TLS SNI.
 */
interface ValidatedFetchTarget {
  parsedUrl: URL;
  resolvedAddress: string;
  hostHeader: string;
  tlsServername?: string;
  useTls: boolean;
}

async function validateAndResolveFetchUrl(urlString: string): Promise<ValidatedFetchTarget> {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid URL: ${urlString}`);
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Disallowed protocol "${parsed.protocol}" — only http: and https: are permitted`,
    );
  }

  // Resolve the hostname to an IP and check for private ranges.
  // We pin the resolved IP into the URL to eliminate the TOCTOU window
  // between DNS resolution here and the second resolution fetch() would do.
  const originalHostname = parsed.hostname.replace(/^\[|\]$/g, ""); // strip IPv6 brackets
  const hostHeader = parsed.host; // includes port if non-default

  // Race the DNS lookup against a timeout to prevent indefinite hangs
  // when DNS is misconfigured or unresponsive.
  const dnsPromise = dnsLookup(originalHostname, { all: true });
  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(
      () => reject(new Error(`DNS lookup timed out after ${DNS_LOOKUP_TIMEOUT_MS}ms for ${originalHostname}`)),
      DNS_LOOKUP_TIMEOUT_MS,
    );
  });

  try {
    const results = await Promise.race([dnsPromise, timeoutPromise]);
    if (results.length === 0) {
      throw new Error(`DNS resolution returned no results for ${originalHostname}`);
    }

    // Filter to only non-private IPs instead of rejecting the entire request
    // when some IPs are private. This handles multi-homed hosts that resolve
    // to both private and public addresses.
    const safeResults = results.filter((entry) => !isPrivateOrReservedIp(entry.address));
    if (safeResults.length === 0) {
      throw new Error(
        `All resolved IPs for ${originalHostname} are in private/reserved ranges`,
      );
    }

    const resolved = safeResults[0]!;
    return {
      parsedUrl: parsed,
      resolvedAddress: resolved.address,
      hostHeader,
      tlsServername: parsed.protocol === "https:" && isIP(originalHostname) === 0
        ? originalHostname
        : undefined,
      useTls: parsed.protocol === "https:",
    };
  } catch (err) {
    // Re-throw our own errors; wrap DNS failures
    if (err instanceof Error && (
      err.message.startsWith("All resolved IPs") ||
      err.message.startsWith("DNS resolution returned") ||
      err.message.startsWith("DNS lookup timed out")
    )) throw err;
    throw new Error(`DNS resolution failed for ${originalHostname}: ${(err as Error).message}`);
  }
}

function buildPinnedRequestOptions(
  target: ValidatedFetchTarget,
  init?: RequestInit,
): { options: HttpRequestOptions & { servername?: string }; body: string | undefined } {
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  const body = init?.body === undefined || init?.body === null
    ? undefined
    : typeof init.body === "string"
      ? init.body
      : String(init.body);

  headers.set("Host", target.hostHeader);
  if (body !== undefined && !headers.has("content-length") && !headers.has("transfer-encoding")) {
    headers.set("content-length", String(Buffer.byteLength(body)));
  }

  const pathname = `${target.parsedUrl.pathname}${target.parsedUrl.search}`;
  const auth = target.parsedUrl.username || target.parsedUrl.password
    ? `${decodeURIComponent(target.parsedUrl.username)}:${decodeURIComponent(target.parsedUrl.password)}`
    : undefined;

  return {
    options: {
      protocol: target.parsedUrl.protocol,
      host: target.resolvedAddress,
      port: target.parsedUrl.port
        ? Number(target.parsedUrl.port)
        : target.useTls
          ? 443
          : 80,
      path: pathname,
      method,
      headers: Object.fromEntries(headers.entries()),
      auth,
      servername: target.tlsServername,
    },
    body,
  };
}

async function executePinnedHttpRequest(
  target: ValidatedFetchTarget,
  init: RequestInit | undefined,
  signal: AbortSignal,
): Promise<{ status: number; statusText: string; headers: Record<string, string>; body: string }> {
  const { options, body } = buildPinnedRequestOptions(target, init);

  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const requestFn = target.useTls ? httpsRequest : httpRequest;
    const req = requestFn({ ...options, signal }, resolve);

    req.on("error", reject);

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });

  const MAX_RESPONSE_BODY_BYTES = 200 * 1024 * 1024; // 200 MB
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  await new Promise<void>((resolve, reject) => {
    response.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_RESPONSE_BODY_BYTES) {
        chunks.length = 0;
        response.destroy(new Error(`Response body exceeded ${MAX_RESPONSE_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(buf);
    });
    response.on("end", resolve);
    response.on("error", reject);
  });

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) {
      headers[key] = value.join(", ");
    } else if (value !== undefined) {
      headers[key] = value;
    }
  }

  return {
    status: response.statusCode ?? 500,
    statusText: response.statusMessage ?? "",
    headers,
    body: Buffer.concat(chunks).toString("utf8"),
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PATH_LIKE_PATTERN = /[\\/]/;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;

function looksLikePath(value: string): boolean {
  const normalized = value.trim();
  return (
    PATH_LIKE_PATTERN.test(normalized)
    || WINDOWS_DRIVE_PATH_PATTERN.test(normalized)
  ) && !UUID_PATTERN.test(normalized);
}

function sanitizeWorkspaceText(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || UUID_PATTERN.test(trimmed)) return "";
  return trimmed;
}

function sanitizeWorkspacePath(cwd: string | null): string {
  if (!cwd) return "";
  return looksLikePath(cwd) ? cwd.trim() : "";
}

function sanitizeWorkspaceName(name: string, fallbackPath: string): string {
  const safeName = sanitizeWorkspaceText(name);
  if (safeName && !looksLikePath(safeName)) {
    return safeName;
  }
  const normalized = fallbackPath.trim().replace(/[\\/]+$/, "");
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? "Workspace";
}

// ---------------------------------------------------------------------------
// Buffered plugin log writes
// ---------------------------------------------------------------------------

/** How many buffered log entries trigger an immediate flush. */
const LOG_BUFFER_FLUSH_SIZE = 100;

/** How often (ms) the buffer is flushed regardless of size. */
const LOG_BUFFER_FLUSH_INTERVAL_MS = 5_000;

/** Max length for a single plugin log message (bytes/chars). */
const MAX_LOG_MESSAGE_LENGTH = 10_000;

/** Max serialised JSON size for plugin log meta objects. */
const MAX_LOG_META_JSON_LENGTH = 50_000;

/** Max length for a metric name. */
const MAX_METRIC_NAME_LENGTH = 500;

/** Pino reserved field names that plugins must not overwrite. */
const PINO_RESERVED_KEYS = new Set([
  "level",
  "time",
  "pid",
  "hostname",
  "msg",
  "v",
]);

/** Truncate a string to `max` characters, appending a marker if truncated. */
function truncStr(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + "...[truncated]";
}

/** Sanitise a plugin-supplied meta object: enforce size limit and strip reserved keys. */
function sanitiseMeta(meta: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (meta == null) return null;
  // Strip pino reserved keys
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (!PINO_RESERVED_KEYS.has(k)) {
      cleaned[k] = v;
    }
  }
  // Enforce total serialised size
  let json: string;
  try {
    json = JSON.stringify(cleaned);
  } catch {
    return { _sanitised: true, _error: "meta was not JSON-serialisable" };
  }
  if (json.length > MAX_LOG_META_JSON_LENGTH) {
    return { _sanitised: true, _error: `meta exceeded ${MAX_LOG_META_JSON_LENGTH} chars` };
  }
  return cleaned;
}

interface BufferedLogEntry {
  db: Db;
  pluginId: string;
  /**
   * Owning tenant for `plugin_logs.company_id` — populated when the caller
   * attributes the log/metric to a specific company so the row participates
   * in the `ON DELETE CASCADE` from `companies`. `null` means instance-scope
   * (cron jobs / public webhooks without a tenant); those rows survive
   * company deletes but are still attributable.
   */
  companyId: string | null;
  level: string;
  message: string;
  meta: Record<string, unknown> | null;
}

const _logBuffer: BufferedLogEntry[] = [];

/**
 * Flush all buffered log entries to the database in a single batch insert per
 * unique db instance. Errors are swallowed with a console.error fallback so
 * flushing never crashes the process.
 */
export async function flushPluginLogBuffer(): Promise<void> {
  if (_logBuffer.length === 0) return;

  // Drain the buffer atomically so concurrent flushes don't double-insert.
  const entries = _logBuffer.splice(0, _logBuffer.length);

  // Group entries by db identity so multi-db scenarios are handled correctly.
  const byDb = new Map<Db, BufferedLogEntry[]>();
  for (const entry of entries) {
    const group = byDb.get(entry.db);
    if (group) {
      group.push(entry);
    } else {
      byDb.set(entry.db, [entry]);
    }
  }

  for (const [dbInstance, group] of byDb) {
    const values = group.map((e) => ({
      pluginId: e.pluginId,
      companyId: e.companyId,
      level: e.level,
      message: e.message,
      meta: e.meta,
    }));
    try {
      await dbInstance.insert(pluginLogs).values(values);
    } catch (err) {
      try {
        logger.warn({ err, count: values.length }, "Failed to batch-persist plugin logs to DB");
      } catch {
        console.error("[plugin-host-services] Batch log flush failed:", err);
      }
    }
  }
}

/** Interval handle for the periodic log flush. */
const _logFlushInterval = setInterval(() => {
  flushPluginLogBuffer().catch((err) => {
    console.error("[plugin-host-services] Periodic log flush error:", err);
  });
}, LOG_BUFFER_FLUSH_INTERVAL_MS);

// Allow the interval to be unref'd so it doesn't keep the process alive in tests.
if (_logFlushInterval.unref) _logFlushInterval.unref();

/**
 * buildHostServices — creates a concrete implementation of the `HostServices`
 * interface for a specific plugin.
 *
 * This implementation delegates to the core Paperclip domain services,
 * providing the bridge between the plugin worker's SDK and the host platform.
 *
 * @param db - Database connection instance.
 * @param pluginId - The UUID of the plugin installation record.
 * @param pluginKey - The unique identifier from the plugin manifest (e.g., "acme.linear").
 * @param eventBus - The system-wide event bus for publishing plugin events.
 * @returns An object implementing the HostServices interface for the plugin SDK.
 */
/** Maximum time (ms) to keep a session event subscription alive before forcing cleanup. */
const SESSION_EVENT_SUBSCRIPTION_TIMEOUT_MS = 30 * 60 * 1_000; // 30 minutes

export function buildHostServices(
  db: Db,
  pluginId: string,
  pluginKey: string,
  eventBus: PluginEventBus,
  notifyWorker?: (method: string, params: unknown) => void,
  lifecycleManager?: PluginLifecycleManager,
  options: {
    pluginWorkerManager?: PluginWorkerManager;
    manifest?: import("@paperclipai/shared").PaperclipPluginManifestV1;
    heartbeatOptions?: HeartbeatServiceOptions;
  } = {},
): HostServices & { dispose(): void } {
  const registry = pluginRegistryService(db);
  const stateStore = pluginStateStore(db);
  const pluginDb = pluginDatabaseService(db);
  const secretsHandler = createPluginSecretsHandler({ db, pluginId });
  const companies = companyService(db);
  const agents = agentService(db);
  const managedAgents = pluginManagedAgentService(db, {
    pluginId,
    pluginKey,
    manifest: options.manifest,
    instructionTemplateVariables: async (companyId) => {
      const variables: Record<string, string | null | undefined> = {};
      for (const declaration of options.manifest?.localFolders ?? []) {
        const status = await inspectPluginLocalFolder({
          folderKey: declaration.folderKey,
          declaration,
          storedConfig: await getStoredLocalFolderConfig(companyId, declaration.folderKey),
        });
        const prefix = `localFolders.${declaration.folderKey}`;
        variables[`${prefix}.path`] = status.realPath ?? status.path ?? null;
        variables[`${prefix}.agentsPath`] = status.realPath ? path.join(status.realPath, "AGENTS.md") : null;
      }
      return variables;
    },
  });
  const managedRoutines = pluginManagedRoutineService(db, {
    pluginId,
    pluginKey,
    manifest: options.manifest,
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const managedSkills = pluginManagedSkillService(db, {
    pluginId,
    pluginKey,
    manifest: options.manifest,
  });
  const heartbeat = heartbeatService(db, {
    ...options.heartbeatOptions,
    pluginWorkerManager: options.pluginWorkerManager ?? options.heartbeatOptions?.pluginWorkerManager,
  });
  const projects = projectService(db);
  const executionWorkspaces = executionWorkspaceService(db);
  const issues = issueService(db);
  /**
   * Bind a caller-supplied fencing generation to *this* plugin's own schema.
   *
   * The namespace is resolved from the authenticated `pluginId`, never from the
   * request, so a plugin can only ever fence on a table it already owns — this
   * adds no SQL reach. Table and column names are validated as bare identifiers
   * before quoting; values are bound as parameters.
   */
  const resolveCallerFencingPrecondition = async (
    fencing: PluginFencingPreconditionInput | null | undefined,
  ): Promise<ResolvedPluginFencingPrecondition | null> => {
    if (!fencing) return null;
    // A `PluginEvent.ownership` stamp names a table in the EMITTING plugin's
    // namespace. Resolving a foreign one against ours could match an
    // unrelated same-named table and admit the mutation, so refuse it.
    if (fencing.pluginKey !== undefined && fencing.pluginKey !== pluginKey) {
      throw conflict("Fencing precondition belongs to another plugin", {
        code: "fencing_precondition_foreign",
      });
    }
    const namespace = await pluginDb.getRuntimeNamespace(pluginId);
    return resolvePluginFencingPrecondition(namespace, fencing);
  };
  const documents = documentService(db);
  const goals = goalService(db);
  const milestoneSvc = createMilestonesService(db);
  const access = accessService(db);
  const authorization = authorizationService(db);
  const budgets = budgetService(db);
  const issueApprovals = issueApprovalService(db);
  const scopedBus = eventBus.forPlugin(pluginKey);

  // Track active session event subscriptions for cleanup
  const activeSubscriptions = new Set<{ unsubscribe: () => void; timer: ReturnType<typeof setTimeout> }>();
  let disposed = false;

  const ensureCompanyId = (companyId?: string) => {
    if (!companyId) throw new Error("companyId is required for this operation");
    return companyId;
  };

  /** Normalizes an optional string param to a trimmed value or null. */
  const readNonEmptyParam = (value?: string | null) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed.length > 0 ? trimmed : null;
  };

  const parseWindowValue = (value: unknown): number | null => {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.max(0, Math.floor(value));
    }
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return Math.max(0, Math.floor(parsed));
      }
    }
    return null;
  };

  const applyWindow = <T>(rows: T[], params?: { limit?: unknown; offset?: unknown }): T[] => {
    const offset = parseWindowValue(params?.offset) ?? 0;
    const limit = parseWindowValue(params?.limit);
    if (limit == null) return rows.slice(offset);
    return rows.slice(offset, offset + limit);
  };

  const authorizationAuditDecisionCondition = (decisionFilter: string) => {
    const conditions = [
      sql`lower(${activityLog.details}->>'decision') = ${decisionFilter}`,
      decisionFilter === "allow" ? sql`left(coalesce(${activityLog.details}->>'reason', ''), 6) = 'allow_'` : undefined,
      decisionFilter === "deny" ? sql`left(coalesce(${activityLog.details}->>'reason', ''), 5) = 'deny_'` : undefined,
      decisionFilter === "allow" ? sql`${activityLog.details}->>'allowed' = 'true'` : undefined,
      decisionFilter === "deny" ? sql`${activityLog.details}->>'allowed' = 'false'` : undefined,
    ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
    return sql`(${sql.join(conditions, sql` OR `)})`;
  };

  /**
   * Plugins are instance-wide in the current runtime. Company IDs are still
   * required for company-scoped data access, but there is no per-company
   * availability gate to enforce here.
   */
  const ensurePluginAvailableForCompany = async (_companyId: string) => {};

  const getLocalFolderDeclaration = (folderKey: string) =>
    requireLocalFolderDeclaration(options.manifest?.localFolders, folderKey);

  const getStoredLocalFolderConfig = async (companyId: string, folderKey: string) => {
    ensureCompanyId(companyId);
    await ensurePluginAvailableForCompany(companyId);
    const settings = await registry.getCompanySettings(pluginId, companyId);
    return getStoredLocalFolders(settings?.settingsJson)[folderKey] ?? null;
  };

  const inspectStoredLocalFolder = async (companyId: string, folderKey: string) =>
    inspectPluginLocalFolder({
      folderKey,
      declaration: getLocalFolderDeclaration(folderKey),
      storedConfig: await getStoredLocalFolderConfig(companyId, folderKey),
    });

  const inCompany = <T extends { companyId: string | null | undefined }>(
    record: T | null | undefined,
    companyId: string,
  ): record is T => Boolean(record && record.companyId === companyId);

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

  const readProviderMetadata = (metadata: Record<string, unknown> | null | undefined) => {
    if (!isRecord(metadata)) return null;
    if (isRecord(metadata.providerMetadata)) return { ...metadata.providerMetadata };
    const rebuild = metadata.rebuild;
    if (!isRecord(rebuild)) return null;
    const rebuildMetadata = rebuild.metadata;
    if (!isRecord(rebuildMetadata) || !isRecord(rebuildMetadata.providerMetadata)) return null;
    return { ...rebuildMetadata.providerMetadata };
  };

  const toPluginExecutionWorkspaceMetadata = (
    workspace: NonNullable<Awaited<ReturnType<typeof executionWorkspaces.getById>>>,
  ): PluginExecutionWorkspaceMetadata => ({
    id: workspace.id,
    companyId: workspace.companyId,
    projectId: workspace.projectId,
    projectWorkspaceId: workspace.projectWorkspaceId,
    name: workspace.name,
    path: workspace.cwd ?? workspace.providerRef,
    cwd: workspace.cwd,
    repoUrl: workspace.repoUrl,
    baseRef: workspace.baseRef,
    branchName: workspace.branchName,
    providerType: workspace.providerType,
    mode: workspace.mode,
    // BLO-31349: expose the host's own closed-ness verdict rather than the raw
    // `status`/`closedAt` columns, so plugins (and the SDK test double) branch
    // on the same predicate `getWorkspaceForIssue` uses to reject a torn-down
    // workspace, instead of each re-deriving it and missing `cleanup_failed`.
    closed: isClosedExecutionWorkspace(workspace),
    providerMetadata: readProviderMetadata(workspace.metadata),
  });

  const requireInCompany = <T extends { companyId: string | null | undefined }>(
    entityName: string,
    record: T | null | undefined,
    companyId: string,
  ): T => {
    if (!inCompany(record, companyId)) {
      throw new Error(`${entityName} not found`);
    }
    return record;
  };

  const pluginActivityDetails = (
    details: Record<string, unknown> | null | undefined,
    actor?: { actorAgentId?: string | null; actorUserId?: string | null; actorRunId?: string | null },
  ) => {
    const initiatingActorType = actor?.actorAgentId ? "agent" : actor?.actorUserId ? "user" : null;
    const initiatingActorId = actor?.actorAgentId ?? actor?.actorUserId ?? null;
    return {
      ...(details ?? {}),
      sourcePluginId: pluginId,
      sourcePluginKey: pluginKey,
      initiatingActorType,
      initiatingActorId,
      initiatingAgentId: actor?.actorAgentId ?? null,
      initiatingUserId: actor?.actorUserId ?? null,
      initiatingRunId: actor?.actorRunId ?? null,
      pluginId,
      pluginKey,
    };
  };

  const defaultPluginOriginKind = `plugin:${pluginKey}`;
  const normalizePluginOriginKind = (originKind: unknown = defaultPluginOriginKind) => {
    if (originKind == null || originKind === "") return defaultPluginOriginKind;
    if (typeof originKind !== "string") {
      throw new Error("Plugin issue originKind must be a string");
    }
    if (originKind === defaultPluginOriginKind || originKind.startsWith(`${defaultPluginOriginKind}:`)) {
      return originKind;
    }
    throw new Error(`Plugin may only use originKind values under ${defaultPluginOriginKind}`);
  };

  const assertReadableOriginFilter = (originKind: unknown) => {
    if (typeof originKind !== "string" || !originKind.startsWith("plugin:")) return;
    normalizePluginOriginKind(originKind);
  };

  /**
   * BLO-29908: normalize an execution-lock write precondition arriving over
   * JSON-RPC, where a plugin can send any JSON value.
   *
   * `undefined` means "no precondition", `null` means "the issue must be
   * unheld", and a run id pins that specific holder. Anything else is a caller
   * bug and throws rather than degrading to `undefined` — silently dropping
   * the guard would restore the exact eviction this precondition prevents,
   * and it would do so invisibly.
   */
  const normalizeExpectedRunId = (value: unknown): string | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value === "string" && value.length > 0) return value;
    throw new Error(
      "Plugin issue execution-lock precondition must be null or a non-empty run id string",
    );
  };

  const logPluginActivity = async (input: {
    companyId: string;
    action: string;
    entityType: string;
    entityId: string;
    details?: Record<string, unknown> | null;
    actor?: { actorAgentId?: string | null; actorUserId?: string | null; actorRunId?: string | null };
  }) => {
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "plugin",
      actorId: pluginId,
      agentId: input.actor?.actorAgentId ?? null,
      runId: input.actor?.actorRunId ?? null,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      details: pluginActivityDetails(input.details, input.actor),
    });
  };

  const pluginApprovalResolutionResult = (
    approval: {
      id: string;
      companyId: string;
      type: string;
      status: string;
      requestedByAgentId: string | null;
      requestedByUserId: string | null;
      decisionNote: string | null;
      decidedByUserId: string | null;
      decidedAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    },
    applied: boolean,
  ) => ({
    id: approval.id,
    companyId: approval.companyId,
    type: approval.type,
    status: approval.status,
    requestedByAgentId: approval.requestedByAgentId,
    requestedByUserId: approval.requestedByUserId,
    decisionNote: approval.decisionNote,
    decidedByUserId: approval.decidedByUserId,
    decidedAt: approval.decidedAt?.toISOString() ?? null,
    createdAt: approval.createdAt.toISOString(),
    updatedAt: approval.updatedAt.toISOString(),
    applied,
  });

  const collectIssueSubtreeIds = async (companyId: string, rootIssueId: string) => {
    const seen = new Set<string>([rootIssueId]);
    let frontier = [rootIssueId];

    while (frontier.length > 0) {
      const children = await db
        .select({ id: issuesTable.id })
        .from(issuesTable)
        .where(and(eq(issuesTable.companyId, companyId), inArray(issuesTable.parentId, frontier)));
      frontier = children.map((child) => child.id).filter((id) => !seen.has(id));
      for (const id of frontier) seen.add(id);
    }

    return [...seen];
  };

  const getIssueRunSummaries = async (
    companyId: string,
    issueIds: string[],
    options: { activeOnly?: boolean } = {},
  ) => {
    if (issueIds.length === 0) return [];
    const issueIdExpr = sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const statusCondition = options.activeOnly
      ? inArray(heartbeatRuns.status, ["queued", "running"])
      : undefined;
    const rows = await db
      .select({
        id: heartbeatRuns.id,
        issueId: issueIdExpr,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        invocationSource: heartbeatRuns.invocationSource,
        triggerDetail: heartbeatRuns.triggerDetail,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        error: heartbeatRuns.error,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(issueIdExpr, issueIds), statusCondition))
      .orderBy(desc(heartbeatRuns.createdAt))
      .limit(100);

    return rows.map((row) => ({
      ...row,
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    }));
  };

  const setBlockedByWithActivity = async (params: {
    issueId: string;
    companyId: string;
    blockedByIssueIds: string[];
    mutation: "set" | "add" | "remove";
    actorAgentId?: string | null;
    actorUserId?: string | null;
    actorRunId?: string | null;
  }) => {
    const existing = requireInCompany("Issue", await issues.getById(params.issueId), params.companyId);
    const previous = await issues.getRelationSummaries(params.issueId);
    await issues.update(params.issueId, {
      blockedByIssueIds: params.blockedByIssueIds,
      actorAgentId: params.actorAgentId ?? null,
      actorUserId: params.actorUserId ?? null,
    } as any);
    const relations = await issues.getRelationSummaries(params.issueId);
    await logPluginActivity({
      companyId: params.companyId,
      action: "issue.relations.updated",
      entityType: "issue",
      entityId: params.issueId,
      actor: {
        actorAgentId: params.actorAgentId,
        actorUserId: params.actorUserId,
        actorRunId: params.actorRunId,
      },
      details: {
        identifier: existing.identifier,
        mutation: params.mutation,
        blockedByIssueIds: params.blockedByIssueIds,
        previousBlockedByIssueIds: previous.blockedBy.map((relation) => relation.id),
      },
    });
    return relations;
  };

  const getIssueCostSummary = async (
    companyId: string,
    issueIds: string[],
    billingCode?: string | null,
  ) => {
    const scopeConditions = [
      issueIds.length > 0 ? inArray(costEvents.issueId, issueIds) : undefined,
      billingCode ? eq(costEvents.billingCode, billingCode) : undefined,
    ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
    if (scopeConditions.length === 0) {
      return {
        costCents: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        billingCode: billingCode ?? null,
      };
    }
    const scopeCondition = scopeConditions.length === 1 ? scopeConditions[0]! : and(...scopeConditions);
    const [row] = await db
      .select({
        costCents: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
        // BLO-29842: cache writes used to live inside input_tokens. This is a
        // volume figure, not a rate-card regressor, so sum both to keep it
        // measuring what it measured before the column was split out.
        inputTokens: sql<number>`coalesce(sum(${costEvents.inputTokens} + ${costEvents.cacheCreationInputTokens}), 0)::double precision`,
        cachedInputTokens: sql<number>`coalesce(sum(${costEvents.cachedInputTokens}), 0)::double precision`,
        outputTokens: sql<number>`coalesce(sum(${costEvents.outputTokens}), 0)::double precision`,
      })
      .from(costEvents)
      .where(and(eq(costEvents.companyId, companyId), scopeCondition));

    return {
      costCents: Number(row?.costCents ?? 0),
      inputTokens: Number(row?.inputTokens ?? 0),
      cachedInputTokens: Number(row?.cachedInputTokens ?? 0),
      outputTokens: Number(row?.outputTokens ?? 0),
      billingCode: billingCode ?? null,
    };
  };

  const getOpenBudgetIncidents = async (companyId: string) => {
    const rows = await db
      .select({
        id: budgetIncidents.id,
        scopeType: budgetIncidents.scopeType,
        scopeId: budgetIncidents.scopeId,
        metric: budgetIncidents.metric,
        windowKind: budgetIncidents.windowKind,
        thresholdType: budgetIncidents.thresholdType,
        amountLimit: budgetIncidents.amountLimit,
        amountObserved: budgetIncidents.amountObserved,
        status: budgetIncidents.status,
        approvalId: budgetIncidents.approvalId,
        createdAt: budgetIncidents.createdAt,
      })
      .from(budgetIncidents)
      .where(and(eq(budgetIncidents.companyId, companyId), eq(budgetIncidents.status, "open")))
      .orderBy(desc(budgetIncidents.createdAt));

    return rows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
  };

  const INVITE_TOKEN_PREFIX = "pcp_invite_";
  // 256 bits of entropy, base64url-encoded. Keep in sync with createInviteToken
  // in routes/access.ts. The token is public, so it must not be brute-forceable.
  const INVITE_TOKEN_ENTROPY_BYTES = 32;
  const INVITE_TOKEN_MAX_RETRIES = 5;
  const COMPANY_INVITE_TTL_MS = 72 * 60 * 60 * 1000;

  const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

  const createInviteToken = () => {
    const suffix = randomBytes(INVITE_TOKEN_ENTROPY_BYTES).toString("base64url");
    return `${INVITE_TOKEN_PREFIX}${suffix}`;
  };

  const isInviteTokenHashCollisionError = (error: unknown) => {
    const candidates = [
      error,
      (error as { cause?: unknown } | null)?.cause ?? null,
    ];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      const code = "code" in candidate && typeof candidate.code === "string" ? candidate.code : null;
      const message = "message" in candidate && typeof candidate.message === "string" ? candidate.message : "";
      const constraint = "constraint" in candidate && typeof candidate.constraint === "string" ? candidate.constraint : null;
      if (code !== "23505") continue;
      if (constraint === "invites_token_hash_unique_idx") return true;
      if (message.includes("invites_token_hash_unique_idx")) return true;
    }
    return false;
  };

  const inviteState = (invite: typeof invites.$inferSelect) => {
    if (invite.revokedAt) return "revoked" as const;
    if (invite.acceptedAt) return "accepted" as const;
    if (invite.expiresAt <= new Date()) return "expired" as const;
    return "active" as const;
  };

  const redactInvite = (invite: typeof invites.$inferSelect) => {
    // Shares the one walk in `routes/invite-response.ts` rather than re-deriving it here: this
    // module had the only copy of the strip-and-sanitize while the six `access.ts` exits had none,
    // which is exactly how this class of disclosure propagates (PEN-3725). `redactAgentConfigPayload`
    // is stricter than the `sanitizeRecord` this replaces — it masks every non-benign `headers`
    // entry rather than only the ones whose names happen to look secret.
    const safeInvite = redactInviteRecord(invite);
    return {
      ...safeInvite,
      allowedJoinTypes: safeInvite.allowedJoinTypes as InviteJoinType,
      state: inviteState(invite),
    };
  };

  const inviteStateWhereClause = (state: unknown) => {
    const now = new Date();
    switch (state) {
      case "active":
        return and(isNull(invites.revokedAt), isNull(invites.acceptedAt), gt(invites.expiresAt, now));
      case "accepted":
        return isNotNull(invites.acceptedAt);
      case "expired":
        return and(isNull(invites.revokedAt), isNull(invites.acceptedAt), lte(invites.expiresAt, now));
      case "revoked":
        return isNotNull(invites.revokedAt);
      default:
        return undefined;
    }
  };

  const mergeInviteDefaults = (defaultsPayload: Record<string, unknown> | null | undefined, agentMessage: string | null, humanRole: string | null) => {
    const defaults = defaultsPayload && typeof defaultsPayload === "object"
      ? { ...defaultsPayload }
      : {};
    if (humanRole) {
      defaults.human = {
        ...(typeof defaults.human === "object" && defaults.human !== null ? defaults.human as Record<string, unknown> : {}),
        role: humanRole,
      };
    }
    if (agentMessage) {
      defaults.agent = {
        ...(typeof defaults.agent === "object" && defaults.agent !== null ? defaults.agent as Record<string, unknown> : {}),
        message: agentMessage,
      };
    }
    return sanitizeRecord(defaults);
  };

  const redactGrant = (grant: typeof principalPermissionGrants.$inferSelect) => ({
    ...grant,
    principalType: grant.principalType as PrincipalType,
    permissionKey: grant.permissionKey as PermissionKey,
    scope: grant.scope && typeof grant.scope === "object" ? sanitizeRecord(grant.scope) : grant.scope ?? null,
  });

  const loadPluginMember = async (companyId: string, memberId: string) => {
    const member = await access.getMemberById(companyId, memberId);
    if (!member) return null;
    const grants = await access.listPrincipalGrants(
      companyId,
      member.principalType as PrincipalType,
      member.principalId,
    );
    return {
      ...member,
      principalType: member.principalType as PrincipalType,
      status: member.status as "pending" | "active" | "suspended" | "archived",
      grants: grants.map(redactGrant),
    };
  };

  const pluginAssignmentActor = (actor: {
    type: "agent" | "board";
    agentId?: string | null;
    companyId?: string | null;
    userId?: string | null;
    companyIds?: string[];
  }): AuthorizationActor => {
    if (actor.type === "agent") {
      return {
        type: "agent",
        agentId: actor.agentId ?? null,
        companyId: actor.companyId ?? null,
        source: "agent_key",
      };
    }
    return {
      type: "board",
      userId: actor.userId ?? null,
      companyIds: Array.isArray(actor.companyIds) ? actor.companyIds : [],
      source: "session",
    };
  };

  const policyPathForResource = (resourceType: "company" | "agent" | "project" | "issue") => {
    switch (resourceType) {
      case "agent":
        return { table: "agent" as const };
      case "project":
        return { table: "project" as const };
      case "issue":
        return { table: "issue" as const };
      case "company":
        return { table: "company" as const };
    }
  };

  const readAuthorizationPolicy = async (companyId: string, resourceType: "company" | "agent" | "project" | "issue", resourceId: string) => {
    const pathInfo = policyPathForResource(resourceType);
    if (pathInfo.table === "agent") {
      const agent = await agents.getById(resourceId);
      if (!inCompany(agent, companyId)) return null;
      const permissions = agent.permissions && typeof agent.permissions === "object" ? agent.permissions as Record<string, unknown> : {};
      return {
        resourceType,
        resourceId,
        companyId,
        policy: permissions.authorizationPolicy && typeof permissions.authorizationPolicy === "object"
          ? sanitizeRecord(permissions.authorizationPolicy as Record<string, unknown>)
          : null,
        updatedAt: agent.updatedAt,
      };
    }
    if (pathInfo.table === "project") {
      const project = await projects.getById(resourceId);
      if (!inCompany(project, companyId)) return null;
      const policy = project.executionWorkspacePolicy && typeof project.executionWorkspacePolicy === "object"
        ? (project.executionWorkspacePolicy as unknown as Record<string, unknown>).authorizationPolicy
        : null;
      return {
        resourceType,
        resourceId,
        companyId,
        policy: policy && typeof policy === "object" ? sanitizeRecord(policy as Record<string, unknown>) : null,
        updatedAt: project.updatedAt,
      };
    }
    if (pathInfo.table === "issue") {
      const issue = await issues.getById(resourceId);
      if (!inCompany(issue, companyId)) return null;
      const policy = issue.executionPolicy && typeof issue.executionPolicy === "object"
        ? (issue.executionPolicy as Record<string, unknown>).authorizationPolicy
        : null;
      return {
        resourceType,
        resourceId,
        companyId,
        policy: policy && typeof policy === "object" ? sanitizeRecord(policy as Record<string, unknown>) : null,
        updatedAt: issue.updatedAt,
      };
    }
    const company = await companies.getById(resourceId);
    if (!company || company.id !== companyId) return null;
    return { resourceType, resourceId, companyId, policy: null, updatedAt: company.updatedAt };
  };

  return {
    config: {
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const configRow = await registry.getConfig(pluginId, companyId);
        return configRow?.configJson ?? {};
      },
    },

    localFolders: {
      async declarations() {
        return options.manifest?.localFolders ?? [];
      },

      async configure(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const declaration = getLocalFolderDeclaration(params.folderKey);
        const existing = await registry.getCompanySettings(pluginId, companyId);
        const existingConfig = getStoredLocalFolders(existing?.settingsJson)[params.folderKey] ?? null;
        await preparePluginLocalFolder({
          folderKey: params.folderKey,
          declaration,
          storedConfig: existingConfig,
          overrideConfig: {
            path: params.path,
          },
        });
        const status = await inspectPluginLocalFolder({
          folderKey: params.folderKey,
          declaration,
          storedConfig: existingConfig,
          overrideConfig: {
            path: params.path,
          },
        });

        const nextSettings = setStoredLocalFolder(existing?.settingsJson, params.folderKey, {
          path: params.path,
          access: status.access,
          requiredDirectories: status.requiredDirectories,
          requiredFiles: status.requiredFiles,
        });
        await registry.upsertCompanySettings(pluginId, companyId, {
          enabled: existing?.enabled ?? true,
          settingsJson: nextSettings,
          lastError: status.healthy ? null : status.problems.map((item: { message: string }) => item.message).join("; "),
        });
        return status;
      },

      async status(params) {
        return inspectStoredLocalFolder(params.companyId, params.folderKey);
      },

      async list(params) {
        const status = await inspectStoredLocalFolder(params.companyId, params.folderKey);
        assertConfiguredLocalFolder(status);
        const listing = await listPluginLocalFolderEntries(status.realPath!, {
          relativePath: params.relativePath,
          recursive: params.recursive,
          maxEntries: params.maxEntries,
        });
        return { ...listing, folderKey: params.folderKey };
      },

      async readText(params) {
        const status = await inspectStoredLocalFolder(params.companyId, params.folderKey);
        assertConfiguredLocalFolder(status);
        return readPluginLocalFolderText(status.realPath!, params.relativePath);
      },

      async writeTextAtomic(params) {
        const companyId = ensureCompanyId(params.companyId);
        await preparePluginLocalFolder({
          folderKey: params.folderKey,
          declaration: getLocalFolderDeclaration(params.folderKey),
          storedConfig: await getStoredLocalFolderConfig(companyId, params.folderKey),
        });
        const status = await inspectStoredLocalFolder(companyId, params.folderKey);
        assertWritableConfiguredLocalFolder(status);
        await writePluginLocalFolderTextAtomic(status.realPath!, params.relativePath, params.contents);
        return inspectStoredLocalFolder(companyId, params.folderKey);
      },

      async deleteFile(params) {
        const companyId = ensureCompanyId(params.companyId);
        const status = await inspectStoredLocalFolder(companyId, params.folderKey);
        assertWritableConfiguredLocalFolder(status);
        await deletePluginLocalFolderFile(status.realPath!, params.relativePath, params.folderKey);
        return inspectStoredLocalFolder(companyId, params.folderKey);
      },
    },

    state: {
      async get(params) {
        return stateStore.get(pluginId, params.scopeKind as any, params.stateKey, {
          scopeId: params.scopeId,
          namespace: params.namespace,
        });
      },
      async list(params) {
        const page = await stateStore.list(pluginId, {
          scopeKind: params.scopeKind as any,
          scopeId: params.scopeId,
          namespace: params.namespace,
          stateKeyPrefix: params.stateKeyPrefix,
          limit: params.limit,
          offset: params.offset,
        });
        return {
          entries: page.rows.map((row) => ({
            scopeKind: row.scopeKind,
            scopeId: row.scopeId,
            namespace: row.namespace,
            stateKey: row.stateKey,
            value: row.valueJson,
            updatedAt: row.updatedAt instanceof Date
              ? row.updatedAt.toISOString()
              : new Date(row.updatedAt).toISOString(),
          })),
          hasMore: page.hasMore,
        };
      },
      async set(params) {
        await stateStore.set(
          pluginId,
          {
            scopeKind: params.scopeKind as any,
            scopeId: params.scopeId,
            namespace: params.namespace,
            stateKey: params.stateKey,
            value: params.value,
          },
          await resolveCallerFencingPrecondition(params.fencing),
          params.ifMatch,
        );
      },
      async delete(params) {
        await stateStore.delete(pluginId, params.scopeKind as any, params.stateKey, {
          scopeId: params.scopeId,
          namespace: params.namespace,
        });
      },
    },

    db: {
      async namespace() {
        return pluginDb.getRuntimeNamespace(pluginId);
      },
      async query(params) {
        return pluginDb.query(pluginId, params.sql, params.params);
      },
      async execute(params) {
        return pluginDb.execute(pluginId, params.sql, params.params);
      },
    },

    entities: {
      async upsert(params) {
        return registry.upsertEntity(pluginId, params as any) as any;
      },
      async list(params) {
        return registry.listEntities(pluginId, params as any) as any;
      },
    },

    events: {
      async emit(params) {
        if (params.companyId) {
          await ensurePluginAvailableForCompany(params.companyId);
        }
        // The pre-dispatch check is a barrier, not a fence: a steal committing
        // between its commit and the fan-out below still results in delivery.
        // Holding the lock across the fan-out would close that and is rejected
        // on purpose — handlers run arbitrary plugin code, so one slow handler
        // would block a steal, recreating the unstealable fence BLO-31036
        // exists to drain.
        //
        // Instead the checked generation travels with the event (BLO-31113).
        // A subscriber passes `event.ownership` as `fencing` on the mutation it
        // acts with, and the host enforces it inside THAT transaction — the
        // only place a lock can be held without spanning handler code. Pinned
        // by `server/src/__tests__/plugin-events-ownership-check.test.ts`.
        const ownershipCheck = await resolveCallerFencingPrecondition(params.ownershipCheck);
        if (ownershipCheck) {
          await db.transaction(async (tx) => {
            await assertPluginFencingGeneration(tx, ownershipCheck);
          });
        }
        await scopedBus.emit(
          params.name,
          params.companyId,
          params.payload,
          params.ownershipCheck
            ? {
                pluginKey,
                table: params.ownershipCheck.table,
                match: params.ownershipCheck.match,
              }
            : undefined,
        );
      },
      async subscribe(params: { eventPattern: string; filter?: Record<string, unknown> | null }) {
        const handler = async (event: import("@paperclipai/plugin-sdk").PluginEvent) => {
          if (notifyWorker) {
            notifyWorker("onEvent", { event });
          }
        };
        if (params.filter) {
          scopedBus.subscribe(params.eventPattern as any, params.filter as any, handler);
        } else {
          scopedBus.subscribe(params.eventPattern as any, handler);
        }
      },
    },

    http: {
      async fetch(params) {
        // SSRF protection: validate protocol whitelist + block private IPs.
        // Resolve once, then connect directly to that IP to prevent DNS rebinding.
        const target = await validateAndResolveFetchUrl(params.url);

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), PLUGIN_FETCH_TIMEOUT_MS);

        try {
          const init = params.init as RequestInit | undefined;
          return await executePinnedHttpRequest(target, init, controller.signal);
        } finally {
          clearTimeout(timeout);
        }
      },
    },

    approvals: {
      async resolve(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const existing = await db
          .select({
            id: approvalsTable.id,
            companyId: approvalsTable.companyId,
          })
          .from(approvalsTable)
          .where(eq(approvalsTable.id, params.approvalId))
          .then((rows) => rows[0] ?? null);
        requireInCompany("Approval", existing, companyId);

        const { approval, applied } = await resolveApprovalWithSideEffects(db, {
          pluginWorkerManager: options.pluginWorkerManager,
        }, {
          approvalId: params.approvalId,
          decision: params.decision,
          decidedByUserId: params.decidedByUserId,
          decisionNote: params.decisionNote,
          actor: {
            activityActorType: "plugin",
            activityActorId: pluginId,
            requesterWakeActorType: "system",
            requesterWakeActorId: pluginId,
          },
        });
        return pluginApprovalResolutionResult(approval, applied);
      },
    },

    secrets: {
      async resolve(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return secretsHandler.resolve({ ...params, companyId });
      },
      async verify(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return secretsHandler.verify({ ...params, companyId });
      },
      async list(params) {
        const svc = secretService(db);
        return svc.list(params.companyId);
      },
      async providers(params) {
        const svc = secretService(db);
        return svc.listProviders();
      },
      async create(params) {
        const svc = secretService(db);
        return svc.create(
          params.companyId,
          {
            name: params.name,
            provider: (params.provider ?? "local_encrypted") as import("@paperclipai/shared").SecretProvider,
            value: params.value,
            description: params.description,
            externalRef: params.externalRef,
          },
          { userId: `plugin:${pluginKey}`, agentId: null },
        );
      },
      async rotate(params) {
        const svc = secretService(db);
        return svc.rotate(params.id, { value: params.value, externalRef: params.externalRef });
      },
      async update(params) {
        const svc = secretService(db);
        return svc.update(params.id, {
          name: params.name,
          description: params.description,
          externalRef: params.externalRef,
        });
      },
      async remove(params) {
        const svc = secretService(db);
        await svc.remove(params.id);
        return { ok: true as const };
      },
    },

    activity: {
      async log(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        await logActivity(db, {
          companyId,
          actorType: "plugin",
          actorId: pluginId,
          action: params.message,
          entityType: params.entityType ?? "plugin",
          entityId: params.entityId ?? pluginId,
          details: pluginActivityDetails(params.metadata),
        });
      },
    },

    costs: {
      async createFinanceEvent(params) {
        const companyId = ensureCompanyId(params.companyId);

        // finance_events is the settlement ledger that sits *alongside* the
        // adapter-written cost_events estimates. Plugins deliberately cannot
        // reach cost_events: adapters already emit a row per run for the same
        // traffic, so a second writer there would double-count it.
        const amountCents = Number(params.amountCents);
        if (!Number.isFinite(amountCents) || !Number.isSafeInteger(amountCents)) {
          throw new Error("amountCents must be a safe integer number of cents");
        }
        const occurredAt = new Date(params.occurredAt);
        if (Number.isNaN(occurredAt.getTime())) {
          throw new Error("occurredAt must be a valid ISO 8601 timestamp");
        }
        const biller = String(params.biller ?? "").trim();
        if (!biller) throw new Error("biller is required");
        const eventKind = String(params.eventKind ?? "").trim();
        if (!eventKind) throw new Error("eventKind is required");

        const externalInvoiceId = params.externalInvoiceId?.trim() || null;

        // Idempotency: a scheduled reconciler re-running over the same window
        // must not accumulate duplicate rows. Callers supply a stable
        // externalInvoiceId and we treat it as the natural key.
        //
        // NOTE: select-then-insert is racy under concurrent writers. It is safe
        // for the single-scheduled-job case this was built for. Hardening it
        // needs a partial unique index on
        // (company_id, external_invoice_id) WHERE external_invoice_id IS NOT NULL
        // plus ON CONFLICT DO NOTHING — tracked as follow-up.
        if (externalInvoiceId) {
          const existing = await db
            .select({ id: financeEvents.id })
            .from(financeEvents)
            .where(
              and(
                eq(financeEvents.companyId, companyId),
                eq(financeEvents.externalInvoiceId, externalInvoiceId),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null);
          if (existing) {
            logger.debug(
              { pluginId, companyId, externalInvoiceId },
              "Plugin finance event already recorded; returning existing row",
            );
            return { id: existing.id, created: false };
          }
        }

        const event = await financeService(db).createEvent(companyId, {
          eventKind,
          biller,
          provider: params.provider ?? null,
          model: params.model ?? null,
          amountCents,
          currency: params.currency ?? "USD",
          estimated: params.estimated ?? false,
          quantity: params.quantity ?? null,
          unit: params.unit ?? null,
          externalInvoiceId,
          description: params.description ?? null,
          occurredAt,
          metadataJson: params.metadata ? sanitiseMeta(params.metadata) : null,
        });

        logger.debug(
          { pluginId, companyId, biller, amountCents, estimated: params.estimated ?? false },
          "Plugin finance event recorded",
        );
        return { id: event.id, created: true };
      },
    },

    metrics: {
      async write(params) {
        const safeName = truncStr(String(params.name ?? ""), MAX_METRIC_NAME_LENGTH);
        logger.debug({ pluginId, name: safeName, value: params.value, tags: params.tags }, "Plugin metric write");

        // Publish to Prometheus FIRST (PEN-2799). Ordered before the
        // plugin_logs buffer push deliberately: the buffer write can fail or be
        // lost on a flush error, and the exposition path is the one an alert
        // rule depends on. `recordPluginMetric` never throws, so this cannot
        // turn a mis-shaped metric into a failed plugin call.
        //
        // Note this passes the *untruncated* name: recordPluginMetric applies
        // its own length bound and counts an over-long name as an explicit
        // `bad_name` drop. Handing it the pre-truncated string would let a
        // too-long name silently masquerade as a valid shorter one and occupy a
        // real series.
        recordPluginMetric({
          pluginId,
          pluginKey,
          name: String(params.name ?? ""),
          value: typeof params.value === "number" ? params.value : Number(params.value),
          tags: (params.tags ?? null) as Readonly<Record<string, unknown>> | null,
          declaredLabels: options.manifest?.metricLabels ?? null,
        });

        // Persist metrics to plugin_logs via the batch buffer (same path as
        // logger.log) so they benefit from batched writes and are flushed
        // reliably on shutdown. Using level "metric" makes them queryable
        // alongside regular logs via the same API (§26).
        _logBuffer.push({
          db,
          pluginId,
          companyId: params.companyId ?? null,
          level: "metric",
          message: safeName,
          meta: sanitiseMeta({ value: params.value, tags: params.tags ?? null }),
        });
        if (_logBuffer.length >= LOG_BUFFER_FLUSH_SIZE) {
          flushPluginLogBuffer().catch((err) => {
            console.error("[plugin-host-services] Triggered metric flush failed:", err);
          });
        }
      },

      async observe(params) {
        const safeName = truncStr(String(params.name ?? ""), MAX_METRIC_NAME_LENGTH);
        logger.debug(
          { pluginId, name: safeName, seconds: params.seconds },
          "Plugin metric observe",
        );

        // Prometheus only. Deliberately NOT mirrored into `plugin_logs`, unlike
        // `write`: that table is a per-call row, and a histogram's value comes
        // from observing EVERY call on a hot path — one row per alert per
        // delivery would be the dominant writer in the table and would answer
        // nothing that the histogram does not answer better. The buffer also
        // bounds `write`'s cost only because `write` is called a handful of
        // times per delivery; `observe` is called once per alert by design.
        //
        // Untruncated name for the same reason as `write`: the recorder applies
        // its own length bound and counts an over-long name as an explicit
        // `bad_name` drop, where a pre-truncated one would masquerade as a
        // valid shorter name and occupy a real series.
        recordPluginMetricObservation({
          pluginId,
          pluginKey,
          name: String(params.name ?? ""),
          seconds: typeof params.seconds === "number"
            ? params.seconds
            : Number(params.seconds),
        });
      },
    },

    telemetry: {
      async track(params) {
        const eventName = String(params.eventName ?? "").trim();
        if (!TELEMETRY_EVENT_NAME_REGEX.test(eventName)) {
          throw new Error(
            'Plugin telemetry event names must be lowercase slugs using letters, numbers, "_" or "-".',
          );
        }
        const telemetryClient = getTelemetryClient();
        if (!telemetryClient) return;
        telemetryClient.trackDynamic(`plugin.${pluginKey}.${eventName}`, params.dimensions);
      },
    },

    logger: {
      async log(params) {
        const { level, meta } = params;
        const safeMessage = truncStr(String(params.message ?? ""), MAX_LOG_MESSAGE_LENGTH);
        const safeMeta = sanitiseMeta(meta);
        const pluginLogger = logger.child({ service: "plugin-worker", pluginId });
        const logFields = {
          ...safeMeta,
          pluginLogLevel: level,
          pluginTimestamp: new Date().toISOString(),
        };

        if (level === "error") pluginLogger.error(logFields, `[plugin] ${safeMessage}`);
        else if (level === "warn") pluginLogger.warn(logFields, `[plugin] ${safeMessage}`);
        else if (level === "debug") pluginLogger.debug(logFields, `[plugin] ${safeMessage}`);
        else pluginLogger.info(logFields, `[plugin] ${safeMessage}`);

        // Persist to plugin_logs table via the module-level batch buffer (§26.1).
        // Fire-and-forget — logging should never block the worker.
        _logBuffer.push({
          db,
          pluginId,
          companyId: params.companyId ?? null,
          level: level ?? "info",
          message: safeMessage,
          meta: safeMeta,
        });
        if (_logBuffer.length >= LOG_BUFFER_FLUSH_SIZE) {
          flushPluginLogBuffer().catch((err) => {
            console.error("[plugin-host-services] Triggered log flush failed:", err);
          });
        }
      },
    },

    companies: {
      async list(params) {
        return applyWindow((await companies.list()) as Company[], params);
      },
      async get(params) {
        await ensurePluginAvailableForCompany(params.companyId);
        return (await companies.getById(params.companyId)) as Company;
      },
    },

    users: {
      async get(params: { userId: string }) {
        const rows = await db
          .select({ id: authUsers.id, email: authUsers.email, name: authUsers.name })
          .from(authUsers)
          .where(eq(authUsers.id, params.userId))
          .limit(1);
        return rows[0] ?? null;
      },
      async findByEmail(params: { email: string }) {
        const normalized = params.email.trim().toLowerCase();
        if (!normalized) return null;
        const rows = await db
          .select({ id: authUsers.id, email: authUsers.email, name: authUsers.name })
          .from(authUsers)
          .where(sql`lower(${authUsers.email}) = ${normalized}`)
          .limit(1);
        return rows[0] ?? null;
      },
    },

    projects: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return applyWindow((await projects.list(companyId)) as Project[], params);
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const project = await projects.getById(params.projectId);
        return (inCompany(project, companyId) ? project : null) as Project | null;
      },
      async listWorkspaces(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const project = await projects.getById(params.projectId);
        if (!inCompany(project, companyId)) return [];
        const rows = await projects.listWorkspaces(params.projectId);
        return rows.map((row) => {
          const path = sanitizeWorkspacePath(row.cwd);
          const name = sanitizeWorkspaceName(row.name, path);
          return {
            id: row.id,
            projectId: row.projectId,
            name,
            path,
            repoUrl: row.repoUrl,
            repoRef: row.repoRef,
            defaultRef: row.defaultRef,
            isPrimary: row.isPrimary,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          };
        });
      },
      async getPrimaryWorkspace(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const project = await projects.getById(params.projectId);
        if (!inCompany(project, companyId)) return null;
        const row = project.primaryWorkspace;
        const path = sanitizeWorkspacePath(project.codebase.effectiveLocalFolder);
        const name = sanitizeWorkspaceName(row?.name ?? project.name, path);
        return {
          id: row?.id ?? `${project.id}:managed`,
          projectId: project.id,
          name,
          path,
          repoUrl: row?.repoUrl ?? project.codebase.repoUrl,
          repoRef: row?.repoRef ?? project.codebase.repoRef,
          defaultRef: row?.defaultRef ?? project.codebase.defaultRef,
          // BLO-26184: report whether this was an explicit choice or a
          // fallback guess rather than always claiming "true" — a plugin
          // reading this as fact previously had no way to tell the two apart.
          isPrimary: project.primaryWorkspaceSource === "explicit",
          createdAt: (row?.createdAt ?? project.createdAt).toISOString(),
          updatedAt: (row?.updatedAt ?? project.updatedAt).toISOString(),
        };
      },

      // Lucitra extension: project create/update
      async create(params: { companyId: string; name: string; description?: string; status?: string; targetDate?: string; color?: string }) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        // Refuse what HTTP POST refuses (empty name, unknown status); the schema also fills the status default.
        const { workspace: _workspace, ...input } = createProjectSchema.parse({
          name: params.name,
          description: params.description,
          status: params.status,
          targetDate: params.targetDate,
          color: params.color,
        });
        return (await projects.create(companyId, input as any)) as Project;
      },
      async update(params: { projectId: string; companyId: string; patch: Record<string, unknown> }) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const existing = requireInCompany("Project", await projects.getById(params.projectId), companyId);
        assertPluginPatchKeys(params.patch, PLUGIN_PROJECT_PATCH_KEYS);
        const policy = params.patch.executionWorkspacePolicy;
        if (policy !== undefined) {
          const stored = existing.executionWorkspacePolicy;
          const parsed = parseProjectExecutionWorkspacePolicy(policy);
          const keptStrategy: Record<string, unknown> = { ...parsed?.workspaceStrategy };
          assertNoPluginHostCommands([
            // A strategy command equal to the stored one is not a change.
            ...collectProjectExecutionWorkspaceCommandPaths(policy, stored),
            // The patch replaces the policy, so a command that is left out, or that the parser drops, is removed.
            // A key still there holds a safe value, which the check above allows.
            ...collectRemovedCommandPaths<unknown>(stored, parsed, (value) =>
              collectProjectExecutionWorkspaceCommandPaths(value))
              .filter((path) => keptStrategy[path.slice(path.lastIndexOf(".") + 1)] == null),
            ...(projectHoldsBoardCommands(existing)
              && (parsed?.defaultProjectWorkspaceId ?? null) !== (stored?.defaultProjectWorkspaceId ?? null)
              ? ["executionWorkspacePolicy.defaultProjectWorkspaceId"]
              : []),
          ]);
        }
        // Refuse what HTTP PATCH refuses. Plugins send JSON; the timestamp column takes a Date.
        const parsedPatch = updateProjectSchema.parse(params.patch);
        const { archivedAt, executionWorkspacePolicy } = parsedPatch;
        await assertEnvironmentSelectionForCompany(
          environmentService(db),
          companyId,
          executionWorkspacePolicy?.environmentId,
          { allowedDrivers: ["local", "ssh", "sandbox"] },
        );
        return (await projects.update(params.projectId, {
          ...params.patch,
          ...parsedPatch, // schema-validated values win over the raw ones
          ...(archivedAt && { archivedAt: new Date(archivedAt) }),
        } as any)) as Project;
      },

      async getWorkspaceForIssue(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = await issues.getById(params.issueId);
        if (!inCompany(issue, companyId)) return null;
        const projectId = (issue as Record<string, unknown>).projectId as string | null;
        if (!projectId) return null;
        const project = await projects.getById(projectId);
        if (!inCompany(project, companyId)) return null;

        // BLO-31349: prefer the issue's OWN execution workspace. This method
        // takes an issueId and promises issue scope; previously it used the
        // issueId only to find the project and then returned the project base
        // checkout, so every issue in a project got the same path — and under
        // an `isolated_workspace` policy that path is the one directory the
        // policy exists to keep agents out of.
        const executionWorkspaceId = (issue as Record<string, unknown>)
          .executionWorkspaceId as string | null | undefined;
        if (executionWorkspaceId) {
          const workspace = await executionWorkspaces.getById(executionWorkspaceId);
          // A closed/archived workspace may already have had its directory torn
          // down, so treat it as absent rather than handing back a path that no
          // longer exists. Deliberately the mode-INDEPENDENT guard: the reason
          // ("the directory may be gone") is true of an archived cloud_sandbox
          // or shared_workspace exactly as much as of an isolated worktree, and
          // the isolated-only variant reports false for four of the five modes.
          if (inCompany(workspace, companyId) && !isClosedExecutionWorkspace(workspace)) {
            // `cwd`, NOT `agentCwd`: agentCwd is documented as the path to
            // prefer for filesystem ops *inside the adapter session*, and for
            // an ssh-transport realization it is a path on the REMOTE host. The
            // plugin host runs in the server process, so that path may not
            // exist here — and PLUGIN_SPEC tells plugins to hand `path`
            // straight to Node and git. `cwd` is the canonical local
            // realization and equals `agentCwd` whenever the realization is
            // local, so nothing is lost in the common case; a null `cwd`
            // correctly drops to the honest project-scoped fallback below.
            const path = sanitizeWorkspacePath(workspace.cwd);
            // An unrealized workspace (no cwd yet) has no directory to offer.
            // Returning `path: ""` with `isIssueScoped: true` would be worse
            // than the honest project-scoped fallback below.
            if (path) {
              // Deliberate: `name` becomes the execution workspace's own label
              // (e.g. the branch slug) rather than the project name, so a
              // caller rendering it sees which working copy it actually got.
              // A project-name label on a per-issue worktree would be the same
              // conflation this method is being fixed for.
              const name = sanitizeWorkspaceName(workspace.name, path);
              return {
                id: workspace.id,
                projectId: workspace.projectId,
                name,
                path,
                repoUrl: workspace.repoUrl ?? project.codebase.repoUrl,
                // For a worktree the checked-out ref *is* the branch, and the
                // base ref is what tooling should diff against.
                repoRef: workspace.branchName ?? project.codebase.repoRef,
                defaultRef: workspace.baseRef ?? project.codebase.defaultRef,
                branchName: workspace.branchName ?? null,
                // An execution workspace is never the project primary.
                isPrimary: false,
                isIssueScoped: true,
                // Provenance alone does not tell a caller whether the path is
                // private to this issue — `shared_workspace` and
                // `operator_branch` are issue-bound but NOT isolated. Surface
                // the mode so the isolation question is answerable.
                mode: workspace.mode,
                createdAt: workspace.createdAt.toISOString(),
                updatedAt: workspace.updatedAt.toISOString(),
              };
            }
          }
        }

        // Fallback: no live execution workspace bound to this issue. Return the
        // project primary rather than null, so callers do not each invent their
        // own fallback and re-derive `effectiveLocalFolder` — the very defect
        // this method had. `isIssueScoped: false` tells them what they got.
        const row = project.primaryWorkspace;
        const path = sanitizeWorkspacePath(project.codebase.effectiveLocalFolder);
        const name = sanitizeWorkspaceName(row?.name ?? project.name, path);
        return {
          id: row?.id ?? `${project.id}:managed`,
          projectId: project.id,
          name,
          path,
          repoUrl: row?.repoUrl ?? project.codebase.repoUrl,
          repoRef: row?.repoRef ?? project.codebase.repoRef,
          defaultRef: row?.defaultRef ?? project.codebase.defaultRef,
          branchName: null,
          // BLO-26184: see getPrimaryWorkspace above — do not claim explicit
          // choice for a fallback guess.
          isPrimary: project.primaryWorkspaceSource === "explicit",
          isIssueScoped: false,
          // Project-scoped: no execution workspace, so no mode to report.
          mode: null,
          createdAt: (row?.createdAt ?? project.createdAt).toISOString(),
          updatedAt: (row?.updatedAt ?? project.updatedAt).toISOString(),
        };
      },
      async getManaged(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return projects.resolveManagedProject({
          companyId,
          pluginId,
          pluginKey,
          projectKey: params.projectKey,
          createIfMissing: false,
        });
      },
      async reconcileManaged(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return projects.resolveManagedProject({
          companyId,
          pluginId,
          pluginKey,
          projectKey: params.projectKey,
        });
      },
      async resetManaged(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return projects.resolveManagedProject({
          companyId,
          pluginId,
          pluginKey,
          projectKey: params.projectKey,
          reset: true,
        });
      },
    },

    executionWorkspaces: {
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const workspace = await executionWorkspaces.getById(params.workspaceId);
        if (inCompany(workspace, companyId)) {
          return toPluginExecutionWorkspaceMetadata(workspace);
        }
        return null;
      },
    },

    routines: {
      async managedGet(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedRoutines.get(params.routineKey, companyId);
      },
      async managedReconcile(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedRoutines.reconcile(params.routineKey, companyId, {
          assigneeAgentId: params.assigneeAgentId,
          projectId: params.projectId,
        });
      },
      async managedReset(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedRoutines.reset(params.routineKey, companyId, {
          assigneeAgentId: params.assigneeAgentId,
          projectId: params.projectId,
        });
      },
      async managedUpdate(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedRoutines.update(params.routineKey, companyId, {
          status: params.status,
        });
      },
      async managedRun(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedRoutines.run(params.routineKey, companyId, {
          assigneeAgentId: params.assigneeAgentId,
          projectId: params.projectId,
        });
      },
    },

    skills: {
      async managedGet(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedSkills.get(params.skillKey, companyId);
      },
      async managedReconcile(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedSkills.reconcile(params.skillKey, companyId);
      },
      async managedReset(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedSkills.reset(params.skillKey, companyId);
      },
    },

    issues: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        assertReadableOriginFilter(params.originKind);
        return applyWindow((await issues.list(companyId, params as any)) as Issue[], params);
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = await issues.getById(params.issueId);
        return (inCompany(issue, companyId) ? issue : null) as Issue | null;
      },
      async getByLinearIssueId(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = await issues.getByLinearIssueId(companyId, params.linearIssueId);
        // Defense in depth: the underlying query is already scoped to
        // companyId, so an `issue` whose companyId mismatches is data
        // corruption (link row + issue row out of sync on company
        // attribution). Surface as console.error rather than silently
        // returning null — the silent path makes the caller mint a
        // duplicate Linear issue, which is exactly the loop the new
        // dedup is supposed to close. Direct field comparison avoids
        // `inCompany`'s type predicate narrowing `issue` to `null` in
        // the negative branch.
        if (issue && issue.companyId !== companyId) {
          console.error(
            `[plugin-host-services.issues.getByLinearIssueId] linear_issue_links ` +
              `row for companyId=${companyId} linearIssueId=${params.linearIssueId} ` +
              `resolved to issue ${issue.id} whose companyId=${issue.companyId} ` +
              `differs — data integrity skew, returning null.`,
          );
          return null;
        }
        return issue as Issue | null;
      },
      async linkLinearIssue(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        await issues.linkLinearIssue(companyId, {
          issueId: params.issueId,
          linearIssueId: params.linearIssueId,
          linearIdentifier: params.linearIdentifier,
          replaceExisting: params.replaceExisting,
        });
      },
      async create(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const { actorAgentId, actorUserId, actorRunId, originKind, surfaceVisibility, fencing, ...issueInput } = params;
        assertNoPluginHostCommands(collectIssueHostCommandPaths(issueInput));
        const fencingPrecondition = await resolveCallerFencingPrecondition(fencing);
        const normalizedOriginKind = normalizePluginOriginKind(
          surfaceVisibility === "plugin_operation" && !originKind
            ? pluginOperationIssueOriginKind(pluginKey)
            : originKind,
        );
        const issue = (await issues.create(companyId, {
          ...(issueInput as any),
          // BLO-40673: apply the same omitted-status default as POST /api/issues
          // (assigned => todo). Without it the insert falls to the column default
          // `backlog`, which no inbox dispatches, so an assigned plugin row is
          // tracked on every surface and woken by nothing.
          status: resolveCreateIssueStatusDefault(issueInput as Record<string, unknown>).status,
          fencingPrecondition,
          originKind: normalizedOriginKind,
          originId: params.originId ?? null,
          originRunId: params.originRunId ?? actorRunId ?? null,
          createdByAgentId: actorAgentId ?? null,
          createdByUserId: actorUserId ?? null,
          actorResponsibleUserId: actorUserId ?? null,
          trustExplicitResponsibleUserId: true,
        })) as Issue;
        await logPluginActivity({
          companyId,
          action: "issue.created",
          entityType: "issue",
          entityId: issue.id,
          actor: { actorAgentId, actorUserId, actorRunId },
          details: {
            title: issue.title,
            // `description` is forwarded so issue.created event subscribers
            // (notably paperclip-plugin-linear's bidirectional sync at
            // worker.ts:899) receive the body the plugin minted with. Without
            // it, the Linear-side mirror lands with an empty description —
            // observed 2026-05-04 with paperclip-plugin-alertmanager: paperclip
            // rows had 1.2KB descriptions, Linear mirrors had nothing.
            description: issue.description,
            identifier: issue.identifier,
            status: issue.status,
            priority: issue.priority,
            assigneeUserId: issue.assigneeUserId,
            originKind: normalizedOriginKind,
            originId: issue.originId,
            billingCode: issue.billingCode,
            blockedByIssueIds: params.blockedByIssueIds ?? [],
          },
        });
        return issue;
      },
      async update(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const existing = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const patch = { ...(params.patch as Record<string, unknown>) };
        // The patch is written to the row, so it must not move it to another id or company.
        if ((patch.id ?? existing.id) !== existing.id || (patch.companyId ?? companyId) !== companyId) {
          throw forbidden("Plugins cannot change an issue's id or company.");
        }
        assertNoPluginHostCommands(collectIssueHostCommandPaths(patch));
        const actorAgentId = typeof patch.actorAgentId === "string" ? patch.actorAgentId : null;
        const actorUserId = typeof patch.actorUserId === "string" ? patch.actorUserId : null;
        const actorRunId = typeof patch.actorRunId === "string" ? patch.actorRunId : null;
        delete patch.actorAgentId;
        delete patch.actorUserId;
        delete patch.actorRunId;
        // BLO-29908: execution-lock compare-and-set. These are write
        // preconditions, not fields, so they are lifted out of `patch` before
        // it is applied or logged — otherwise they read as attempted column
        // writes in the activity trail.
        //
        // Forwarded explicitly rather than left to ride along in the spread:
        // a plugin cancelling an issue it does not hold depends on these
        // reaching `updateIssue`, and an implicit passthrough is one refactor
        // away from silently dropping the guard and restoring the eviction bug.
        const expectedCurrentCheckoutRunId = normalizeExpectedRunId(patch.expectedCurrentCheckoutRunId);
        const expectedCurrentExecutionRunId = normalizeExpectedRunId(patch.expectedCurrentExecutionRunId);
        delete patch.expectedCurrentCheckoutRunId;
        delete patch.expectedCurrentExecutionRunId;
        assertPluginPatchKeys(patch, PLUGIN_ISSUE_PATCH_KEYS);
        if (patch.originKind !== undefined) {
          patch.originKind = normalizePluginOriginKind(patch.originKind);
        }
        const updated = (await issues.update(params.issueId, {
          ...(patch as any),
          fencingPrecondition: await resolveCallerFencingPrecondition(params.fencing),
          ...(expectedCurrentCheckoutRunId === undefined ? {} : { expectedCurrentCheckoutRunId }),
          ...(expectedCurrentExecutionRunId === undefined ? {} : { expectedCurrentExecutionRunId }),
          actorAgentId,
          actorUserId,
        })) as Issue;
        // The host write bypasses the issue routes, so close the routine run here. The issue is already
        // written: a failed sync must not cost the activity row, nor the other way round.
        await routineService(db)
          .syncRunStatusForIssue(updated.id)
          .catch((err) => logger.warn({ err, issueId: updated.id }, "plugin issue update: routine run sync failed"));
        await logPluginActivity({
          companyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: updated.id,
          actor: { actorAgentId, actorUserId, actorRunId },
          details: {
            identifier: updated.identifier,
            patch,
            _previous: {
              status: existing.status,
              assigneeAgentId: existing.assigneeAgentId,
              assigneeUserId: existing.assigneeUserId,
            },
          },
        });
        return updated;
      },
      async getRelations(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        return await issues.getRelationSummaries(params.issueId);
      },
      async setBlockedBy(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return setBlockedByWithActivity({
          companyId,
          issueId: params.issueId,
          blockedByIssueIds: params.blockedByIssueIds,
          mutation: "set",
          actorAgentId: params.actorAgentId,
          actorUserId: params.actorUserId,
          actorRunId: params.actorRunId,
        });
      },
      async addBlockers(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const previous = await issues.getRelationSummaries(params.issueId);
        const nextBlockedByIssueIds = [
          ...new Set([
            ...previous.blockedBy.map((relation) => relation.id),
            ...params.blockerIssueIds,
          ]),
        ];
        return setBlockedByWithActivity({
          companyId,
          issueId: params.issueId,
          blockedByIssueIds: nextBlockedByIssueIds,
          mutation: "add",
          actorAgentId: params.actorAgentId,
          actorUserId: params.actorUserId,
          actorRunId: params.actorRunId,
        });
      },
      async removeBlockers(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const previous = await issues.getRelationSummaries(params.issueId);
        const removals = new Set(params.blockerIssueIds);
        const nextBlockedByIssueIds = previous.blockedBy
          .map((relation) => relation.id)
          .filter((issueId) => !removals.has(issueId));
        return setBlockedByWithActivity({
          companyId,
          issueId: params.issueId,
          blockedByIssueIds: nextBlockedByIssueIds,
          mutation: "remove",
          actorAgentId: params.actorAgentId,
          actorUserId: params.actorUserId,
          actorRunId: params.actorRunId,
        });
      },
      async assertCheckoutOwner(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const ownership = await issues.assertCheckoutOwner(
          params.issueId,
          params.actorAgentId,
          params.actorRunId,
        );
        if (ownership.adoptedFromRunId) {
          await logPluginActivity({
            companyId,
            action: "issue.checkout_lock_adopted",
            entityType: "issue",
            entityId: params.issueId,
            actor: {
              actorAgentId: params.actorAgentId,
              actorRunId: params.actorRunId,
            },
            details: {
              previousCheckoutRunId: ownership.adoptedFromRunId,
              checkoutRunId: params.actorRunId,
              reason: "stale_checkout_run",
            },
          });
        }
        return {
          issueId: ownership.id,
          status: ownership.status as Issue["status"],
          assigneeAgentId: ownership.assigneeAgentId,
          checkoutRunId: ownership.checkoutRunId,
          adoptedFromRunId: ownership.adoptedFromRunId,
        };
      },
      async getSubtree(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const rootIssue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const includeRoot = params.includeRoot !== false;
        const subtreeIssueIds = await collectIssueSubtreeIds(companyId, rootIssue.id);
        const issueIds = includeRoot ? subtreeIssueIds : subtreeIssueIds.filter((issueId) => issueId !== rootIssue.id);
        const issueRows = issueIds.length > 0
          ? await db
            .select()
            .from(issuesTable)
            .where(and(eq(issuesTable.companyId, companyId), inArray(issuesTable.id, issueIds)))
          : [];
        const issuesById = new Map(issueRows.map((issue) => [issue.id, issue as Issue]));
        const outputIssues = issueIds
          .map((issueId) => issuesById.get(issueId))
          .filter((issue): issue is Issue => Boolean(issue));

        const assigneeAgentIds = [
          ...new Set(outputIssues.map((issue) => issue.assigneeAgentId).filter((id): id is string => Boolean(id))),
        ];

        const [relationPairs, documentPairs, activeRunRows, assigneeRows] = await Promise.all([
          params.includeRelations
            ? Promise.all(issueIds.map(async (issueId) => [issueId, await issues.getRelationSummaries(issueId)] as const))
            : Promise.resolve(null),
          params.includeDocuments
            ? Promise.all(
              issueIds.map(async (issueId) => {
                const docs = await documents.listIssueDocuments(issueId);
                const summaries: IssueDocumentSummary[] = docs.map((document) => {
                  const { body: _body, ...summary } = document as typeof document & { body?: string };
                  return { ...summary, format: "markdown" as const };
                });
                return [
                  issueId,
                  summaries,
                ] as const;
              }),
            )
            : Promise.resolve(null),
          params.includeActiveRuns
            ? getIssueRunSummaries(companyId, issueIds, { activeOnly: true })
            : Promise.resolve(null),
          params.includeAssignees && assigneeAgentIds.length > 0
            ? db
              .select({
                id: agentsTable.id,
                name: agentsTable.name,
                role: agentsTable.role,
                title: agentsTable.title,
                status: agentsTable.status,
              })
              .from(agentsTable)
              .where(and(eq(agentsTable.companyId, companyId), inArray(agentsTable.id, assigneeAgentIds)))
            : Promise.resolve(params.includeAssignees ? [] : null),
        ]);

        const activeRuns = activeRunRows
          ? Object.fromEntries(issueIds.map((issueId) => [
            issueId,
            activeRunRows.filter((run) => run.issueId === issueId),
          ]))
          : undefined;

        return {
          rootIssueId: rootIssue.id,
          companyId,
          issueIds,
          issues: outputIssues,
          ...(relationPairs ? { relations: Object.fromEntries(relationPairs) } : {}),
          ...(documentPairs ? { documents: Object.fromEntries(documentPairs) } : {}),
          ...(activeRuns ? { activeRuns } : {}),
          ...(assigneeRows
            ? {
                assignees: Object.fromEntries(assigneeRows.map((agent) => [
                  agent.id,
                  { ...agent, status: agent.status as Agent["status"] } as PluginIssueAssigneeSummary,
                ])),
              }
            : {}),
        };
      },
      async requestWakeup(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        // PEN-6229 — these four pre-checks refuse the wake BEFORE
        // `heartbeat.wakeup` is reached, so the gates `enqueueWakeup` codes
        // downstream never see them. They are thrown as 4xx `HttpError`s
        // carrying a `details.code` for two reasons:
        //
        //  1. `workerHostErrorData` projects `details.code` (and only that) onto
        //     the JSON-RPC error `data`, so the plugin reads it as
        //     `PluginRpcError.data.code` — the same sink `readWakeCause`
        //     already consumes for `agent.not_invokable`, `budget.blocked` and
        //     `company.inactive`. Without a code the ladder records
        //     `wake_cause = NULL`, which is indistinguishable from "a cause
        //     nobody coded" — the ambiguity PEN-6121 exists to remove.
        //  2. `isHostCallDenial` treats a 4xx as the host REFUSING the call
        //     rather than FAILING it, so an expected refusal stops being logged
        //     as a host fault. A plain `Error` arrived as `INTERNAL_ERROR`.
        //
        // The messages are unchanged on purpose: callers and tests match on
        // them, and this is a widening of what the error carries, not a
        // rewording of what it says.
        if (!issue.assigneeAgentId) {
          throw conflict("Issue has no assigned agent to wake", { code: "issue.no_assignee" });
        }
        // "backlog" is deliberately wakeable here: plugin escalation flows
        // (e.g. alertmanager deadline ladders, BLO-14626) exist precisely to
        // wake assignees of issues nobody has started. Only terminal statuses
        // are refused.
        if (["done", "cancelled"].includes(issue.status)) {
          throw conflict(`Issue is not wakeable in status: ${issue.status}`, {
            status: issue.status,
            code: "issue.not_wakeable",
          });
        }
        const relations = await issues.getRelationSummaries(issue.id);
        const unresolvedBlockers = relations.blockedBy.filter((blocker) => blocker.status !== "done");
        if (unresolvedBlockers.length > 0) {
          throw conflict("Issue is blocked by unresolved blockers", {
            blockerCount: unresolvedBlockers.length,
            code: "issue.blocked",
          });
        }
        const budgetBlock = await budgets.getInvocationBlock(companyId, issue.assigneeAgentId, {
          issueId: issue.id,
          projectId: issue.projectId,
        });
        if (budgetBlock) {
          // PEN-6229 review — `getInvocationBlock` answers TWO questions under
          // one return. Five of its six branches are budget hard-stops; the
          // sixth is an operator pause (`company.status === "paused"` with
          // `pauseReason !== "budget"`), whose own reason says so. Coding that
          // one `budget.blocked` names the wrong gate, and `workerHostErrorData`
          // forwards only `code` — so the plugin loses `scopeType` and the
          // prose, and `wake_cause` would read "budget" for an operator pause.
          // A confidently wrong cause is worse for triage than the NULL this
          // change exists to remove. `enqueueWakeup` calls the same condition
          // `company.inactive` downstream (it gates on
          // `company.status !== "active"` before it reaches its budget gate),
          // so this is also what makes the two layers agree.
          throw conflict(budgetBlock.reason, {
            scopeType: budgetBlock.scopeType,
            scopeId: budgetBlock.scopeId,
            code: budgetBlock.kind === "paused" ? "company.inactive" : "budget.blocked",
          });
        }
        const { commentId } = params;
        if (commentId && (await issues.getComment(commentId))?.issueId !== issue.id) {
          throw notFound("Comment not found on issue");
        }
        // Carrying the id keeps the run alive if the issue closes before it is claimed.
        const commentContext = commentId ? { commentId, wakeCommentId: commentId } : {};
        const contextSource = params.contextSource ?? "plugin.issue.requestWakeup";
        // PEN-6121 — collect the host's own reason for a declined wake. Until
        // this sink existed a plugin saw `queued: false` and nothing else, so
        // the six distinct gates behind it (heartbeats disabled, cooldown,
        // inactive company, scheduling suppressed, worktree cutoff, capacity
        // deferral) were one undiagnosable token. The escalation ladder in
        // paperclip-plugin-alertmanager records this per determination.
        const outcomeSink: WakeupDispatchOutcome = {
          skipReason: null,
          providerCapacityDeferred: false,
        };
        const run = await heartbeat.wakeup(issue.assigneeAgentId, {
          outcomeSink,
          source: "assignment",
          triggerDetail: "system",
          reason: params.reason ?? "plugin_issue_wakeup_requested",
          payload: {
            issueId: issue.id,
            mutation: "plugin_wakeup",
            pluginId,
            pluginKey,
            contextSource,
            ...commentContext,
          },
          idempotencyKey: params.idempotencyKey ?? null,
          requestedByActorType: "system",
          requestedByActorId: pluginId,
          contextSnapshot: {
            issueId: issue.id,
            taskId: issue.id,
            wakeReason: params.reason ?? "plugin_issue_wakeup_requested",
            source: contextSource,
            pluginId,
            pluginKey,
            ...commentContext,
          },
        });
        await logPluginActivity({
          companyId,
          action: "issue.assignment_wakeup_requested",
          entityType: "issue",
          entityId: issue.id,
          actor: {
            actorAgentId: params.actorAgentId,
            actorUserId: params.actorUserId,
            actorRunId: params.actorRunId,
          },
          details: {
            identifier: issue.identifier,
            assigneeAgentId: issue.assigneeAgentId,
            runId: run?.id ?? null,
            reason: params.reason ?? "plugin_issue_wakeup_requested",
            contextSource,
          },
        });
        return {
          queued: Boolean(run),
          runId: run?.id ?? null,
          // Reported only on the declined path: a queued wake has no cause to
          // name, and reporting one there would invite a reader to treat the
          // field as the outcome rather than `queued`.
          undeliveredReason: run ? null : outcomeSink.skipReason,
          deferredForCapacity: !run && outcomeSink.providerCapacityDeferred,
        };
      },
      async requestWakeups(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const results = [];
        for (const issueId of [...new Set(params.issueIds)]) {
          const issue = requireInCompany("Issue", await issues.getById(issueId), companyId);
          // PEN-6229 — same four gates, same tokens as `requestWakeup`
          // above. Both arms are coded because the ladder reaches this one too
          // and a cause recorded by only one of them is a cause that goes NULL
          // depending on which call site ran.
          if (!issue.assigneeAgentId) {
            throw conflict("Issue has no assigned agent to wake", { code: "issue.no_assignee" });
          }
          // Backlog is wakeable (see requestWakeup above); only terminal
          // statuses are refused.
          if (["done", "cancelled"].includes(issue.status)) {
            throw conflict(`Issue is not wakeable in status: ${issue.status}`, {
              status: issue.status,
              code: "issue.not_wakeable",
            });
          }
          const relations = await issues.getRelationSummaries(issue.id);
          const unresolvedBlockers = relations.blockedBy.filter((blocker) => blocker.status !== "done");
          if (unresolvedBlockers.length > 0) {
            throw conflict("Issue is blocked by unresolved blockers", {
              blockerCount: unresolvedBlockers.length,
              code: "issue.blocked",
            });
          }
          const budgetBlock = await budgets.getInvocationBlock(companyId, issue.assigneeAgentId, {
            issueId: issue.id,
            projectId: issue.projectId,
          });
          if (budgetBlock) {
            // Same split as `requestWakeup` above: an operator pause is not a
            // budget condition and must not be coded as one.
            throw conflict(budgetBlock.reason, {
              scopeType: budgetBlock.scopeType,
              scopeId: budgetBlock.scopeId,
              code: budgetBlock.kind === "paused" ? "company.inactive" : "budget.blocked",
            });
          }
          const contextSource = params.contextSource ?? "plugin.issue.requestWakeups";
          const run = await heartbeat.wakeup(issue.assigneeAgentId, {
            source: "assignment",
            triggerDetail: "system",
            reason: params.reason ?? "plugin_issue_wakeup_requested",
            payload: {
              issueId: issue.id,
              mutation: "plugin_wakeup",
              pluginId,
              pluginKey,
              contextSource,
            },
            idempotencyKey: params.idempotencyKeyPrefix ? `${params.idempotencyKeyPrefix}:${issue.id}` : null,
            requestedByActorType: "system",
            requestedByActorId: pluginId,
            contextSnapshot: {
              issueId: issue.id,
              taskId: issue.id,
              wakeReason: params.reason ?? "plugin_issue_wakeup_requested",
              source: contextSource,
              pluginId,
              pluginKey,
            },
          });
          await logPluginActivity({
            companyId,
            action: "issue.assignment_wakeup_requested",
            entityType: "issue",
            entityId: issue.id,
            actor: {
              actorAgentId: params.actorAgentId,
              actorUserId: params.actorUserId,
              actorRunId: params.actorRunId,
            },
            details: {
              identifier: issue.identifier,
              assigneeAgentId: issue.assigneeAgentId,
              runId: run?.id ?? null,
              reason: params.reason ?? "plugin_issue_wakeup_requested",
              contextSource,
            },
          });
          results.push({ issueId: issue.id, queued: Boolean(run), runId: run?.id ?? null });
        }
        return results;
      },
      async getOrchestrationSummary(params): Promise<PluginIssueOrchestrationSummary> {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const rootIssue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const subtreeIssueIds = params.includeSubtree
          ? await collectIssueSubtreeIds(companyId, rootIssue.id)
          : [rootIssue.id];
        const relationPairs = await Promise.all(
          subtreeIssueIds.map(async (issueId) => [issueId, await issues.getRelationSummaries(issueId)] as const),
        );
        const approvalRows = (
          await Promise.all(
            subtreeIssueIds.map(async (issueId) => {
              const rows = await issueApprovals.listApprovalsForIssue(issueId);
              return rows.map((approval) => ({
                issueId,
                id: approval.id,
                type: approval.type,
                status: approval.status,
                requestedByAgentId: approval.requestedByAgentId,
                requestedByUserId: approval.requestedByUserId,
                decidedByUserId: approval.decidedByUserId,
                decidedAt: approval.decidedAt?.toISOString() ?? null,
                createdAt: approval.createdAt.toISOString(),
              }));
            }),
          )
        ).flat();
        const [runs, costsSummary, openBudgetIncidents] = await Promise.all([
          getIssueRunSummaries(companyId, subtreeIssueIds),
          getIssueCostSummary(companyId, subtreeIssueIds, params.billingCode ?? rootIssue.billingCode ?? null),
          getOpenBudgetIncidents(companyId),
        ]);
        const issueRows = await db
          .select({
            id: issuesTable.id,
            assigneeAgentId: issuesTable.assigneeAgentId,
            projectId: issuesTable.projectId,
          })
          .from(issuesTable)
          .where(and(eq(issuesTable.companyId, companyId), inArray(issuesTable.id, subtreeIssueIds)));
        const invocationBlocks = (
          await Promise.all(
            issueRows
              .filter((issueRow) => issueRow.assigneeAgentId)
              .map(async (issueRow) => {
                const block = await budgets.getInvocationBlock(companyId, issueRow.assigneeAgentId!, {
                  issueId: issueRow.id,
                  projectId: issueRow.projectId,
                });
                return block
                  ? {
                    issueId: issueRow.id,
                    agentId: issueRow.assigneeAgentId!,
                    scopeType: block.scopeType,
                    scopeId: block.scopeId,
                    scopeName: block.scopeName,
                    reason: block.reason,
                  }
                  : null;
              }),
          )
        ).filter((block): block is NonNullable<typeof block> => block !== null);
        return {
          issueId: rootIssue.id,
          companyId,
          subtreeIssueIds,
          relations: Object.fromEntries(relationPairs),
          approvals: approvalRows,
          runs,
          costs: costsSummary,
          openBudgetIncidents,
          invocationBlocks,
        };
      },
      async listComments(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        if (!inCompany(await issues.getById(params.issueId), companyId)) return [];
        return (await issues.listComments(params.issueId)) as IssueComment[];
      },
      async createComment(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const fencingPrecondition = await resolveCallerFencingPrecondition(params.fencing);
        // Namespaced so one plugin's delivery ids can never resolve to another's
        // comment. The system-author uniqueness scope is
        // `(issue_id, idempotency_key)` alone — no plugin discriminator — so a
        // raw natural key (`comment:<id>`, a delivery id, `sync:1`) shared by two
        // plugins on one issue would hand the second caller the first's comment,
        // a different body, with `deduplicated: true` and no error. The same
        // collision reaches server-internal keys such as
        // `issueRepoBindingCommentIdempotencyKey(...)`. Matches `agents.invoke`
        // (`plugin:${pluginId}:` there too), deliberately: `pluginId` is the
        // install row's PK rather than the durable manifest `pluginKey`, so the
        // namespace is per-installation. It is more durable than that sounds —
        // `install` reuses the existing row on reinstall after the default soft
        // uninstall (`plugin-registry.ts`, `.where(eq(plugins.id, existing.id))`,
        // pinned by `plugin-registry-reinstall-identity.test.ts`), so the id and
        // this namespace survive an uninstall/reinstall cycle. Only a purge
        // (`?purge=true`) or a table reseed orphans earlier keys, and that fails
        // safe (an extra comment, never a wrong body). If this is ever re-keyed
        // on `pluginKey`, the two *dedup* namespaces — here and `agents.invoke`
        // below — must move together. The third `plugin:${pluginId}:` derivation
        // below, `scopeKey`, deliberately stays put: it is a run-coalescing
        // scope, not a durable namespace, and its keyless branch is already
        // `plugin:${pluginId}:${randomUUID()}`.
        const callerIdempotencyKey = readNonEmptyParam(params.idempotencyKey);
        const idempotencyKey = callerIdempotencyKey
          ? `plugin:${pluginId}:${callerIdempotencyKey}`
          : null;
        // `addComment` does not open its own transaction, and a share lock only
        // fences for as long as its transaction lives — so when a generation is
        // supplied, open one here and hand it down.
        const comment = (fencingPrecondition
          ? await db.transaction((tx) =>
              issues.addComment(
                params.issueId,
                params.body,
                { agentId: params.authorAgentId },
                { fencingPrecondition, idempotencyKey },
                tx,
              ),
            )
          : await issues.addComment(
              params.issueId,
              params.body,
              { agentId: params.authorAgentId },
              { idempotencyKey },
            )) as IssueComment & { deduplicated?: true };
        // On the dedup path no row was written, so logging `issue.comment.created`
        // would report a creation that did not happen — once per duplicate
        // delivery, which is exactly the noise an idempotency key is bought to
        // remove.
        if (!comment.deduplicated) {
          await logPluginActivity({
            companyId,
            action: "issue.comment.created",
            entityType: "issue",
            entityId: issue.id,
            actor: { actorAgentId: params.authorAgentId ?? null },
            details: {
              identifier: issue.identifier,
              commentId: comment.id,
              bodySnippet: comment.body.slice(0, 120),
            },
          });
        }
        return comment;
      },
      async updateComment(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        // Same namespacing as `createComment` above, and it has to be: this
        // looks the row up by the stored key, so an un-namespaced lookup would
        // not find the plugin's own comment — and a raw natural key would reach
        // *another* plugin's comment, or a server-internal one, and rewrite its
        // body. The namespace is what makes "locate by key" also mean "and it is
        // mine". If the create-side namespace is ever re-keyed, this must move
        // with it or every edit silently becomes a no-op.
        const callerIdempotencyKey = readNonEmptyParam(params.idempotencyKey);
        if (!callerIdempotencyKey) {
          throw new Error("issues.updateComment requires a non-empty idempotencyKey");
        }
        const comment = await issues.updateCommentByIdempotencyKey(
          params.issueId,
          `plugin:${pluginId}:${callerIdempotencyKey}`,
          params.body,
          { agentId: params.authorAgentId },
        );
        // A miss is the ordinary "no comment of mine to edit" answer (keyless
        // legacy row, soft-deleted mirror, never created), not an error — the
        // caller's fallback is to create instead, so returning null keeps that
        // one round-trip rather than routing it through a catch.
        if (!comment) return null;
        await logPluginActivity({
          companyId,
          action: "issue.comment.updated",
          entityType: "issue",
          entityId: issue.id,
          actor: { actorAgentId: params.authorAgentId ?? null },
          details: {
            identifier: issue.identifier,
            commentId: comment.id,
            bodySnippet: comment.body.slice(0, 120),
          },
        });
        return comment;
      },
      async createInteraction(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const interaction = await issueThreadInteractionService(db).create(issue, params.interaction as CreateIssueThreadInteraction, {
          agentId: params.authorAgentId ?? null,
        });
        await logPluginActivity({
          companyId,
          action: "issue.thread_interaction_created",
          entityType: "issue",
          entityId: issue.id,
          actor: { actorAgentId: params.authorAgentId ?? null },
          details: {
            identifier: issue.identifier,
            interactionId: interaction.id,
            interactionKind: interaction.kind,
            interactionStatus: interaction.status,
            continuationPolicy: interaction.continuationPolicy,
            title: interaction.title ?? null,
            summary: interaction.summary ?? null,
          },
        });
        return interaction as any;
      },
    },

    // Lucitra extension: labels API for plugin use (not in upstream SDK)
    labels: {
      async list(params: { companyId: string }) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const rows = await db.select().from(labelsTable)
          .where(eq(labelsTable.companyId, companyId))
          .orderBy(labelsTable.name);
        return rows;
      },
      async create(params: { companyId: string; name: string; color: string }) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const [created] = await db.insert(labelsTable)
          .values({ companyId, name: params.name, color: params.color })
          .onConflictDoNothing()
          .returning();
        if (created) return created;
        // Already exists — fetch it
        const [existing] = await db.select().from(labelsTable)
          .where(and(eq(labelsTable.companyId, companyId), eq(labelsTable.name, params.name)))
          .limit(1);
        return existing ?? null;
      },
    },

    // Lucitra extension: plugin management API
    plugins: {
      async list(params: { status?: string }) {
        const rows = params.status
          ? await registry.listByStatus(params.status as any)
          : await registry.listInstalled();
        return rows.map((r: any) => ({
          id: r.id,
          pluginKey: r.pluginKey,
          packageName: r.packageName,
          version: r.version,
          status: r.status,
        }));
      },
      async upgrade(params: { pluginId: string; version?: string }) {
        if (!lifecycleManager) {
          throw new Error("Plugin upgrade is not available — lifecycle manager not configured");
        }
        const before = await registry.getById(params.pluginId);
        if (!before) throw new Error(`Plugin not found: ${params.pluginId}`);
        const oldVersion = before.version;
        const result = await lifecycleManager.upgrade(params.pluginId, params.version);
        // Compute added capabilities by comparing old vs new manifest
        const oldCaps = before.manifestJson?.capabilities ?? [];
        const newCaps = result.manifestJson?.capabilities ?? [];
        const addedCapabilities = (newCaps as string[]).filter(
          (cap: string) => !(oldCaps as string[]).includes(cap),
        );
        return {
          oldVersion,
          newVersion: result.version,
          status: result.status,
          addedCapabilities,
        };
      },
    },

    issueDocuments: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const rows = await documents.listIssueDocuments(params.issueId);
        return rows as any;
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const doc = await documents.getIssueDocumentByKey(params.issueId, params.key);
        return (doc ?? null) as any;
      },
      async upsert(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const result = await documents.upsertIssueDocument({
          issueId: params.issueId,
          key: params.key,
          body: params.body,
          title: params.title ?? null,
          format: params.format ?? "markdown",
          changeSummary: params.changeSummary ?? null,
        });
        await logPluginActivity({
          companyId,
          action: "issue.document_upserted",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            documentKey: params.key,
            title: params.title ?? null,
            format: params.format ?? "markdown",
          },
        });
        return result.document as any;
      },
      async delete(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        await documents.deleteIssueDocument(params.issueId, params.key);
        await logPluginActivity({
          companyId,
          action: "issue.document_deleted",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            documentKey: params.key,
          },
        });
      },
    },

    agents: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const rows = await agents.list(companyId);
        return applyWindow(
          rows.filter((agent) => !params.status || agent.status === params.status) as Agent[],
          params,
        );
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const agent = await agents.getById(params.agentId);
        return (inCompany(agent, companyId) ? agent : null) as Agent | null;
      },
      async pause(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const agent = await agents.getById(params.agentId);
        requireInCompany("Agent", agent, companyId);
        return (await agents.pause(params.agentId)) as Agent;
      },
      async resume(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const agent = await agents.getById(params.agentId);
        requireInCompany("Agent", agent, companyId);
        return (await agents.resume(params.agentId)) as Agent;
      },
      async invoke(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const agent = await agents.getById(params.agentId);
        requireInCompany("Agent", agent, companyId);

        const taskKey = readNonEmptyParam(params.taskKey);
        // Namespaced so one plugin's delivery ids can never resolve to another's run.
        const idempotencyKey = readNonEmptyParam(params.idempotencyKey)
          ? `plugin:${pluginId}:${readNonEmptyParam(params.idempotencyKey)}`
          : null;

        // Delivery-level replay guard: a redelivered webhook (same GitHub
        // delivery id) must resolve to the original run, not a second one.
        if (idempotencyKey) {
          const [existing] = await db
            .select({ runId: agentWakeupRequests.runId })
            .from(agentWakeupRequests)
            .where(
              and(
                eq(agentWakeupRequests.agentId, params.agentId),
                eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
              ),
            )
            .limit(1);
          if (existing?.runId) return { runId: existing.runId, deduplicated: true };
        }

        // Wakes that carry no task key all derive `taskKey === null`, and
        // `isSameTaskScope(null, null)` is true — so before this, every plugin
        // invoke that landed while the agent already had a run in flight was
        // coalesced into that run and silently dropped (BLO-18847: nine `@ally`
        // review requests, no runs). Distinct work must get a distinct scope,
        // so keyless invokes are made unique rather than defaulting to "same".
        //
        // Plugin-supplied keys are namespaced by plugin. Coalescing merges the
        // incoming snapshot over the target run's, so an un-namespaced key could
        // be pointed at a live issue-execution run (whose task key is the issue
        // id) and overwrite its context. Namespacing keeps a plugin's invokes
        // able to coalesce only with its own.
        const scopeKey = taskKey
          ? `plugin:${pluginId}:${taskKey}`
          : `plugin:${pluginId}:${randomUUID()}`;

        const run = await heartbeat.wakeup(params.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: params.reason ?? null,
          // `enrichWakeContextSnapshot` promotes `payload.taskKey` onto the run's
          // contextSnapshot, which is what later scope comparisons read back.
          payload: { prompt: params.prompt, taskKey: scopeKey },
          idempotencyKey,
          requestedByActorType: "system",
          requestedByActorId: pluginId,
        });
        if (!run) throw new Error("Agent wakeup was skipped by heartbeat policy");
        return { runId: run.id };
      },
      async managedGet(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedAgents.get(params.agentKey, companyId);
      },
      async managedReconcile(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedAgents.reconcile(params.agentKey, companyId);
      },
      async managedReset(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return managedAgents.reset(params.agentKey, companyId);
      },
      async updateAdapterOverrides(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const agent = requireInCompany("Agent", await agents.getById(params.agentId), companyId);

        // Refuse plugin-managed agents: their adapter is owned by the managing
        // plugin's reconcile loop, not repointable via a one-off override.
        const managedRow = await db
          .select({ id: pluginManagedResources.id })
          .from(pluginManagedResources)
          .where(
            and(
              eq(pluginManagedResources.companyId, companyId),
              eq(pluginManagedResources.resourceKind, "managed_agent"),
              eq(pluginManagedResources.resourceId, params.agentId),
            ),
          )
          .then((rows) => rows[0] ?? null);
        if (managedRow) {
          throw new Error("Cannot override the adapter of a plugin-managed agent");
        }

        const baseConfig =
          typeof agent.adapterConfig === "object" && agent.adapterConfig !== null && !Array.isArray(agent.adapterConfig)
            ? (agent.adapterConfig as Record<string, unknown>)
            : {};
        const active = await agents.activeAdapterOverride(params.agentId);

        // null => clear: put back the keys the override set, and only those.
        if (params.overrides === null) {
          if (!active) return agent as Agent; // never applied, or already cleared
          // `adapterType` is never restored: an apply does not set it.
          const refuse = (why: string) =>
            new Error(`Adapter override not cleared; nothing was changed. ${why}`);
          if (!active.record) {
            throw refuse(
              "There is no record of what it set. Ask a board user to remove it, "
              + `then call POST /api/agents/${params.agentId}/adapter-override/retire.`,
            );
          }

          const next = { ...baseConfig };
          const restoredKeys: string[] = [];
          const editedKeys: string[] = [];
          for (const [key, entry] of Object.entries(active.record)) {
            const had = "previous" in entry;
            const masked = had && containsRedactedMarker(entry.previous);
            let previous = entry.previous;
            // The apply stored `env` in this form. An older row can hold bare strings.
            if (key === "env" && had && !masked && previous !== undefined) {
              previous = await secretService(db).normalizeEnvBindingsForPersistence(companyId, previous);
            }
            // Already back, for example by a board user.
            if (had ? isDeepStrictEqual(baseConfig[key], previous) : !(key in baseConfig)) continue;
            if (adapterValueFingerprint(baseConfig[key]) !== entry.applied) {
              editedKeys.push(key);
              continue;
            }
            // Fail closed rather than write redaction sentinels back into live config.
            if (masked) throw refuse("The value from before the override contains redacted values.");
            if (had) next[key] = previous;
            else delete next[key];
            restoredKeys.push(key);
          }
          if (editedKeys.length > 0) {
            throw refuse(`Edited after the override was applied: ${editedKeys.join(", ")}. Ask a board user.`);
          }
          assertNoPluginHostExecutionChange(
            agent,
            { ...agent, adapterConfig: next },
            "Adapter override not cleared; nothing was changed. ",
          );
          // Recorded even with nothing to put back, so a later board value is not taken for the override's.
          const restored = await agents.update(
            params.agentId,
            restoredKeys.length > 0 ? { adapterConfig: next } : {},
            {
              unchangedSince: agent,
              recordRevision: {
                source: ADAPTER_OVERRIDE_CLEAR_SOURCE,
                rolledBackFromRevisionId: active.revision.id,
                force: true,
              },
            },
          );
          await logPluginActivity({
            companyId,
            action: "agent.adapter_override.clear",
            entityType: "agent",
            entityId: params.agentId,
            details: { rolledBackFromRevisionId: active.revision.id, keys: restoredKeys },
          });
          return (restored ?? agent) as Agent;
        }

        // Apply: allowlist-bound merge onto the live adapterConfig. Reject (not
        // drop) any disallowed key so a plugin can't smuggle arbitrary fields.
        const { allowed, rejected } = partitionAdapterOverrideKeys(params.overrides);
        if (rejected.length > 0) {
          throw new Error(`Adapter override contains disallowed keys: ${rejected.join(", ")}`);
        }
        // An env override merges into stored env, so names it does not send are not counted as changed.
        const [storedEnv, sentEnv] = [baseConfig.env, allowed.env];
        const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
        if (isMap(storedEnv) && isMap(sentEnv)) allowed.env = { ...storedEnv, ...sentEnv };
        assertNoPluginHostExecutionChange(agent, { ...agent, adapterConfig: { ...baseConfig, ...allowed } });
        const prior = active?.record ?? {};
        // Structural masking: a plain binding is credential material whatever its key is called.
        // The redactor takes a dotted model id for a JWT. A model id is no secret, and no API returns this record.
        const before: Record<string, unknown> = {
          ...sanitizeRecord(baseConfig, { agentConfig: true }),
          ...(typeof baseConfig.model === "string" && { model: baseConfig.model }),
        };
        // A masked env or headers map could never be restored on clear, so refuse a changing apply instead of stranding the override.
        // An override still in place keeps its own `previous`, so its `before` is not recorded and may be masked.
        const unrecordable = ["env", "headers"].find((key) => {
          const storedFingerprint = adapterValueFingerprint(baseConfig[key]);
          return key in allowed
            && adapterValueFingerprint(allowed[key]) !== storedFingerprint
            && prior[key]?.applied !== storedFingerprint
            && containsRedactedMarker(before[key]);
        });
        if (unrecordable) {
          throw new Error(
            `Adapter override not applied; nothing was changed. The stored adapterConfig.${unrecordable} holds plain secret values that cannot be restored on clear. Ask a board user to ${unrecordable === "env" ? "convert them to secret bindings" : "change it"}.`,
          );
        }
        // Dropping an edited key must be recorded even when this apply leaves the config as it was.
        const dropsEditedKey = Object.entries(prior).some(
          ([key, entry]) => entry.applied !== adapterValueFingerprint(baseConfig[key]),
        );
        // An override still in place keeps its own `previous`, so one clear undoes every apply.
        const pluginOverride = (stored: Record<string, unknown>): AdapterOverrideRecord =>
          Object.fromEntries(
            [...new Set([...Object.keys(prior), ...Object.keys(allowed)])].flatMap((key) => {
              const kept = prior[key]?.applied === adapterValueFingerprint(baseConfig[key]) ? prior[key] : null;
              if (!(key in allowed)) return kept ? [[key, kept]] : [];
              // Setting a key to what it already holds leaves nothing to undo, also when an older env is stored in a new form.
              if (!kept && [stored[key], allowed[key]].some((value) => adapterValueFingerprint(value) === adapterValueFingerprint(baseConfig[key]))) return [];
              const from = kept ?? (key in before ? { previous: before[key] } : {});
              return [[key, { ...from, applied: adapterValueFingerprint(stored[key]) }]];
            }),
          );
        const updated = await agents.update(
          params.agentId,
          { adapterConfig: { ...baseConfig, ...allowed } },
          {
            unchangedSince: agent,
            // An apply with no record under this one stays unknown, so a clear keeps refusing.
            recordRevision: {
              source: ADAPTER_OVERRIDE_APPLY_SOURCE,
              pluginOverride: active && !active.record ? undefined : pluginOverride,
              force: dropsEditedKey,
            },
          },
        );
        await logPluginActivity({
          companyId,
          action: "agent.adapter_override.apply",
          entityType: "agent",
          entityId: params.agentId,
          details: { keys: Object.keys(allowed) }, // keys only — never the values (redaction)
        });
        return (updated ?? agent) as Agent;
      },
    },

    goals: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const rows = await goals.list(companyId);
        return applyWindow(
          rows.filter((goal) =>
            (!params.level || goal.level === params.level) &&
            (!params.status || goal.status === params.status),
          ) as Goal[],
          params,
        );
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const goal = await goals.getById(params.goalId);
        return (inCompany(goal, companyId) ? goal : null) as Goal | null;
      },
      async create(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        // Refuse what HTTP POST refuses (empty title, unknown level or status).
        return (await goals.create(companyId, createGoalSchema.parse({
          title: params.title,
          description: params.description,
          level: params.level,
          status: params.status,
          parentId: params.parentId,
          ownerAgentId: params.ownerAgentId,
          targetDate: params.targetDate,
        }) as any)) as Goal;
      },
      async update(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        requireInCompany("Goal", await goals.getById(params.goalId), companyId);
        assertPluginPatchKeys(params.patch as Record<string, unknown>, PLUGIN_GOAL_PATCH_KEYS);
        return (await goals.update(params.goalId, updateGoalSchema.parse(params.patch) as any)) as Goal;
      },
    },

    milestones: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const rows = await milestoneSvc.list(companyId, params.projectId as string | undefined);
        return applyWindow(rows, params);
      },
      async create(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return milestoneSvc.create(companyId, {
          name: params.name,
          projectId: params.projectId,
          description: params.description,
          targetDate: params.targetDate,
          sortOrder: params.sortOrder,
        });
      },
    },

    access: {
      async listMembers(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const rows = await access.listMembers(companyId);
        const visibleRows = params.includeArchived ? rows : rows.filter((row) => row.status !== "archived");
        const grants = await db
          .select(principalGrantColumns)
          .from(principalPermissionGrants)
          .where(eq(principalPermissionGrants.companyId, companyId));
        const grantsByPrincipal = new Map<string, typeof grants>();
        for (const grant of grants) {
          const key = `${grant.principalType}:${grant.principalId}`;
          const existing = grantsByPrincipal.get(key) ?? [];
          existing.push(grant);
          grantsByPrincipal.set(key, existing);
        }
        return visibleRows.map((member) => ({
          ...member,
          principalType: member.principalType as PrincipalType,
          status: member.status as "pending" | "active" | "suspended" | "archived",
          grants: (grantsByPrincipal.get(`${member.principalType}:${member.principalId}`) ?? []).map(redactGrant),
        }));
      },
      async getMember(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return loadPluginMember(companyId, params.memberId);
      },
      async updateMember(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        // Same patch bar as the HTTP route: an unknown role string must not reach grant seeding.
        const patch = updateCompanyMemberSchema.parse(params.patch);
        let roleDefaultGrants: string[] | undefined;
        const updated = await access.updateMember(companyId, params.memberId, patch, null, (seed) => {
          // A restore writes grants even when the patch names no role, so the SDK gate cannot see it.
          if (seed.restored && !options.manifest?.capabilities.includes("authorization.grants.write")) {
            throw new CapabilityDeniedError(pluginKey, "access.members.update", "authorization.grants.write");
          }
          roleDefaultGrants = seed.permissionKeys;
        });
        if (!updated) throw new Error("Member not found");
        await logPluginActivity({
          companyId,
          action: "company_member.updated_by_plugin",
          entityType: "company_membership",
          entityId: params.memberId,
          details: {
            patch: sanitizeRecord(params.patch as Record<string, unknown>),
            ...(roleDefaultGrants ? { roleDefaultGrants } : {}),
          },
        });
        return (await loadPluginMember(companyId, params.memberId))!;
      },
      async listInvites(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const limit = Math.min(Math.max(Number(params.limit ?? 20), 1), 100);
        const offset = Math.max(Number(params.offset ?? 0), 0);
        const stateClause = inviteStateWhereClause(params.state);
        const rows = await db
          .select()
          .from(invites)
          .where(stateClause ? and(eq(invites.companyId, companyId), stateClause) : eq(invites.companyId, companyId))
          .orderBy(desc(invites.createdAt))
          .limit(limit + 1)
          .offset(offset);
        const hasMore = rows.length > limit;
        return {
          invites: rows.slice(0, limit).map(redactInvite),
          nextOffset: hasMore ? offset + limit : null,
        };
      },
      async createInvite(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const normalizedAgentMessage = typeof params.agentMessage === "string"
          ? params.agentMessage.trim() || null
          : null;
        const allowedJoinTypes = params.allowedJoinTypes ?? "both";
        const humanRole = allowedJoinTypes === "agent" ? null : params.humanRole ?? "operator";
        const insertValues = {
          companyId,
          inviteType: "company_join" as const,
          allowedJoinTypes,
          defaultsPayload: mergeInviteDefaults(params.defaultsPayload ?? null, normalizedAgentMessage, humanRole),
          expiresAt: new Date(Date.now() + COMPANY_INVITE_TTL_MS),
          invitedByUserId: null,
        };
        let token: string | null = null;
        let created: typeof invites.$inferSelect | null = null;
        for (let attempt = 0; attempt < INVITE_TOKEN_MAX_RETRIES; attempt += 1) {
          const candidateToken = createInviteToken();
          try {
            created = await db
              .insert(invites)
              .values({
                ...insertValues,
                tokenHash: hashToken(candidateToken),
              })
              .returning()
              .then((rows) => rows[0] ?? null);
            token = candidateToken;
            break;
          } catch (error) {
            if (!isInviteTokenHashCollisionError(error)) throw error;
          }
        }
        if (!token || !created) throw new Error("Failed to generate a unique invite token");
        await logPluginActivity({
          companyId,
          action: "invite.created_by_plugin",
          entityType: "invite",
          entityId: created.id,
          details: {
            allowedJoinTypes: created.allowedJoinTypes,
            expiresAt: created.expiresAt.toISOString(),
            hasAgentMessage: Boolean(normalizedAgentMessage),
          },
        });
        return { ...redactInvite(created), token };
      },
      async revokeInvite(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const invite = await db
          .select()
          .from(invites)
          .where(and(eq(invites.id, params.inviteId), eq(invites.companyId, companyId)))
          .then((rows) => rows[0] ?? null);
        if (!invite) throw new Error("Invite not found");
        if (invite.acceptedAt) throw new Error("Invite already consumed");
        if (invite.revokedAt) return redactInvite(invite);
        const revoked = await db
          .update(invites)
          .set({ revokedAt: new Date(), updatedAt: new Date() })
          // An accept or another revoke can land after the checks above.
          .where(and(eq(invites.id, invite.id), isNull(invites.acceptedAt), isNull(invites.revokedAt)))
          .returning()
          .then((rows) => rows[0]);
        if (!revoked) {
          const current = await db
            .select()
            .from(invites)
            .where(eq(invites.id, invite.id))
            .then((rows) => rows[0]);
          if (!current) throw new Error("Invite not found");
          if (!current.revokedAt) throw new Error("Invite already consumed");
          return redactInvite(current);
        }
        await logPluginActivity({
          companyId,
          action: "invite.revoked_by_plugin",
          entityType: "invite",
          entityId: invite.id,
        });
        return redactInvite(revoked);
      },
    },

    authorization: {
      async listGrants(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const conditions = [
          eq(principalPermissionGrants.companyId, companyId),
          params.principalType ? eq(principalPermissionGrants.principalType, params.principalType) : undefined,
          params.principalId ? eq(principalPermissionGrants.principalId, params.principalId) : undefined,
        ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
        const rows = await db
          .select(principalGrantColumns)
          .from(principalPermissionGrants)
          .where(and(...conditions))
          .orderBy(principalPermissionGrants.principalType, principalPermissionGrants.principalId, principalPermissionGrants.permissionKey);
        return rows.map(redactGrant);
      },
      async setGrants(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        if (params.principalType !== "agent" && params.principalType !== "user") {
          throw new Error("principalType must be 'agent' or 'user'");
        }
        if (params.principalType === "agent") {
          requireInCompany("Agent", await agents.getById(params.principalId), companyId);
        } else {
          const membership = await access.getMembership(companyId, params.principalType as PrincipalType, params.principalId);
          if (!membership) throw new Error("Principal is not a member of this company");
          // As in access.updateMember: a restore would bring such grants back.
          if (membership.status === "archived" && params.grants.length > 0) {
            throw new Error("Archived members cannot be granted permissions");
          }
        }
        await access.setPrincipalGrants(
          companyId,
          params.principalType as PrincipalType,
          params.principalId,
          params.grants.map((grant) => ({
            permissionKey: grant.permissionKey as PermissionKey,
            scope: grant.scope ? sanitizeRecord(grant.scope) : null,
          })),
          params.grantedByUserId ?? null,
        );
        await logPluginActivity({
          companyId,
          action: "authorization.grants_updated_by_plugin",
          entityType: "principal_permission_grants",
          entityId: `${params.principalType}:${params.principalId}`,
          details: { grantCount: params.grants.length },
        });
        return access
          .listPrincipalGrants(companyId, params.principalType as PrincipalType, params.principalId)
          .then((rows) => rows.map(redactGrant));
      },
      async policySummary(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const [members, grants] = await Promise.all([
          access.listMembers(companyId),
          db
            .select({ id: principalPermissionGrants.id })
            .from(principalPermissionGrants)
            .where(eq(principalPermissionGrants.companyId, companyId)),
        ]);
        return {
          companyId,
          permissionsMode: "simple" as const,
          memberCount: members.length,
          activeMemberCount: members.filter((member) => member.status === "active").length,
          grantCount: grants.length,
          advancedPolicyAvailable: false as const,
        };
      },
      async getPolicy(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return readAuthorizationPolicy(companyId, params.resourceType, params.resourceId);
      },
      async updatePolicy(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const policy = params.policy ? sanitizeRecord(params.policy) : null;
        if (params.resourceType === "agent") {
          const agent = requireInCompany("Agent", await agents.getById(params.resourceId), companyId);
          const permissions = agent.permissions && typeof agent.permissions === "object"
            ? { ...(agent.permissions as Record<string, unknown>) }
            : {};
          if (policy) permissions.authorizationPolicy = policy;
          else delete permissions.authorizationPolicy;
          await db
            .update(agentsTable)
            .set({ permissions, updatedAt: new Date() })
            .where(eq(agentsTable.id, agent.id));
        } else if (params.resourceType === "project") {
          const project = requireInCompany("Project", await projects.getById(params.resourceId), companyId);
          const executionWorkspacePolicy = project.executionWorkspacePolicy && typeof project.executionWorkspacePolicy === "object"
            ? { ...(project.executionWorkspacePolicy as unknown as Record<string, unknown>) }
            : {};
          if (policy) executionWorkspacePolicy.authorizationPolicy = policy;
          else delete executionWorkspacePolicy.authorizationPolicy;
          await db
            .update(projectsTable)
            .set({ executionWorkspacePolicy, updatedAt: new Date() })
            .where(eq(projectsTable.id, project.id));
        } else if (params.resourceType === "issue") {
          const issue = requireInCompany("Issue", await issues.getById(params.resourceId), companyId);
          const executionPolicy = issue.executionPolicy && typeof issue.executionPolicy === "object"
            ? { ...(issue.executionPolicy as Record<string, unknown>) }
            : {};
          if (policy) executionPolicy.authorizationPolicy = policy;
          else delete executionPolicy.authorizationPolicy;
          await db
            .update(issuesTable)
            .set({ executionPolicy, updatedAt: new Date() })
            .where(eq(issuesTable.id, issue.id));
        } else {
          const company = await companies.getById(params.resourceId);
          if (!company || company.id !== companyId) throw new Error("Company not found");
          throw new Error("Company authorization policy updates are not supported by the current core schema");
        }
        await logPluginActivity({
          companyId,
          action: "authorization.policy_updated_by_plugin",
          entityType: params.resourceType,
          entityId: params.resourceId,
          details: { hasPolicy: Boolean(policy) },
        });
        const updated = await readAuthorizationPolicy(companyId, params.resourceType, params.resourceId);
        if (!updated) throw new Error("Policy resource not found");
        return updated;
      },
      async previewAssignment(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return authorization.decide({
          actor: pluginAssignmentActor(params.actor),
          action: "tasks:assign",
          resource: { type: "issue", companyId, ...params.target },
          scope: {
            issueId: params.target.issueId ?? null,
            projectId: params.target.projectId ?? null,
            parentIssueId: params.target.parentIssueId ?? null,
            assigneeAgentId: params.target.assigneeAgentId ?? null,
            assigneeUserId: params.target.assigneeUserId ?? null,
          },
        });
      },
      async explainAssignment(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        return authorization.decide({
          actor: pluginAssignmentActor(params.actor),
          action: "tasks:assign",
          resource: { type: "issue", companyId, ...params.target },
          scope: {
            issueId: params.target.issueId ?? null,
            projectId: params.target.projectId ?? null,
            parentIssueId: params.target.parentIssueId ?? null,
            assigneeAgentId: params.target.assigneeAgentId ?? null,
            assigneeUserId: params.target.assigneeUserId ?? null,
          },
        });
      },
      async searchAudit(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const limit = Math.min(Math.max(Number(params.limit ?? 50), 1), 100);
        const offset = Math.max(Number(params.offset ?? 0), 0);
        const decisionFilter = typeof params.decision === "string" && params.decision.trim()
          ? params.decision.trim().toLowerCase()
          : null;
        const conditions = [
          eq(activityLog.companyId, companyId),
          params.action ? eq(activityLog.action, params.action) : undefined,
          params.actorType ? eq(activityLog.actorType, params.actorType) : undefined,
          params.actorId ? eq(activityLog.actorId, params.actorId) : undefined,
          params.entityType ? eq(activityLog.entityType, params.entityType) : undefined,
          params.entityId ? eq(activityLog.entityId, params.entityId) : undefined,
          decisionFilter ? authorizationAuditDecisionCondition(decisionFilter) : undefined,
        ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
        const rows = await db
          .select()
          .from(activityLog)
          .where(and(...conditions))
          .orderBy(desc(activityLog.createdAt))
          .limit(limit)
          .offset(offset);
        return rows.map((row) => ({
          ...row,
          details: row.details && typeof row.details === "object"
            ? sanitizeRecord(row.details)
            : row.details ?? null,
        }));
      },
    },

    agentSessions: {
      async create(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const agent = await agents.getById(params.agentId);
        requireInCompany("Agent", agent, companyId);
        const taskKey = params.taskKey ?? `plugin:${pluginKey}:session:${randomUUID()}`;

        const row = await db
          .insert(agentTaskSessionsTable)
          .values({
            companyId,
            agentId: params.agentId,
            adapterType: agent!.adapterType,
            taskKey,
            sessionParamsJson: null,
            sessionDisplayId: null,
            lastRunId: null,
            lastError: null,
          })
          .returning()
          .then((rows) => rows[0]);

        return {
          sessionId: row!.id,
          agentId: params.agentId,
          companyId,
          status: "active" as const,
          createdAt: row!.createdAt.toISOString(),
        };
      },

      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const rows = await db
          .select()
          .from(agentTaskSessionsTable)
          .where(
            and(
              eq(agentTaskSessionsTable.agentId, params.agentId),
              eq(agentTaskSessionsTable.companyId, companyId),
              like(agentTaskSessionsTable.taskKey, `plugin:${pluginKey}:session:%`),
            ),
          )
          .orderBy(desc(agentTaskSessionsTable.createdAt));

        return rows.map((row) => ({
          sessionId: row.id,
          agentId: row.agentId,
          companyId: row.companyId,
          status: "active" as const,
          createdAt: row.createdAt.toISOString(),
        }));
      },

      async sendMessage(params) {
        if (disposed) {
          throw new Error("Host services have been disposed");
        }

        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);

        // Verify session exists and belongs to this plugin
        const session = await db
          .select()
          .from(agentTaskSessionsTable)
          .where(
            and(
              eq(agentTaskSessionsTable.id, params.sessionId),
              eq(agentTaskSessionsTable.companyId, companyId),
              like(agentTaskSessionsTable.taskKey, `plugin:${pluginKey}:session:%`),
            ),
          )
          .then((rows) => rows[0] ?? null);
        if (!session) throw new Error(`Session not found: ${params.sessionId}`);

        const run = await heartbeat.wakeup(session.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: params.reason ?? null,
          payload: { prompt: params.prompt },
          contextSnapshot: {
            taskKey: session.taskKey,
            wakeSource: "automation",
            wakeTriggerDetail: "system",
          },
          requestedByActorType: "system",
          requestedByActorId: pluginId,
        });
        if (!run) throw new Error("Agent wakeup was skipped by heartbeat policy");

        // Subscribe to live events and forward to the plugin worker as notifications.
        // Track the subscription so it can be cleaned up on dispose() if the run
        // never reaches a terminal status (hang, crash, network partition).
        if (notifyWorker) {
          const TERMINAL_STATUSES = new Set(["succeeded", "interrupted", "failed", "cancelled", "timed_out"]);

          const cleanup = () => {
            unsubscribe();
            clearTimeout(timeoutTimer);
            activeSubscriptions.delete(entry);
          };

          const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
            const payload = event.payload as Record<string, unknown> | undefined;
            if (!payload || payload.runId !== run.id) return;

            if (event.type === "heartbeat.run.log" || event.type === "heartbeat.run.event") {
              notifyWorker("agents.sessions.event", {
                sessionId: params.sessionId,
                runId: run.id,
                seq: (payload.seq as number) ?? 0,
                eventType: "chunk",
                stream: (payload.stream as string) ?? null,
                message: (payload.chunk as string) ?? (payload.message as string) ?? null,
                payload: payload,
              });
            } else if (event.type === "heartbeat.run.status") {
              const status = payload.status as string;
              if (TERMINAL_STATUSES.has(status)) {
                notifyWorker("agents.sessions.event", {
                  sessionId: params.sessionId,
                  runId: run.id,
                  seq: 0,
                  eventType: status === "succeeded" ? "done" : "error",
                  stream: "system",
                  message: status === "succeeded" ? "Run completed" : `Run ${status}`,
                  payload: payload,
                });
                cleanup();
              } else {
                notifyWorker("agents.sessions.event", {
                  sessionId: params.sessionId,
                  runId: run.id,
                  seq: 0,
                  eventType: "status",
                  stream: "system",
                  message: `Run status: ${status}`,
                  payload: payload,
                });
              }
            }
          });

          // Safety-net timeout: if the run never reaches a terminal status,
          // force-cleanup the subscription to prevent unbounded leaks.
          const timeoutTimer = setTimeout(() => {
            logger.warn(
              { pluginId, pluginKey, runId: run.id },
              "session event subscription timed out — forcing cleanup",
            );
            cleanup();
          }, SESSION_EVENT_SUBSCRIPTION_TIMEOUT_MS);

          const entry = { unsubscribe, timer: timeoutTimer };
          activeSubscriptions.add(entry);
        }

        return { runId: run.id };
      },

      async close(params) {
        const companyId = ensureCompanyId(params.companyId);
        await ensurePluginAvailableForCompany(companyId);
        const deleted = await db
          .delete(agentTaskSessionsTable)
          .where(
            and(
              eq(agentTaskSessionsTable.id, params.sessionId),
              eq(agentTaskSessionsTable.companyId, companyId),
              like(agentTaskSessionsTable.taskKey, `plugin:${pluginKey}:session:%`),
            ),
          )
          .returning()
          .then((rows) => rows.length);
        if (deleted === 0) throw new Error(`Session not found: ${params.sessionId}`);
      },
    },

    /**
     * Clean up all active session event subscriptions and flush any buffered
     * log entries. Must be called when the plugin worker is stopped, crashed,
     * or unloaded to prevent leaked listeners and lost log entries.
     */
    dispose() {
      disposed = true;

      // Clear event bus subscriptions to prevent accumulation on worker restart.
      // Without this, each crash/restart cycle adds duplicate subscriptions.
      scopedBus.clear();

      // Snapshot to avoid iterator invalidation from concurrent sendMessage() calls
      const snapshot = Array.from(activeSubscriptions);
      activeSubscriptions.clear();

      for (const entry of snapshot) {
        clearTimeout(entry.timer);
        entry.unsubscribe();
      }

      // Flush any buffered log entries synchronously-as-possible on dispose.
      flushPluginLogBuffer().catch((err) => {
        console.error("[plugin-host-services] dispose() log flush failed:", err);
      });
    },
  };
}
