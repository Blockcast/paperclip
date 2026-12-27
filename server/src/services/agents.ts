import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentConfigRevisions,
  agentApiKeys,
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  activityLog,
  approvalComments,
  approvals,
  assets,
  budgetPolicies,
  costEvents,
  financeEvents,
  goals,
  heartbeatRunEvents,
  heartbeatRuns,
  issueExecutionDecisions,
  issueThreadInteractions,
  issues,
  issueComments,
  joinRequests,
  projects,
  routines,
} from "@paperclipai/db";
import {
  AGENT_DEFAULT_MAX_CONCURRENT_RUNS,
  getAgentWorkEligibility,
  isUuidLike,
  normalizeAgentApiKeyScope,
  normalizeAgentUrlKey,
  type AgentEligibilityAgent,
  type AgentApiKeyScope,
} from "@paperclipai/shared";
import {
  EXTERNAL_LIFECYCLE_ADAPTER_TYPES,
  EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS,
} from "@paperclipai/shared/validators/agent";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { consumptionCentsSum } from "./consumption-metric.js";
import { describeAgentStartLockDispatchHealth } from "./agent-start-lock.js";
import { syncAgentAdapterEnvBindings } from "./agent-secret-bindings.js";
import { normalizeAgentPermissions } from "./agent-permissions.js";
import { containsRedactedMarker, sanitizeRecord } from "../redaction.js";
// Leaf module (imports only `../redaction.js`), so this does not close an
// import cycle the way reaching into `routes/agents.ts` would — that module
// imports this one. See PEN-3757 at `activatePendingApproval`.
import { restoreRedactedAgentMetadata, restoreRedactedAgentRuntimeConfig } from "../agent-redaction.js";
import { buildIssueMonitorEligibilityClear } from "./issue-execution-policy.js";
import { logIssueMonitorClearedUndeliverable, type ActivityPublish } from "./activity-log.js";
import { secretService } from "./secrets.js";
import {
  builtInAgentMarkersEqual,
  readBuiltInAgentMarker,
} from "./built-in-agent-metadata.js";

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function createToken() {
  return `pcp_${randomBytes(24).toString("hex")}`;
}

const CONFIG_REVISION_FIELDS = [
  "name",
  "role",
  "title",
  "icon",
  "reportsTo",
  "capabilities",
  "adapterType",
  "adapterConfig",
  "runtimeConfig",
  "defaultEnvironmentId",
  "budgetMonthlyCents",
  "metadata",
] as const;

type ConfigRevisionField = (typeof CONFIG_REVISION_FIELDS)[number];
type AgentConfigSnapshot = Pick<typeof agents.$inferSelect, ConfigRevisionField>;

interface RevisionMetadata {
  createdByAgentId?: string | null;
  createdByUserId?: string | null;
  source?: string;
  rolledBackFromRevisionId?: string | null;
  /** Stored as `beforeConfig.pluginOverride`, built from the config as written. */
  pluginOverride?: (stored: Record<string, unknown>) => Record<string, unknown>;
  /** Write the revision even when the config did not change. */
  force?: boolean;
}

export const ADAPTER_OVERRIDE_APPLY_SOURCE = "plugin:adapter-override";
/** Ends an override; the next apply starts a new record. */
export const ADAPTER_OVERRIDE_CLEAR_SOURCE = "plugin:adapter-override:clear";

/** What an override set, per key: a fingerprint of the value written, and the value it replaced. */
export type AdapterOverrideRecord = Record<string, { applied: string; previous?: unknown }>;

interface UpdateAgentOptions {
  recordRevision?: RevisionMetadata;
  allowBuiltInAgentMetadata?: boolean;
  allowPendingApprovalConfigUpdate?: boolean;
  /** Refuse, under the row lock, a write that would lift a pause. */
  keepPaused?: boolean;
  /** Refuse, under the row lock, if the config is no longer the one the caller built its write from. */
  unchangedSince?: { adapterType: string; adapterConfig: unknown };
}

// Any pause field counts: `pauseReason: "budget"` alone lets the next wake clear the pause.
export function liftsAgentPause(data: object): boolean {
  return (
    "pauseReason" in data ||
    "pausedAt" in data ||
    ("status" in data && data.status !== "paused")
  );
}

interface CreateAgentOptions {
  allowBuiltInAgentMetadata?: boolean;
}

interface AgentShortnameRow {
  id: string;
  name: string;
  status: string;
}

interface AgentShortnameCollisionOptions {
  excludeAgentId?: string | null;
}

const EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET = new Set<string>(EXTERNAL_LIFECYCLE_ADAPTER_TYPES);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// A masked string the row already holds at the same path is the author's own text, not a redaction.
function wouldWriteMask(next: unknown, current: unknown): boolean {
  if (typeof next === "string") return next !== current && containsRedactedMarker(next);
  if (typeof next !== "object" || next === null) return false;
  return Object.entries(next).some(([key, value]) =>
    wouldWriteMask(value, (current as Record<string, unknown> | null | undefined)?.[key]));
}

function buildConfigSnapshot(
  row: Pick<typeof agents.$inferSelect, ConfigRevisionField>,
): AgentConfigSnapshot {
  const adapterConfig =
    typeof row.adapterConfig === "object" && row.adapterConfig !== null && !Array.isArray(row.adapterConfig)
      ? sanitizeRecord(row.adapterConfig as Record<string, unknown>)
      : {};
  const runtimeConfig =
    typeof row.runtimeConfig === "object" && row.runtimeConfig !== null && !Array.isArray(row.runtimeConfig)
      ? sanitizeRecord(row.runtimeConfig as Record<string, unknown>)
      : {};
  const metadata =
    typeof row.metadata === "object" && row.metadata !== null && !Array.isArray(row.metadata)
      ? sanitizeRecord(row.metadata as Record<string, unknown>)
      : row.metadata ?? null;
  return {
    name: row.name,
    role: row.role,
    title: row.title,
    icon: row.icon,
    reportsTo: row.reportsTo,
    capabilities: row.capabilities,
    adapterType: row.adapterType,
    adapterConfig,
    runtimeConfig,
    defaultEnvironmentId: row.defaultEnvironmentId,
    budgetMonthlyCents: row.budgetMonthlyCents,
    metadata,
  };
}

function hasConfigPatchFields(data: Partial<typeof agents.$inferInsert>) {
  return CONFIG_REVISION_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(data, field));
}

function changedPendingApprovalConfigFields(
  existing: typeof agents.$inferSelect,
  data: Partial<typeof agents.$inferInsert>,
) {
  return CONFIG_REVISION_FIELDS.filter((field) =>
    Object.prototype.hasOwnProperty.call(data, field) && !jsonEqual(data[field], existing[field]),
  );
}

function configPatchFromApprovalPayload(payload: Record<string, unknown>) {
  const patch: Partial<typeof agents.$inferInsert> = {};
  if (typeof payload.name === "string") patch.name = payload.name;
  if (typeof payload.role === "string") patch.role = payload.role;
  if (Object.prototype.hasOwnProperty.call(payload, "title")) {
    patch.title = typeof payload.title === "string" ? payload.title : null;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "icon")) {
    patch.icon = typeof payload.icon === "string" ? payload.icon : null;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "reportsTo")) {
    patch.reportsTo = typeof payload.reportsTo === "string" ? payload.reportsTo : null;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "capabilities")) {
    patch.capabilities = typeof payload.capabilities === "string" ? payload.capabilities : null;
  }
  if (typeof payload.adapterType === "string") patch.adapterType = payload.adapterType;
  if (isPlainRecord(payload.adapterConfig)) patch.adapterConfig = payload.adapterConfig;
  if (isPlainRecord(payload.runtimeConfig)) patch.runtimeConfig = payload.runtimeConfig;
  if (Object.prototype.hasOwnProperty.call(payload, "defaultEnvironmentId")) {
    patch.defaultEnvironmentId =
      typeof payload.defaultEnvironmentId === "string" ? payload.defaultEnvironmentId : null;
  }
  if (typeof payload.budgetMonthlyCents === "number") {
    patch.budgetMonthlyCents = payload.budgetMonthlyCents;
  }
  if (Object.prototype.hasOwnProperty.call(payload, "metadata")) {
    patch.metadata = isPlainRecord(payload.metadata) ? payload.metadata : null;
  }
  if (isPlainRecord(payload.permissions)) {
    patch.permissions = payload.permissions;
  }
  return patch;
}

function parseFiniteNumberLike(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function heartbeatMaxConcurrentRuns(runtimeConfig: unknown): number | null {
  if (!isPlainRecord(runtimeConfig) || !isPlainRecord(runtimeConfig.heartbeat)) return null;
  return parseFiniteNumberLike(runtimeConfig.heartbeat.maxConcurrentRuns);
}

function requestsHeartbeatMaxConcurrentRuns(runtimeConfig: unknown): boolean {
  return isPlainRecord(runtimeConfig)
    && isPlainRecord(runtimeConfig.heartbeat)
    && Object.prototype.hasOwnProperty.call(runtimeConfig.heartbeat, "maxConcurrentRuns");
}

function assertExternalLifecycleConcurrencyPolicy(adapterType: string, runtimeConfig: unknown) {
  if (!EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(adapterType)) return;
  const heartbeat = isPlainRecord(runtimeConfig) && isPlainRecord(runtimeConfig.heartbeat)
    ? runtimeConfig.heartbeat
    : {};
  const maxConcurrentRuns = parseFiniteNumberLike(heartbeat.maxConcurrentRuns);
  if (maxConcurrentRuns !== null && maxConcurrentRuns > EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS) {
    throw unprocessable(
      `heartbeat.maxConcurrentRuns must not exceed ${EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS} for external-lifecycle adapters`,
    );
  }
}

function normalizeExternalLifecycleRuntimeConfig(
  adapterType: string,
  runtimeConfig: unknown,
  options?: { clampInheritedLegacyConcurrency?: boolean },
): Record<string, unknown> {
  const normalizedRuntimeConfig = isPlainRecord(runtimeConfig) ? { ...runtimeConfig } : {};
  if (!EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(adapterType)) {
    return normalizedRuntimeConfig;
  }

  const heartbeat = isPlainRecord(normalizedRuntimeConfig.heartbeat)
    ? { ...normalizedRuntimeConfig.heartbeat }
    : {};
  const maxConcurrentRuns = parseFiniteNumberLike(heartbeat.maxConcurrentRuns);
  if (maxConcurrentRuns == null) {
    heartbeat.maxConcurrentRuns = EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS;
  } else if (
    maxConcurrentRuns > EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS
    && options?.clampInheritedLegacyConcurrency
  ) {
    heartbeat.maxConcurrentRuns = EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS;
  }
  normalizedRuntimeConfig.heartbeat = heartbeat;
  assertExternalLifecycleConcurrencyPolicy(adapterType, normalizedRuntimeConfig);
  return normalizedRuntimeConfig;
}

function normalizeRuntimeConfigForNewAgent(
  runtimeConfig: unknown,
  adapterType: string,
): Record<string, unknown> {
  const normalizedRuntimeConfig = isPlainRecord(runtimeConfig) ? { ...runtimeConfig } : {};
  const heartbeat = isPlainRecord(normalizedRuntimeConfig.heartbeat)
    ? { ...normalizedRuntimeConfig.heartbeat }
    : {};
  if (parseFiniteNumberLike(heartbeat.maxConcurrentRuns) == null) {
    heartbeat.maxConcurrentRuns = EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(adapterType)
      ? EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS
      : AGENT_DEFAULT_MAX_CONCURRENT_RUNS;
  }
  normalizedRuntimeConfig.heartbeat = heartbeat;
  return normalizeExternalLifecycleRuntimeConfig(adapterType, normalizedRuntimeConfig);
}

function mergeRuntimeConfigPatch(
  existingRuntimeConfig: unknown,
  requestedRuntimeConfig: unknown,
): Record<string, unknown> {
  const requested = isPlainRecord(requestedRuntimeConfig) ? requestedRuntimeConfig : {};
  const merged = { ...requested };
  if (isPlainRecord(requested.heartbeat)) {
    const existingHeartbeat = isPlainRecord(existingRuntimeConfig)
      && isPlainRecord(existingRuntimeConfig.heartbeat)
      ? existingRuntimeConfig.heartbeat
      : {};
    merged.heartbeat = { ...existingHeartbeat, ...requested.heartbeat };
  }
  return merged;
}

function mergeApprovedRuntimeConfig(
  currentRuntimeConfig: unknown,
  requestedRuntimeConfig: Record<string, unknown>,
  approvedRuntimeConfig: Record<string, unknown>,
): Record<string, unknown> {
  const current = isPlainRecord(currentRuntimeConfig) ? currentRuntimeConfig : {};
  const merged = { ...current };
  const keys = new Set([
    ...Object.keys(requestedRuntimeConfig),
    ...Object.keys(approvedRuntimeConfig),
  ]);

  for (const key of keys) {
    const requestedHasKey = Object.prototype.hasOwnProperty.call(requestedRuntimeConfig, key);
    const approvedHasKey = Object.prototype.hasOwnProperty.call(approvedRuntimeConfig, key);
    if (requestedHasKey && approvedHasKey && jsonEqual(requestedRuntimeConfig[key], approvedRuntimeConfig[key])) {
      continue;
    }
    if (!approvedHasKey) {
      delete merged[key];
      continue;
    }
    if (
      requestedHasKey
      && isPlainRecord(requestedRuntimeConfig[key])
      && isPlainRecord(approvedRuntimeConfig[key])
    ) {
      merged[key] = mergeApprovedRuntimeConfig(
        current[key],
        requestedRuntimeConfig[key],
        approvedRuntimeConfig[key],
      );
      continue;
    }
    merged[key] = approvedRuntimeConfig[key];
  }

  return merged;
}

function diffConfigSnapshot(
  before: AgentConfigSnapshot,
  after: AgentConfigSnapshot,
): string[] {
  return CONFIG_REVISION_FIELDS.filter((field) => !jsonEqual(before[field], after[field]));
}

/**
 * The ONE normalizer for a config revision's `budgetMonthlyCents`.
 *
 * Exported because `routes/agents.ts` must compare a revision's restored cap
 * against the stored mirror POST-normalization, and it used to do that with a
 * second copy of this expression. Two copies could drift, the guard would then
 * answer about a value the rollback would never have written, and no test could
 * see it (PEN-6277). Call this; do not re-derive it.
 *
 * The clamp is load-bearing, not defensive dressing: `budget_monthly_cents` is
 * a non-negative display mirror, so a revision carrying a negative cap must
 * restore 0 rather than write the negative through.
 */
export function normalizeSnapshotBudgetCents(value: number): number {
  return Math.max(0, Math.floor(value));
}

function configPatchFromSnapshot(snapshot: unknown): Partial<typeof agents.$inferInsert> {
  if (!isPlainRecord(snapshot)) throw unprocessable("Invalid revision snapshot");

  if (typeof snapshot.name !== "string" || snapshot.name.length === 0) {
    throw unprocessable("Invalid revision snapshot: name");
  }
  if (typeof snapshot.role !== "string" || snapshot.role.length === 0) {
    throw unprocessable("Invalid revision snapshot: role");
  }
  if (typeof snapshot.adapterType !== "string" || snapshot.adapterType.length === 0) {
    throw unprocessable("Invalid revision snapshot: adapterType");
  }
  if (typeof snapshot.budgetMonthlyCents !== "number" || !Number.isFinite(snapshot.budgetMonthlyCents)) {
    throw unprocessable("Invalid revision snapshot: budgetMonthlyCents");
  }

  return {
    name: snapshot.name,
    role: snapshot.role,
    title: typeof snapshot.title === "string" || snapshot.title === null ? snapshot.title : null,
    reportsTo:
      typeof snapshot.reportsTo === "string" || snapshot.reportsTo === null ? snapshot.reportsTo : null,
    capabilities:
      typeof snapshot.capabilities === "string" || snapshot.capabilities === null
        ? snapshot.capabilities
        : null,
    adapterType: snapshot.adapterType,
    adapterConfig: isPlainRecord(snapshot.adapterConfig) ? snapshot.adapterConfig : {},
    runtimeConfig: isPlainRecord(snapshot.runtimeConfig) ? snapshot.runtimeConfig : {},
    defaultEnvironmentId:
      typeof snapshot.defaultEnvironmentId === "string" || snapshot.defaultEnvironmentId === null
        ? snapshot.defaultEnvironmentId
        : null,
    budgetMonthlyCents: normalizeSnapshotBudgetCents(snapshot.budgetMonthlyCents),
    metadata: isPlainRecord(snapshot.metadata) || snapshot.metadata === null ? snapshot.metadata : null,
  };
}

export function hasAgentShortnameCollision(
  candidateName: string,
  existingAgents: AgentShortnameRow[],
  options?: AgentShortnameCollisionOptions,
): boolean {
  const candidateShortname = normalizeAgentUrlKey(candidateName);
  if (!candidateShortname) return false;

  return existingAgents.some((agent) => {
    if (agent.status === "terminated") return false;
    if (options?.excludeAgentId && agent.id === options.excludeAgentId) return false;
    return normalizeAgentUrlKey(agent.name) === candidateShortname;
  });
}

export function deduplicateAgentName(
  candidateName: string,
  existingAgents: AgentShortnameRow[],
): string {
  if (!hasAgentShortnameCollision(candidateName, existingAgents)) {
    return candidateName;
  }
  for (let i = 2; i <= 100; i++) {
    const suffixed = `${candidateName} ${i}`;
    if (!hasAgentShortnameCollision(suffixed, existingAgents)) {
      return suffixed;
    }
  }
  return `${candidateName} ${Date.now()}`;
}

export function agentService(db: Db) {
  const secretsSvc = secretService(db);

  function currentUtcMonthWindow(now = new Date()) {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    return {
      start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
      end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
    };
  }

  function withUrlKey<T extends { id: string; name: string }>(row: T) {
    return {
      ...row,
      urlKey: normalizeAgentUrlKey(row.name) ?? row.id,
    };
  }

  function normalizeAgentBaseRow(row: typeof agents.$inferSelect) {
    return withUrlKey({
      ...row,
      permissions: normalizeAgentPermissions(row.permissions, row.role),
    });
  }

  function toEligibilityAgent(row: Pick<typeof agents.$inferSelect, "id" | "companyId" | "name" | "status" | "reportsTo">): AgentEligibilityAgent {
    return {
      id: row.id,
      companyId: row.companyId,
      name: row.name,
      status: row.status,
      reportsTo: row.reportsTo,
    };
  }

  function normalizeAgentRows(rows: (typeof agents.$inferSelect)[], allCompanyRows = rows) {
    const eligibilityAgents = allCompanyRows.map(toEligibilityAgent);
    return rows.map((row) => {
      const base = normalizeAgentBaseRow(row);
      return {
        ...base,
        orgChainHealth: getAgentWorkEligibility({
          agent: toEligibilityAgent(row),
          agents: eligibilityAgents,
        }).orgChainHealth,
        // PEN-3328. A dispatch section that overran its budget and was cancelled
        // must say so here. Without it the agent reads `status: idle` /
        // `errorReason: null` / `orgChainHealth: healthy` while its queued runs
        // pile up untouched — the exact reading five agents presented for 6-19 h
        // each in PEN-3305, which is why nobody could name the fault. `null`
        // whenever the start lock has nothing to report, which is almost always.
        //
        // Synchronous in-process read, like `orgChainHealth` beside it: this is
        // on the request path of every agent read, and the condition it reports
        // is a section stuck on the database, so it must not need the database.
        //
        // ⚠️ Worker-tier-only, and therefore diagnostic rather than
        // authoritative. The lock is per-process and dispatch is fenced off on
        // the api tier, so a pod that never dispatches can never report here —
        // and in the deployed topology `/api/agents*` is served by exactly that
        // tier, so through the API this field is always `null`. `null` is
        // consequently ambiguous between "healthy", "nothing to report" and
        // "you asked the wrong pod", and must NOT be read as evidence that an
        // agent is dispatching. The cross-pod surface is the worker's
        // `/metrics` (`paperclip_agent_start_lock_held_seconds`,
        // `paperclip_agent_start_lock_aborted_total`) and the alerts on them;
        // this field explains a wedge to someone already looking at the right
        // pod, it does not detect one. See `AgentStartLockDispatchHealth`.
        dispatchHealth: describeAgentStartLockDispatchHealth(row.id),
      };
    });
  }

  function normalizeAgentRow(row: typeof agents.$inferSelect, allCompanyRows?: (typeof agents.$inferSelect)[]) {
    return normalizeAgentRows([row], allCompanyRows)[0]!;
  }

  async function listCompanyAgentRows(companyId: string) {
    return db.select().from(agents).where(eq(agents.companyId, companyId));
  }

  // PEN-4466: this OVERWRITES the stored `agents.spent_monthly_cents` on every read, so it
  // -- not `getMonthlySpendTotal` -- is what the API actually serves. It must read
  // CONSUMPTION, or the served burn series flatlines forward the day adapter billingType
  // classification is corrected. See `services/consumption-metric.ts`.
  async function getMonthlySpendByAgentIds(companyId: string, agentIds: string[]) {
    if (agentIds.length === 0) return new Map<string, number>();
    const { start, end } = currentUtcMonthWindow();
    const rows = await db
      .select({
        agentId: costEvents.agentId,
        spentMonthlyCents: consumptionCentsSum,
      })
      .from(costEvents)
      .where(
        and(
          eq(costEvents.companyId, companyId),
          inArray(costEvents.agentId, agentIds),
          gte(costEvents.occurredAt, start),
          lt(costEvents.occurredAt, end),
        ),
      )
      .groupBy(costEvents.agentId);
    return new Map(rows.map((row) => [row.agentId, Number(row.spentMonthlyCents ?? 0)]));
  }

  async function hydrateAgentSpend<T extends { id: string; companyId: string; spentMonthlyCents: number }>(rows: T[]) {
    const agentIds = rows.map((row) => row.id);
    const companyId = rows[0]?.companyId;
    if (!companyId || agentIds.length === 0) return rows;
    const spendByAgentId = await getMonthlySpendByAgentIds(companyId, agentIds);
    return rows.map((row) => ({
      ...row,
      spentMonthlyCents: spendByAgentId.get(row.id) ?? 0,
    }));
  }

  // The enforcing monthly cap lives in `budget_policies`, not in the
  // `agents.budget_monthly_cents` column. The column is a display mirror: every
  // writer that goes through `budgets.upsertPolicy` keeps it equal to the
  // policy, but the paths that write the column alone (config-revision restore,
  // company import, plugin-managed and built-in agent provisioning) can leave
  // it stale, and a stale mirror reads as authoritative because it is the value
  // every agent-facing agent read returns.
  //
  // Serving the policy amount alongside it means a consumer never has to know
  // which of the two it is holding. `null` means there is no active enforcing
  // policy — deliberately distinct from `0`, so "uncapped" cannot be confused
  // with "capped at zero". BLO-27626.
  async function getEnforcedBudgetByAgentIds(companyId: string, agentIds: string[]) {
    if (agentIds.length === 0) return new Map<string, number>();
    const rows = await db
      .select({ scopeId: budgetPolicies.scopeId, amount: budgetPolicies.amount })
      .from(budgetPolicies)
      .where(
        and(
          eq(budgetPolicies.companyId, companyId),
          eq(budgetPolicies.scopeType, "agent"),
          inArray(budgetPolicies.scopeId, agentIds),
          eq(budgetPolicies.metric, "billed_cents"),
          eq(budgetPolicies.windowKind, "calendar_month_utc"),
          eq(budgetPolicies.isActive, true),
        ),
      );
    return new Map(rows.map((row) => [row.scopeId, Number(row.amount ?? 0)]));
  }

  function attachEnforcedBudget<T extends { id: string }>(rows: T[], enforced: Map<string, number>) {
    return rows.map((row) => ({
      ...row,
      enforcedBudgetMonthlyCents: enforced.get(row.id) ?? (null as number | null),
    }));
  }

  async function getById(id: string) {
    const row = await db
      .select()
      .from(agents)
      .where(eq(agents.id, id))
      .then((rows) => rows[0] ?? null);
    if (!row) return null;
    const [companyRows, hydrated, enforcedByAgentId] = await Promise.all([
      listCompanyAgentRows(row.companyId),
      hydrateAgentSpend([row]).then((rows) => rows[0]!),
      // Concurrent with the reads already here, so the enforcing amount costs a
      // query but no extra round-trip on this hot path.
      getEnforcedBudgetByAgentIds(row.companyId, [row.id]),
    ]);
    const normalized = normalizeAgentRow(hydrated, companyRows);
    return attachEnforcedBudget([normalized], enforcedByAgentId)[0]!;
  }

  async function requireGetById(id: string) {
    const agent = await getById(id);
    if (!agent) throw notFound("Agent not found");
    return agent;
  }

  async function ensureManager(companyId: string, managerId: string) {
    const manager = await getById(managerId);
    if (!manager) throw notFound("Manager not found");
    if (manager.companyId !== companyId) {
      throw unprocessable("Manager must belong to same company");
    }
    return manager;
  }

  async function assertNoCycle(agentId: string, reportsTo: string | null | undefined) {
    if (!reportsTo) return;
    if (reportsTo === agentId) throw unprocessable("Agent cannot report to itself");

    let cursor: string | null = reportsTo;
    while (cursor) {
      if (cursor === agentId) throw unprocessable("Reporting relationship would create cycle");
      const next = await getById(cursor);
      cursor = next?.reportsTo ?? null;
    }
  }

  async function assertCompanyShortnameAvailable(
    companyId: string,
    candidateName: string,
    options?: AgentShortnameCollisionOptions,
  ) {
    const candidateShortname = normalizeAgentUrlKey(candidateName);
    if (!candidateShortname) return;

    const existingAgents = await db
      .select({
        id: agents.id,
        name: agents.name,
        status: agents.status,
      })
      .from(agents)
      .where(eq(agents.companyId, companyId));

    const hasCollision = hasAgentShortnameCollision(candidateName, existingAgents, options);
    if (hasCollision) {
      throw conflict(
        `Agent shortname '${candidateShortname}' is already in use in this company`,
      );
    }
  }

  async function syncAgentSecretBindings(
    agent: { id: string; companyId: string; adapterConfig: unknown },
    dbClient: Db = db,
  ) {
    const scopedSecretsSvc = dbClient === db ? secretsSvc : secretService(dbClient);
    await syncAgentAdapterEnvBindings({
      secretsSvc: scopedSecretsSvc,
      companyId: agent.companyId,
      agentId: agent.id,
      adapterConfig: agent.adapterConfig,
    });
  }

  function assertBuiltInAgentMetadataMutationAllowed(
    beforeMetadata: unknown,
    afterMetadata: unknown,
    options?: { allowBuiltInAgentMetadata?: boolean },
  ) {
    if (options?.allowBuiltInAgentMetadata) return;
    const beforeMarker = readBuiltInAgentMarker(beforeMetadata);
    const afterMarker = readBuiltInAgentMarker(afterMetadata);
    if (builtInAgentMarkersEqual(beforeMarker, afterMarker)) return;
    throw conflict("Built-in agent marker is managed by Paperclip and cannot be edited directly", {
      code: "built_in_agent_marker_readonly",
      key: beforeMarker?.key ?? afterMarker?.key ?? null,
    });
  }

  async function updateAgent(
    id: string,
    data: Partial<typeof agents.$inferInsert>,
    options?: UpdateAgentOptions,
  ) {
    const existing = await getById(id);
    if (!existing) return null;

    if (existing.status === "terminated" && data.status && data.status !== "terminated") {
      throw conflict("Terminated agents cannot be resumed");
    }
    if (
      existing.status === "pending_approval" &&
      data.status &&
      data.status !== "pending_approval" &&
      data.status !== "terminated"
    ) {
      throw conflict("Pending approval agents cannot be activated directly");
    }
    if (existing.status === "pending_approval" && !options?.allowPendingApprovalConfigUpdate) {
      const changedFields = changedPendingApprovalConfigFields(existing as typeof agents.$inferSelect, data);
      if (changedFields.length > 0) {
        throw conflict("Pending approval agent configuration cannot be changed before board approval", {
          code: "pending_approval_agent_config_frozen",
          agentId: id,
          fields: changedFields,
        });
      }
    }

    if (data.reportsTo !== undefined) {
      if (data.reportsTo) {
        await ensureManager(existing.companyId, data.reportsTo);
      }
      await assertNoCycle(id, data.reportsTo);
    }

    if (data.name !== undefined) {
      const previousShortname = normalizeAgentUrlKey(existing.name);
      const nextShortname = normalizeAgentUrlKey(data.name);
      if (previousShortname !== nextShortname) {
        await assertCompanyShortnameAvailable(existing.companyId, data.name, { excludeAgentId: id });
      }
    }

    if (Object.prototype.hasOwnProperty.call(data, "metadata")) {
      assertBuiltInAgentMetadataMutationAllowed(existing.metadata, data.metadata, options);
    }

    const normalizedPatch = { ...data } as Partial<typeof agents.$inferInsert>;
    if (data.permissions !== undefined) {
      const role = (data.role ?? existing.role) as string;
      normalizedPatch.permissions = normalizeAgentPermissions(data.permissions, role);
    }
    if (
      Object.prototype.hasOwnProperty.call(normalizedPatch, "adapterConfig") &&
      isPlainRecord(normalizedPatch.adapterConfig)
    ) {
      normalizedPatch.adapterConfig = await secretsSvc.normalizeAdapterConfigForPersistence(
        existing.companyId,
        normalizedPatch.adapterConfig,
        { adapterType: (normalizedPatch.adapterType ?? existing.adapterType) as string },
      );
    }
    return db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await tx.execute(sql`select ${agents.id} from ${agents} where ${agents.id} = ${id} for update`);
      const locked = await tx
        .select()
        .from(agents)
        .where(eq(agents.id, id))
        .then((rows) => rows[0] ?? null);
      if (!locked) return null;

      const since = options?.unchangedSince;
      if (
        since
        && !(since.adapterType === locked.adapterType && jsonEqual(since.adapterConfig, locked.adapterConfig))
      ) {
        throw conflict("The agent's configuration changed while this write was prepared. Try again.");
      }

      // The caller's own check read the row unlocked; a board pause may have landed since.
      if (options?.keepPaused && locked.status === "paused" && liftsAgentPause(data)) {
        throw forbidden("Only a board actor can resume a paused agent.");
      }

      if (locked.status === "terminated" && data.status && data.status !== "terminated") {
        throw conflict("Terminated agents cannot be resumed");
      }
      if (
        locked.status === "pending_approval" &&
        data.status &&
        data.status !== "pending_approval" &&
        data.status !== "terminated"
      ) {
        throw conflict("Pending approval agents cannot be activated directly");
      }
      if (locked.status === "pending_approval" && !options?.allowPendingApprovalConfigUpdate) {
        const changedFields = changedPendingApprovalConfigFields(locked as typeof agents.$inferSelect, data);
        if (changedFields.length > 0) {
          throw conflict("Pending approval agent configuration cannot be changed before board approval", {
            code: "pending_approval_agent_config_frozen",
            agentId: id,
            fields: changedFields,
          });
        }
      }

      const txPatch = { ...normalizedPatch };
      if (
        Object.prototype.hasOwnProperty.call(txPatch, "adapterType")
        || Object.prototype.hasOwnProperty.call(txPatch, "runtimeConfig")
      ) {
        const nextAdapterType = (txPatch.adapterType ?? locked.adapterType) as string;
        const requestedRuntimeConfig = Object.prototype.hasOwnProperty.call(txPatch, "runtimeConfig")
          ? txPatch.runtimeConfig
          : undefined;
        txPatch.runtimeConfig = normalizeExternalLifecycleRuntimeConfig(
          nextAdapterType,
          requestedRuntimeConfig !== undefined
            ? mergeRuntimeConfigPatch(locked.runtimeConfig, requestedRuntimeConfig)
            : locked.runtimeConfig,
          {
            clampInheritedLegacyConcurrency:
              EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(locked.adapterType)
              && EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(nextAdapterType)
              && !requestsHeartbeatMaxConcurrentRuns(requestedRuntimeConfig),
          },
        );
      }

      // ⚠️ REVISION RECORDING IS OPT-IN PER CALL SITE, so `agent_config_revisions`
      // is NOT a complete audit of config writes and must not be cited as one
      // (PEN-5321). A caller that omits `recordRevision` updates the row and
      // leaves no audit trace, and several live callers do exactly that —
      // `company-portability` import, `activatePendingApproval` below, the
      // instructions-bundle materializer and the join-request replay in
      // `routes/`, plus the raw writers that never come through this function
      // at all: the two `budget_monthly_cents` mirrors in `services/budgets.ts`
      // and the `reportsTo` null-out in `remove` below, which clears that
      // column on every direct report of a deleted agent.
      //
      // The consequence is a log whose rows are individually true and
      // collectively incomplete: a reader chaining `before`/`after` across
      // revisions sees a column jump with no row explaining it. Two such gaps
      // are recorded with their brackets in
      // `docs/security/agent-config-read-model.md`
      // § "`config-revisions` is not a complete audit", which also names where
      // the actor for an unrecorded budget write IS still recoverable.
      //
      // If you are adding a config write path: pass `recordRevision`. If you
      // are reading this log to answer "who changed X and when", read that
      // section first — the answer may not be in this table.
      const forceRevision = options?.recordRevision?.force === true;
      const shouldRecordRevision =
        Boolean(options?.recordRevision) && (forceRevision || hasConfigPatchFields(txPatch));
      const beforeConfig = shouldRecordRevision ? buildConfigSnapshot(locked) : null;
      const updated = await tx
        .update(agents)
        .set({ ...txPatch, updatedAt: new Date() })
        .where(eq(agents.id, id))
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!updated) return null;

      if (Object.prototype.hasOwnProperty.call(txPatch, "adapterConfig")) {
        await syncAgentSecretBindings(updated, txDb);
      }

      const normalizedUpdated = await agentService(txDb).getById(updated.id);
      if (!normalizedUpdated) {
        throw notFound("Agent not found");
      }

      if (shouldRecordRevision && beforeConfig) {
        const afterConfig = buildConfigSnapshot(normalizedUpdated);
        const changedKeys: string[] = diffConfigSnapshot(beforeConfig, afterConfig);
        const pluginOverride = options?.recordRevision?.pluginOverride?.(
          normalizedUpdated.adapterConfig as Record<string, unknown>,
        );
        // Two secrets can redact alike, and the override record must still be written then.
        if (
          pluginOverride
          && !changedKeys.includes("adapterConfig")
          && !jsonEqual(locked.adapterConfig, normalizedUpdated.adapterConfig)
        ) {
          changedKeys.push("adapterConfig");
        }
        if (changedKeys.length > 0 || forceRevision) {
          await tx.insert(agentConfigRevisions).values({
            companyId: normalizedUpdated.companyId,
            agentId: normalizedUpdated.id,
            createdByAgentId: options?.recordRevision?.createdByAgentId ?? null,
            createdByUserId: options?.recordRevision?.createdByUserId ?? null,
            source: options?.recordRevision?.source ?? "patch",
            rolledBackFromRevisionId: options?.recordRevision?.rolledBackFromRevisionId ?? null,
            changedKeys,
            beforeConfig: { ...beforeConfig, ...(pluginOverride ? { pluginOverride } : {}) },
            afterConfig: afterConfig as unknown as Record<string, unknown>,
          });
        }
      }

      return normalizedUpdated;
    });
  }

  return {
    list: async (companyId: string, options?: { includeTerminated?: boolean }) => {
      const conditions = [eq(agents.companyId, companyId)];
      if (!options?.includeTerminated) {
        conditions.push(ne(agents.status, "terminated"));
      }
      const [rows, allCompanyRows] = await Promise.all([
        db.select().from(agents).where(and(...conditions)),
        listCompanyAgentRows(companyId),
      ]);
      const [hydrated, enforcedByAgentId] = await Promise.all([
        hydrateAgentSpend(rows),
        getEnforcedBudgetByAgentIds(companyId, rows.map((row) => row.id)),
      ]);
      return attachEnforcedBudget(normalizeAgentRows(hydrated, allCompanyRows), enforcedByAgentId);
    },

    getById,

    create: async (companyId: string, data: Omit<typeof agents.$inferInsert, "companyId">, options?: CreateAgentOptions) => {
      assertBuiltInAgentMetadataMutationAllowed(null, data.metadata, options);
      if (data.reportsTo) {
        await ensureManager(companyId, data.reportsTo);
      }

      const existingAgents = await db
        .select({ id: agents.id, name: agents.name, status: agents.status })
        .from(agents)
        .where(eq(agents.companyId, companyId));
      const uniqueName = deduplicateAgentName(data.name, existingAgents);

      const role = data.role ?? "general";
      const normalizedPermissions = normalizeAgentPermissions(data.permissions, role);
      const adapterType = data.adapterType ?? "process";
      const runtimeConfig = normalizeRuntimeConfigForNewAgent(data.runtimeConfig, adapterType);
      const adapterConfig = isPlainRecord(data.adapterConfig)
        ? await secretsSvc.normalizeAdapterConfigForPersistence(companyId, data.adapterConfig, { adapterType })
        : {};
      const created = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const agent = await tx
          .insert(agents)
          .values({
            ...data,
            name: uniqueName,
            companyId,
            role,
            adapterType,
            adapterConfig,
            permissions: normalizedPermissions,
            runtimeConfig,
          })
          .returning()
          .then((rows) => rows[0]);
        await syncAgentSecretBindings(agent, txDb);
        return agent;
      });

      return requireGetById(created.id);
    },

    update: updateAgent,

    pause: async (id: string, reason: "manual" | "budget" | "system" = "manual") => {
      const existing = await getById(id);
      if (!existing) return null;
      if (existing.status === "terminated") throw conflict("Cannot pause terminated agent");

      const updated = await db
        .update(agents)
        .set({
          status: "paused",
          pauseReason: reason,
          pausedAt: new Date(),
          errorReason: null,
          updatedAt: new Date(),
        })
        .where(eq(agents.id, id))
        .returning()
        .then((rows) => rows[0] ?? null);
      return updated ? getById(updated.id) : null;
    },

    resume: async (id: string) => {
      const existing = await getById(id);
      if (!existing) return null;
      if (existing.status === "terminated") throw conflict("Cannot resume terminated agent");
      if (existing.status === "pending_approval") {
        throw conflict("Pending approval agents cannot be resumed");
      }

      const updated = await db
        .update(agents)
        .set({
          status: "idle",
          pauseReason: null,
          pausedAt: null,
          errorReason: null,
          updatedAt: new Date(),
        })
        .where(eq(agents.id, id))
        .returning()
        .then((rows) => rows[0] ?? null);
      return updated ? getById(updated.id) : null;
    },

    clearError: async (id: string) => {
      const existing = await getById(id);
      if (!existing) return null;
      if (existing.status === "terminated") throw conflict("Cannot clear error on terminated agent");
      if (existing.status === "pending_approval") {
        throw conflict("Pending approval agents cannot have errors cleared");
      }
      if (existing.status !== "error") {
        throw conflict("Only agents in error status can have their error cleared");
      }

      const updated = await db
        .update(agents)
        .set({
          status: "idle",
          pauseReason: null,
          pausedAt: null,
          errorReason: null,
          updatedAt: new Date(),
        })
        .where(and(eq(agents.id, id), eq(agents.status, "error")))
        .returning()
        .then((rows) => rows[0] ?? null);

      if (!updated) {
        throw conflict("Only agents in error status can have their error cleared");
      }
      return getById(updated.id);
    },

    terminate: async (id: string) => {
      const existing = await getById(id);
      if (!existing) return null;

      await db
        .update(agents)
        .set({
          status: "terminated",
          pauseReason: null,
          pausedAt: null,
          errorReason: null,
          updatedAt: new Date(),
        })
        .where(eq(agents.id, id));

      await db
        .update(agentApiKeys)
        .set({ revokedAt: new Date() })
        .where(eq(agentApiKeys.agentId, id));

      return getById(id);
    },

    remove: async (id: string) => {
      const existing = await getById(id);
      if (!existing) return null;
      const builtInMarker = readBuiltInAgentMarker(existing.metadata);
      if (builtInMarker) {
        throw conflict("Built-in agents cannot be deleted; pause them instead", {
          code: "built_in_agent_undeletable",
          key: builtInMarker.key,
          featureKeys: builtInMarker.featureKeys,
        });
      }

      // PEN-6577: the monitor-clear activity rows below are logged on `tx`, so
      // their live events are withheld until this transaction commits. A throw
      // skips the drain, which is the point — a rolled-back clear must not have
      // announced itself.
      const publishes: ActivityPublish[] = [];
      const removed = await db.transaction(async (tx) => {
        await tx.update(agents).set({ reportsTo: null }).where(eq(agents.reportsTo, id));
        const reassignedIssues = await tx
          .update(issues)
          .set({ assigneeAgentId: null, createdByAgentId: null })
          .where(or(eq(issues.assigneeAgentId, id), eq(issues.createdByAgentId, id)))
          .returning();
        for (const issue of reassignedIssues) {
          const clear = buildIssueMonitorEligibilityClear(issue);
          if (!clear) continue;
          const cleared = await tx
            .update(issues)
            .set({ ...clear.patch, updatedAt: new Date() })
            .where(and(
              eq(issues.id, issue.id),
              isNull(issues.assigneeAgentId),
              issue.monitorNextCheckAt
                ? eq(issues.monitorNextCheckAt, issue.monitorNextCheckAt)
                : isNull(issues.monitorNextCheckAt),
            ))
            .returning({ id: issues.id });
          // PEN-6571: deleting an agent unassigns every issue it held and
          // clears their monitors, nulling the notes. Logged with a null
          // `agentId`/`runId` deliberately — the `activityLog` delete a few
          // statements below is keyed on the deleted agent's id and on its
          // runs, so a row attributed to that agent would be erased in the same
          // transaction that wrote it.
          if (cleared.length === 0) continue;
          publishes.push(await logIssueMonitorClearedUndeliverable(tx as unknown as Db, {
            companyId: issue.companyId,
            issueId: issue.id,
            identifier: issue.identifier,
            status: issue.status,
            audit: clear.audit,
            source: "agents.remove",
          }, { deferPublish: true }));
        }
        await tx.delete(heartbeatRunEvents).where(
          or(
            eq(heartbeatRunEvents.agentId, id),
            sql`${heartbeatRunEvents.runId} in (select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.agentId} = ${id})`,
          ),
        );
        await tx.delete(agentTaskSessions).where(eq(agentTaskSessions.agentId, id));
        await tx.delete(activityLog).where(
          or(
            eq(activityLog.agentId, id),
            sql`${activityLog.runId} in (select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.agentId} = ${id})`,
          ),
        );
        await tx.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.actorAgentId, id));
        await tx.delete(issueComments).where(eq(issueComments.authorAgentId, id));
        await tx.delete(approvalComments).where(eq(approvalComments.authorAgentId, id));
        await tx.update(approvals).set({ requestedByAgentId: null }).where(eq(approvals.requestedByAgentId, id));
        // A hire approval that is still open when its pending agent is deleted has
        // to stay withdrawable. Nulling `linked_agent_id` alone (next statement,
        // and via the FK's ON DELETE SET NULL) strands a caller-supplied
        // `payload.agentId` pointing at an agent that no longer exists, and the
        // strict binding check in the approvals service then refuses the
        // withdrawal with a 409 no retry can ever satisfy. Drop the stale
        // reference so withdrawal takes the clean no-cleanup path instead.
        // Undecided rows only -- decided rows keep the reference as history.
        //
        // Scoped to the removed agent's own company. `payload.agentId` is
        // caller-controlled free-form JSON, so without this predicate any
        // company could plant another company's agent id in a payload and have
        // its approval rewritten when that foreign agent is deleted -- both a
        // tenant-isolation break and an existence oracle for agents the caller
        // cannot otherwise observe. The `linked_agent_id` arm is a trusted FK
        // and same-company at every write site, so the predicate is a no-op
        // there; it is the untrusted arm it constrains.
        await tx
          .update(approvals)
          .set({ payload: sql`${approvals.payload} - 'agentId'` })
          .where(
            and(
              eq(approvals.companyId, existing.companyId),
              eq(approvals.type, "hire_agent"),
              inArray(approvals.status, ["pending", "revision_requested"]),
              or(
                eq(approvals.linkedAgentId, id),
                sql`${approvals.payload} ->> 'agentId' = ${id}`,
              ),
            ),
          );
        await tx.update(approvals).set({ linkedAgentId: null }).where(eq(approvals.linkedAgentId, id));
        await tx.update(assets).set({ createdByAgentId: null }).where(eq(assets.createdByAgentId, id));
        await tx.update(financeEvents).set({ agentId: null }).where(eq(financeEvents.agentId, id));
        await tx.update(goals).set({ ownerAgentId: null }).where(eq(goals.ownerAgentId, id));
        await tx.update(issueThreadInteractions).set({ createdByAgentId: null }).where(eq(issueThreadInteractions.createdByAgentId, id));
        await tx.update(issueThreadInteractions).set({ resolvedByAgentId: null }).where(eq(issueThreadInteractions.resolvedByAgentId, id));
        await tx.update(joinRequests).set({ createdAgentId: null }).where(eq(joinRequests.createdAgentId, id));
        await tx.update(projects).set({ leadAgentId: null }).where(eq(projects.leadAgentId, id));
        await tx.update(routines).set({ assigneeAgentId: null }).where(eq(routines.assigneeAgentId, id));
        await tx.delete(costEvents).where(
          sql`${costEvents.heartbeatRunId} in (select ${heartbeatRuns.id} from ${heartbeatRuns} where ${heartbeatRuns.agentId} = ${id})`,
        );
        await tx.delete(heartbeatRuns).where(eq(heartbeatRuns.agentId, id));
        await tx.delete(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, id));
        await tx.delete(agentApiKeys).where(eq(agentApiKeys.agentId, id));
        await tx.delete(agentRuntimeState).where(eq(agentRuntimeState.agentId, id));
        const deleted = await tx
          .delete(agents)
          .where(eq(agents.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
        return deleted ? normalizeAgentRow(deleted) : null;
      });
      for (const publish of publishes) await publish();
      return removed;
    },

    activatePendingApproval: async (id: string, approvedPayload?: Record<string, unknown> | null) => {
      const activatedAgent = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await tx.execute(sql`select ${agents.id} from ${agents} where ${agents.id} = ${id} for update`);
        const existing = await agentService(txDb).getById(id);
        if (!existing || existing.status !== "pending_approval") return null;
        const approvedPatch = approvedPayload ? configPatchFromApprovalPayload(approvedPayload) : {};
        let patch = { ...approvedPatch } as Partial<typeof agents.$inferInsert>;
        if (
          Object.prototype.hasOwnProperty.call(patch, "adapterConfig") &&
          isPlainRecord(patch.adapterConfig)
        ) {
          patch.adapterConfig = await secretService(txDb).normalizeAdapterConfigForPersistence(
            existing.companyId,
            patch.adapterConfig,
            { adapterType: (patch.adapterType ?? existing.adapterType) as string },
          );
        }
        // PEN-3757: the hire-approval snapshot is built with `redactEventPayload`
        // (`routes/agents.ts`, see the BLO-18969 rationale there), which masks on
        // KEY NAME — so a hire whose `metadata` carried a value under a Tier-1 key
        // (`token`, `apiKey`, `password`, …) has the sentinel in its snapshot while
        // the `pending_approval` row holds the real value. Replaying the snapshot
        // verbatim therefore destroys that value and persists `***REDACTED***` in
        // its place: the BLO-5xxx corruption mode (a sentinel written back into
        // live config killed every run), not a disclosure.
        //
        // The sibling column two blocks up is safe for a reason that does NOT
        // transfer. `adapterConfig` is normalized to `secret_ref` POINTERS before
        // storage and the redactor is pointer-preserving, so masking it is
        // lossless. `metadata` takes no normalization pass at all (PEN-3726) — a
        // credential there is raw plaintext under a caller-chosen key, so the mask
        // is irreversible and the snapshot holds nothing to restore from.
        //
        // `runtimeConfig`, the third column replayed here, is restored on the same
        // rule a few lines down — see PEN-3847 there for why its own guard
        // (`mergeApprovedRuntimeConfig`) is not sufficient on its own, and why the
        // restore runs ahead of BOTH of that guard's branches rather than patching
        // the verbatim one alone.
        //
        // Running it there is what makes the two snapshot-less producers safe, and
        // they were never equally safe. At creation the verbatim branch is reachable
        // but benign: `routes/agents.ts` always sets the snapshot and
        // `POST /companies/:companyId/approvals` refuses a `hire_agent` carrying
        // `agentId`, yet `built-in-agents.ts` and `plugin-managed-agents.ts` file
        // bound hires with no snapshot — their `runtimeConfig` is the unredacted row
        // value, and `update` refuses to change it while pending, so the write puts
        // back what the row already holds. `PUT /approvals/:id/resubmit` is the
        // second producer and was the live gap PEN-3847 closes: it replaces the
        // stored payload wholesale (`services/approvals.ts`) and re-binds `agentId`
        // from `linkedAgentId` (`routes/approvals.ts`), restoring the binding the
        // creation route refuses, so an ordinary read-modify-write through the
        // redacted read projection supplied both a masked leaf and a missing
        // snapshot in one step.
        //
        // Restore from the stored row instead, which keeps the tamper control the
        // replay exists for: `restoreRedactedAgentMetadata` rewrites ONLY the
        // sentinel-bearing leaves, so every field the board could actually read in
        // the card still replays verbatim over the row. The leaves it does take
        // from `existing` are ones a pending agent cannot have moved: `metadata` is
        // in `CONFIG_REVISION_FIELDS`, so `update` above refuses any change with
        // `pending_approval_agent_config_frozen`, and the only two call sites that
        // pass `allowPendingApprovalConfigUpdate` patch `adapterConfig` alone.
        if (Object.prototype.hasOwnProperty.call(patch, "metadata")) {
          const restored = restoreRedactedAgentMetadata(patch.metadata, existing.metadata);
          patch.metadata = isPlainRecord(restored) ? restored : null;
        }
        if (patch.permissions !== undefined) {
          patch.permissions = normalizeAgentPermissions(
            patch.permissions,
            (patch.role ?? existing.role) as string,
          );
        }
        const nextAdapterType = (patch.adapterType ?? existing.adapterType) as string;
        const requestedSnapshot = approvedPayload && isPlainRecord(approvedPayload.requestedConfigurationSnapshot)
          ? approvedPayload.requestedConfigurationSnapshot
          : null;
        const requestedRuntimeConfig = requestedSnapshot && isPlainRecord(requestedSnapshot.runtimeConfig)
          ? requestedSnapshot.runtimeConfig
          : null;
        // PEN-3847. `mergeApprovedRuntimeConfig` below starts from the stored row
        // and `continue`s on keys whose requested and approved values are
        // `jsonEqual`, so an unchanged value keeps its stored form and a mask that
        // round-tripped through BOTH copies never lands. That guard is real but it
        // is not the whole column, in two ways:
        //
        //  - It only runs when `requestedConfigurationSnapshot.runtimeConfig` is
        //    present. Otherwise `approvedRuntimeConfig` was taken VERBATIM. That
        //    branch was documented as unreachable because the only producer of the
        //    stored payload (`POST .../agent-hires`) sets the snapshot
        //    unconditionally — but `PUT /approvals/:id/resubmit` is a second
        //    producer. It REPLACES the stored payload rather than merging into it
        //    (`services/approvals.ts`) and re-binds `agentId` from the card
        //    (`routes/approvals.ts`), restoring the binding the creation route
        //    refuses. A requester that GETs its own `revision_requested` card
        //    through the redacted read path, edits a field and PUTs it back —
        //    ordinary read-modify-write — supplies both a masked leaf and a missing
        //    snapshot in one step.
        //  - Even inside the merge, a key whose requested copy is REAL while its
        //    approved copy is MASKED is not `jsonEqual`, so it falls through to
        //    `merged[key] = approvedRuntimeConfig[key]` — the sentinel.
        //
        // So restore ONCE here, before either branch, rather than patching the
        // verbatim arm alone. Restoring first does not blunt the merge: a key the
        // board left alone now reads approved=restored-real vs requested=masked, is
        // not equal, and takes `merged[key]` = that same stored value — the outcome
        // the `continue` arm produced. A key the board genuinely changed carries no
        // sentinel, so the restore is a no-op on it and the change still applies.
        // That is the whole reason this is a leaf-wise restore and not a fallback
        // to `existing.runtimeConfig`, which would silently discard it.
        //
        // `requestedRuntimeConfig` is deliberately NOT restored: it is a diff
        // source, never persisted, and restoring it would blunt the comparison.
        const rawApprovedRuntimeConfig = isPlainRecord(patch.runtimeConfig) ? patch.runtimeConfig : null;
        const restoredApprovedRuntimeConfig = rawApprovedRuntimeConfig
          ? restoreRedactedAgentRuntimeConfig(rawApprovedRuntimeConfig, existing.runtimeConfig)
          : null;
        const approvedRuntimeConfig = isPlainRecord(restoredApprovedRuntimeConfig)
          ? restoredApprovedRuntimeConfig
          : null;
        const candidateRuntimeConfig = approvedRuntimeConfig
          ? requestedRuntimeConfig
            ? mergeApprovedRuntimeConfig(existing.runtimeConfig, requestedRuntimeConfig, approvedRuntimeConfig)
            : approvedRuntimeConfig
          : existing.runtimeConfig;
        const existingMaxConcurrentRuns = heartbeatMaxConcurrentRuns(existing.runtimeConfig);
        const normalizedRuntimeConfig = normalizeExternalLifecycleRuntimeConfig(
          nextAdapterType,
          candidateRuntimeConfig,
          {
            clampInheritedLegacyConcurrency:
              EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(existing.adapterType)
              && EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(nextAdapterType)
              && existingMaxConcurrentRuns !== null
              && existingMaxConcurrentRuns > EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS
              && existingMaxConcurrentRuns === heartbeatMaxConcurrentRuns(candidateRuntimeConfig),
          },
        );
        if (
          Object.prototype.hasOwnProperty.call(patch, "runtimeConfig")
          || EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(nextAdapterType)
        ) {
          patch.runtimeConfig = normalizedRuntimeConfig;
        }
        const updated = await tx
          .update(agents)
          .set({ ...patch, status: "idle", updatedAt: new Date() })
          .where(and(eq(agents.id, id), eq(agents.status, "pending_approval")))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!updated) return null;
        await syncAgentSecretBindings(updated, txDb);
        const agent = await agentService(txDb).getById(updated.id);
        if (!agent) {
          throw notFound("Agent not found");
        }
        return agent;
      });

      if (activatedAgent) {
        return { agent: activatedAgent, activated: true };
      }

      const existing = await getById(id);
      return existing ? { agent: existing, activated: false } : null;
    },

    updatePermissions: async (id: string, permissions: Record<string, unknown> & { canCreateAgents: boolean }) => {
      const existing = await getById(id);
      if (!existing) return null;
      if (existing.status === "pending_approval") {
        throw conflict("Pending approval agent permissions cannot be changed before board approval", {
          code: "pending_approval_agent_config_frozen",
          agentId: id,
          fields: ["permissions"],
        });
      }

      const updated = await db
        .update(agents)
        .set({
          permissions: normalizeAgentPermissions({ ...existing.permissions, ...permissions }, existing.role),
          updatedAt: new Date(),
        })
        .where(eq(agents.id, id))
        .returning()
        .then((rows) => rows[0] ?? null);

      return updated ? getById(updated.id) : null;
    },

    listConfigRevisions: async (id: string) =>
      db
        .select()
        .from(agentConfigRevisions)
        .where(eq(agentConfigRevisions.agentId, id))
        .orderBy(desc(agentConfigRevisions.createdAt)),

    /** The newest override apply, unless a clear came after it. */
    activeAdapterOverride: async (id: string) => {
      const [latest] = await db
        .select()
        .from(agentConfigRevisions)
        .where(and(
          eq(agentConfigRevisions.agentId, id),
          inArray(agentConfigRevisions.source, [ADAPTER_OVERRIDE_APPLY_SOURCE, ADAPTER_OVERRIDE_CLEAR_SOURCE]),
        ))
        .orderBy(desc(agentConfigRevisions.createdAt))
        .limit(1);
      if (latest?.source !== ADAPTER_OVERRIDE_APPLY_SOURCE) return null;
      const record = (latest.beforeConfig as { pluginOverride?: AdapterOverrideRecord } | null)?.pluginOverride;
      return { revision: latest, record: record ?? null };
    },

    getConfigRevision: async (id: string, revisionId: string) =>
      db
        .select()
        .from(agentConfigRevisions)
        .where(and(eq(agentConfigRevisions.agentId, id), eq(agentConfigRevisions.id, revisionId)))
        .then((rows) => rows[0] ?? null),

    rollbackConfigRevision: async (
      id: string,
      revisionId: string,
      actor: { agentId?: string | null; userId?: string | null },
    ) => {
      const revision = await db
        .select()
        .from(agentConfigRevisions)
        .where(and(eq(agentConfigRevisions.agentId, id), eq(agentConfigRevisions.id, revisionId)))
        .then((rows) => rows[0] ?? null);
      if (!revision) return null;
      const current = await getById(id);
      if (!current) return null;
      // Only these three are redacted in a snapshot.
      if ((["adapterConfig", "runtimeConfig", "metadata"] as const).some(
        (field) => wouldWriteMask(revision.afterConfig[field], current[field]),
      )) {
        throw unprocessable("Cannot roll back a revision that contains redacted secret values");
      }

      const patch = configPatchFromSnapshot(revision.afterConfig);
      return updateAgent(id, patch, {
        recordRevision: {
          createdByAgentId: actor.agentId ?? null,
          createdByUserId: actor.userId ?? null,
          source: "rollback",
          rolledBackFromRevisionId: revision.id,
        },
      });
    },

    createApiKey: async (
      id: string,
      name: string,
      scope: AgentApiKeyScope = { kind: "standard" },
      options?: { responsibleUserId?: string | null },
    ) => {
      const existing = await getById(id);
      if (!existing) throw notFound("Agent not found");
      if (existing.status === "pending_approval") {
        throw conflict("Cannot create keys for pending approval agents");
      }
      if (existing.status === "terminated") {
        throw conflict("Cannot create keys for terminated agents");
      }

      const token = createToken();
      const keyHash = hashToken(token);
      const created = await db
        .insert(agentApiKeys)
        .values({
          agentId: id,
          companyId: existing.companyId,
          name,
          keyHash,
          responsibleUserId: options?.responsibleUserId?.trim() || null,
          scopeConfig: scope.kind === "standard" ? null : scope,
        })
        .returning()
        .then((rows) => rows[0]);

      return {
        id: created.id,
        name: created.name,
        scope: normalizeAgentApiKeyScope(created.scopeConfig),
        responsibleUserId: created.responsibleUserId,
        token,
        createdAt: created.createdAt,
      };
    },

    listKeys: (id: string) =>
      db
        .select({
          id: agentApiKeys.id,
          name: agentApiKeys.name,
          responsibleUserId: agentApiKeys.responsibleUserId,
          scopeConfig: agentApiKeys.scopeConfig,
          createdAt: agentApiKeys.createdAt,
          revokedAt: agentApiKeys.revokedAt,
        })
        .from(agentApiKeys)
        .where(eq(agentApiKeys.agentId, id))
        .then((rows) => rows.map((row) => ({
          id: row.id,
          name: row.name,
          scope: normalizeAgentApiKeyScope(row.scopeConfig),
          responsibleUserId: row.responsibleUserId,
          createdAt: row.createdAt,
          revokedAt: row.revokedAt,
        }))),

    getKeyById: async (keyId: string) =>
      db
        .select({
          id: agentApiKeys.id,
          agentId: agentApiKeys.agentId,
          companyId: agentApiKeys.companyId,
          name: agentApiKeys.name,
          responsibleUserId: agentApiKeys.responsibleUserId,
          scopeConfig: agentApiKeys.scopeConfig,
          createdAt: agentApiKeys.createdAt,
          revokedAt: agentApiKeys.revokedAt,
        })
        .from(agentApiKeys)
        .where(eq(agentApiKeys.id, keyId))
        .then((rows) => {
          const row = rows[0] ?? null;
          return row
            ? {
              ...row,
              scope: normalizeAgentApiKeyScope(row.scopeConfig),
            }
            : null;
        }),

    revokeKey: async (agentId: string, keyId: string) => {
      const rows = await db
        .update(agentApiKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(agentApiKeys.id, keyId), eq(agentApiKeys.agentId, agentId)))
        .returning();
      return rows[0] ?? null;
    },

    orgForCompany: async (companyId: string) => {
      const allCompanyRows = await listCompanyAgentRows(companyId);
      const rows = allCompanyRows.filter((row) => row.status !== "terminated");
      const normalizedRows = normalizeAgentRows(rows, allCompanyRows);
      const byManager = new Map<string | null, typeof normalizedRows>();
      for (const row of normalizedRows) {
        const key = row.reportsTo && rows.some((candidate) => candidate.id === row.reportsTo) ? row.reportsTo : null;
        const group = byManager.get(key) ?? [];
        group.push(row);
        byManager.set(key, group);
      }

      const build = (managerId: string | null): Array<Record<string, unknown>> => {
        const members = byManager.get(managerId) ?? [];
        return members.map((member) => ({
          ...member,
          reports: build(member.id),
        }));
      };

      return build(null);
    },

    getChainOfCommand: async (agentId: string) => {
      const chain: { id: string; name: string; role: string; title: string | null }[] = [];
      const visited = new Set<string>([agentId]);
      const start = await getById(agentId);
      let currentId = start?.reportsTo ?? null;
      while (currentId && !visited.has(currentId) && chain.length < 50) {
        visited.add(currentId);
        const mgr = await getById(currentId);
        if (!mgr) break;
        chain.push({ id: mgr.id, name: mgr.name, role: mgr.role, title: mgr.title ?? null });
        currentId = mgr.reportsTo ?? null;
      }
      return chain;
    },

    runningForAgent: (agentId: string) =>
      db
        .select()
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.agentId, agentId), inArray(heartbeatRuns.status, ["queued", "running"]))),

    resolveByReference: async (companyId: string, reference: string) => {
      const raw = reference.trim();
      if (raw.length === 0) {
        return { agent: null, ambiguous: false } as const;
      }

      if (isUuidLike(raw)) {
        const byId = await getById(raw);
        if (!byId || byId.companyId !== companyId) {
          return { agent: null, ambiguous: false } as const;
        }
        return { agent: byId, ambiguous: false } as const;
      }

      const urlKey = normalizeAgentUrlKey(raw);
      if (!urlKey) {
        return { agent: null, ambiguous: false } as const;
      }

      const rows = await db.select().from(agents).where(eq(agents.companyId, companyId));
      const matches = normalizeAgentRows(rows, rows)
        .filter((agent) => agent.urlKey === urlKey && agent.status !== "terminated");
      if (matches.length === 1) {
        return { agent: matches[0] ?? null, ambiguous: false } as const;
      }
      if (matches.length > 1) {
        return { agent: null, ambiguous: true } as const;
      }
      return { agent: null, ambiguous: false } as const;
    },
  };
}
