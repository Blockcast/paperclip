import { Router, type Request, type Response } from "express";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { isPlainObject, maskWorkspaceRuntimeTextForRead, redactEventPayload, withholdRunEventTranscriptContent, withholdRunTranscriptStateContent } from "../redaction.js";
import {
  containAgentConfig,
  containAgentMetadata,
  keepSanitizedAgentMetadata,
  redactAgentSecrets,
  restoreRedactedAgentMetadata,
  restoreRedactedAgentRuntimeConfig,
  stripRedactedEnvBindingsFromAdapterConfig,
} from "../agent-redaction.js";
import { diffAgentAdapterSecretBindings } from "../services/agent-secret-bindings.js";
import { agentRuntimeState, agents as agentsTable, companies, heartbeatRuns, issues as issuesTable, projects as projectsTable } from "@paperclipai/db";
import { and, asc, desc, eq, gte, inArray, isNotNull, lte, not, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  agentSkillSyncSchema,
  agentMineInboxQuerySchema,
  agentMeRecoveryActionsQuerySchema,
  ADAPTER_AGNOSTIC_KEYS,
  AGENT_DEFAULT_MAX_CONCURRENT_RUNS,
  createAgentKeySchema,
  createAgentHireSchema,
  createAgentSchema,
  deriveAgentUrlKey,
  isUuidLike,
  normalizeIssueIdentifier,
  resetAgentSessionSchema,
  testAdapterEnvironmentSchema,
  type AgentDesiredSkillEntry,
  type AgentSkillSnapshot,
  type InstanceSchedulerHeartbeatAgent,
  upsertAgentInstructionsFileSchema,
  updateAgentInstructionsBundleSchema,
  updateAgentPermissionsSchema,
  updateAgentInstructionsPathSchema,
  wakeAgentSchema,
  updateAgentSchema,
  supportedEnvironmentDriversForAdapter,
  LOW_TRUST_REVIEW_PRESET,
  agentSubjectEvaluationForGrant,
} from "@paperclipai/shared";
import {
  EXTERNAL_LIFECYCLE_ADAPTER_TYPES,
  EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS,
} from "@paperclipai/shared/validators/agent";
import {
  resolvePaperclipInstanceRootForAdapter,
  readPaperclipSkillSyncPreference,
  writePaperclipSkillSyncPreference,
} from "@paperclipai/adapter-utils/server-utils";
import { trackAgentCreated } from "@paperclipai/shared/telemetry";
import { validate } from "../middleware/validate.js";
import {
  agentService,
  agentInstructionsService,
  accessService,
  approvalService,
  builtInAgentService,
  companySkillService,
  budgetService,
  heartbeatService,
  ISSUE_LIST_DEFAULT_LIMIT,
  issueApprovalService,
  issueRecoveryActionService,
  issueService,
  logActivity,
  syncInstructionsBundleConfigFromFilePath,
  workspaceOperationService,
} from "../services/index.js";
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized, unprocessable } from "../errors.js";
import { assertBoard, assertCompanyAccess, assertInstanceAdmin, boardActorIsTranscriptOperator, decideRunTranscriptRead, getAccessibleResource, getActorInfo, hasCompanyAccess, runTranscriptReadGate } from "./authz.js";
import type { RunTranscriptReadOutcome } from "./authz.js";
import {
  assertNoAgentHostExecutionChange,
  assertNoAgentHostWorkspaceCommandMutation,
  collectAgentAdapterWorkspaceCommandPaths,
  collectRemovedCommandPaths,
} from "./workspace-command-authz.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import {
  ADAPTER_OVERRIDE_CLEAR_SOURCE,
  liftsAgentPause,
  normalizeSnapshotBudgetCents,
} from "../services/agents.js";
import { environmentService } from "../services/environments.js";
import { resolveEnvironmentExecutionTarget } from "../services/environment-execution-target.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
// PEN-6335. The pinned-key symbols come from a LEAF module, deliberately NOT
// from `heartbeat.js`: a test file that total-mocks that 2.2 MB service would
// otherwise replace them with `undefined` here and leave this route unable to
// compute its refusal set. See `services/agent-config-key-pins.ts`.
import {
  AGENT_INSTRUCTIONS_CONFIG_KEYS,
  agentActorUnwritableConfigKeys,
  agentScopeOnlyConfigKeysFor,
} from "../services/agent-config-key-pins.js";
// ⚠ This edge stays, deliberately: the run-transcript path below reads a
// projection that belongs with the service. It is NOT what makes the move
// save no import cost — `services/index.js` above imports `heartbeat.js` too,
// so this module's closure is unchanged by any single edge cut. See the note
// in `services/agent-config-key-pins.ts` for the measurement.
import { derivePaperclipPrReview } from "../services/heartbeat.js";
import { CCROTATE_CAPACITY_ADVERTISED_RESUME_AT_KEY } from "../services/ccrotate-capacity-retry.js";
import {
  evaluateStrandedRunRecovery,
  STRANDED_RUN_RECOVERY_MIN_AGE_MS,
} from "../services/stranded-run-recovery.js";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import { skillVersionSelectionMap } from "../services/runtime-skill-selections.js";
import { secretService } from "../services/secrets.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import {
  detectAdapterModel,
  findActiveServerAdapter,
  findServerAdapter,
  listAdapterModels,
  listAdapterModelProfiles,
  refreshAdapterModels,
  requireServerAdapter,
} from "../adapters/index.js";
import { redactCurrentUserValue } from "../log-redaction.js";
import { renderOrgChartSvg, renderOrgChartPng, type OrgNode, type OrgChartStyle, ORG_CHART_STYLES } from "./org-chart-svg.js";
import {
  instanceSettingsService,
  isTruthyRuntimeEnvValue,
  resolveWorktreeRunExecutionActivationState,
} from "../services/instance-settings.js";
import { loadAgentInboxLite } from "../services/agent-inbox-lite.js";
import {
  ISSUE_LIST_APPLIED_LIMIT_HEADER,
  ISSUE_LIST_TRUNCATED_HEADER,
  parseOffsetParam,
  parseUnsupportedPaginationParams,
  parseUnsupportedTimeFilterParams,
} from "../lib/issue-list-query.js";
import { recoveryObservabilityService } from "../services/recovery-observability.js";
import { logger } from "../middleware/logger.js";
import { runClaudeLogin } from "@paperclipai/adapter-claude-local/server";
import { DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX } from "@paperclipai/adapter-codex-local";
import { DEFAULT_CURSOR_LOCAL_MODEL } from "@paperclipai/adapter-cursor-local";
import { DEFAULT_GEMINI_LOCAL_MODEL } from "@paperclipai/adapter-gemini-local";
import { DEFAULT_OPENCODE_LOCAL_MODEL } from "@paperclipai/adapter-opencode-local";
import { requireOpenCodeModelId } from "@paperclipai/adapter-opencode-local/server";
import {
  describeUnregisteredModel,
  findUnregisteredAdapterModel,
} from "../adapters/model-validation.js";
import {
  describeInadmissibleClaudeCodeVersion,
  findInadmissibleClaudeCodeVersion,
} from "../adapters/claude-code-version.js";
import {
  loadDefaultAgentInstructionsBundle,
  resolveDefaultAgentInstructionsBundleRole,
} from "../services/default-agent-instructions.js";
import { getTelemetryClient } from "../telemetry.js";
import { assertEnvironmentSelectionForCompany } from "./environment-selection.js";
import {
  evaluateAgentIssueApprovalLinkAuthorization,
  type IssueApprovalLinkSubject,
} from "./issue-approval-link-authorization.js";
import { recoveryService } from "../services/recovery/service.js";
import { resolveCoreTrustPreset } from "../services/trust-preset-resolver.js";
import { readObject } from "../lib/objects.js";
import { publicWorkspaceOperations, resolveWorkspaceRuntimeViewer, withholdUnentitledWorkspaceOperationOutput } from "./workspace-response.js";
import type { AgentWorkspaceCommandViewer } from "../agent-redaction.js";
import { listInvalidOrgChainDescendantIds } from "../services/agent-invokability.js";
import {
  AGENT_PROFILE_CHANGE_CONSENT_FIELDS,
  agentInstructionsChangeTargetKey,
  agentProfileChangeTargetKey,
  changeConsentGateService,
  touchesAgentProfileChangeConsentFields,
} from "../services/change-consent-gate.js";

const RUN_LOG_DEFAULT_LIMIT_BYTES = 256_000;
const RUN_LOG_MAX_LIMIT_BYTES = 1024 * 1024;
const EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET = new Set<string>(EXTERNAL_LIFECYCLE_ADAPTER_TYPES);

/**
 * The withheld-is-not-absent markers on the restricted PEER projection
 * (PEN-5230, implementing the PEN-5228 ruling).
 *
 * `redactForRestrictedAgentView` answers a peer read with `adapterConfig: {}`
 * / `runtimeConfig: {}`, and `{}` is a LEGAL STORED VALUE for both columns. So
 * the response could not distinguish "this agent has no runtime config" from
 * "you are not entitled to see this agent's runtime config", and nothing on it
 * said a projection had run at all. That ambiguity was misread at least twice
 * in the issue record, once by the `Ceo`, and PEN-5228 had to carry a warning
 * telling the next reader to run an own-id read as a positive control. A
 * withhold that costs every reader a control experiment has a recurring bill.
 *
 * This is the invariant `redaction.ts` already states for itself — "key NAMES
 * survive so a reader can tell 'withheld' from 'never set', values elide"
 * (PEN-2370 ask-1) — and which the sibling paths already honour:
 * `withholdAgentConfigKeys` reports these same two columns in `withheldFields`
 * on the approval card, and `publicProjectWorkspace` keeps
 * `hasWorkspaceRuntimeConfig` beside the withheld blob for the strictly more
 * sensitive `workspace_runtime:read` (PEN-3206 §2). The agents route was the
 * weaker-signalling projection guarding the lesser secret.
 *
 * ## Both markers are CONSTANTS, and that is the security property
 *
 * Neither is computed from the stored value. `WITHHELD_AGENT_CONFIG_FIELDS`
 * lists both columns unconditionally — NOT only the ones that happened to be
 * non-empty — and `WITHHELD_AGENT_CONFIG_ACTION` names the gate the reader
 * lacks, which is a fact about the READER, not about the subject. So the pair
 * discloses exactly ZERO bits about the agent being read, which is what makes
 * this change disclosure-neutral rather than a one-bit widening.
 *
 * Do NOT "improve" this by filtering the list to the columns that are actually
 * populated, and do not add a `hasAdapterConfig` / `hasRuntimeConfig` presence
 * bit beside it. Either turns a constant into a per-subject oracle: the list
 * route returns one row per seat, so a single call would hand back a
 * company-wide map of which seats carry a heartbeat override. That is the same
 * shape as the `access.grants` disclosure tracked on PEN-5232, in the same
 * projection, and shipping it here would widen the peer read that PEN-5228
 * ruled should stay closed.
 */
const WITHHELD_AGENT_CONFIG_FIELDS = ["adapterConfig", "runtimeConfig"] as const;
const WITHHELD_AGENT_CONFIG_ACTION = "agent_config:read";

/**
 * The access-state withholds, named for the same reason as the two above
 * (PEN-5232, implementing the `Ceo`'s NARROW ruling).
 *
 * The restricted detail response drops the subject's `access.grants` and
 * projects `access.membership` to `status` alone. Without these names the
 * SAME response would withhold four things and declare two, and a reader
 * applying the contract stated on `WITHHELD_AGENT_CONFIG_FIELDS` — that the
 * markers' absence is itself the signal nothing was withheld — would conclude
 * the authorization state it is holding is complete. That is the identical
 * false-complete shape PEN-5230 closed for the config columns; it would be
 * worse here, because authorization metadata is the more security-relevant of
 * the two.
 *
 * `access.membership` names a NARROWED field, not a dropped one: `status`
 * survives. The marker says "something here was withheld", which is true of a
 * projection as much as of a drop, and a reader that needs to know what
 * survived can read the key set it was given.
 *
 * ## This list is appended AT THE CALL SITE, and that is deliberate
 *
 * Do NOT "tidy" these into `WITHHELD_AGENT_CONFIG_FIELDS`. That constant is
 * consumed by `redactForRestrictedAgentView`, which is shared by BOTH peer
 * routes — `GET /agents/:id` and the company list. Only `buildAgentDetail`
 * attaches `access` at all; the list route never offers it. Folding these in
 * would make the list route claim to withhold an inventory it never carried,
 * which is a false statement in the opposite direction and a worse one,
 * because it would be false on a route that is behaving correctly.
 *
 * So the withheld set is ROUTE-dependent while the redactor is not, and the
 * append belongs where the route composes its response.
 *
 * ## Constant, unconditional, zero bits — same invariant as the pair above
 *
 * Never condition this on whether the subject holds any grants, how many, or
 * whether `membership` is non-null. Over-claiming is the correct direction and
 * the config markers already set it: they name `adapterConfig` even when that
 * column was genuinely `{}`. A marker that appeared only when there was
 * something to withhold would be a per-subject oracle on every seat's
 * authorization posture — precisely the disclosure this row narrows.
 *
 * `withheldByAction` is NOT extended: `agent_config:read` is the decision that
 * routed the response to the restricted arm, so it is accurate for these
 * withholds too, and it remains a fact about the READER rather than about the
 * subject. Do not invent a second action.
 */
const WITHHELD_AGENT_ACCESS_FIELDS = ["access.grants", "access.membership"] as const;

// Defined in `../agent-redaction.js` alongside the redactors they must stay in
// lockstep with; re-exported here because this module is their established
// import path. The write-side restore pair moved there in PEN-3757 so
// `services/agents.ts` can reach it without a services -> routes import.
export {
  REDACTED_ENV_SENTINEL,
  isRedactedEnvBinding,
  restoreRedactedAgentMetadata,
  stripRedactedEnvBindingsFromAdapterConfig,
} from "../agent-redaction.js";

function readRunLogLimitBytes(value: unknown) {
  const parsed = Number(value ?? RUN_LOG_DEFAULT_LIMIT_BYTES);
  if (!Number.isFinite(parsed)) return RUN_LOG_DEFAULT_LIMIT_BYTES;
  return Math.max(1, Math.min(RUN_LOG_MAX_LIMIT_BYTES, Math.trunc(parsed)));
}

function getRunLogAuditActor(req: Request) {
  if (req.actor.type === "agent") {
    return {
      actorType: "agent" as const,
      actorId: req.actor.agentId ?? "unknown-agent",
      agentId: req.actor.agentId ?? null,
      actorRunId: req.actor.runId ?? null,
      actorSource: req.actor.source === "agent_jwt" ? "agent_jwt" : "agent_key",
    };
  }
  if (req.actor.type === "board") {
    const source = req.actor.source ?? "session";
    const actorSource = ["local_implicit", "board_key", "cloud_tenant"].includes(source)
      ? source
      : "session";
    return {
      actorType: "user" as const,
      actorId: req.actor.userId ?? "board",
      agentId: null,
      actorRunId: req.actor.runId ?? null,
      actorSource,
    };
  }
  return {
    actorType: "system" as const,
    actorId: "unauthenticated",
    agentId: null,
    actorRunId: null,
    actorSource: "none",
  };
}

function readLiveRunsQueryInt(value: unknown, max: number, fallback = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed <= 0) return fallback;
  return Math.min(max, Math.trunc(parsed));
}

/**
 * BLO-20396: normalize a value that drizzle types as a timestamp but does not
 * actually decode. Raw `sql<...>` aggregates (min/max over a timestamp column)
 * bypass PgTimestamp.mapFromDriverValue, so postgres-js hands back the wire
 * string. Returns null for null/unparseable input rather than an Invalid Date.
 */
function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function readRunIssueId(context: Record<string, unknown> | null) {
  const directIssueId = context?.issueId;
  if (typeof directIssueId === "string" && isUuidLike(directIssueId)) return directIssueId;
  const paperclipIssue = readObject(context?.paperclipIssue);
  const nestedIssueId = paperclipIssue?.id;
  return typeof nestedIssueId === "string" && isUuidLike(nestedIssueId) ? nestedIssueId : null;
}

/**
 * PEN-4902: `from` / `to` for `GET /companies/:companyId/heartbeat-runs`,
 * parsed into the HALF-OPEN `[from, to)` window the service applies to
 * `created_at`.
 *
 * ⚠️ `to` is EXCLUSIVE here and INCLUSIVE on `/costs/*` (`parseCostDateRange`,
 * `routes/costs.ts`). That is deliberate — see `heartbeatRunWindowPredicate`
 * for why — but it is exactly the kind of same-name-different-meaning split
 * that gets carried between endpoints by a caller who learned one of them, so
 * it is stated in the OpenAPI summary too.
 *
 * A value that does not parse is a 400. The alternative — the status quo —
 * was to ignore it and answer with the newest rows in the company, which a
 * caller cannot tell apart from a correct answer.
 */
function parseRunCreatedAtWindow(query: Record<string, unknown>): { from?: Date; to?: Date } {
  const read = (key: "from" | "to") => {
    const raw = Array.isArray(query[key]) ? (query[key] as unknown[])[0] : query[key];
    if (raw === undefined || raw === null || raw === "") return undefined;
    const parsed = new Date(String(raw));
    if (Number.isNaN(parsed.getTime())) throw badRequest(`invalid '${key}' date`);
    return parsed;
  };
  return { from: read("from"), to: read("to") };
}

export function agentRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  // Legacy hardcoded maps — used as fallback when adapter module does not
  // declare capability flags explicitly.
  const DEFAULT_INSTRUCTIONS_PATH_KEYS: Record<string, string> = {
    claude_local: "instructionsFilePath",
    codex_local: "instructionsFilePath",
    droid_local: "instructionsFilePath",
    gemini_local: "instructionsFilePath",
    opencode_local: "instructionsFilePath",
    cursor: "instructionsFilePath",
    pi_local: "instructionsFilePath",
  };
  const DEFAULT_MANAGED_INSTRUCTIONS_ADAPTER_TYPES = new Set(Object.keys(DEFAULT_INSTRUCTIONS_PATH_KEYS));

  /** Check if an adapter supports the managed instructions bundle. */
  function adapterSupportsInstructionsBundle(adapterType: string): boolean {
    const adapter = findActiveServerAdapter(adapterType);
    if (adapter?.supportsInstructionsBundle !== undefined) return adapter.supportsInstructionsBundle;
    return DEFAULT_MANAGED_INSTRUCTIONS_ADAPTER_TYPES.has(adapterType);
  }

  /** Resolve the adapter config key for the instructions file path. */
  function resolveInstructionsPathKey(adapterType: string): string | null {
    const adapter = findActiveServerAdapter(adapterType);
    if (adapter?.instructionsPathKey) return adapter.instructionsPathKey;
    if (adapter?.supportsInstructionsBundle === true) return "instructionsFilePath";
    if (adapter?.supportsInstructionsBundle === false) return null;
    return DEFAULT_INSTRUCTIONS_PATH_KEYS[adapterType] ?? null;
  }
  const KNOWN_INSTRUCTIONS_PATH_KEYS = new Set(["instructionsFilePath", "agentsMdPath"]);
  const KNOWN_INSTRUCTIONS_BUNDLE_KEYS = AGENT_INSTRUCTIONS_CONFIG_KEYS;
  const KNOWN_INSTRUCTIONS_BUNDLE_KEY_SET: ReadonlySet<string> = new Set(KNOWN_INSTRUCTIONS_BUNDLE_KEYS);

  const router = Router();
  const svc = agentService(db);
  const access = accessService(db);
  const approvalsSvc = approvalService(db);
  const budgets = budgetService(db);
  const environmentsSvc = environmentService(db);
  const environmentRuntime = environmentRuntimeService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const heartbeat = heartbeatService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const recovery = recoveryService(db, { enqueueWakeup: heartbeat.wakeup });
  const issueApprovalsSvc = issueApprovalService(db);
  const secretsSvc = secretService(db);
  const instructions = agentInstructionsService();
  const companySkills = companySkillService(db);
  const workspaceOperations = workspaceOperationService(db);
  const instanceSettings = instanceSettingsService(db);
  const strictSecretsMode = process.env.PAPERCLIP_SECRETS_STRICT_MODE === "true";

  /**
   * BLO-34631. Shared by both raw-log surfaces. `/workspace-operations/:id/log` serves the same
   * class of bytes as `/heartbeat-runs/:runId/log` — stored log content, not a projected row — and
   * was the only one of the four run/operation log surfaces writing no audit record at all, so
   * "who read this log" had no answer for it. Both call sites audit allowed AND denied reads.
   */
  async function logLogAccessAudit(
    req: Request,
    entity: {
      companyId: string;
      entityType: "heartbeat_run" | "workspace_operation";
      entityId: string;
      runId: string | null;
      logStore: string | null;
    },
    result: "allowed" | "denied",
    opts: { offset: number; limitBytes: number; withheld?: boolean },
  ) {
    const actor = getRunLogAuditActor(req);
    await logActivity(db, {
      companyId: entity.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: entity.runId,
      action: entity.entityType === "heartbeat_run"
        ? "heartbeat.run_log_accessed"
        : "workspace_operation.log_accessed",
      entityType: entity.entityType,
      entityId: entity.entityId,
      details: {
        result,
        actorSource: actor.actorSource,
        actorRunId: actor.actorRunId,
        offset: opts.offset,
        limitBytes: opts.limitBytes,
        logStore: entity.logStore,
        // BLO-34631 review: a withheld read and a real disclosure are both `result: "allowed"` —
        // the access check decides reachability, the entitlement decides the bytes. Record which
        // one happened so "who read this log" is answerable without re-deriving the reader's
        // grants after the fact. Absent on surfaces that apply no read-time projection.
        ...(opts.withheld === undefined ? {} : { withheld: opts.withheld }),
      },
    });
  }

  /**
   * PEN-3142: `/events` had a read-side projection and no access audit, while
   * `/log` had the audit and no projection. Each transcript path now has both.
   *
   * Deliberately a distinct action from `heartbeat.run_log_accessed` rather than
   * a reuse: the two paths are separately reachable and a forensic reader needs
   * to know which one a caller used. Both action names are documented together
   * in `doc/DEVELOPING.md` so whoever finally gives this audit a consumer
   * cannot wire up one and stay blind to the other — being blind to `/events`
   * is exactly why the audit was rejected as a compensating control on
   * PEN-3140.
   *
   * Not folded into BLO-34631's `logLogAccessAudit` above: that helper is shared
   * by the two RAW-LOG surfaces and is keyed on `offset`/`limitBytes`. `/events`
   * is a projected row feed paged by `afterSeq`/`limit`, so it has no offset to
   * record and would have to widen that helper's shape to carry nothing.
   */
  async function logRunEventsAccessAudit(
    req: Request,
    run: { id: string; companyId: string },
    result: "allowed" | "denied",
    opts: { afterSeq: number; limit: number; eventCount: number | null },
  ) {
    const actor = getRunLogAuditActor(req);
    await logActivity(db, {
      companyId: run.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: run.id,
      action: "heartbeat.run_events_accessed",
      entityType: "heartbeat_run",
      entityId: run.id,
      details: {
        result,
        actorSource: actor.actorSource,
        actorRunId: actor.actorRunId,
        afterSeq: opts.afterSeq,
        limit: opts.limit,
        eventCount: opts.eventCount,
      },
    });
  }

  async function logRunLogAccessAudit(
    req: Request,
    run: { id: string; companyId: string; logStore: string | null },
    result: "allowed" | "denied",
    opts: { offset: number; limitBytes: number },
  ) {
    await logLogAccessAudit(req, {
      companyId: run.companyId,
      entityType: "heartbeat_run",
      entityId: run.id,
      runId: run.id,
      logStore: run.logStore,
    }, result, opts);
  }

  async function assertAgentEnvironmentSelection(
    companyId: string,
    adapterType: string,
    environmentId: string | null | undefined,
  ) {
    if (environmentId === undefined || environmentId === null) return;
    await assertEnvironmentSelectionForCompany(environmentService(db), companyId, environmentId, {
      allowedDrivers: allowedEnvironmentDriversForAgent(adapterType),
    });
  }

  async function decideAgentRead(req: Request, agent: { id: string; companyId: string }) {
    return access.decide({
      actor: req.actor,
      action: "agent:read",
      resource: { type: "agent", companyId: agent.companyId, agentId: agent.id },
    });
  }

  async function assertAgentReadAllowed(req: Request, res: Response, agent: { id: string; companyId: string }) {
    const decision = await decideAgentRead(req, agent);
    if (decision.allowed) return true;
    res.status(403).json({ error: "Agent is outside this actor's authorization boundary" });
    return false;
  }

  async function filterAgentsForActor<T extends Record<string, unknown>>(
    req: Request,
    rows: T[],
    fallbackCompanyId?: string,
  ) {
    const decisions = await Promise.all(rows.map((agent) => {
      const id = typeof agent.id === "string" ? agent.id : null;
      const companyId = typeof agent.companyId === "string" ? agent.companyId : fallbackCompanyId ?? null;
      if (!id || !companyId) return Promise.resolve({ allowed: false });
      return decideAgentRead(req, { id, companyId });
    }));
    return rows.filter((_, index) => decisions[index]?.allowed);
  }

  /**
   * Resolve the execution target the adapter should run its test probes against.
   *
   * - No environmentId / local environment → returns a local target so the
   *   adapter probes the Paperclip host (legacy behavior).
   * - SSH environment → builds an SSH execution target from the environment
   *   config so the adapter probes the remote box. No lease is required:
   *   the SSH spec is fully derived from the saved environment config.
   * - Sandbox / plugin environments → acquires an ad-hoc lease, realizes the
   *   workspace, and resolves a sandbox execution target wired to the runtime
   *   so the adapter probe runs inside the sandbox the same way a heartbeat
   *   would. The returned `release` callback rolls the lease back when the
   *   route is done.
   *
   * The caller MUST always invoke `release()` (typically in a `finally` block).
   */
  async function resolveAdapterTestExecutionContext(input: {
    companyId: string;
    adapterType: string;
    environmentId: string | null;
  }): Promise<{
    executionTarget: AdapterExecutionTarget | null;
    environmentName: string | null;
    fallbackChecks: AdapterEnvironmentCheck[];
    sandboxIdentityCheck?: AdapterEnvironmentCheck | null;
    release: (status?: "released" | "failed") => Promise<void>;
  }> {
    const noopRelease = async () => {};

    if (!input.environmentId) {
      return {
        executionTarget: null,
        environmentName: null,
        fallbackChecks: [],
        release: noopRelease,
      };
    }

    const environment = await environmentsSvc.getById(input.environmentId);
    if (!environment) {
      return {
        executionTarget: null,
        environmentName: null,
        fallbackChecks: [
          {
            code: "environment_not_found",
            level: "warn",
            message: "Selected environment was not found. The test did not run.",
          },
        ],
        release: noopRelease,
      };
    }

    if (environment.driver === "local") {
      return {
        executionTarget: null,
        environmentName: environment.name,
        fallbackChecks: [],
        release: noopRelease,
      };
    }

    if (environment.driver === "ssh") {
      try {
        const target = await resolveEnvironmentExecutionTarget({
          db,
          companyId: input.companyId,
          adapterType: input.adapterType,
          environment: {
            id: environment.id,
            driver: environment.driver,
            config: environment.config ?? null,
          },
          leaseMetadata: null,
        });
        if (target) {
          return {
            executionTarget: target,
            environmentName: environment.name,
            fallbackChecks: [],
            release: noopRelease,
          };
        }
        return {
          executionTarget: null,
          environmentName: environment.name,
          fallbackChecks: [
            {
              code: "environment_target_unavailable",
              level: "warn",
              message:
                `Could not resolve an execution target for environment "${environment.name}". The test did not run.`,
            },
          ],
          release: noopRelease,
        };
      } catch (err) {
        return {
          executionTarget: null,
          environmentName: environment.name,
          fallbackChecks: [
            {
              code: "environment_target_failed",
              level: "warn",
              message:
                `Could not connect to environment "${environment.name}" to run the test.`,
              detail: err instanceof Error ? err.message : String(err),
            },
          ],
          release: noopRelease,
        };
      }
    }

    // sandbox / plugin / other remote drivers: spin up an ad-hoc lease, realize
    // the workspace inside the box, and run the same probe SSH uses against
    // a sandbox execution target wired to the environment runtime.
    //
    // We pass `heartbeatRunId: null` because there's no heartbeat run for an
    // operator-initiated `Test` invocation — the leases table FKs heartbeat
    // run id to heartbeat_runs.id, and we don't want to manufacture a fake
    // run row. Cleanup goes through the driver's `releaseRunLease` directly
    // (by lease record), since the batch helper queries by heartbeatRunId.
    //
    // Sandbox tests boot a fresh throwaway sandbox (never resume a retained
    // agent lease) and archive it on release instead of deleting it, so the
    // operator can inspect the exact sandbox from the provider dashboard while
    // provider-side expiry reaps it later.
    const testEnvironment = environment.driver === "sandbox"
      ? {
          ...environment,
          config: {
            ...(environment.config ?? {}),
            reuseLease: false,
            archiveOnRelease: true,
          },
        }
      : environment;
    let leaseRecord: Awaited<ReturnType<typeof environmentRuntime.acquireRunLease>>;
    try {
      leaseRecord = await environmentRuntime.acquireRunLease({
        companyId: input.companyId,
        environment: testEnvironment,
        issueId: null,
        heartbeatRunId: null,
        persistedExecutionWorkspace: null,
        // Apply the active custom-image template so the Test boots with the
        // operator's captured sandbox customizations and prepared image state,
        // matching what real agent runs use. Without this the test would
        // silently fall back to the base image.
        applyCustomImageTemplate: true,
      });
    } catch (err) {
      return {
        executionTarget: null,
        environmentName: environment.name,
        fallbackChecks: [
          {
            code: "environment_lease_acquire_failed",
            level: "error",
            message: `Could not acquire a lease for environment "${environment.name}".`,
            detail: err instanceof Error ? err.message : String(err),
            hint: "Check the environment's provider credentials and quota.",
          },
        ],
        release: noopRelease,
      };
    }

    const driver = environmentRuntime.getDriver(environment.driver);
    const releaseLease = async (status: "released" | "failed" = "released") => {
      try {
        if (driver) {
          await driver.releaseRunLease({
            environment: testEnvironment,
            lease: leaseRecord.lease,
            status,
          });
        } else {
          await environmentsSvc.releaseLease(leaseRecord.lease.id, status);
        }
      } catch (err) {
        // Cleanup failures must not mask the test result.
        // eslint-disable-next-line no-console
        console.warn(
          `[adapter-test] Failed to release lease ${leaseRecord.lease.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    let realizedCwd: string | null = null;
    try {
      const realized = await environmentRuntime.realizeWorkspace({
        environment: testEnvironment,
        lease: leaseRecord.lease,
        // No host workspace to copy for a Test invocation; sandbox/plugin
        // realize implementations use the lease metadata's remoteCwd to
        // create the working directory inside the box.
        workspace: {},
      });
      realizedCwd =
        typeof realized.cwd === "string" && realized.cwd.trim().length > 0
          ? realized.cwd.trim()
          : null;
    } catch (err) {
      await releaseLease("failed");
      return {
        executionTarget: null,
        environmentName: environment.name,
        fallbackChecks: [
          {
            code: "environment_workspace_realize_failed",
            level: "error",
            message: `Could not realize a workspace inside "${environment.name}".`,
            detail: err instanceof Error ? err.message : String(err),
          },
        ],
        release: noopRelease,
      };
    }

    let target: AdapterExecutionTarget | null;
    try {
      // Prefer the cwd the realize step returned; fall back to lease metadata.
      const leaseMetadataForTarget: Record<string, unknown> | null =
        realizedCwd
          ? { ...(leaseRecord.lease.metadata ?? {}), remoteCwd: realizedCwd }
          : (leaseRecord.lease.metadata as Record<string, unknown> | null) ?? null;

      target = await resolveEnvironmentExecutionTarget({
        db,
        companyId: input.companyId,
        adapterType: input.adapterType,
        environment: {
          id: testEnvironment.id,
          driver: testEnvironment.driver,
          config: testEnvironment.config ?? null,
        },
        leaseId: leaseRecord.lease.id,
        leaseMetadata: leaseMetadataForTarget,
        lease: leaseRecord.lease,
        environmentRuntime,
      });
    } catch (err) {
      await releaseLease("failed");
      return {
        executionTarget: null,
        environmentName: environment.name,
        fallbackChecks: [
          {
            code: "environment_target_failed",
            level: "error",
            message: `Could not resolve a sandbox execution target for "${environment.name}".`,
            detail: err instanceof Error ? err.message : String(err),
          },
        ],
        release: noopRelease,
      };
    }

    if (!target) {
      await releaseLease("failed");
      return {
        executionTarget: null,
        environmentName: environment.name,
        fallbackChecks: [
          {
            code: "environment_target_unsupported",
            level: "warn",
            message:
              `Adapter "${input.adapterType}" is not allowed in "${environment.name}" environments.`,
          },
        ],
        release: noopRelease,
      };
    }

    return {
      executionTarget: target,
      environmentName: environment.name,
      fallbackChecks: [],
      sandboxIdentityCheck: buildSandboxIdentityCheck({
        environmentName: environment.name,
        lease: leaseRecord.lease,
      }),
      release: releaseLease,
    };
  }

  function readMetadataString(metadata: Record<string, unknown>, keys: string[]): string | null {
    for (const key of keys) {
      const value = metadata[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
    return null;
  }

  function buildSandboxIdentityCheck(input: {
    environmentName: string;
    lease: {
      id: string;
      provider?: string | null;
      providerLeaseId?: string | null;
      metadata?: Record<string, unknown> | null;
    };
  }): AdapterEnvironmentCheck {
    const metadata = input.lease.metadata ?? {};
    const provider = input.lease.provider ?? readMetadataString(metadata, ["provider"]);
    const sandboxId = readMetadataString(metadata, ["sandboxId", "sandboxID", "sandbox_id", "id"]);
    const sandboxName = readMetadataString(metadata, ["sandboxName", "sandbox_name", "name"]);
    const snapshotRef = readMetadataString(metadata, [
      "snapshot",
      "snapshotId",
      "snapshotID",
      "snapshotRef",
      "snapshot_ref",
      "templateRef",
      "template_ref",
      "templateId",
      "templateID",
      "image",
      "imageId",
      "imageID",
      "imageRef",
      "image_ref",
    ]);
    const templateKind = readMetadataString(metadata, [
      "templateKind",
      "template_kind",
      "templateRefKind",
      "template_ref_kind",
    ]);
    const detailParts = [
      `paperclipLeaseId=${input.lease.id}`,
      input.lease.providerLeaseId ? `providerLeaseId=${input.lease.providerLeaseId}` : null,
      provider ? `provider=${provider}` : null,
      sandboxId ? `sandboxId=${sandboxId}` : null,
      sandboxName ? `sandboxName=${sandboxName}` : null,
      snapshotRef ? `${templateKind ? `${templateKind}Ref` : "snapshotOrTemplateRef"}=${snapshotRef}` : null,
    ].filter((part): part is string => Boolean(part));

    return {
      code: "sandbox_test_identity",
      level: "info",
      message: `Sandbox test identity for "${input.environmentName}".`,
      detail: detailParts.join("; "),
      hint: "Use these provider-neutral IDs when comparing model-test output with provider logs or refreshed sandbox snapshots.",
    };
  }

  async function getCurrentUserRedactionOptions() {
    return {
      enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
    };
  }

  function canCreateAgents(agent: { role: string; permissions: Record<string, unknown> | null | undefined }) {
    if (!agent.permissions || typeof agent.permissions !== "object") return false;
    return Boolean((agent.permissions as Record<string, unknown>).canCreateAgents);
  }

  /**
   * The subject's access state, in one of two shapes.
   *
   * `restricted: true` is the PEER answer, and it is a deliberate narrowing
   * ruled by the `Ceo` on PEN-5232: a reader that fails `agent_config:read`
   * gets the DERIVED answer — "may this seat assign me work, and on what
   * basis" — and not the inventory that answer was derived from.
   *
   * ## Why the inventory goes
   *
   * The row this closes found that `buildAgentDetail` attached the subject's
   * complete `access.grants` OUTSIDE the restricted projection, so a reader
   * denied every configuration byte was nonetheless told, per key, which seats
   * hold `agents:configure` — i.e. exactly which seat to compromise or
   * persuade to obtain the thing just withheld. Across `PERMISSION_KEYS` the
   * same read is a general capability map, including `runs:read_transcript`,
   * which PEN-3142 withdrew from standing company-wide peer read precisely
   * because run logs have carried vendor credential material.
   *
   * Three facts decided it, and the third is why a `keep` was not available:
   *
   * 1. Nothing operational is lost. `canAssignTasks` + `taskAssignSource`
   *    already answer the escalation-routing question in derived form, using
   *    an idiom that was already in this function.
   * 2. There is no read/write counterweight (PEN-3206 §5). A grant is writable
   *    only with `users:manage_permissions`, and nobody on the restricted path
   *    holds it — unlike the `tools:manage_runtime` asymmetry PEN-4775 §6
   *    found for the config columns, where a seat could write what it could
   *    not read back. So narrowing here creates no contradiction anywhere.
   * 3. `listPrincipalGrants` is a bare `select *`. Keeping the inventory would
   *    have licensed not today's nine columns of `principal_permission_grants`
   *    but every column anyone adds later — among them the uncontained,
   *    operator-authored `scope` jsonb, sitting beside the
   *    `containAgentMetadata` call added three lines away in
   *    `redactForRestrictedAgentView` to fix this exact shape (PEN-3726).
   *    PEN-5258 gives both that function and `getMembership` an explicit
   *    column projection; this arm does not wait on it.
   *
   * ## The residual, stated rather than glossed
   *
   * This response is NOT zero-bit about the subject's grants, and must not be
   * described as if it were. `taskAssignSource: "explicit_grant"` discloses
   * one derived bit — whether the subject holds `tasks:assign`. That bit is
   * kept deliberately: it is the operational answer, and it is the half of the
   * disclosure that has a consumer.
   *
   * If a real consumer of the inventory appears, bring the use case and widen
   * deliberately. This is a two-way door; what the row objected to was that
   * nobody had chosen.
   */
  async function buildAgentAccessState(
    agent: NonNullable<Awaited<ReturnType<typeof svc.getById>>>,
    options?: { restricted?: boolean },
  ) {
    const membership = await access.getMembership(agent.companyId, "agent", agent.id);
    // NOT conditional on `options.restricted`, and that is load-bearing.
    // `grants` is an INPUT to `taskAssignSource` via the line below, so
    // skipping the query for a restricted reader would silently flip
    // `explicit_grant` into `simple_default`/`none` for exactly those readers
    // — a behaviour change wearing a narrowing's clothes, and invisible in
    // review. The query stays; only the DISCLOSURE narrows.
    const grants = membership
      ? await access.listPrincipalGrants(agent.companyId, "agent", agent.id)
      : [];
    const hasExplicitTaskAssignGrant = grants.some((grant) => grant.permissionKey === "tasks:assign");

    const derived = agent.role === "ceo"
      ? { canAssignTasks: true, taskAssignSource: "ceo_role" as const }
      : canCreateAgents(agent)
      ? { canAssignTasks: true, taskAssignSource: "agent_creator" as const }
      : hasExplicitTaskAssignGrant
      ? { canAssignTasks: true, taskAssignSource: "explicit_grant" as const }
      : membership?.status === "active"
      ? { canAssignTasks: true, taskAssignSource: "simple_default" as const }
      : { canAssignTasks: false, taskAssignSource: "none" as const };

    if (options?.restricted) {
      // Constructed EXPLICITLY, never a spread with deletions. A spread is how
      // the defect this closes arrived in the first place, and it is why a
      // column added to either joined table would reach a peer by default.
      //
      // `grants` is ABSENT, not `[]`. An empty array is indistinguishable from
      // "this agent holds no grants" — the withheld-is-not-absent ambiguity
      // PEN-5230 closed one field over. The response declares the withhold
      // through `WITHHELD_AGENT_ACCESS_FIELDS`, not through a sentinel value.
      //
      // The `satisfies` below enforces that at COMPILE time, and `grants?:
      // never` is the clause doing the work: `satisfies` runs an excess-
      // property check on an object literal, so re-adding `grants` here — in
      // ANY form, including `[]` — fails the build rather than shipping.
      // Verified by injecting `grants: []` and observing `error TS2322`.
      //
      // It is spelled structurally rather than as the shared
      // `AgentAccessStateRestricted` (which carries the same `grants?: never`)
      // on purpose: `access` returns drizzle rows whose enum columns are plain
      // `string` while the shared type narrows them, so naming the shared type
      // here would couple this route to a service-layer looseness PEN-5258
      // owns, and break the build for a reason unrelated to this projection.
      return {
        canAssignTasks: derived.canAssignTasks,
        taskAssignSource: derived.taskAssignSource,
        membership: membership ? { status: membership.status } : null,
      } satisfies {
        canAssignTasks: boolean;
        taskAssignSource: string;
        membership: { status: string } | null;
        grants?: never;
      };
    }

    // PEN-6373: the disclosure carries, per grant, whether anything can
    // EVALUATE it for this agent — five `tools:*` management keys are accepted,
    // stored and shown here while no checker that names them ever reads the
    // agent subject space, so a seat reading its own `grants` array could not
    // tell capability from decoration. Derived at the route rather than added
    // to `principalGrantColumns`, so it is reach granted by a decision instead
    // of by the shape of a query (see `services/access-columns.ts`).
    //
    // `hasExplicitTaskAssignGrant` above still reads the RAW rows. Nothing
    // about behaviour changes here; only the disclosure widens.
    const disclosedGrants = grants.map((grant) => ({
      ...grant,
      agentSubjectEvaluation: agentSubjectEvaluationForGrant({
        principalType: grant.principalType,
        permissionKey: grant.permissionKey,
      }),
    }));

    return { ...derived, membership, grants: disclosedGrants };
  }

  async function buildAgentDetail(
    agent: NonNullable<Awaited<ReturnType<typeof svc.getById>>>,
    options?: { restricted?: boolean; viewer?: AgentWorkspaceCommandViewer },
  ) {
    const [chainOfCommand, accessState] = await Promise.all([
      svc.getChainOfCommand(agent.id),
      // PEN-5232: THE defect this row closed was that `options.restricted`
      // reached the spread below and nothing else, so the restricted
      // projection withheld both config columns and the function then attached
      // the subject's complete authorization state beside it. The flag must
      // reach every field this function composes, not only the agent row.
      buildAgentAccessState(agent, { restricted: options?.restricted }),
    ]);

    const detail = {
      // PEN-5225: `options.viewer` is OPTIONAL and omitting it withholds the host-executed
      // workspace command strings — see `redactAgentSecrets`. The restricted branch needs none:
      // it drops both config columns outright, so there is nothing left to mask.
      ...(options?.restricted
        ? redactForRestrictedAgentView(agent)
        : redactAgentSecrets(agent, options?.viewer)),
      chainOfCommand,
      access: accessState,
    };

    if (!options?.restricted) return detail;

    // Declare the access withholds alongside the config ones, so this
    // response's `withheldFields` is a COMPLETE statement about this response.
    // Appended here rather than folded into `WITHHELD_AGENT_CONFIG_FIELDS`
    // because the redactor is shared with the company-list route, which
    // attaches no `access` and therefore withholds no grants — see the block
    // on `WITHHELD_AGENT_ACCESS_FIELDS` before moving this.
    return {
      ...detail,
      withheldFields: [...WITHHELD_AGENT_CONFIG_FIELDS, ...WITHHELD_AGENT_ACCESS_FIELDS],
      withheldByAction: WITHHELD_AGENT_CONFIG_ACTION,
    };
  }

  async function resolveAgentSelfTrustPreset(req: Request, agent: NonNullable<Awaited<ReturnType<typeof svc.getById>>>) {
    if (req.actor.type !== "agent" || req.actor.agentId !== agent.id) {
      return { kind: "standard" as const };
    }
    const run = req.actor.type === "agent" && req.actor.runId
      ? await db
          .select({
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            contextSnapshot: heartbeatRuns.contextSnapshot,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, req.actor.runId), eq(heartbeatRuns.companyId, agent.companyId)))
          .then((rows) => rows[0] ?? null)
      : null;
    const runContext = run?.agentId === agent.id ? readObject(run.contextSnapshot) : null;
    const runExecutionPolicy = readObject(runContext?.executionPolicy);
    const runIssueId = readRunIssueId(runContext);
    const runScopedIssue = runIssueId
      ? await db
          .select({
            companyId: issuesTable.companyId,
            projectId: issuesTable.projectId,
            executionPolicy: issuesTable.executionPolicy,
            projectExecutionWorkspacePolicy: projectsTable.executionWorkspacePolicy,
          })
          .from(issuesTable)
          .leftJoin(projectsTable, and(eq(projectsTable.id, issuesTable.projectId), eq(projectsTable.companyId, issuesTable.companyId)))
          .where(and(eq(issuesTable.id, runIssueId), eq(issuesTable.companyId, agent.companyId)))
          .then((rows) => rows[0] ?? null)
      : null;

    return resolveCoreTrustPreset({
      companyId: agent.companyId,
      agent,
      project: runScopedIssue?.projectId
        ? {
            companyId: runScopedIssue.companyId,
            executionWorkspacePolicy: runScopedIssue.projectExecutionWorkspacePolicy,
          }
        : null,
      issue: runScopedIssue
        ? {
            companyId: runScopedIssue.companyId,
            executionPolicy: runScopedIssue.executionPolicy,
          }
        : null,
      run: runExecutionPolicy ? { companyId: agent.companyId, executionPolicy: runExecutionPolicy } : null,
    });
  }

  function buildLowTrustSelfView(agent: NonNullable<Awaited<ReturnType<typeof svc.getById>>>) {
    return {
      id: agent.id,
      companyId: agent.companyId,
      name: agent.name,
      role: agent.role,
      title: agent.title,
      status: agent.status,
      trustPreset: LOW_TRUST_REVIEW_PRESET,
    };
  }

  async function applyDefaultAgentTaskAssignGrant(
    companyId: string,
    agentId: string,
    grantedByUserId: string | null,
  ) {
    await access.ensureMembership(companyId, "agent", agentId, "member", "active");
    await access.setPrincipalPermission(
      companyId,
      "agent",
      agentId,
      "tasks:assign",
      true,
      grantedByUserId,
    );
  }

  async function assertCanCreateAgentsForCompany(req: Request, companyId: string) {
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "agents:create",
      resource: { type: "company", companyId },
    });
    if (!decision.allowed) {
      throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    }
    if (req.actor.type !== "agent") return null;
    const actorAgent = req.actor.agentId ? await svc.getById(req.actor.agentId) : null;
    if (!actorAgent || actorAgent.companyId !== companyId) {
      throw forbidden("Agent key cannot access another company");
    }
    return actorAgent;
  }

  async function assertBoardCanManageAgentsForCompany(req: Request, companyId: string) {
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "agents:create",
      resource: { type: "company", companyId },
    });
    if (decision.allowed) return;
    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  async function assertCanReadConfigurations(
    req: Request,
    companyId: string,
    subjectAgentId?: string | null,
  ) {
    // Reading agent configurations, skills, and config revisions is a
    // read-only operation available to any board (human) member of the
    // company. Responses go through `redactAgentConfiguration` so secrets
    // are never exposed. Mutations and environment probes still gate on
    // agents:create or agents:configure via the mutating route helpers.
    //
    // For AGENT actors we keep a stricter gate: an agent must have either
    // agents:configure or agents:suggest-changes before it can inspect peer
    // agent configuration for a proposed diff.
    //
    // PEN-5231: pass `subjectAgentId` whenever the route names ONE agent.
    // The two grants that reach this action are not interchangeable — the
    // suggest tier is admitted against a named subject and refused against a
    // `company` resource, because its write is consent-gated and target-key
    // bound (see `decideWithAgentConfigReadGrant`). Omitting the subject on a
    // single-agent route therefore buys the caller the WIDER company-wide
    // test, which is the stricter answer for the suggest tier and the same
    // answer for `agents:configure`.
    //
    // Naming the subject also makes `allow_self` reachable — it is structurally
    // unreachable on a `company` resource, because that branch tests
    // `resource.type === "agent" && resource.agentId === actorAgentId`. That is
    // a read WIDENING for a grantless actor on its own row, so it is a decision
    // per route, not a mechanical substitution:
    //
    //   - `/agents/:id`, `/agents/:id/configuration`, `/agents/:id/skills`
    //     pass the subject. Self-disclosure is inert (the current config is
    //     already returned by `GET /api/agents/:id` through
    //     `redactAgentSecrets`; the skill list is already in the actor's own
    //     prompt), and `/skills` additionally has a live suggest-tier caller.
    //   - the two `/config-revisions` routes deliberately do NOT. Config
    //     history is not reachable from any other self route, so naming the
    //     subject there would be a genuine widening, and `redactConfigRevision`
    //     spreads rather than enumerates. See those call sites.
    assertCompanyAccess(req, companyId);
    if (req.actor.type === "agent") {
      const decision = await access.decide({
        actor: req.actor,
        action: "agent_config:read",
        resource: subjectAgentId
          ? { type: "agent", companyId, agentId: subjectAgentId }
          : { type: "company", companyId },
      });
      if (!decision.allowed) {
        throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      }
      return req.actor.agentId ? await svc.getById(req.actor.agentId) : null;
    }
    return null;
  }

  async function getAccessibleAgent(req: Request, res: Response, id: string) {
    const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!agent) return null;
    if (req.actor.type === "board") {
      await assertBoardCanManageAgentsForCompany(req, agent.companyId);
    }
    return agent;
  }

  async function actorCanReadConfigurationsForCompany(req: Request, companyId: string) {
    // Mirrors assertCanReadConfigurations but returns a boolean instead of
    // throwing. Board actors only need company access; agent actors must pass
    // the agent configuration read grant ladder so peer agents cannot snoop
    // each others' configurations.
    //
    // PEN-5231: deliberately COMPANY-scoped. Its one remaining caller is the
    // company agent roster, which answers for every seat at once, so the
    // company resource is the honest question there — and it is the question
    // the suggest tier is now refused. Single-agent callers want
    // `actorCanReadConfigurationsForAgent` below.
    return actorCanReadAgentConfigForResource(req, companyId, null);
  }

  /**
   * The single-subject form of the test above (PEN-5231).
   *
   * A holder of `agents:suggest-changes` alone passes this for a named agent
   * and fails `actorCanReadConfigurationsForCompany`, because its write tier
   * is bound to a consented diff against one subject. A holder of
   * `agents:configure` passes both, unchanged.
   */
  async function actorCanReadConfigurationsForAgent(
    req: Request,
    companyId: string,
    subjectAgentId: string,
  ) {
    return actorCanReadAgentConfigForResource(req, companyId, subjectAgentId);
  }

  async function actorCanReadAgentConfigForResource(
    req: Request,
    companyId: string,
    subjectAgentId: string | null,
  ) {
    try {
      assertCompanyAccess(req, companyId);
    } catch {
      return false;
    }
    if (req.actor.type === "board") return true;
    const decision = await access.decide({
      actor: req.actor,
      action: "agent_config:read",
      resource: subjectAgentId
        ? { type: "agent", companyId, agentId: subjectAgentId }
        : { type: "company", companyId },
    });
    return decision.allowed;
  }

  async function buildSkippedWakeupResponse(
    agent: NonNullable<Awaited<ReturnType<typeof svc.getById>>>,
    payload: Record<string, unknown> | null | undefined,
  ) {
    const issueId = typeof payload?.issueId === "string" && payload.issueId.trim() ? payload.issueId : null;
    if (!issueId) {
      return {
        status: "skipped" as const,
        reason: "wakeup_skipped",
        message: "Wakeup was skipped.",
        issueId: null,
        executionRunId: null,
        executionAgentId: null,
        executionAgentName: null,
      };
    }

    const issue = await db
      .select({
        id: issuesTable.id,
        executionRunId: issuesTable.executionRunId,
      })
      .from(issuesTable)
      .where(and(eq(issuesTable.id, issueId), eq(issuesTable.companyId, agent.companyId)))
      .then((rows) => rows[0] ?? null);

    if (!issue?.executionRunId) {
      return {
        status: "skipped" as const,
        reason: "wakeup_skipped",
        message: "Wakeup was skipped.",
        issueId,
        executionRunId: null,
        executionAgentId: null,
        executionAgentName: null,
      };
    }

    const executionRun = await heartbeat.getRun(issue.executionRunId);
    if (!executionRun || (executionRun.status !== "queued" && executionRun.status !== "running")) {
      return {
        status: "skipped" as const,
        reason: "wakeup_skipped",
        message: "Wakeup was skipped.",
        issueId,
        executionRunId: issue.executionRunId,
        executionAgentId: null,
        executionAgentName: null,
      };
    }

    const executionAgent = await svc.getById(executionRun.agentId);
    const executionAgentName = executionAgent?.name ?? null;

    return {
      status: "skipped" as const,
      reason: "issue_execution_deferred",
      message: executionAgentName
        ? `Wakeup was deferred because this issue is already being executed by ${executionAgentName}.`
        : "Wakeup was deferred because this issue already has an active execution run.",
      issueId,
      executionRunId: executionRun.id,
      executionAgentId: executionRun.agentId,
      executionAgentName,
    };
  }

  async function assertCanUpdateAgent(req: Request, targetAgent: { id: string; companyId: string }) {
    if (!hasCompanyAccess(req, targetAgent.companyId)) {
      throw notFound("Agent not found");
    }
    assertCompanyAccess(req, targetAgent.companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "agent_config:update",
      resource: { type: "agent", companyId: targetAgent.companyId, agentId: targetAgent.id },
    });
    if (decision.allowed) return;
    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  async function assertCanReadAgent(req: Request, targetAgent: { id: string; companyId: string }) {
    if (!hasCompanyAccess(req, targetAgent.companyId)) {
      throw notFound("Agent not found");
    }
    assertCompanyAccess(req, targetAgent.companyId);
    if (req.actor.type === "board") {
      await assertCanReadConfigurations(req, targetAgent.companyId, targetAgent.id);
      return;
    }
    if (!req.actor.agentId) throw forbidden("Agent authentication required");

    const actorAgent = await svc.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.companyId !== targetAgent.companyId) {
      throw forbidden("Agent key cannot access another company");
    }
    const decision = await access.decide({
      actor: req.actor,
      action: "agent_config:read",
      resource: { type: "agent", companyId: targetAgent.companyId, agentId: targetAgent.id },
    });
    if (decision.allowed) return;

    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  function assertKnownAdapterType(type: string | null | undefined): string {
    const adapterType = typeof type === "string" ? type.trim() : "";
    if (!adapterType) {
      throw unprocessable("Adapter type is required");
    }
    if (!findServerAdapter(adapterType)) {
      throw unprocessable(`Unknown adapter type: ${adapterType}`);
    }
    return adapterType;
  }

  async function assertAgentDefaultEnvironmentSelection(
    companyId: string,
    environmentId: string | null | undefined,
    options?: { allowedDrivers?: string[]; allowedSandboxProviders?: string[] },
  ) {
    if (environmentId === undefined || environmentId === null) return;
    const environment = await environmentsSvc.getById(environmentId);
    if (!environment) {
      throw unprocessable("Selected environment was not found");
    }
    if (options?.allowedDrivers && !options.allowedDrivers.includes(environment.driver)) {
      throw unprocessable(`Environment driver "${environment.driver}" is not allowed here`);
    }
    if (environment.driver === "sandbox" && options?.allowedSandboxProviders) {
      const config = environment.config && typeof environment.config === "object"
        ? environment.config as Record<string, unknown>
        : {};
      const provider = typeof config.provider === "string" ? config.provider : "";
      if (provider === "fake") {
        throw unprocessable(
          `Selected sandbox provider "${provider}" is not supported for agent defaults yet`,
        );
      }
      if (options.allowedSandboxProviders.length > 0 && !options.allowedSandboxProviders.includes(provider)) {
        throw unprocessable(
          `Selected sandbox provider "${provider || "unknown"}" is not supported for agent defaults yet`,
        );
      }
    }
  }

  function hasOwn(value: object, key: string): boolean {
    return Object.hasOwn(value, key);
  }

  function allowedEnvironmentDriversForAgent(adapterType: string): string[] {
    return supportedEnvironmentDriversForAdapter(adapterType);
  }

  function allowedSandboxProvidersForAgent(adapterType: string): string[] | undefined {
    return supportedEnvironmentDriversForAdapter(adapterType).includes("sandbox") ? [] : [];
  }

  async function resolveCompanyIdForAgentReference(req: Request): Promise<string | null> {
    const companyIdQuery = req.query.companyId;
    const requestedCompanyId =
      typeof companyIdQuery === "string" && companyIdQuery.trim().length > 0
        ? companyIdQuery.trim()
        : null;
    if (requestedCompanyId) {
      assertCompanyAccess(req, requestedCompanyId);
      return requestedCompanyId;
    }
    if (req.actor.type === "agent" && req.actor.companyId) {
      return req.actor.companyId;
    }
    return null;
  }

  async function normalizeAgentReference(req: Request, rawId: string): Promise<string> {
    const raw = rawId.trim();
    if (isUuidLike(raw)) return raw;

    const companyId = await resolveCompanyIdForAgentReference(req);
    if (!companyId) {
      throw unprocessable("Agent shortname lookup requires companyId query parameter");
    }

    const resolved = await svc.resolveByReference(companyId, raw);
    if (resolved.ambiguous) {
      throw conflict("Agent shortname is ambiguous in this company. Use the agent ID.");
    }
    if (!resolved.agent) {
      throw notFound("Agent not found");
    }
    return resolved.agent.id;
  }

  function parseSourceIssueIds(input: {
    sourceIssueId?: string | null;
    sourceIssueIds?: string[];
  }): string[] {
    const values: string[] = [];
    if (Array.isArray(input.sourceIssueIds)) values.push(...input.sourceIssueIds);
    if (typeof input.sourceIssueId === "string" && input.sourceIssueId.length > 0) {
      values.push(input.sourceIssueId);
    }
    return Array.from(new Set(values));
  }

  /**
   * BLO-24699: the third door to a row in `issue_approvals`.
   *
   * `POST /companies/:companyId/agent-hires` links its `sourceIssueIds` through the
   * same `linkManyForApproval` as the other two routes, which validates only that
   * each id exists in the approval's company — the BLO-23763 hole, a third time.
   * This route's `agents:create` gate happens to admit only the population the old
   * `assertCanManageIssueApprovalLinks` gate did (2 of 16 agents on this company's
   * roster), which bounds the exposure but does not close it: nothing stopped a
   * hire approval from being attached to an issue its filer has no authority over.
   *
   * Evaluated through the shared evaluator so all three doors agree. Ids that do
   * not resolve, or resolve into another company, are passed through untouched —
   * `linkManyForApproval` already rejects those, and duplicating that here would
   * change this route's error semantics for a case that is not an authorization
   * question. This mirrors `assertIssueLinksAllowed` in `approvals.ts`.
   *
   * The evaluator's *status* is preserved, not just its verdict: an issue that is
   * `in_progress` under another agent's checkout is a **retryable** refusal, and the
   * other two doors report it as 409. Collapsing that to 403 here would tell a
   * caller its hire can never succeed when in fact it succeeds once the other
   * agent's checkout ends. A mixed set takes the stricter reading, 403 — "retry
   * this" is only true if every refusal clears on its own — with each entry's own
   * status retained in `details.refusals`.
   */
  async function assertHireSourceIssueLinksAllowed(
    req: Request,
    companyId: string,
    sourceIssueIds: string[],
  ) {
    if (req.actor.type !== "agent" || sourceIssueIds.length === 0) return;
    const issuesSvc = issueService(db);
    // PEN-5511: as at the other create door — the hire approval does not exist yet
    // and this route derives `requestedByAgentId` from the authenticated actor, so
    // the filer-of-the-card relation holds by construction. Passed here so the three
    // doors keep reaching the same verdict for the same (actor, issue) pair, which
    // is the invariant `approval-link-route-equivalence.test.ts` pins.
    const subject: IssueApprovalLinkSubject = {
      approvalId: null,
      companyId,
      requestedByAgentId: req.actor.agentId ?? null,
    };
    const refusals: Array<{ issueId: string; status: 403 | 409 } & Record<string, unknown>> = [];
    for (const issueId of sourceIssueIds) {
      const issue = await issuesSvc.getById(issueId);
      if (!issue || issue.companyId !== companyId) continue;
      const verdict = await evaluateAgentIssueApprovalLinkAuthorization(
        { access, db },
        req,
        issue,
        subject,
      );
      if (verdict.allowed) continue;
      refusals.push({
        issueId,
        status: verdict.status,
        reason: verdict.reason,
        boundary: verdict.boundary,
        error: verdict.error,
      });
    }
    if (refusals.length === 0) return;

    const everyRefusalIsCheckoutConflict = refusals.every((refusal) => refusal.status === 409);
    const refusedIssueIds = refusals.map((refusal) => refusal.issueId);
    const details = {
      companyId,
      refusedIssueIds,
      refusals,
      securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
    };
    if (everyRefusalIsCheckoutConflict) {
      throw conflict(
        "Hire approval cannot be linked to issues checked out by another agent: " +
          refusedIssueIds.join(", "),
        details,
      );
    }
    throw forbidden(
      "Hire approval cannot be linked to issues this actor is not authorized on: " +
        refusedIssueIds.join(", "),
      details,
    );
  }

  function asRecord(value: unknown): Record<string, unknown> | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  }

  function asNonEmptyString(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  function asEnvBindingString(value: unknown): string | null {
    const direct = asNonEmptyString(value);
    if (direct) return direct;
    const record = asRecord(value);
    if (record?.type !== "plain") return null;
    return asNonEmptyString(record.value);
  }

  function preserveInstructionsBundleConfig(
    existingAdapterConfig: Record<string, unknown>,
    nextAdapterConfig: Record<string, unknown>,
  ) {
    const nextKeys = new Set(Object.keys(nextAdapterConfig));
    if (KNOWN_INSTRUCTIONS_BUNDLE_KEYS.some((key) => nextKeys.has(key))) {
      return nextAdapterConfig;
    }

    const merged = { ...nextAdapterConfig };
    for (const key of KNOWN_INSTRUCTIONS_BUNDLE_KEYS) {
      if (merged[key] === undefined && existingAdapterConfig[key] !== undefined) {
        merged[key] = existingAdapterConfig[key];
      }
    }
    return merged;
  }

  function parseBooleanLike(value: unknown): boolean | null {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (value === 1) return true;
      if (value === 0) return false;
      return null;
    }
    if (typeof value !== "string") return null;
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") {
      return true;
    }
    if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") {
      return false;
    }
    return null;
  }

  function parseNumberLike(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value !== "string") return null;
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }

  function parseSchedulerHeartbeatPolicy(runtimeConfig: unknown) {
    const heartbeat = asRecord(asRecord(runtimeConfig)?.heartbeat) ?? {};
    return {
      enabled: parseBooleanLike(heartbeat.enabled) ?? false,
      intervalSec: Math.max(0, parseNumberLike(heartbeat.intervalSec) ?? 0),
    };
  }

  function assertExternalLifecycleConcurrencyPolicy(adapterType: string, runtimeConfig: unknown) {
    if (!EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(adapterType)) return;
    const heartbeat = asRecord(asRecord(runtimeConfig)?.heartbeat);
    const maxConcurrentRuns = parseNumberLike(heartbeat?.maxConcurrentRuns);
    if (maxConcurrentRuns !== null && maxConcurrentRuns > EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS) {
      throw unprocessable(
        `heartbeat.maxConcurrentRuns must not exceed ${EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS} for external-lifecycle adapters`,
      );
    }
  }

  function normalizeExternalLifecycleRuntimeConfig(
    adapterType: string,
    runtimeConfig: unknown,
  ): Record<string, unknown> {
    const parsedRuntimeConfig = asRecord(runtimeConfig);
    const normalizedRuntimeConfig = parsedRuntimeConfig ? { ...parsedRuntimeConfig } : {};
    if (!EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(adapterType)) {
      return normalizedRuntimeConfig;
    }

    const parsedHeartbeat = asRecord(normalizedRuntimeConfig.heartbeat);
    const heartbeat = parsedHeartbeat ? { ...parsedHeartbeat } : {};
    if (parseNumberLike(heartbeat.maxConcurrentRuns) == null) {
      heartbeat.maxConcurrentRuns = EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS;
    }
    normalizedRuntimeConfig.heartbeat = heartbeat;
    assertExternalLifecycleConcurrencyPolicy(adapterType, normalizedRuntimeConfig);
    return normalizedRuntimeConfig;
  }

  function normalizeNewAgentRuntimeConfig(runtimeConfig: unknown, adapterType: string): Record<string, unknown> {
    const parsedRuntimeConfig = asRecord(runtimeConfig);
    const normalizedRuntimeConfig = parsedRuntimeConfig ? { ...parsedRuntimeConfig } : {};
    const parsedHeartbeat = asRecord(normalizedRuntimeConfig.heartbeat);
    const heartbeat = parsedHeartbeat ? { ...parsedHeartbeat } : {};

    if (parseBooleanLike(heartbeat.enabled) == null) {
      heartbeat.enabled = false;
    }
    if (parseNumberLike(heartbeat.maxConcurrentRuns) == null) {
      heartbeat.maxConcurrentRuns = EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(adapterType)
        ? EXTERNAL_LIFECYCLE_MAX_CONCURRENT_RUNS
        : AGENT_DEFAULT_MAX_CONCURRENT_RUNS;
    }

    normalizedRuntimeConfig.heartbeat = heartbeat;
    return normalizeExternalLifecycleRuntimeConfig(adapterType, normalizedRuntimeConfig);
  }

  function restoreRedactedRuntimeConfigValues(
    existingRuntimeConfig: unknown,
    requestedRuntimeConfig: Record<string, unknown>,
  ): Record<string, unknown> {
    // The generic half is shared with the approval replay
    // (`activatePendingApproval`), which reaches the same column by a different
    // route and must not restore it by a different rule (PEN-3847). Only the
    // `modelProfiles.*.adapterConfig` half below is route-specific: it undoes
    // `REDACTED_ENV_SENTINEL` ("***"), which is emitted by exactly one redactor
    // — `redactAgentSecrets` (`agent-redaction.ts`), the `GET /agents/:id`
    // projection — and so can only arrive on this route's read-modify-write.
    // No approval-card redactor emits it (the card is masked by
    // `redactAgentConfigPayload` via `redactApprovalPayloadByType`), which is
    // why the replay path needs the generic half alone. Stated as the sole
    // emitter on purpose: that is checkable by grepping the constant, whereas
    // naming a redactor that does not emit it is only checkable by exhaustion.
    const restoredRuntimeConfig = restoreRedactedAgentRuntimeConfig(
      requestedRuntimeConfig,
      asRecord(existingRuntimeConfig) ?? {},
    ) as Record<string, unknown>;
    return restoreRedactedRuntimeConfigAdapterConfigs(existingRuntimeConfig, restoredRuntimeConfig);
  }

  /**
   * `runtimeConfig.modelProfiles.*.adapterConfig` is a real adapter config —
   * it holds env bindings and is normalized for persistence like any other —
   * so a response redacts it and a naive save posts the sentinel back.
   * `normalizeEnvConfig` would reject the short env sentinel with a 422; restore
   * it against the stored config instead, exactly as the top-level adapterConfig
   * does.
   */
  function restoreRedactedRuntimeConfigAdapterConfigs(
    existingRuntimeConfig: unknown,
    requestedRuntimeConfig: Record<string, unknown>,
  ): Record<string, unknown> {
    const entries = listRuntimeModelProfileAdapterConfigs(requestedRuntimeConfig);
    if (entries.length === 0) return requestedRuntimeConfig;

    const existingModelProfiles = asRecord(asRecord(existingRuntimeConfig)?.modelProfiles) ?? {};
    const restored = { ...requestedRuntimeConfig };
    const modelProfiles = { ...(asRecord(requestedRuntimeConfig.modelProfiles) ?? {}) };
    restored.modelProfiles = modelProfiles;

    for (const entry of entries) {
      const existingProfileAdapterConfig = asRecord(
        asRecord(existingModelProfiles[entry.profileKey])?.adapterConfig,
      );
      modelProfiles[entry.profileKey] = {
        ...entry.profile,
        adapterConfig: stripRedactedEnvBindingsFromAdapterConfig(
          entry.adapterConfig,
          existingProfileAdapterConfig,
        ),
      };
    }
    return restored;
  }

  function listRuntimeModelProfileAdapterConfigs(runtimeConfig: unknown): Array<{
    profileKey: string;
    profile: Record<string, unknown>;
    adapterConfig: Record<string, unknown>;
    path: string;
  }> {
    const runtimeRecord = asRecord(runtimeConfig);
    const modelProfiles = asRecord(runtimeRecord?.modelProfiles);
    if (!modelProfiles) return [];

    const entries: Array<{
      profileKey: string;
      profile: Record<string, unknown>;
      adapterConfig: Record<string, unknown>;
      path: string;
    }> = [];
    for (const [profileKey, rawProfile] of Object.entries(modelProfiles)) {
      const profile = asRecord(rawProfile);
      const adapterConfig = asRecord(profile?.adapterConfig);
      if (!profile || !adapterConfig) continue;
      entries.push({
        profileKey,
        profile,
        adapterConfig,
        path: `runtimeConfig.modelProfiles.${profileKey}.adapterConfig`,
      });
    }
    return entries;
  }

  /**
   * A model profile's adapterConfig is not synced to `company_secret_bindings`
   * — only the agent's top-level `adapterConfig` is (`syncAgentSecretBindings`)
   * — so a binding declared here creates no row and fails closed at runtime on
   * `binding_missing`. The guard runs anyway as defence in depth against a
   * future sync, and pairs each profile with its stored counterpart so an
   * unchanged round-trip is not refused. Removal is deliberately not checked:
   * there is no row for it to delete.
   */
  function assertNoAgentRuntimeConfigAdapterConfigMutation(
    req: Request,
    runtimeConfig: unknown,
    existingRuntimeConfig?: unknown,
    agentAdapterConfig?: Record<string, unknown> | null,
  ) {
    // The request replaces the stored profiles, so one it leaves out is removed.
    if (existingRuntimeConfig !== undefined) {
      assertNoAgentHostWorkspaceCommandMutation(
        req,
        collectRemovedCommandPaths<unknown>(existingRuntimeConfig, runtimeConfig, (value) =>
          listRuntimeModelProfileAdapterConfigs(value).flatMap((entry) =>
            collectAgentAdapterWorkspaceCommandPaths(entry.adapterConfig, entry.path))),
      );
    }
    const existingByProfileKey = new Map(
      listRuntimeModelProfileAdapterConfigs(existingRuntimeConfig).map((entry) =>
        [entry.profileKey, entry.adapterConfig] as const,
      ),
    );
    for (const entry of listRuntimeModelProfileAdapterConfigs(runtimeConfig)) {
      assertNoAgentAdapterConfigMutation(req, entry.adapterConfig, entry.path, {
        existingAdapterConfig: existingByProfileKey.get(entry.profileKey) ?? null,
        // The DIFF baseline above is the profile's own stored counterpart, which
        // is right. The PINNED-KEY SET is a different question with a different
        // answer: `agentScopeOnlyConfigKeysFor` reads `enableGitHubPublishBroker`,
        // and that flag is only meaningful at AGENT scope — `withAgentScoped
        // ConfigProvenance` restores it from the agent's config and discards any
        // profile-supplied value. Computing the set from the profile judges the
        // broker-conditional keys against a flag that decides nothing, so the
        // guard under-refuses whenever the agent has the broker on and the
        // profile does not. Pass the agent's config in when the caller has one.
        //
        // Stated structurally on purpose. The reason this is not yet a live
        // hazard is that the merge discards profile-supplied pinned keys
        // regardless — NOT that "the broker is off fleet-wide", which stops
        // being true at D1 stage 1 (PEN-6148). The structural reason does not
        // expire.
        pinnedKeySourceConfig: agentAdapterConfig ?? null,
        // A model-profile adapterConfig is NOT the object the broker reads its
        // image from — `buildJobManifest` resolves `brokerImage` off
        // `ctx.agent.adapterConfig`, the agent row verbatim, before any merge.
        // So the write-side `image` pin (PEN-6259) does not apply here: it
        // would refuse a profile-scoped agent-container image, which costs a
        // capability and closes no hazard. Stated as a decision, not an
        // omission.
        configScope: "model_profile",
      });
    }
  }

  async function normalizeMediatedAdapterConfigForPersistence(input: {
    companyId: string;
    adapterType: string | null | undefined;
    adapterConfig: Record<string, unknown>;
    constraintAdapterConfig?: Record<string, unknown>;
    // The STORED config of the outer scope whose keys `constraintAdapterConfig`
    // merges forward. Symmetric on purpose, and the symmetry is the invariant:
    // a scope that can contribute a value to the validated config must also be
    // able to vouch that the value was already there. Merge one direction only
    // and an introduce-only guard reads a fall-through key as newly introduced
    // (PEN-6586 review).
    constraintPreviousAdapterConfig?: Record<string, unknown> | null;
    previous?: { adapterType?: string | null; adapterConfig?: Record<string, unknown> | null } | null;
    actor?: { userId?: string | null; agentId?: string | null };
  }): Promise<Record<string, unknown>> {
    const normalizedAdapterConfig = await secretsSvc.normalizeAdapterConfigForPersistence(
      input.companyId,
      input.adapterConfig,
      {
        strictMode: strictSecretsMode,
        adapterType: input.adapterType ?? null,
        actor: input.actor,
      },
    );
    await assertAdapterConfigConstraints(
      input.adapterType,
      input.constraintAdapterConfig
        ? { ...input.constraintAdapterConfig, ...normalizedAdapterConfig }
        : normalizedAdapterConfig,
      input.previous,
      input.constraintPreviousAdapterConfig
        ? { adapterConfig: input.constraintPreviousAdapterConfig }
        : null,
    );
    return normalizedAdapterConfig;
  }

  async function normalizeRuntimeConfigAdapterConfigsForPersistence(
    companyId: string,
    adapterType: string,
    runtimeConfig: Record<string, unknown>,
    baseAdapterConfig: Record<string, unknown>,
    actor?: { userId?: string | null; agentId?: string | null },
    previous?: {
      adapterType?: string | null;
      runtimeConfig?: unknown;
      // The agent's STORED top-level adapterConfig. `baseAdapterConfig` above
      // is the EFFECTIVE one (request merged over stored), so it cannot answer
      // "was this already on the agent?" on a write that changes it.
      adapterConfig?: Record<string, unknown> | null;
    } | null,
  ): Promise<Record<string, unknown>> {
    const entries = listRuntimeModelProfileAdapterConfigs(runtimeConfig);
    if (entries.length === 0) return runtimeConfig;
    const adapterModelProfiles = await listAdapterModelProfiles(adapterType);

    const normalizedRuntimeConfig = { ...runtimeConfig };
    const modelProfiles = asRecord(runtimeConfig.modelProfiles) ?? {};
    const normalizedModelProfiles = { ...modelProfiles };
    normalizedRuntimeConfig.modelProfiles = normalizedModelProfiles;

    for (const entry of entries) {
      const adapterProfile = adapterModelProfiles.find((profile) => profile.key === entry.profileKey);
      const adapterDefaultConfig = asRecord(adapterProfile?.adapterConfig) ?? {};
      const previousProfileAdapterConfig = previous
        ? asRecord(
          asRecord(asRecord(previous.runtimeConfig)?.modelProfiles)?.[entry.profileKey],
        )?.adapterConfig
        : undefined;
      const normalizedAdapterConfig = await normalizeMediatedAdapterConfigForPersistence({
        companyId,
        adapterType,
        adapterConfig: entry.adapterConfig,
        actor,
        constraintAdapterConfig: {
          ...baseAdapterConfig,
          ...adapterDefaultConfig,
        },
        // `baseAdapterConfig` is merged forward above, so its stored
        // counterpart has to be available to the introduce test. Without it a
        // key that falls through from agent scope reads as introduced by a
        // profile write that never mentioned it (PEN-6586 review).
        constraintPreviousAdapterConfig: previous ? (asRecord(previous.adapterConfig) ?? null) : null,
        // A profile's model is introduced relative to the SAME profile's stored
        // config, not the agent's top-level one.
        previous: previous
          ? { adapterType: previous.adapterType, adapterConfig: asRecord(previousProfileAdapterConfig) ?? null }
          : null,
      });
      normalizedModelProfiles[entry.profileKey] = {
        ...entry.profile,
        adapterConfig: normalizedAdapterConfig,
      };
    }

    return normalizedRuntimeConfig;
  }

  function generateEd25519PrivateKeyPem(): string {
    const { privateKey } = generateKeyPairSync("ed25519");
    return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  }

  function ensureGatewayDeviceKey(
    adapterType: string | null | undefined,
    adapterConfig: Record<string, unknown>,
  ): Record<string, unknown> {
    if (adapterType !== "openclaw_gateway") return adapterConfig;
    const disableDeviceAuth = parseBooleanLike(adapterConfig.disableDeviceAuth) === true;
    if (disableDeviceAuth) return adapterConfig;
    if (asNonEmptyString(adapterConfig.devicePrivateKeyPem)) return adapterConfig;
    return { ...adapterConfig, devicePrivateKeyPem: generateEd25519PrivateKeyPem() };
  }

  function codexLocalAgentHome(companyId: string, agentId: string): string {
    const instanceRoot = resolvePaperclipInstanceRootForAdapter({
      homeDir: asNonEmptyString(process.env.PAPERCLIP_HOME) ?? undefined,
      instanceId: asNonEmptyString(process.env.PAPERCLIP_INSTANCE_ID) ?? undefined,
      env: process.env,
    });
    return path.resolve(instanceRoot, "companies", companyId, "agents", agentId, "codex-home");
  }

  function codexLocalEnvKeyConfigured(value: unknown): boolean {
    if (asEnvBindingString(value)) return true;
    const record = asRecord(value);
    return record?.type === "secret_ref" && typeof record.secretId === "string";
  }

  // codex_local agents inherit whatever Codex login is already on the device
  // (the host's ~/.codex or $CODEX_HOME) by default, so a fresh agent needs no
  // env overrides at all. We only carve out an isolated per-agent CODEX_HOME
  // when the agent sets its own OPENAI_API_KEY, so that key's api-key auth.json
  // does not collide with the shared company home other agents use for the host
  // login. Agents without a key share the host credentials.
  function applyCodexLocalKeyIsolation(
    companyId: string,
    agentId: string,
    adapterType: string | null | undefined,
    adapterConfig: Record<string, unknown>,
  ): Record<string, unknown> {
    if (adapterType !== "codex_local") return adapterConfig;
    const existingEnv = asRecord(adapterConfig.env);
    if (!existingEnv) return adapterConfig;
    if (!codexLocalEnvKeyConfigured(existingEnv.OPENAI_API_KEY)) return adapterConfig;
    if (codexLocalEnvKeyConfigured(existingEnv.CODEX_HOME)) return adapterConfig;
    return {
      ...adapterConfig,
      env: { ...existingEnv, CODEX_HOME: codexLocalAgentHome(companyId, agentId) },
    };
  }

  function applyCreateDefaultsByAdapterType(
    adapterType: string | null | undefined,
    adapterConfig: Record<string, unknown>,
  ): Record<string, unknown> {
    const next = { ...adapterConfig };
    if (adapterType === "codex_local") {
      const hasBypassFlag =
        typeof next.dangerouslyBypassApprovalsAndSandbox === "boolean" ||
        typeof next.dangerouslyBypassSandbox === "boolean";
      if (!hasBypassFlag) {
        next.dangerouslyBypassApprovalsAndSandbox = DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX;
      }
      return ensureGatewayDeviceKey(adapterType, next);
    }
    if (adapterType === "gemini_local" && !asNonEmptyString(next.model)) {
      next.model = DEFAULT_GEMINI_LOCAL_MODEL;
      return ensureGatewayDeviceKey(adapterType, next);
    }
    if (adapterType === "opencode_local" && !asNonEmptyString(next.model)) {
      next.model = DEFAULT_OPENCODE_LOCAL_MODEL;
      return ensureGatewayDeviceKey(adapterType, next);
    }
    if (adapterType === "cursor" && !asNonEmptyString(next.model)) {
      next.model = DEFAULT_CURSOR_LOCAL_MODEL;
    }
    return ensureGatewayDeviceKey(adapterType, next);
  }

  async function assertAdapterConfigConstraints(
    adapterType: string | null | undefined,
    adapterConfig: Record<string, unknown>,
    previous?: { adapterType?: string | null; adapterConfig?: Record<string, unknown> | null } | null,
    // Stored config of an OUTER scope merged into `adapterConfig` by the
    // caller. Consulted by the `claudeCodeVersion` check only — see the note
    // at that call for why the model check must NOT read it.
    inheritedPrevious?: { adapterConfig?: Record<string, unknown> | null } | null,
  ) {
    // PEN-4447: a model id the target adapter does not register is accepted
    // here and then kills the lane at its next pod boot, so refuse it at the
    // write instead. Runs for every adapter that declares a closed registry,
    // and is a no-op for the rest — see adapters/model-validation.ts.
    //
    // `previous` is what the agent already stores. Only an id this write
    // INTRODUCES is refused; one already on the agent is tolerated, so a
    // registry that has since narrowed cannot wedge the agent out of unrelated
    // repairs. Creates pass no `previous`, so everything they set is new.
    const unregisteredModel = await findUnregisteredAdapterModel(adapterType, adapterConfig, previous);
    if (unregisteredModel) {
      throw unprocessable(describeUnregisteredModel(unregisteredModel));
    }
    // PEN-6586: the same shape as the model check above, for
    // `adapterConfig.claudeCodeVersion`. That value is interpolated into the
    // agent Job's shell command, so the adapter's `resolveClaudeCodeVersion`
    // THROWS on anything outside its grammar — correctly, and at the worst
    // possible moment. It was called from exactly one place, while building
    // the Job manifest, and from no write path at all, so a malformed value
    // was accepted at 200 and surfaced as the agent failing to dispatch.
    //
    // Worse than the model case in one respect, which is why it is worth its
    // own guard rather than a note: the agent is the principal that can write
    // this key on itself, and a bricked agent cannot run, so the one actor
    // positioned to notice the fault is the one the fault disables. Refuse at
    // the write, where the caller is still alive to read the refusal.
    //
    // WHICH WRITE PATHS THIS REACHES, enumerated against the call sites rather
    // than from memory (PEN-6586 review). Everything routed through
    // `normalizeMediatedAdapterConfigForPersistence`: agent create, hire, the
    // top-level `PATCH /api/agents/:id` adapterConfig, and each
    // `runtimeConfig.modelProfiles.*.adapterConfig`.
    //
    // ⛔ NOT `POST /agents/:id/config-revisions/:revisionId/rollback`, which
    // restores a stored `adapterConfig` wholesale and reaches neither this
    // check nor the PEN-4447 model check above — so a revision predating a
    // guard can bring back, at 200, a value that guard would refuse. Shared
    // with the model check rather than introduced here, and bounded: once a
    // guard ships, no later revision can be minted carrying a value it
    // refuses, so the exposed set only shrinks. Stated as a decision, not an
    // omission — that route's own comment block enumerates what it does and
    // does not cover for exactly this reason, and a coverage list a reader
    // takes for complete is worse than no list.
    //
    // `previous` is a LIST here and `findUnregisteredAdapterModel`'s is not.
    // On the model-profile path `adapterConfig` is a merge of the agent's
    // top-level config, the adapter's profile default and the profile's own,
    // while `previous` is the profile's stored config alone. `model` is
    // profile-scoped, so that single reference is the right one. This key
    // FALLS THROUGH from agent scope, so testing it against the profile alone
    // reported a stored top-level value as newly introduced and refused
    // `runtimeConfig` writes that never named the key — the wedge the
    // introduce-only test exists to prevent, through another door (PEN-6586
    // review). Give it every scope that fed the merge.
    const inadmissibleVersion = findInadmissibleClaudeCodeVersion(
      adapterConfig,
      [previous, inheritedPrevious],
    );
    if (inadmissibleVersion) {
      throw unprocessable(describeInadmissibleClaudeCodeVersion(inadmissibleVersion));
    }
    if (adapterType !== "opencode_local") return;
    try {
      requireOpenCodeModelId(adapterConfig.model);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw unprocessable(`Invalid opencode_local adapterConfig: ${reason}`);
    }
  }

  function resolveInstructionsFilePath(candidatePath: string, adapterConfig: Record<string, unknown>) {
    const trimmed = candidatePath.trim();
    if (path.isAbsolute(trimmed)) return trimmed;

    const cwd = asNonEmptyString(adapterConfig.cwd);
    if (!cwd) {
      throw unprocessable(
        "Relative instructions path requires adapterConfig.cwd to be set to an absolute path",
      );
    }
    if (!path.isAbsolute(cwd)) {
      throw unprocessable("adapterConfig.cwd must be an absolute path to resolve relative instructions path");
    }
    return path.resolve(cwd, trimmed);
  }

  async function materializeDefaultInstructionsBundleForNewAgent<T extends {
    id: string;
    companyId: string;
    name: string;
    role: string;
    adapterType: string;
    adapterConfig: unknown;
  }>(
    agent: T,
    input?: { files: Record<string, string>; entryFile?: string },
  ): Promise<T> {
    if (!adapterSupportsInstructionsBundle(agent.adapterType)) {
      return agent;
    }

    const adapterConfig = asRecord(agent.adapterConfig) ?? {};
    const requestedFiles = input?.files;
    const hasRequestedFiles = Boolean(requestedFiles) && Object.keys(requestedFiles!).length > 0;
    const hasExplicitInstructionsBundle =
      Boolean(asNonEmptyString(adapterConfig.instructionsBundleMode))
      || Boolean(asNonEmptyString(adapterConfig.instructionsRootPath))
      || Boolean(asNonEmptyString(adapterConfig.instructionsEntryFile))
      || Boolean(asNonEmptyString(adapterConfig.instructionsFilePath))
      || Boolean(asNonEmptyString(adapterConfig.agentsMdPath));
    // A caller-supplied instructionsBundle.files payload must always be materialized, even when
    // adapterConfig already declares instructions* fields (e.g. an adapterConfig template cloned
    // from another agent's role). Otherwise the requested content is silently dropped and the
    // agent is left with bundle metadata pointing at a bundle that was never written.
    if (hasExplicitInstructionsBundle && !hasRequestedFiles) {
      const nextAdapterConfig = { ...adapterConfig };
      const hadLegacyPrompt =
        Object.prototype.hasOwnProperty.call(nextAdapterConfig, "promptTemplate")
        || Object.prototype.hasOwnProperty.call(nextAdapterConfig, "bootstrapPromptTemplate");
      delete nextAdapterConfig.promptTemplate;
      delete nextAdapterConfig.bootstrapPromptTemplate;
      if (!hadLegacyPrompt) return agent;

      const updated = await svc.update(agent.id, { adapterConfig: nextAdapterConfig }, {
        allowPendingApprovalConfigUpdate: true,
      });
      return (updated as T | null) ?? { ...agent, adapterConfig: nextAdapterConfig };
    }

    const files = requestedFiles
      ?? await loadDefaultAgentInstructionsBundle(resolveDefaultAgentInstructionsBundleRole(agent.role));
    const materialized = await instructions.materializeManagedBundle(
      agent,
      files,
      { entryFile: input?.entryFile ?? "AGENTS.md", replaceExisting: false },
    );
    const nextAdapterConfig = { ...materialized.adapterConfig };
    delete nextAdapterConfig.promptTemplate;
    delete nextAdapterConfig.bootstrapPromptTemplate;

    const updated = await svc.update(agent.id, { adapterConfig: nextAdapterConfig }, {
      allowPendingApprovalConfigUpdate: true,
    });
    return (updated as T | null) ?? { ...agent, adapterConfig: nextAdapterConfig };
  }

  function assertNoNewAgentLegacyPromptTemplate(adapterType: string, adapterConfig: Record<string, unknown>) {
    if (!adapterSupportsInstructionsBundle(adapterType)) return;
    if (
      Object.prototype.hasOwnProperty.call(adapterConfig, "promptTemplate")
      || Object.prototype.hasOwnProperty.call(adapterConfig, "bootstrapPromptTemplate")
    ) {
      throw unprocessable(
        "New agents must use instructionsBundle/AGENTS.md instead of adapterConfig.promptTemplate or bootstrapPromptTemplate",
      );
    }
  }

  async function assertCanApplyProtectedAgentChange(
    req: Request,
    targetAgent: { id: string; companyId: string },
    targetKeys: string[],
  ) {
    if (!hasCompanyAccess(req, targetAgent.companyId)) {
      throw notFound("Agent not found");
    }
    assertCompanyAccess(req, targetAgent.companyId);
    const changeScope = { requiresChangeGrant: true };
    const decision = await access.decide({
      actor: req.actor,
      action: "agent_config:update",
      resource: { type: "agent", companyId: targetAgent.companyId, agentId: targetAgent.id },
      scope: changeScope,
    });
    if (decision.allowed) {
      return;
    }

    if (decision.reason === "deny_missing_consent" && req.actor.type === "agent" && targetKeys.length > 0) {
      try {
        await changeConsentGateService(db).assertConsented({
          companyId: targetAgent.companyId,
          actorAgentId: req.actor.agentId,
          actorRunId: req.actor.runId ?? null,
          targetKeys,
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 403) {
          throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
        }
        throw err;
      }

      const consentedDecision = await access.decide({
        actor: req.actor,
        action: "agent_config:update",
        resource: { type: "agent", companyId: targetAgent.companyId, agentId: targetAgent.id },
        scope: { ...changeScope, consentedChange: true },
      });
      if (consentedDecision.allowed) {
        return;
      }
      throw forbidden(consentedDecision.explanation, authorizationDeniedDetails(consentedDecision));
    }

    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  async function assertCanManageInstructionsPath(req: Request, targetAgent: { id: string; companyId: string }) {
    await assertCanApplyProtectedAgentChange(
      req,
      targetAgent,
      [agentInstructionsChangeTargetKey(targetAgent.id)],
    );
  }

  async function assertCanApplyAgentProfileChange(
    req: Request,
    targetAgent: { id: string; companyId: string },
  ) {
    await assertCanApplyProtectedAgentChange(
      req,
      targetAgent,
      [agentProfileChangeTargetKey(targetAgent.id)],
    );
  }

  /**
   * An agent must not be able to change its own instructions path or bundle
   * configuration — that is a rewrite of its own operating instructions.
   *
   * This compares each instructions key the write would persist against the
   * value already stored and refuses only a difference. A presence test is
   * wrong here for the same reason it was wrong for secret bindings: on
   * `PATCH /agents/:id` this guard also runs against the *effective* config,
   * which `resolveRawEffectiveAdapterConfigForPatch` shallow-merges onto the
   * stored config precisely to preserve these keys. Every bundle-managed agent
   * therefore carried its whole `KNOWN_INSTRUCTIONS_BUNDLE_KEYS` set into the
   * guard, so any agent-authored `adapterConfig` write — one naming no
   * instructions key at all, or a verbatim no-op round-trip — was refused with
   * a message listing keys the caller never sent (BLO-32332). There was no
   * request shape that could pass.
   *
   * Check the value that is actually persisted, not just the request: on
   * `PATCH /agents/:id` the persisted config is the output of
   * `syncInstructionsBundleConfigFromFilePath`, which re-derives the bundle
   * keys from `instructionsFilePath` and resolves a relative one against
   * `adapterConfig.cwd` — a key with no agent-actor guard of its own. So that
   * call site runs this guard a second time on the post-sync result.
   *
   * `existingAdapterConfig` is omitted on create and hire, where there is no
   * prior state and every key present is therefore a change. Removal is not
   * checked here: a merge cannot drop a key, and the `replaceAdapterConfig`
   * path that can routes through `assertCanManageInstructionsPath` instead.
   */
  function assertNoAgentInstructionsConfigMutation(
    req: Request,
    adapterConfig: Record<string, unknown> | null | undefined,
    path = "adapterConfig",
    existingAdapterConfig?: Record<string, unknown> | null,
  ) {
    if (req.actor.type !== "agent" || !adapterConfig) return;
    const existing = existingAdapterConfig ?? {};
    const changedSensitiveKeys = KNOWN_INSTRUCTIONS_BUNDLE_KEYS
      .filter((key) => adapterConfig[key] !== undefined
        && JSON.stringify(adapterConfig[key]) !== JSON.stringify(existing[key]))
      .map((key) => `${path}.${key}`);
    if (changedSensitiveKeys.length === 0) return;
    throw forbidden(
      `Agent-authenticated callers cannot modify instructions path or bundle configuration (${changedSensitiveKeys.join(", ")})`,
    );
  }

  function adapterConfigTouchesInstructionsConfig(adapterConfig: Record<string, unknown>) {
    return KNOWN_INSTRUCTIONS_BUNDLE_KEYS.some((key) => adapterConfig[key] !== undefined);
  }

  /**
   * An agent must not be able to create, modify, or remove its own secret
   * bindings (BLO-27991).
   *
   * `PATCH /agents/:id` carrying only `adapterConfig` takes the weak
   * authorization branch (`allow_self`, no change grant), and the sync path it
   * feeds — `syncAgentAdapterEnvBindings` -> `syncSecretRefsForTarget` — only
   * checks that the referenced secret is in the same company. Without this
   * guard any agent can mint a `company_secret_bindings` row pointing at any
   * company secret and have it projected into its own pod, because the runtime
   * re-check (`assertBindingContext`) validates against that very row.
   *
   * This compares the bindings the write would persist against the bindings
   * already stored, and refuses only a difference. A blanket refusal of any
   * request *carrying* a binding is wrong in both directions:
   *
   *  - It 403s the honest round-trip. An agent-facing GET masks only the
   *    top-level `env` map to `***`; a `secret_ref` outside `env`, and every
   *    binding from `redactAgentConfiguration`, comes back as a readable
   *    pointer by design (`redaction.ts`). So read-modify-write does echo
   *    literal bindings, and `stripRedactedEnvBindingsFromAdapterConfig`
   *    restores sentinels only — never a literal pointer.
   *  - It misses removal. `syncSecretRefsForTarget` runs `replaceAll: true`,
   *    so dropping a key deletes its row; the only way past a blanket refusal
   *    is to drop the key, which is itself an unauthorized mutation.
   *
   * `existingAdapterConfig` is omitted on create and hire, where there is no
   * prior state and every binding is therefore a creation. Board and system
   * actors are unaffected, as are the service-internal callers (company-package
   * import, built-in agent reconciler) that bypass this route.
   */
  function assertNoAgentSecretBindingMutation(
    req: Request,
    adapterConfig: Record<string, unknown> | null | undefined,
    path = "adapterConfig",
    existingAdapterConfig?: Record<string, unknown> | null,
  ) {
    if (req.actor.type !== "agent") return;
    const changedPaths = diffAgentAdapterSecretBindings(
      existingAdapterConfig ?? null,
      adapterConfig ?? null,
    );
    if (changedPaths.length === 0) return;
    throw forbidden(
      "Agent-authenticated callers cannot create, modify, or remove secret bindings "
        + `(${changedPaths.map((bindingPath) => `${path}.${bindingPath}`).join(", ")}). `
        + "Secret bindings must be configured by a board actor.",
    );
  }

  /**
   * The adapterConfig a `PATCH /agents/:id` would persist, before server-side
   * normalization: sentinel env values already restored from stored state by
   * the caller, shallow-merged onto the stored config unless the request asked
   * to replace it, then adapter-agnostic and instructions-bundle keys carried
   * over when the adapter type changes.
   *
   * Shared by the agent secret-binding guard and the persistence path so the
   * two cannot drift. A guard that models the merge differently from the writer
   * either refuses honest requests — every omitted key reads as a removal — or
   * misses real ones.
   */
  function resolveRawEffectiveAdapterConfigForPatch(input: {
    existingAdapterConfig: Record<string, unknown>;
    requestedAdapterConfig: Record<string, unknown> | null;
    replaceAdapterConfig: boolean;
    changingAdapterType: boolean;
  }): Record<string, unknown> {
    const { existingAdapterConfig, requestedAdapterConfig } = input;
    let effective = requestedAdapterConfig ?? existingAdapterConfig;
    if (requestedAdapterConfig && !input.changingAdapterType && !input.replaceAdapterConfig) {
      effective = { ...existingAdapterConfig, ...requestedAdapterConfig };
    }
    if (input.changingAdapterType) {
      // Preserve adapter-agnostic keys (env, cwd, etc.) from the existing config
      // when the adapter type changes. Without this, a PATCH that includes
      // adapterConfig but omits these keys would silently drop them.
      for (const key of ADAPTER_AGNOSTIC_KEYS) {
        if (KNOWN_INSTRUCTIONS_BUNDLE_KEY_SET.has(key)) continue;
        if (effective[key] === undefined && existingAdapterConfig[key] !== undefined) {
          effective = { ...effective, [key]: existingAdapterConfig[key] };
        }
      }
      effective = preserveInstructionsBundleConfig(existingAdapterConfig, effective);
    }
    return effective;
  }

  /**
   * An agent must not be able to change the top-level `adapterConfig` keys
   * that decide where its credential lands, at what uid it runs, or off which
   * volume — INCLUDING ON ITSELF (PEN-6188).
   *
   * PEN-5017 pinned these keys against the ISSUE-scope overlay, on the
   * reasoning that "a boundary the constrained principal can decline per-run
   * is not a boundary, it is a default". That pin is taken against AGENT
   * scope, and agent scope is self-writable: `agent_config:update` resolves
   * `allow_self` for an actor patching its own row (`authorization.ts`), with
   * no grant and no consent. So the constrained principal could decline the
   * same boundary one scope up, by the route the pin assumes is operator-only.
   * Measured 2026-11-08: a PEER write is already refused (`deny_no_grant`,
   * needs `agents:configure`); it is the SELF write that was open.
   *
   * Two keys this reaches are worth naming, because neither is obvious from
   * the list: `enableGitHubPublishBroker` is D1's gate, and `image` feeds
   * `brokerImage` in the claude_k8s adapter — the container that holds the
   * GitHub push credential.
   *
   * DIFF-BASED, not a presence test, for the reason `assertNoAgentInstructions
   * ConfigMutation` records above: this also runs against the EFFECTIVE config,
   * which shallow-merges onto the stored one, so every agent carrying a pinned
   * key would otherwise have every `adapterConfig` write refused — including a
   * verbatim no-op round-trip (the BLO-32332 shape).
   *
   * BOTH DIRECTIONS, which is why removal is checked as well as introduction:
   * the adapter reads these with `asBoolean(config.x, false)`, so DELETING a
   * pinned key is how an agent would opt out of a boundary that is on. A
   * `replaceAdapterConfig: true` that drops the key is a change, and is
   * refused.
   *
   * The pinned SET is run-dependent and comes from
   * `agentScopeOnlyConfigKeysFor`, shared with the heartbeat merge rather than
   * copied: the brokered-pod composition keys (`enableDocker`, `dockerImage`)
   * are pinned only when the broker is on at agent scope. It is computed against the STORED config, which is sound because
   * `enableGitHubPublishBroker` is itself unconditionally pinned — an agent
   * cannot move the conditional's own input, so "before" and "after" agree.
   * Consequence worth stating: with the broker off, as the whole fleet is
   * today, only the unconditional keys are refused.
   *
   * `image` IS pinned here now, and only here — PEN-6259. It is refused to an
   * agent actor on the TOP-LEVEL agent `adapterConfig` (`configScope:
   * "agent_row"`, the default) and is deliberately NOT added to
   * `AGENT_SCOPE_ONLY_CONFIG_KEYS`, because the overlay question and the write
   * question have different answers for it: see
   * `agentActorUnwritableConfigKeys`. The hold-back reason this comment used to
   * give — that the operator image-bump path also writes `image` — was measured
   * false on 2026-11-09: `services/agent-image-bump.ts` writes
   * `db.update(agents).set({...})` in-process, so it never passes through this
   * route and this guard cannot reach it.
   */
  function assertNoAgentPinnedAdapterConfigMutation(
    req: Request,
    adapterConfig: Record<string, unknown> | null | undefined,
    path = "adapterConfig",
    existingAdapterConfig?: Record<string, unknown> | null,
    /**
     * Config the PINNED SET is computed from, when that is a different object
     * from the diff baseline. Only the nested model-profile call site passes
     * one; see the note there for why the two cannot be the same object.
     */
    pinnedKeySourceConfig?: Record<string, unknown> | null,
    /**
     * WHICH OBJECT this config is: the agent row's own `adapterConfig`, or one
     * nested under `runtimeConfig.modelProfiles.*`. Not a style flag — it
     * selects the key set, and the two sets genuinely differ (PEN-6259).
     */
    configScope: "agent_row" | "model_profile" = "agent_row",
  ) {
    if (req.actor.type !== "agent" || !adapterConfig) return;
    const existing = existingAdapterConfig ?? {};
    const pinnedKeySource = pinnedKeySourceConfig ?? existing;
    const pinnedKeys = configScope === "agent_row"
      ? agentActorUnwritableConfigKeys(pinnedKeySource)
      : agentScopeOnlyConfigKeysFor(pinnedKeySource);
    const changedPinnedKeys = [...pinnedKeys]
      .filter((key) => JSON.stringify(adapterConfig[key]) !== JSON.stringify(existing[key]))
      .map((key) => `${path}.${key}`);
    if (changedPinnedKeys.length === 0) return;
    throw forbidden(
      "Agent-authenticated callers cannot change adapter configuration keys that are pinned to "
        + `agent scope (${changedPinnedKeys.join(", ")}). `
        + "These decide where the agent's credential lands, what code runs holding it, at what "
        + "uid, and off which volume, so they must be set by a board actor.",
    );
  }

  function assertNoAgentAdapterConfigMutation(
    req: Request,
    adapterConfig: Record<string, unknown>,
    path = "adapterConfig",
    options?: {
      /** Stored config the binding diff is taken against. Omit on create/hire. */
      existingAdapterConfig?: Record<string, unknown> | null;
      /**
       * Config that will actually be persisted, when it differs from the raw
       * request body — a PATCH shallow-merges onto the stored config, so the
       * request alone understates what survives and overstates what is removed.
       */
      effectiveAdapterConfig?: Record<string, unknown> | null;
      /**
       * Config the agent-scope pinned KEY SET is computed from, when that is a
       * different object from `existingAdapterConfig`. Omit everywhere the two
       * coincide (the top-level `adapterConfig` call sites); see the nested
       * model-profile call site for the one place they do not.
       */
      pinnedKeySourceConfig?: Record<string, unknown> | null;
      /**
       * Which object `adapterConfig` is. Defaults to the agent row, which is
       * every call site but the nested model-profile one. See
       * `agentActorUnwritableConfigKeys` for why the distinction is load
       * bearing rather than cosmetic.
       */
      configScope?: "agent_row" | "model_profile";
    },
  ) {
    assertNoAgentInstructionsConfigMutation(
      req,
      adapterConfig,
      path,
      options?.existingAdapterConfig ?? null,
    );
    assertNoAgentSecretBindingMutation(
      req,
      options?.effectiveAdapterConfig ?? adapterConfig,
      path,
      options?.existingAdapterConfig ?? null,
    );
    assertNoAgentHostWorkspaceCommandMutation(
      req,
      [
        ...collectAgentAdapterWorkspaceCommandPaths(
          // As it is stored: a caller that sends back what it read sends some values masked.
          stripRedactedEnvBindingsFromAdapterConfig(adapterConfig, options?.existingAdapterConfig ?? null),
          path,
          options?.existingAdapterConfig,
        ),
        ...collectRemovedCommandPaths<unknown>(
          options?.existingAdapterConfig,
          options?.effectiveAdapterConfig ?? adapterConfig,
          (config) => collectAgentAdapterWorkspaceCommandPaths(config, path),
        ),
      ],
    );
    // Reads the EFFECTIVE config for the same reason the secret-binding guard
    // above does: a PATCH shallow-merges, so the request body alone overstates
    // what this write removes.
    assertNoAgentPinnedAdapterConfigMutation(
      req,
      options?.effectiveAdapterConfig ?? adapterConfig,
      path,
      options?.existingAdapterConfig ?? null,
      options?.pinnedKeySourceConfig ?? null,
      options?.configScope ?? "agent_row",
    );
  }

  function summarizeAgentUpdateDetails(patch: Record<string, unknown>) {
    const changedTopLevelKeys = Object.keys(patch).sort();
    const details: Record<string, unknown> = { changedTopLevelKeys };

    const adapterConfigPatch = asRecord(patch.adapterConfig);
    if (adapterConfigPatch) {
      details.changedAdapterConfigKeys = Object.keys(adapterConfigPatch).sort();
    }

    const runtimeConfigPatch = asRecord(patch.runtimeConfig);
    if (runtimeConfigPatch) {
      details.changedRuntimeConfigKeys = Object.keys(runtimeConfigPatch).sort();
    }

    return details;
  }

  function buildUnsupportedSkillSnapshot(
    adapterType: string,
    desiredSkillEntries: AgentDesiredSkillEntry[] = [],
  ): AgentSkillSnapshot {
    const desiredSkills = desiredSkillEntries.map((entry) => entry.key);
    return {
      adapterType,
      supported: false,
      mode: "unsupported",
      desiredSkills,
      desiredSkillEntries,
      entries: [],
      warnings: ["This adapter does not implement skill sync yet."],
    };
  }

  function normalizeDesiredSkillSelections(
    requestedDesiredSkills: Array<string | AgentDesiredSkillEntry> | undefined,
  ): AgentDesiredSkillEntry[] | undefined {
    if (!requestedDesiredSkills) return undefined;
    const out = new Map<string, AgentDesiredSkillEntry>();
    for (const value of requestedDesiredSkills) {
      const entry = typeof value === "string"
        ? { key: value.trim(), versionId: null }
        : { key: value.key.trim(), versionId: value.versionId ?? null };
      if (!entry.key || out.has(entry.key)) continue;
      out.set(entry.key, entry);
    }
    return Array.from(out.values());
  }

  // Legacy hardcoded set — used as fallback when adapter module does not
  // declare requiresMaterializedRuntimeSkills explicitly.
  const LEGACY_MATERIALIZED_SKILLS_SET = new Set([
    "cursor",
    "gemini_local",
    "opencode_local",
    "pi_local",
  ]);

  function shouldMaterializeRuntimeSkillsForAdapter(adapterType: string) {
    const adapter = findActiveServerAdapter(adapterType);
    if (adapter?.requiresMaterializedRuntimeSkills !== undefined) {
      return adapter.requiresMaterializedRuntimeSkills;
    }
    return LEGACY_MATERIALIZED_SKILLS_SET.has(adapterType);
  }

  async function buildRuntimeSkillConfig(
    companyId: string,
    adapterType: string,
    config: Record<string, unknown>,
    options: {
      materializeMissing?: boolean;
    } = {},
  ) {
    const preference = readPaperclipSkillSyncPreference(config);
    const runtimeSkillEntries = await companySkills.listRuntimeSkillEntries(companyId, {
      materializeMissing: options.materializeMissing
        ?? shouldMaterializeRuntimeSkillsForAdapter(adapterType),
      versionSelections: skillVersionSelectionMap(preference.desiredSkillEntries),
    });
    return {
      ...config,
      paperclipRuntimeSkills: runtimeSkillEntries,
    };
  }

  /**
   * The desired-skill keys an agent already carries in its persisted config.
   *
   * An unresolvable key cannot be canonicalized — it matches no library row, so
   * there is nothing to canonicalize it against. A trimmed exact compare against
   * the stored keys is therefore both the only comparison available and the
   * correct one: it answers "did *this* write introduce the key?", which is the
   * distinction the reject-vs-tolerate rule turns on. `readPaperclipSkillSyncPreference`
   * already trims, so both sides of the compare are normalized identically.
   */
  function storedDesiredSkillKeys(adapterConfig: unknown): Set<string> {
    const config = asRecord(adapterConfig);
    if (!config) return new Set<string>();
    return new Set(readPaperclipSkillSyncPreference(config).desiredSkills);
  }

  /**
   * Reject desired-skill keys that this write *introduces* and that resolve to
   * no company-skill row, while continuing to tolerate keys the agent already
   * carried (BLO-7991).
   *
   * Both halves matter. Tolerating everything is how `garrytan/gstack/design-shotgun`
   * — a key that named a catalog entry which never existed, because the skill was
   * published upstream five days after the catalog's pinned import ref — was
   * accepted in silence and then simply failed to materialize at pod start, with
   * no error on any surface. Tolerating *nothing* is worse: a key whose library
   * row was deleted after the fact would 422 every subsequent save, so the agent
   * could neither run nor have the offending key removed, since removing it takes
   * a successful write. Splitting on "introduced by this write" keeps stale keys
   * visible and removable and still fails the never-resolvable case at the point
   * where the caller is present to fix it.
   */
  function assertNoUnresolvableNewDesiredSkills(
    unresolvedKeys: readonly string[],
    previouslyDesiredKeys: ReadonlySet<string>,
  ) {
    const introduced = unresolvedKeys
      .filter((key) => !previouslyDesiredKeys.has(key))
      .sort();
    if (introduced.length === 0) return;
    throw unprocessable(
      `Unknown desired skill${introduced.length > 1 ? "s" : ""}: ${introduced.join(", ")}. `
      + "No matching skill exists in this company's library — import the skill first "
      + "(POST /api/companies/:companyId/skills/import), then set it as desired.",
    );
  }

  async function resolveDesiredSkillAssignment(
    companyId: string,
    adapterType: string,
    adapterConfig: Record<string, unknown>,
    requestedDesiredSkills: AgentDesiredSkillEntry[] | undefined,
    options: {
      tolerateUnknownDesiredSkills?: boolean;
      /**
       * Keys the agent already carries. When supplied alongside
       * `tolerateUnknownDesiredSkills`, tolerance narrows to exactly these —
       * anything else unresolvable is a newly-introduced dangling key and is
       * rejected instead of silently persisted.
       */
      previouslyDesiredKeys?: ReadonlySet<string>;
    } = {},
  ) {
    if (!requestedDesiredSkills) {
      return {
        adapterConfig,
        desiredSkills: null as string[] | null,
        desiredSkillEntries: null as AgentDesiredSkillEntry[] | null,
        runtimeSkillEntries: null as Awaited<ReturnType<typeof companySkills.listRuntimeSkillEntries>> | null,
      };
    }

    const { resolved: resolvedRequestedSkillEntries, unresolved: unresolvedDesiredSkillKeys } =
      await companySkills.resolveRequestedSkillEntries(companyId, requestedDesiredSkills, {
        tolerateUnknownReferences: options.tolerateUnknownDesiredSkills,
      });
    if (options.previouslyDesiredKeys) {
      assertNoUnresolvableNewDesiredSkills(
        unresolvedDesiredSkillKeys,
        options.previouslyDesiredKeys,
      );
    }
    // Runtime materialization + version selection only ever consider skills that
    // actually resolve to the company library; stale keys can't be materialized.
    const runtimeSkillEntries = await companySkills.listRuntimeSkillEntries(companyId, {
      materializeMissing: shouldMaterializeRuntimeSkillsForAdapter(adapterType),
      versionSelections: skillVersionSelectionMap(resolvedRequestedSkillEntries),
    });
    const requiredSkills = runtimeSkillEntries
      .filter((entry) => entry.required)
      .map((entry) => entry.key);
    const desiredSkillEntries: AgentDesiredSkillEntry[] = [
      ...requiredSkills.map((key) => ({ key, versionId: null })),
      ...resolvedRequestedSkillEntries,
      ...unresolvedDesiredSkillKeys.map((key) => ({ key, versionId: null })),
    ].filter((entry, index, entries) =>
      entries.findIndex((candidate) => candidate.key === entry.key) === index
    );
    const desiredSkills = desiredSkillEntries.map((entry) => entry.key);

    return {
      adapterConfig: writePaperclipSkillSyncPreference(adapterConfig, desiredSkillEntries),
      desiredSkills,
      desiredSkillEntries,
      runtimeSkillEntries,
    };
  }

  /**
   * The PEER projection: what an actor sees of an agent whose configuration it
   * is not entitled to read. Callers must not apply it to the viewer's own row
   * — `GET /agents/:id` exempts self and the company list now does too
   * (PEN-4775).
   *
   * It DROPS both config objects rather than redacting them. That is a
   * different mechanism from `redactAgentSecrets`, which keeps the shape and
   * masks the values; a fix to one is not a fix to the other, which is how
   * PEN-2839 (under-redaction) and PEN-4775 (over-strip) came to sit on the
   * same two fields pointing opposite ways.
   *
   * Whether the peer rule should exist at all is SETTLED: PEN-5228 ruled KEEP
   * THE WITHHOLD, on the ground that `agent_config:read` and
   * `agent_config:update` are governed by the identical grant pair
   * (`agents:configure` or `agents:suggest-changes`), so a non-holder's `{}` is
   * the read side matching the write side rather than an over-correction.
   *
   * That row is NOT PEN-3206, and the difference has cost readers twice. PEN-3206
   * ruled on `project_workspaces.metadata.runtimeConfig` behind
   * `workspace_runtime:read` — a different column, gate and projection that
   * merely shares a name. See docs/security/agent-config-read-model.md.
   *
   * ## What this helper GOVERNS, and what it does not (PEN-5232)
   *
   * The boundary is `inside vs outside the spread`, NOT `config vs not-config`
   * — and reading it the second way is how an unreviewed disclosure survived
   * in this response for as long as it did.
   *
   * GOVERNED: every column on the agent row, because they all arrive through
   * `{...agent}`. That includes columns this helper passes through UNTOUCHED —
   * `orgChainHealth`, `permissions`, and `budgetMonthlyCents` /
   * `spentMonthlyCents` (PEN-4775 §6 owns those two; untouched here in either
   * direction). Being governed is not being withheld.
   *
   * NOT GOVERNED: `chainOfCommand` and `access`, which `buildAgentDetail`
   * attaches as SIBLINGS of this spread. This helper never sees them. `access`
   * is narrowed by `buildAgentAccessState`'s own restricted arm, and
   * `buildAgentDetail` declares that withhold in `withheldFields`; neither is
   * anything this function can enforce.
   *
   * So this is a TWO-KEY projection on the agent row, not a general peer
   * boundary. Any field attached beside it is outside it and reaches a peer by
   * default unless its own composer narrows it — which is the trap worth
   * naming, because it is the one that was walked into.
   */
  function redactForRestrictedAgentView(agent: Awaited<ReturnType<typeof svc.getById>>) {
    if (!agent) return null;
    return {
      ...agent,
      adapterConfig: {},
      runtimeConfig: {},
      // This is the LOWER-privilege projection — it withholds both config
      // columns outright — yet it spread `metadata` exactly as stored, so a
      // caller denied every config byte still received the open bag beside it
      // (PEN-3726).
      //
      // Assigned unconditionally, unlike the `"metadata" in agent` guard on
      // `redactAgentSecrets`: that helper is generic over any `T` that MIGHT
      // carry the column and must not add one, whereas this takes a concrete
      // agent row where the column always exists. The visible difference is
      // only for an absent/`undefined` metadata, which becomes `null` here —
      // unreachable from `svc.getById`, and the fail-closed direction anyway.
      metadata: containAgentMetadata(agent.metadata),
      // Withheld-is-not-absent (PEN-5230). Emitted ONLY on this arm, so their
      // absence on a `redactAgentSecrets` response is itself the signal that
      // nothing was withheld. Both are module constants — see the block on
      // `WITHHELD_AGENT_CONFIG_FIELDS` for why they must not become computed.
      withheldFields: [...WITHHELD_AGENT_CONFIG_FIELDS],
      withheldByAction: WITHHELD_AGENT_CONFIG_ACTION,
    };
  }

  function redactAgentConfiguration(
    agent: Awaited<ReturnType<typeof svc.getById>>,
    viewer?: AgentWorkspaceCommandViewer,
  ) {
    if (!agent) return null;
    return {
      id: agent.id,
      companyId: agent.companyId,
      name: agent.name,
      role: agent.role,
      title: agent.title,
      status: agent.status,
      reportsTo: agent.reportsTo,
      adapterType: agent.adapterType,
      adapterConfig: containAgentConfig(agent.adapterConfig, viewer) ?? null,
      runtimeConfig: containAgentConfig(agent.runtimeConfig, viewer) ?? null,
      permissions: agent.permissions,
      updatedAt: agent.updatedAt,
    };
  }

  /**
   * Contain the WHOLE snapshot, not three named fields.
   *
   * This used to spread the stored row and override `adapterConfig`,
   * `runtimeConfig` and `metadata`. That list is complete for the shape
   * `buildConfigSnapshot` emits today, so it did not leak — but it fails open
   * the moment a config-bearing field is added to the snapshot and this line is
   * not revisited in the same commit. It is the same drift that produced doors
   * #12 and #13 on PEN-2370, where a projection's withholding list was correct
   * when written and silently stopped covering what it projected.
   *
   * The stakes here are higher than for a live-agent read, because the row this
   * projects is stored *pre-redaction* by `buildConfigSnapshot`, which uses the
   * name-based `sanitizeRecord` rather than the structural one — so an
   * ordinary-keyed value like `env.FOO` is genuinely at rest in the clear and
   * this projection is the only thing masking it on the way out.
   *
   * `redactAgentConfigPayload` recurses, so an `env`/`headers` map or a
   * `{type:"plain",value}` binding is masked at any depth under any parent key,
   * including one added after this comment was written. That also closes an
   * array-shaped hole in the old `metadata` branch: `typeof x === "object"` is
   * true for an array, and `redactAgentConfigPayload` returns a non-plain-object
   * argument unchanged, so an array-valued `metadata` was passed through
   * verbatim. `sanitizeValue` maps arrays element-wise.
   *
   * Note the polarity of `redactAgentConfiguration` directly above: it
   * enumerates its output, so a new agent column cannot ship by accident. Same
   * material, same file — these two should share a default, and now do.
   */
  function redactRevisionSnapshot(
    snapshot: unknown,
    viewer?: AgentWorkspaceCommandViewer,
  ): Record<string, unknown> {
    // Gate on `isPlainObject`, NOT the local `asRecord`. `asRecord` admits any
    // non-null non-array object, while `redactAgentConfigPayload` sanitizes only
    // plain objects and otherwise returns its argument *by reference*
    // (`redaction.ts`). Admitting on the wider test would let a foreign-prototype
    // snapshot through uncontained: `contained` would BE `record`, the spread
    // would emit it verbatim, and the three lines below would only be reshaping.
    // Not reachable from today's callers — both snapshots come from `jsonb` via
    // `JSON.parse`, which always yields `Object.prototype` objects — but a
    // containment function resting on an unstated assumption about the shape it
    // is handed is the exact defect class this function exists to close, so the
    // admit gate and the sanitize gate share one predicate instead.
    if (!isPlainObject(snapshot)) return {};
    // `?? {}` is a type narrowing, not a live branch: `containAgentConfig`
    // returns `undefined` only for a non-object, which the gate above has
    // already excluded.
    const contained = containAgentConfig(snapshot, viewer) ?? {};
    // ⚠️ RESHAPE WHAT WAS STORED; DO NOT MANUFACTURE WHAT WAS NOT (PEN-5321).
    //
    // These three lines used to run unconditionally, so a snapshot that never
    // carried `runtimeConfig` was answered with `runtimeConfig: {}` — and `{}`
    // is a LEGAL STORED VALUE for that column. Not every revision stores a full
    // row: `patchAgentImage` (`services/agent-image-bump.ts`) writes a PARTIAL
    // snapshot naming only the column it changed, and on a long-lived seat its
    // rows are the overwhelming majority — 1331 of 1341 on `Ceo`, 1302 of 1324
    // on `Cto`. Every one of them arrived advertising an empty runtime config
    // the writer had never looked at, which is indistinguishable from an agent
    // whose heartbeat override is genuinely empty. That read cost a real false
    // conclusion on PEN-5321 — an "untracked write" on a seat that had none.
    //
    // Identify that population by SHAPE (`changedKeys`), never by the `source`
    // label: `source` is free-form caller text — the bump route takes it from
    // the request body and suffixes `@<buildSha>` — so the same writer's rows
    // land under many labels (four on `Cto`) and no equality filter catches
    // them all. See the doc's rule 2.
    //
    // This is the same withheld-is-not-absent hazard PEN-5230 closed on
    // `redactForRestrictedAgentView`, one surface out, but the CAUSE differs
    // and so does the remedy. There the `{}` was a REDACTION, the reader's
    // entitlement was the missing fact, and the fix was a constant
    // `withheldFields` marker. Here nothing is withheld from anybody: the fact
    // the response was missing is *what the WRITE covered*, which the row
    // already states in `changedKeys`. So the repair is not another marker —
    // it is to stop fabricating a key the snapshot does not have, and let
    // absent mean absent. See `docs/security/agent-config-read-model.md`
    // § "`config-revisions` is not a complete audit".
    //
    // CONTAINMENT IS UNCHANGED, and that is the part to preserve under any
    // later edit. The gate added here is PRESENCE ONLY; the value gate stays
    // `isPlainObject`, so a present-but-non-plain config is still replaced with
    // `{}` rather than emitted uncontained, exactly as before. Gating on
    // `contained` rather than on `snapshot` is deliberate: this function emits
    // `contained`, so asking the question of the object it does not emit would
    // reintroduce `undefined` for any key a future redactor drops.
    const stored = (key: string) => Object.prototype.hasOwnProperty.call(contained, key);
    const projected: Record<string, unknown> = { ...contained };
    delete projected.pluginOverride; // bookkeeping for the plugin host's clear
    if (stored("adapterConfig")) {
      projected.adapterConfig = isPlainObject(contained.adapterConfig) ? contained.adapterConfig : {};
    }
    if (stored("runtimeConfig")) {
      projected.runtimeConfig = isPlainObject(contained.runtimeConfig) ? contained.runtimeConfig : {};
    }
    if (stored("metadata")) {
      // `metadata` gets the shared fail-closed rule rather than its own copy:
      // `keepSanitizedAgentMetadata` is the single definition of what an
      // already-sanitized `metadata` may become, so this path and the two
      // spread-based redactors cannot drift apart on the same column.
      projected.metadata = keepSanitizedAgentMetadata(contained.metadata);
    }
    return projected;
  }

  // ⚠️ FAIL-OPEN BY CONSTRUCTION. This SPREADS `...revision` and masks exactly
  // two columns, so every other column on `agent_config_revisions` ships
  // verbatim and any column added later ships to this caller set BY DEFAULT —
  // nobody has to decide to disclose it. That is the opposite polarity to
  // `redactAgentConfiguration`, which ENUMERATES what it returns and therefore
  // withholds a new column until someone adds it.
  //
  // So: adding a column to `agent_config_revisions` is a disclosure decision
  // taken HERE, whether or not you come to this file. If the new column can
  // carry a secret, a credential, a command line, or anything else the
  // restricted projection withholds, mask it below or convert this function to
  // an enumerated projection first.
  //
  // The same warning sits at the `/config-revisions` list call site, which is
  // where it was originally written (PEN-5231). It is repeated on the
  // definition because that is the end a column author actually opens: the
  // call-site copy is only read by someone already thinking about readership,
  // and a reader who arrives here sees seven lines with no hazard in them.
  //
  // Do not widen the readership of a spread-based projection without changing
  // it to an enumerated one first.
  function redactConfigRevision(
    revision: Record<string, unknown> & { beforeConfig: unknown; afterConfig: unknown },
    viewer?: AgentWorkspaceCommandViewer,
  ) {
    return {
      ...revision,
      beforeConfig: redactRevisionSnapshot(revision.beforeConfig, viewer),
      afterConfig: redactRevisionSnapshot(revision.afterConfig, viewer),
    };
  }

  function toLeanOrgNode(node: Record<string, unknown>): Record<string, unknown> {
    const reports = Array.isArray(node.reports)
      ? (node.reports as Array<Record<string, unknown>>).map((report) => toLeanOrgNode(report))
      : [];
    return {
      id: String(node.id),
      name: String(node.name),
      role: String(node.role),
      status: String(node.status),
      reports,
    };
  }

  router.param("id", async (req, _res, next, rawId) => {
    try {
      req.params.id = await normalizeAgentReference(req, String(rawId));
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get("/companies/:companyId/adapters/:type/models", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const type = assertKnownAdapterType(req.params.type as string);
    const refresh = typeof req.query.refresh === "string"
      ? ["1", "true", "yes"].includes(req.query.refresh.toLowerCase())
      : false;
    const environmentId = asNonEmptyString(req.query.environmentId);
    const environment = environmentId ? await environmentsSvc.getById(environmentId) : null;
    if (environmentId && !environment) {
      res.status(404).json({ error: "Environment not found" });
      return;
    }
    if (type === "opencode_local" && environment && environment.driver !== "local") {
      const adapter = requireServerAdapter(type);
      res.json(adapter.models ?? []);
      return;
    }
    const models = refresh
      ? await refreshAdapterModels(type)
      : await listAdapterModels(type);
    res.json(models);
  });

  router.get("/companies/:companyId/adapters/:type/model-profiles", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const type = assertKnownAdapterType(req.params.type as string);
    const profiles = await listAdapterModelProfiles(type);
    res.json(profiles);
  });

  router.get("/companies/:companyId/adapters/:type/detect-model", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const type = assertKnownAdapterType(req.params.type as string);

    const detected = await detectAdapterModel(type);
    res.json(detected);
  });

  router.post(
    "/companies/:companyId/adapters/:type/test-environment",
    validate(testAdapterEnvironmentSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const type = assertKnownAdapterType(req.params.type as string);
      await assertCanCreateAgentsForCompany(req, companyId);

      const inputAdapterConfig =
        (req.body?.adapterConfig ?? {}) as Record<string, unknown>;
      // The adapter acts on this config inside the server, so the same keys are board-only here.
      assertNoAgentPinnedAdapterConfigMutation(req, inputAdapterConfig);
      assertNoAgentHostExecutionChange(req, null, { adapterType: type, adapterConfig: inputAdapterConfig });
      const adapter = requireServerAdapter(type);
      const requestedEnvironmentId =
        typeof req.body?.environmentId === "string" && req.body.environmentId.trim().length > 0
          ? (req.body.environmentId as string)
          : null;
      const normalizedAdapterConfig = await secretsSvc.normalizeAdapterConfigForPersistence(
        companyId,
        inputAdapterConfig,
        { strictMode: strictSecretsMode, adapterType: type },
      );
      const { config: runtimeAdapterConfig } = await secretsSvc.resolveAdapterConfigForRuntime(
        companyId,
        normalizedAdapterConfig,
        undefined,
        { adapterType: type },
      );

      const { executionTarget, environmentName, fallbackChecks, sandboxIdentityCheck, release } =
        await resolveAdapterTestExecutionContext({
          companyId,
          adapterType: type,
          environmentId: requestedEnvironmentId,
        });

      let releaseStatus: "released" | "failed" = "released";
      try {
        // If the caller explicitly selected an environment, never fall back to
        // probing the host when we couldn't resolve that environment's
        // execution target. Surface the diagnostic checks instead.
        if (requestedEnvironmentId && !executionTarget && fallbackChecks.length > 0) {
          const status: AdapterEnvironmentTestResult["status"] = fallbackChecks.some((c) => c.level === "error")
            ? "fail"
            : fallbackChecks.some((c) => c.level === "warn")
              ? "warn"
              : "pass";
          if (status === "fail") releaseStatus = "failed";
          const synthesized: AdapterEnvironmentTestResult = {
            adapterType: type,
            status,
            checks: fallbackChecks,
            testedAt: new Date().toISOString(),
          };
          res.json(synthesized);
          return;
        }

        const result = await adapter.testEnvironment({
          companyId,
          adapterType: type,
          config: runtimeAdapterConfig,
          executionTarget,
          environmentName,
        });

        if (result.status === "fail") releaseStatus = "failed";
        res.json({
          ...result,
          checks: sandboxIdentityCheck ? [sandboxIdentityCheck, ...result.checks] : result.checks,
        });
      } catch (err) {
        releaseStatus = "failed";
        throw err;
      } finally {
        await release(releaseStatus);
      }
    },
  );

  router.get("/agents/:id/skills", async (req, res) => {
    const id = req.params.id as string;
    const agent = await svc.getById(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    // SUBJECT-scoped, and this one has a concrete diff-prep reason the
    // revision routes above do not (PEN-5231, PEN-5228 ruling §B).
    //
    // `reflection-coach` is the ONLY principal granted `agents:suggest-changes`
    // anywhere in this repo's defaults (`BUILT_IN_AGENT_DEFAULT_GRANTS`), and
    // step 1 of its bundled skill calls exactly this route on the agent it is
    // about to propose a diff for. Putting this back on a `company` resource
    // would hand that shipped workflow a 403 on its first request — i.e. it
    // would break the one caller the suggest tier exists to serve.
    //
    // The `allow_self` consequence here is inert: the material is the actor's
    // own assigned skill list, which it already carries in its own prompt.
    await assertCanReadConfigurations(req, agent.companyId, agent.id);

    const adapter = findActiveServerAdapter(agent.adapterType);
    if (!adapter?.listSkills) {
      const preference = readPaperclipSkillSyncPreference(
        agent.adapterConfig as Record<string, unknown>,
      );
      const runtimeSkillEntries = await companySkills.listRuntimeSkillEntries(agent.companyId, {
        materializeMissing: false,
        versionSelections: skillVersionSelectionMap(preference.desiredSkillEntries),
      });
      const requiredSkills = runtimeSkillEntries.filter((entry) => entry.required).map((entry) => entry.key);
      const desiredSkillEntries = [
        ...requiredSkills.map((key) => ({ key, versionId: null })),
        ...preference.desiredSkillEntries,
      ].filter((entry, index, entries) => entries.findIndex((candidate) => candidate.key === entry.key) === index);
      res.json(buildUnsupportedSkillSnapshot(agent.adapterType, desiredSkillEntries));
      return;
    }

    const { config: runtimeConfig } = await secretsSvc.resolveAdapterConfigForRuntime(
      agent.companyId,
      agent.adapterConfig,
      undefined,
      { adapterType: agent.adapterType, skipUserSecrets: true },
    );
    const runtimeSkillConfig = await buildRuntimeSkillConfig(
      agent.companyId,
      agent.adapterType,
      runtimeConfig,
      { materializeMissing: false },
    );
    const snapshot = await adapter.listSkills({
      agentId: agent.id,
      companyId: agent.companyId,
      adapterType: agent.adapterType,
      config: runtimeSkillConfig,
    });
    res.json(snapshot);
  });

  router.post(
    "/agents/:id/skills/sync",
    validate(agentSkillSyncSchema),
    async (req, res) => {
      const id = req.params.id as string;
      const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
      if (!agent) return;
      await assertCanUpdateAgent(req, agent);

      const requestedSkills = normalizeDesiredSkillSelections(req.body.desiredSkills);
      const {
        adapterConfig: nextAdapterConfig,
        desiredSkills,
        desiredSkillEntries,
        runtimeSkillEntries,
      } = await resolveDesiredSkillAssignment(
        agent.companyId,
        agent.adapterType,
        agent.adapterConfig as Record<string, unknown>,
        requestedSkills,
        // Toggling a resolvable skill must not fail just because the agent
        // already carries stale desired keys (e.g. a skill removed from the
        // library). Preserve those keys so they remain visible/removable —
        // but scope that tolerance to the keys already stored, so this write
        // cannot introduce a brand-new dangling key (BLO-7991).
        {
          tolerateUnknownDesiredSkills: true,
          previouslyDesiredKeys: storedDesiredSkillKeys(agent.adapterConfig),
        },
      );
      if (!desiredSkills || !desiredSkillEntries || !runtimeSkillEntries) {
        throw unprocessable("Skill sync requires desiredSkills.");
      }
      const actor = getActorInfo(req);
      const updated = await svc.update(agent.id, {
        adapterConfig: nextAdapterConfig,
      }, {
        recordRevision: {
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
          source: "skill-sync",
        },
      });
      if (!updated) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }

      const adapter = findActiveServerAdapter(updated.adapterType);
      const { config: runtimeConfig } = await secretsSvc.resolveAdapterConfigForRuntime(
        updated.companyId,
        updated.adapterConfig,
        undefined,
        { adapterType: updated.adapterType, skipUserSecrets: true },
      );
      const runtimeSkillConfig = {
        ...runtimeConfig,
        paperclipRuntimeSkills: runtimeSkillEntries,
      };
      const snapshot = adapter?.syncSkills
        ? await adapter.syncSkills({
            agentId: updated.id,
            companyId: updated.companyId,
            adapterType: updated.adapterType,
            config: runtimeSkillConfig,
          }, desiredSkills)
        : adapter?.listSkills
          ? await adapter.listSkills({
              agentId: updated.id,
              companyId: updated.companyId,
              adapterType: updated.adapterType,
              config: runtimeSkillConfig,
            })
          : buildUnsupportedSkillSnapshot(updated.adapterType, desiredSkillEntries);

      await logActivity(db, {
        companyId: updated.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "agent.skills_synced",
        entityType: "agent",
        entityId: updated.id,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        details: {
          adapterType: updated.adapterType,
          desiredSkills,
          desiredSkillEntries,
          mode: snapshot.mode,
          supported: snapshot.supported,
          entryCount: snapshot.entries.length,
          warningCount: snapshot.warnings.length,
        },
      });

      res.json(snapshot);
    },
  );

  router.get("/companies/:companyId/agents", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const unsupportedQueryParams = Object.keys(req.query).sort();
    if (unsupportedQueryParams.length > 0) {
      res.status(400).json({
        error: `Unsupported query parameter${unsupportedQueryParams.length === 1 ? "" : "s"}: ${unsupportedQueryParams.join(", ")}`,
      });
      return;
    }
    const result = await filterAgentsForActor(req, await svc.list(companyId));
    const canReadConfigs = await actorCanReadConfigurationsForCompany(req, companyId);
    // PEN-5225: `agent_config:read` admits the row; `workspace_runtime:read` decides whether the
    // host-executed workspace command strings INSIDE it are disclosed. Two gates, not one — the
    // second is unreachable by any agent (PEN-2852), which is the whole point.
    const workspaceCommandViewer = await resolveWorkspaceRuntimeViewer(access, req, companyId);
    if (canReadConfigs || req.actor.type === "board") {
      res.json(result.map((agent) => redactAgentSecrets(agent, workspaceCommandViewer)));
      return;
    }
    // `redactForRestrictedAgentView` answers the PEER question — "may this
    // actor see SOMEONE ELSE'S config?" — so applying it to every row swept up
    // the viewer's own row as well (PEN-4775). `GET /agents/:id` exempts self
    // one call earlier (`canReadSensitiveDetail = isSelf ? true : ...`), so the
    // same viewer read its own `adapterConfig`/`runtimeConfig` from the detail
    // route and `{}` for that same row from this one. That is a contradiction
    // within a single (viewer, subject) pair, and no answer to the peer-read
    // policy question (ruled on PEN-5228) can make both sides right — which is why
    // this is fixed here and the peer rule is left exactly as it was.
    //
    // An earlier revision justified this with "a seat holding
    // `tools:manage_runtime` can WRITE a peer's `runtimeConfig` but could not
    // read back its own row". That is FALSE on both limbs and is struck rather
    // than repointed (PEN-5228 §4). `tools:manage_runtime` has four non-test
    // call sites — `routes/tool-access.ts` and three in `routes/tool-gateway.ts`
    // — all of which go through `assertBoardToolPermission` /
    // `assertBoardPermission`, both of which call `assertBoard(req)` FIRST and
    // then check the key against a `"user"` principal, so no agent actor can
    // exercise it anywhere. And it guards the tool-gateway runtime-SLOT
    // lifecycle, never the `agents.runtime_config` column; the string does not
    // appear in `services/authorization.ts` at all. It is the fourth distinct
    // thing named `runtime*` in this family. The real cost stands without it:
    // one viewer read its own config from the detail route and `{}` for the
    // same row here.
    //
    // Gated on the STANDARD trust preset so the exemption cannot widen the
    // low-trust self view. `agent_config:read` is an unconditional
    // `deny_low_trust_boundary` in `services/authorization.ts`, and the detail
    // route answers a low-trust self with `buildLowTrustSelfView` — a shape
    // that carries no config at all. A low-trust actor therefore keeps the
    // restricted row here, which is both the fail-closed direction and the one
    // that stays consistent with the detail route.
    const selfAgentId = req.actor.type === "agent" ? req.actor.agentId ?? null : null;
    const selfRow = selfAgentId
      ? result.find((agent) => agent.id === selfAgentId) ?? null
      : null;
    const selfTrustPreset = selfRow ? await resolveAgentSelfTrustPreset(req, selfRow) : null;
    const selfRowId = selfTrustPreset?.kind === "standard" ? selfAgentId : null;
    res.json(result.map((agent) => (
      agent.id === selfRowId
        ? redactAgentSecrets(agent, workspaceCommandViewer)
        : redactForRestrictedAgentView(agent)
    )));
  });

  router.get("/instance/scheduler-heartbeats", async (req, res) => {
    assertInstanceAdmin(req);

    const rows = await db
      .select({
        id: agentsTable.id,
        companyId: agentsTable.companyId,
        agentName: agentsTable.name,
        role: agentsTable.role,
        title: agentsTable.title,
        status: agentsTable.status,
        adapterType: agentsTable.adapterType,
        runtimeConfig: agentsTable.runtimeConfig,
        lastHeartbeatAt: agentsTable.lastHeartbeatAt,
        companyName: companies.name,
        companyIssuePrefix: companies.issuePrefix,
      })
      .from(agentsTable)
      .innerJoin(companies, eq(agentsTable.companyId, companies.id))
      .orderBy(companies.name, agentsTable.name);

    const items: InstanceSchedulerHeartbeatAgent[] = rows
      .map((row) => {
        const policy = parseSchedulerHeartbeatPolicy(row.runtimeConfig);
        const statusEligible =
          row.status !== "paused" &&
          row.status !== "terminated" &&
          row.status !== "pending_approval";

        return {
          id: row.id,
          companyId: row.companyId,
          companyName: row.companyName,
          companyIssuePrefix: row.companyIssuePrefix,
          agentName: row.agentName,
          agentUrlKey: deriveAgentUrlKey(row.agentName, row.id),
          role: row.role as InstanceSchedulerHeartbeatAgent["role"],
          title: row.title,
          status: row.status as InstanceSchedulerHeartbeatAgent["status"],
          adapterType: row.adapterType,
          intervalSec: policy.intervalSec,
          heartbeatEnabled: policy.enabled,
          schedulerActive: statusEligible && policy.enabled && policy.intervalSec > 0,
          lastHeartbeatAt: row.lastHeartbeatAt,
        };
      })
      .filter((item) =>
        item.status !== "paused" &&
        item.status !== "terminated" &&
        item.status !== "pending_approval",
      )
      .sort((left, right) => {
        if (left.schedulerActive !== right.schedulerActive) {
          return left.schedulerActive ? -1 : 1;
        }
        const companyOrder = left.companyName.localeCompare(right.companyName);
        if (companyOrder !== 0) return companyOrder;
        return left.agentName.localeCompare(right.agentName);
      });

    res.json(items);
  });

  router.get("/companies/:companyId/org", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const tree = await filterAgentsForActor(req, await svc.orgForCompany(companyId), companyId);
    const leanTree = tree.map((node) => toLeanOrgNode(node as Record<string, unknown>));
    res.json(leanTree);
  });

  router.get("/companies/:companyId/org.svg", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const style = (ORG_CHART_STYLES.includes(req.query.style as OrgChartStyle) ? req.query.style : "warmth") as OrgChartStyle;
    const tree = await filterAgentsForActor(req, await svc.orgForCompany(companyId), companyId);
    const leanTree = tree.map((node) => toLeanOrgNode(node as Record<string, unknown>));
    const svg = renderOrgChartSvg(leanTree as unknown as OrgNode[], style);
    res.setHeader("Content-Type", "image/svg+xml");
    res.setHeader("Cache-Control", "no-cache");
    res.send(svg);
  });

  router.get("/companies/:companyId/org.png", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const style = (ORG_CHART_STYLES.includes(req.query.style as OrgChartStyle) ? req.query.style : "warmth") as OrgChartStyle;
    const tree = await filterAgentsForActor(req, await svc.orgForCompany(companyId), companyId);
    const leanTree = tree.map((node) => toLeanOrgNode(node as Record<string, unknown>));
    const png = await renderOrgChartPng(leanTree as unknown as OrgNode[], style);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-cache");
    res.send(png);
  });

  router.get("/companies/:companyId/agent-configurations", async (req, res) => {
    const companyId = req.params.companyId as string;
    // Deliberately company-scoped (PEN-5231): this route answers with EVERY
    // agent's configuration in one response, so there is no single subject to
    // name and the company resource is the honest question. It is also the
    // sharpest form of the exposure this row closes — a suggest-tier holder is
    // now refused here (`deny_scope`) and must read a named agent instead.
    await assertCanReadConfigurations(req, companyId);
    const viewer = await resolveWorkspaceRuntimeViewer(access, req, companyId);
    const rows = await svc.list(companyId);
    res.json(rows.map((row) => redactAgentConfiguration(row, viewer)));
  });

  router.get("/agents/me", async (req, res) => {
    if (req.actor.type !== "agent" || !req.actor.agentId) {
      res.status(401).json({ error: "Agent authentication required" });
      return;
    }
    const agent = await svc.getById(req.actor.agentId);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    const trustPreset = await resolveAgentSelfTrustPreset(req, agent);
    if (trustPreset.kind === "denied") {
      res.status(403).json({ error: trustPreset.detail });
      return;
    }
    if (trustPreset.kind === "low_trust_review") {
      res.json(buildLowTrustSelfView(agent));
      return;
    }
    if (req.actor.keyScope?.kind === "task_bridge") {
      res.json({
        id: agent.id,
        companyId: agent.companyId,
        name: agent.name,
        role: agent.role,
        title: agent.title,
        status: agent.status,
        keyScope: req.actor.keyScope,
      });
      return;
    }
    res.json(await buildAgentDetail(agent, {
      viewer: await resolveWorkspaceRuntimeViewer(access, req, agent.companyId),
    }));
  });

  router.get("/agents/me/inbox-lite", async (req, res) => {
    if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.companyId) {
      res.status(401).json({ error: "Agent authentication required" });
      return;
    }

    const issuesSvc = issueService(db);
    const recoveryActionsSvc = issueRecoveryActionService(db);
    // BLO-39015: the inbox is capped and priority-ordered, so a lane deeper
    // than the cap had its whole tail silently unreachable. `offset` pages the
    // remainder; the headers say when there IS a remainder. Same contract as
    // `GET /companies/:id/issues` (BLO-33741) — bare-array body, signal on
    // headers — so one envelope helper covers both on the MCP side.
    // BLO-24495, one param over: this surface only implements offset paging, so
    // `page`/`perPage` would be dropped unread and every page number would serve
    // window 0 — a 200 the caller reads as "I advanced". Worse here than on the
    // sibling, because on a truncated lane the envelope says `truncated: true`
    // and so CONFIRMS there is more while the offset asked for was discarded.
    // BLO-43664: the time-filter family was dropped unread here too —
    // `?updated_after=T` returned the full priority page and a 200, the same
    // silent-unbounded read BLO-40145/BLO-41592 closed on the issue-list routes.
    // Checked BEFORE the pagination/limit guards so `?limit=1&updated_after=X`
    // names the time bound, the precedence BLO-41592 settled.
    const unsupportedTimeFilterParams = parseUnsupportedTimeFilterParams(req.query);
    if (unsupportedTimeFilterParams.length > 0) {
      res.status(400).json({
        error:
          "time-bound filtering is not supported on this endpoint; the param was previously dropped unread and returned the whole inbox page. Use GET /api/companies/:companyId/search with updatedAfter or updatedWithin.",
        unsupportedParams: unsupportedTimeFilterParams,
      });
      return;
    }
    const unsupportedPaginationParams = parseUnsupportedPaginationParams(req.query);
    if (unsupportedPaginationParams.length > 0) {
      res.status(400).json({
        error: "page/perPage/per_page pagination is not supported on this endpoint; use offset instead",
        unsupportedParams: unsupportedPaginationParams,
      });
      return;
    }
    // BLO-40714: `limit` was never read here either — `?limit=10` returned the
    // full 500-row page and a 200. Rejected rather than honoured, deliberately:
    // honouring it would hand a caller who sent it by mistake a SHORT page,
    // which is the silent prefix BLO-39015 exists to kill, and it would do so
    // for callers who get the whole page today. The cap is fixed and already
    // reported on `X-Applied-Limit`, so there is nothing a caller-supplied
    // `limit` buys that `offset` does not. Endpoint-local and NOT in
    // `parseUnsupportedPaginationParams`, because the sibling
    // `GET /companies/:id/issues` genuinely implements `limit` — folding this
    // into the shared helper would break it.
    if (req.query.limit !== undefined) {
      res.status(400).json({
        error:
          "limit is not supported on this endpoint; the page size is fixed — read it from the X-Applied-Limit header and page with offset",
        unsupportedParams: ["limit"],
      });
      return;
    }
    const parsedOffset = parseOffsetParam(req.query.offset);
    if (parsedOffset === null) {
      res.status(400).json({ error: "offset must be a non-negative integer" });
      return;
    }
    const worktreeActivation = await resolveWorktreeRunExecutionActivationState({
      getExperimental: () => instanceSettingsService(db).getExperimental(),
    });
    const isWorktreeRuntime = isTruthyRuntimeEnvValue(process.env.PAPERCLIP_IN_WORKTREE);
    const callerRunId = req.actor.runId ?? null;
    const inbox = await loadAgentInboxLite({
      issuesSvc,
      recoveryActionsSvc,
      companyId: req.actor.companyId,
      agentId: req.actor.agentId,
      callerRunId,
      limit: ISSUE_LIST_DEFAULT_LIMIT,
      offset: parsedOffset,
      isWorktreeRuntime,
      worktreeActivation,
      onWithheldForeignRun: (issue) => {
        logger.info(
          {
            agentId: req.actor.agentId,
            issueId: issue.id,
            identifier: issue.identifier,
            callerRunId,
            holdingRunId: issue.activeRun?.id ?? null,
          },
          "inbox-lite: withheld issue already held by another live run of this agent",
        );
      },
      onWithheldForeignScheduledRetry: (issue, holder) => {
        logger.info(
          {
            agentId: req.actor.agentId,
            issueId: issue.id,
            identifier: issue.identifier,
            callerRunId,
            holdingRunId: holder.runId,
            scheduledRetryAt: holder.scheduledRetryAt,
            scheduledRetryReason: holder.scheduledRetryReason,
          },
          "inbox-lite: withheld issue attended by another run of this agent parked on a scheduled retry",
        );
      },
    });
    // `X-Applied-Limit` is always set so a caller learns the cap even when it
    // did not bite; `X-Result-Truncated` appears only when rows match past the
    // page, so its ABSENCE is the "you have everything" signal. A truncated
    // page can still be shorter than the limit — the eligibility filters only
    // remove rows — so never infer either from the returned length.
    res.setHeader(ISSUE_LIST_APPLIED_LIMIT_HEADER, String(inbox.appliedLimit));
    if (inbox.truncated) {
      res.setHeader(ISSUE_LIST_TRUNCATED_HEADER, "true");
    }
    res.json(inbox.rows);
  });

  // PEN-2756: a recovery action names an OWNER agent and a `nextAction` addressed
  // to that owner, so it is a real assigned obligation — but every agent-facing
  // surface for it is keyed by ISSUE, not by owner. `inbox-lite` does carry
  // `activeRecoveryAction`, yet only for rows the agent is the ASSIGNEE of, and a
  // beacon routinely lands on a row assigned to someone else (escalation reassigns
  // away from the stranded agent). The owner's sweep therefore reads clean while
  // the obligation is live, and the only way to find it was to scan every issue in
  // the company.
  //
  // The owner-filtered query already existed (`recoveryObservability.listActions`)
  // but only behind the company-wide dashboard route, which has no self-scoping and
  // requires the caller to already know its own agent id. This is that same query,
  // self-scoped from the authenticated actor — deliberately a SIBLING of
  // `inbox-lite` rather than extra rows inside it, because inbox-lite rows are
  // offered work that consumers check out, and these rows are someone else's issue.
  router.get("/agents/me/recovery-actions", async (req, res) => {
    if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.companyId) {
      res.status(401).json({ error: "Agent authentication required" });
      return;
    }

    const query = agentMeRecoveryActionsQuerySchema.parse(req.query);
    const actions = await recoveryObservabilityService(db).listActions(req.actor.companyId, {
      ownerAgentId: req.actor.agentId,
      status: query.status,
      kind: query.kind,
      limit: query.limit,
      offset: query.offset,
      order: query.order,
    });
    res.json(actions);
  });

  router.get("/agents/me/inbox/mine", async (req, res) => {
    if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.companyId) {
      res.status(401).json({ error: "Agent authentication required" });
      return;
    }

    const query = agentMineInboxQuerySchema.parse(req.query);
    const issuesSvc = issueService(db);
    const rows = await issuesSvc.list(req.actor.companyId, {
      touchedByUserId: query.userId,
      inboxArchivedByUserId: query.userId,
      status: query.status,
      limit: ISSUE_LIST_DEFAULT_LIMIT,
      includeRoutineExecutions: true,
    });

    res.json(rows);
  });

  router.get("/agents/:id", async (req, res) => {
    const id = req.params.id as string;
    const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!agent) return;
    if (!(await assertAgentReadAllowed(req, res, agent))) return;
    const isSelf = req.actor.type === "agent" && req.actor.agentId === id;
    if (isSelf) {
      const trustPreset = await resolveAgentSelfTrustPreset(req, agent);
      if (trustPreset.kind === "denied") {
        res.status(403).json({ error: trustPreset.detail });
        return;
      }
      if (trustPreset.kind === "low_trust_review") {
        res.json(buildLowTrustSelfView(agent));
        return;
      }
    }
    const canReadSensitiveDetail = isSelf
      ? true
      : await actorCanReadConfigurationsForAgent(req, agent.companyId, agent.id);
    if (!canReadSensitiveDetail) {
      res.json(await buildAgentDetail(agent, { restricted: true }));
      return;
    }
    res.json(await buildAgentDetail(agent, {
      viewer: await resolveWorkspaceRuntimeViewer(access, req, agent.companyId),
    }));
  });

  router.get("/agents/:id/configuration", async (req, res) => {
    const id = req.params.id as string;
    const agent = await svc.getById(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    await assertCanReadConfigurations(req, agent.companyId, agent.id);
    res.json(redactAgentConfiguration(
      agent,
      await resolveWorkspaceRuntimeViewer(access, req, agent.companyId),
    ));
  });

  router.get("/agents/:id/config-revisions", async (req, res) => {
    const id = req.params.id as string;
    const agent = await svc.getById(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    // Deliberately COMPANY-scoped, unlike its `/configuration` sibling one
    // route up (PEN-5231, per the PEN-5228 ruling §B option 1).
    //
    // Naming the subject here would make `allow_self` reachable, and config
    // HISTORY is the one object class on these routes that a grantless agent
    // genuinely could not already read: `GET /api/agents/:id` returns the
    // current config under every projection but never a revision, so this
    // would be a real 403 -> 200 widening rather than the inert one on
    // `/configuration`. Keeping the company resource preserves the whole
    // narrowing — it is exactly the question the suggest tier is now refused
    // (`deny_scope`) — while leaving grantless self at 403 as before.
    //
    // Second reason, and the one that outlives this row: `redactConfigRevision`
    // SPREADS `...revision` and masks only `beforeConfig` / `afterConfig`, so
    // every other column ships verbatim and any future column on
    // `agent_config_revisions` ships to this caller set BY DEFAULT. That is the
    // opposite polarity to `redactAgentConfiguration`, which enumerates. Do not
    // widen the readership of a spread-based projection without changing it to
    // an enumerated one first.
    await assertCanReadConfigurations(req, agent.companyId);
    const revisions = await svc.listConfigRevisions(id);
    const viewer = await resolveWorkspaceRuntimeViewer(access, req, agent.companyId);
    res.json(revisions.map((revision) => redactConfigRevision(revision, viewer)));
  });

  router.get("/agents/:id/config-revisions/:revisionId", async (req, res) => {
    const id = req.params.id as string;
    const revisionId = req.params.revisionId as string;
    const agent = await svc.getById(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    // COMPANY-scoped for the same reason as the list route above — same object
    // class, same spread-based projection, same decision (PEN-5231).
    await assertCanReadConfigurations(req, agent.companyId);
    const revision = await svc.getConfigRevision(id, revisionId);
    if (!revision) {
      res.status(404).json({ error: "Revision not found" });
      return;
    }
    res.json(redactConfigRevision(
      revision,
      await resolveWorkspaceRuntimeViewer(access, req, agent.companyId),
    ));
  });

  // The way out for an override applied with no record, which a plugin can never clear.
  router.post("/agents/:id/adapter-override/retire", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;
    await assertCanUpdateAgent(req, existing);

    const active = await svc.activeAdapterOverride(id);
    if (!active || active.record) {
      res.status(409).json({ error: "There is no unrecorded adapter override to retire" });
      return;
    }
    const actor = getActorInfo(req);
    await svc.update(id, {}, {
      unchangedSince: existing,
      recordRevision: {
        createdByUserId: actor.actorId,
        source: ADAPTER_OVERRIDE_CLEAR_SOURCE,
        rolledBackFromRevisionId: active.revision.id,
        force: true,
      },
    });
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "agent.adapter_override.retired",
      entityType: "agent",
      entityId: id,
      details: { revisionId: active.revision.id },
    });
    res.json({ ok: true });
  });

  router.post("/agents/:id/config-revisions/:revisionId/rollback", async (req, res) => {
    const id = req.params.id as string;
    const revisionId = req.params.revisionId as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;
    await assertCanUpdateAgent(req, existing);

    // PEN-6188. Rollback restores a stored `adapterConfig` WHOLESALE
    // (`configPatchFromSnapshot` -> `updateAgent`) and this route carried NONE
    // of the agent-actor guards `PATCH /api/agents/:id` applies. Every boundary
    // those guards hold — instructions bundle paths, secret bindings, host
    // workspace commands, and the agent-scope pinned keys — was reachable here
    // by restoring a revision that predates it. `allow_self` admits an agent to
    // its own row, so this was a self-service bypass rather than a peer one.
    //
    // It is not reachable by a GRANTLESS agent today, and that is deliberately
    // not the control being relied on: the revision id is unguessable and both
    // revision read routes are company-scoped (PEN-5231), so a grantless agent
    // cannot enumerate one. But an agent holding `agents:suggest-changes` — the
    // consented-diff tier, whose write is supposed to require accepted consent
    // (`deny_missing_consent`) — CAN list its own revisions, and reaches this
    // route through `allow_self`, which asks for no consent at all. An
    // unguessable identifier is not an authorization check.
    //
    // WHAT THIS BLOCK COVERS, AND WHAT IT DOES NOT. Enumerated against
    // `configPatchFromSnapshot` (`services/agents.ts`) — the function that
    // decides what a rollback writes — rather than from memory, because the
    // first version of this list named five fields and read as exhaustive
    // while omitting `runtimeConfig`, which is the arm PEN-6201 then had to
    // file. A list a reader takes for complete is worse than no list.
    //
    // COVERED: `adapterConfig`, and the model-profile adapter configs nested
    // in `runtimeConfig.modelProfiles.*.adapterConfig` (PEN-6201). The second
    // is a real adapter config — `mergeModelProfileAdapterConfig` spreads it
    // OVER the agent's own at dispatch — and the only key class the merge
    // itself restores from agent scope is `agentScopeOnlyConfigKeysFor`, so
    // the instructions-bundle keys ride through to the run. That is the guard
    // `assertNoAgentRuntimeConfigAdapterConfigMutation` holds on PATCH, and
    // this route carried no equivalent.
    //
    // COVERED, second arm: `budgetMonthlyCents` (PEN-6225). `PATCH
    // /api/agents/:id` refuses that column with a 422 outright (BLO-27626),
    // and a rollback wrote it — a column one agent-reachable route refuses by
    // name was writable by another, through the same `allow_self`. See the
    // guard below for what it refuses and why it is narrower than PATCH's.
    //
    // NOT COVERED, every remaining field the snapshot patch restores:
    //   - `name`, `role`, `title`, `capabilities` — the BLO-27751
    //     profile-change consent gate, bypassable by this same route.
    //   - `reportsTo`, `metadata`. (`adapterType` and `defaultEnvironmentId` are
    //     covered as far as they decide what runs on the server.)
    //   - `runtimeConfig` outside `modelProfiles.*.adapterConfig` (e.g.
    //     `heartbeat`).
    // Do not read this guard as covering any of them.
    if (req.actor.type === "agent") {
      const revision = await svc.getConfigRevision(id, revisionId);
      if (!revision) {
        res.status(404).json({ error: "Revision not found" });
        return;
      }
      const restored = asRecord(revision.afterConfig) ?? {};
      const restoredAdapterConfig = asRecord(restored.adapterConfig) ?? {};
      assertNoAgentHostExecutionChange(req, existing, {
        ...restored,
        adapterType: asNonEmptyString(restored.adapterType) ?? existing.adapterType,
      });
      // A rollback REPLACES rather than shallow-merges, so the restored config
      // already IS the effective one — unlike the PATCH path, where the request
      // body understates what survives.
      assertNoAgentAdapterConfigMutation(req, restoredAdapterConfig, "adapterConfig", {
        existingAdapterConfig: asRecord(existing.adapterConfig) ?? {},
        effectiveAdapterConfig: restoredAdapterConfig,
      });
      // No `restoreRedactedRuntimeConfigValues` here, unlike the PATCH call
      // site: that undoes a sentinel a caller echoed back from a redacted GET,
      // and a stored revision is a literal config the server wrote. A revision
      // that does carry a sentinel never reaches this point —
      // `rollbackConfigRevision` refuses it with `containsRedactedMarker`.
      assertNoAgentRuntimeConfigAdapterConfigMutation(
        req,
        asRecord(revision.afterConfig)?.runtimeConfig,
        existing.runtimeConfig,
        asRecord(existing.adapterConfig) ?? {},
      );

      // PEN-6225. `configPatchFromSnapshot` restores `budgetMonthlyCents`, and
      // `updateAgent` spreads the patch with no column filter, so a rollback
      // wrote the column that `PATCH /api/agents/:id`, on this same router,
      // refuses by name. Same actor, same row, same column, opposite answers.
      //
      // It is NOT a cap escalation, and the refusal is not sold as one.
      // Enforcement reads `budget_policies` (`getEnforcedBudgetByAgentIds`);
      // the column is the display mirror, and `services/agents.ts` already
      // names "config-revision restore" as one of the writers that can leave
      // it stale. The harm is a mirror that disagrees with the policy while
      // reading as authoritative — BLO-27626's own framing, reproduced by a
      // route that did not get its refusal.
      //
      // REFUSES rather than silently dropping the column. Dropping it would
      // return 200 for a rollback that did not restore what the revision says
      // it restores, which is the same "looks applied, binds nothing" shape
      // BLO-27626 exists to remove — one surface further along.
      //
      // NARROWER THAN PATCH'S ON PURPOSE, in two ways, and neither is an
      // oversight to "align" later:
      //   - AGENT ACTORS ONLY. PATCH's guard is actor-blind because naming the
      //     column there is always a request to change it. A rollback's budget
      //     move is incidental to restoring a snapshot, so refusing board
      //     rollbacks would regress a path boards use to undo a bad config,
      //     to buy nothing — a board actor can reach the budgets route.
      //   - ONLY WHEN THE VALUE ACTUALLY MOVES. The must-pass arm: a rollback
      //     whose revision carries the current cap restores it to itself and
      //     is allowed, so this does not refuse every rollback by every agent
      //     whose config history predates its current budget.
      // Compared post-normalization, through the very function
      // `configPatchFromSnapshot` applies (`normalizeSnapshotBudgetCents`,
      // exported from `services/agents.ts`), so a snapshot that only differs
      // where the normalizer erases the difference is not refused for a write
      // it would not have made. Shared rather than duplicated on purpose: a
      // second copy could drift and make this guard answer about a value the
      // rollback would never have written (PEN-6277).
      const restoredBudget = asRecord(revision.afterConfig)?.budgetMonthlyCents;
      if (
        typeof restoredBudget === "number"
        && Number.isFinite(restoredBudget)
        && normalizeSnapshotBudgetCents(restoredBudget) !== existing.budgetMonthlyCents
      ) {
        res.status(422).json({
          error:
            "This revision restores a different monthly budget cap. Changing a cap requires "
            + "a BOARD actor: enforcement reads `budget_policies`, written only by PATCH "
            + "/api/agents/:agentId/budgets, which is board-only and refuses an agent. A "
            + "rollback writes only the display mirror on the agent row and would not change "
            + "enforcement.",
        });
        return;
      }
      // A non-numeric `budgetMonthlyCents` is deliberately NOT refused here —
      // `configPatchFromSnapshot` throws `Invalid revision snapshot:
      // budgetMonthlyCents` before any write lands, so the fall-through is
      // fail-closed and a budget-shaped error message would misattribute it.
    }

    const actor = getActorInfo(req);
    const updated = await svc.rollbackConfigRevision(id, revisionId, {
      agentId: actor.agentId,
      userId: actor.actorType === "user" ? actor.actorId : null,
    });
    if (!updated) {
      res.status(404).json({ error: "Revision not found" });
      return;
    }

    await logActivity(db, {
      companyId: updated.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.config_rolled_back",
      entityType: "agent",
      entityId: updated.id,
      details: { revisionId },
    });

    res.json(redactAgentSecrets(
      updated,
      await resolveWorkspaceRuntimeViewer(access, req, updated.companyId),
    ));
  });

  router.get("/agents/:id/runtime-state", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!agent) return;
    await assertBoardCanManageAgentsForCompany(req, agent.companyId);

    const state = await heartbeat.getRuntimeState(id);
    res.json(state);
  });

  router.get("/agents/:id/task-sessions", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!agent) return;
    await assertBoardCanManageAgentsForCompany(req, agent.companyId);

    const sessions = await heartbeat.listTaskSessions(id);
    res.json(
      sessions.map((session) => ({
        ...session,
        sessionParamsJson: redactEventPayload(session.sessionParamsJson ?? null),
      })),
    );
  });

  router.post("/agents/:id/runtime-state/reset-session", validate(resetAgentSessionSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!agent) return;
    await assertBoardCanManageAgentsForCompany(req, agent.companyId);

    const taskKey =
      typeof req.body.taskKey === "string" && req.body.taskKey.trim().length > 0
        ? req.body.taskKey.trim()
        : null;
    const state = await heartbeat.resetRuntimeSession(id, { taskKey });

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.runtime_session_reset",
      entityType: "agent",
      entityId: id,
      details: { taskKey: taskKey ?? null },
    });

    res.json(state);
  });

  router.post("/companies/:companyId/agent-hires", validate(createAgentHireSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCanCreateAgentsForCompany(req, companyId);
    const sourceIssueIds = parseSourceIssueIds(req.body);
    const actor = getActorInfo(req);
    const {
      desiredSkills: requestedDesiredSkills,
      instructionsBundle,
      sourceIssueId: _sourceIssueId,
      sourceIssueIds: _sourceIssueIds,
      ...hireInput
    } = req.body;
    hireInput.adapterType = assertKnownAdapterType(hireInput.adapterType);
    const rawHireAdapterConfig = stripRedactedEnvBindingsFromAdapterConfig(
      (hireInput.adapterConfig ?? {}) as Record<string, unknown>,
      null,
    );
    // Same `null` prior as the `adapterConfig` call above, and for the same
    // reason: on a create there is nothing to restore, so the helper *scrubs* —
    // a masked key is dropped rather than persisted as the placeholder. Runs
    // here, before `normalizedHireInput` spreads `hireInput`, so the one pass
    // covers both `svc.create` and the approval payload built from it below
    // (that snapshot is replayed verbatim over the agent row on approval).
    if (hasOwn(hireInput, "metadata")) {
      hireInput.metadata = restoreRedactedAgentMetadata(hireInput.metadata, null);
    }
    assertNoNewAgentLegacyPromptTemplate(
      hireInput.adapterType,
      rawHireAdapterConfig,
    );
    assertNoAgentAdapterConfigMutation(req, rawHireAdapterConfig);
    assertNoAgentRuntimeConfigAdapterConfigMutation(req, hireInput.runtimeConfig);
    assertNoAgentHostExecutionChange(req, null, { ...hireInput, adapterConfig: rawHireAdapterConfig });
    const hiredAgentId = randomUUID();
    const requestedAdapterConfig = applyCodexLocalKeyIsolation(
      companyId,
      hiredAgentId,
      hireInput.adapterType,
      applyCreateDefaultsByAdapterType(
        hireInput.adapterType,
        rawHireAdapterConfig,
      ),
    );
    const desiredSkillAssignment = await resolveDesiredSkillAssignment(
      companyId,
      hireInput.adapterType,
      requestedAdapterConfig,
      normalizeDesiredSkillSelections(Array.isArray(requestedDesiredSkills) ? requestedDesiredSkills : undefined),
    );
    const normalizedAdapterConfig = await normalizeMediatedAdapterConfigForPersistence({
      companyId,
      adapterType: hireInput.adapterType,
      adapterConfig: desiredSkillAssignment.adapterConfig,
      actor: req.actor,
    });
    assertNoAgentAdapterConfigMutation(req, normalizedAdapterConfig);
    const requestedRuntimeConfig = normalizeNewAgentRuntimeConfig(hireInput.runtimeConfig, hireInput.adapterType);
    assertExternalLifecycleConcurrencyPolicy(hireInput.adapterType, requestedRuntimeConfig);
    const normalizedRuntimeConfig = await normalizeRuntimeConfigAdapterConfigsForPersistence(
      companyId,
      hireInput.adapterType,
      requestedRuntimeConfig,
      normalizedAdapterConfig,
      req.actor,
    );
    const normalizedHireInput = {
      ...hireInput,
      adapterConfig: normalizedAdapterConfig,
      runtimeConfig: normalizedRuntimeConfig,
    };

    const company = await db
      .select()
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0] ?? null);
    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }

    const requiresApproval = company.requireBoardApprovalForNewAgents;
    // BLO-24699: only the approval-creating path links `sourceIssueIds`, so only it
    // is authorized. When the company does not require board approval the ids are
    // discarded and no `issue_approvals` row is ever created — refusing the hire
    // there would deny a legitimate agent creation over a link that was never going
    // to happen. Runs after `requiresApproval` is known but before `svc.create`, so
    // a refusal never leaves a persisted agent behind.
    if (requiresApproval) {
      await assertHireSourceIssueLinksAllowed(req, companyId, sourceIssueIds);
    }
    const status = requiresApproval ? "pending_approval" : "idle";
    const createdAgent = await svc.create(companyId, {
      id: hiredAgentId,
      ...normalizedHireInput,
      status,
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });
    const agent = await materializeDefaultInstructionsBundleForNewAgent(createdAgent, instructionsBundle);

    let approval: Awaited<ReturnType<typeof approvalsSvc.getById>> | null = null;
    if (requiresApproval) {
      const requestedAdapterType = normalizedHireInput.adapterType ?? agent.adapterType;
      // Deliberately the generic redactor, matching what is already stored:
      // this snapshot is replayed verbatim over the agent row on approval
      // (`activatePendingApproval`), which is what stops a pending agent from
      // tampering with its own config before the board sees it. Redacting it
      // harder would write masks back over live credentials. The snapshot is
      // kept safe on the way *out* instead — every response that serializes an
      // approval payload goes through `redactAgentConfigPayload`. BLO-18969.
      const requestedAdapterConfig =
        redactEventPayload(
          (agent.adapterConfig ?? normalizedHireInput.adapterConfig) as Record<string, unknown>,
        ) ?? {};
      const requestedRuntimeConfig =
        redactEventPayload(
          (normalizedHireInput.runtimeConfig ?? agent.runtimeConfig) as Record<string, unknown>,
        ) ?? {};
      const requestedMetadata =
        redactEventPayload(
          ((normalizedHireInput.metadata ?? agent.metadata ?? {}) as Record<string, unknown>),
        ) ?? {};
      approval = await approvalsSvc.create(companyId, {
        type: "hire_agent",
        linkedAgentId: agent.id,
        requestedByAgentId: actor.actorType === "agent" ? actor.actorId : null,
        requestedByUserId: actor.actorType === "user" ? actor.actorId : null,
        status: "pending",
        payload: {
          name: normalizedHireInput.name,
          role: normalizedHireInput.role,
          title: normalizedHireInput.title ?? null,
          icon: normalizedHireInput.icon ?? null,
          reportsTo: normalizedHireInput.reportsTo ?? null,
          capabilities: normalizedHireInput.capabilities ?? null,
          adapterType: requestedAdapterType,
          adapterConfig: requestedAdapterConfig,
          runtimeConfig: requestedRuntimeConfig,
          budgetMonthlyCents:
            typeof normalizedHireInput.budgetMonthlyCents === "number"
              ? normalizedHireInput.budgetMonthlyCents
              : agent.budgetMonthlyCents,
          desiredSkills: desiredSkillAssignment.desiredSkills,
          metadata: requestedMetadata,
          agentId: agent.id,
          requestedByAgentId: actor.actorType === "agent" ? actor.actorId : null,
          requestedConfigurationSnapshot: {
            adapterType: requestedAdapterType,
            adapterConfig: requestedAdapterConfig,
            runtimeConfig: requestedRuntimeConfig,
            desiredSkills: desiredSkillAssignment.desiredSkills,
          },
        },
        decisionNote: null,
        decidedByUserId: null,
        decidedAt: null,
        updatedAt: new Date(),
      });

      if (sourceIssueIds.length > 0) {
        await issueApprovalsSvc.linkManyForApproval(approval.id, sourceIssueIds, {
          agentId: actor.actorType === "agent" ? actor.actorId : null,
          userId: actor.actorType === "user" ? actor.actorId : null,
        });
      }
    }

    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.hire_created",
      entityType: "agent",
      entityId: agent.id,
      details: {
        name: agent.name,
        role: agent.role,
        requiresApproval,
        approvalId: approval?.id ?? null,
        issueIds: sourceIssueIds,
        desiredSkills: desiredSkillAssignment.desiredSkills,
      },
    });
    const telemetryClient = getTelemetryClient();
    if (telemetryClient) {
      trackAgentCreated(telemetryClient, { agentRole: agent.role, agentId: agent.id });
    }

    await applyDefaultAgentTaskAssignGrant(
      companyId,
      agent.id,
      actor.actorType === "user" ? actor.actorId : null,
    );

    if (approval) {
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "approval.created",
        entityType: "approval",
        entityId: approval.id,
        details: { type: approval.type, linkedAgentId: agent.id },
      });
    }

    // The hire approval payload embeds the requested adapterConfig (twice —
    // also under requestedConfigurationSnapshot), so redacting only `agent`
    // would leave the same credentials on the wire one key over. BLO-18969.
    const hireViewer = await resolveWorkspaceRuntimeViewer(access, req, agent.companyId);
    res.status(201).json({
      agent: redactAgentSecrets(agent, hireViewer),
      approval: approval
        ? { ...approval, payload: containAgentConfig(approval.payload, hireViewer) ?? null }
        : approval,
    });
  });

  router.post("/companies/:companyId/agents", validate(createAgentSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCanCreateAgentsForCompany(req, companyId);
    const actor = getActorInfo(req);

    const company = await db
      .select()
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0] ?? null);
    if (!company) {
      res.status(404).json({ error: "Company not found" });
      return;
    }
    if (company.requireBoardApprovalForNewAgents) {
      throw conflict(
        "Direct agent creation requires board approval. Use POST /api/companies/:companyId/agent-hires to create a pending hire approval.",
      );
    }

    const {
      desiredSkills: requestedDesiredSkills,
      instructionsBundle,
      ...createInput
    } = req.body;
    createInput.adapterType = assertKnownAdapterType(createInput.adapterType);
    const rawCreateAdapterConfig = stripRedactedEnvBindingsFromAdapterConfig(
      (createInput.adapterConfig ?? {}) as Record<string, unknown>,
      null,
    );
    // See the matching call on the hire path: `null` prior means scrub, not
    // restore, so a payload copied from a masked `GET` (the clone-an-agent
    // flow) drops the masked key instead of storing the placeholder.
    if (hasOwn(createInput, "metadata")) {
      createInput.metadata = restoreRedactedAgentMetadata(createInput.metadata, null);
    }
    assertNoNewAgentLegacyPromptTemplate(
      createInput.adapterType,
      rawCreateAdapterConfig,
    );
    assertNoAgentAdapterConfigMutation(req, rawCreateAdapterConfig);
    assertNoAgentRuntimeConfigAdapterConfigMutation(req, createInput.runtimeConfig);
    assertNoAgentHostExecutionChange(req, null, { ...createInput, adapterConfig: rawCreateAdapterConfig });
    const agentId = randomUUID();
    const requestedAdapterConfig = applyCodexLocalKeyIsolation(
      companyId,
      agentId,
      createInput.adapterType,
      applyCreateDefaultsByAdapterType(
        createInput.adapterType,
        rawCreateAdapterConfig,
      ),
    );
    const desiredSkillAssignment = await resolveDesiredSkillAssignment(
      companyId,
      createInput.adapterType,
      requestedAdapterConfig,
      normalizeDesiredSkillSelections(Array.isArray(requestedDesiredSkills) ? requestedDesiredSkills : undefined),
    );
    const normalizedAdapterConfig = await normalizeMediatedAdapterConfigForPersistence({
      companyId,
      adapterType: createInput.adapterType,
      adapterConfig: desiredSkillAssignment.adapterConfig,
      actor: req.actor,
    });
    assertNoAgentAdapterConfigMutation(req, normalizedAdapterConfig);
    const requestedRuntimeConfig = normalizeNewAgentRuntimeConfig(createInput.runtimeConfig, createInput.adapterType);
    assertExternalLifecycleConcurrencyPolicy(createInput.adapterType, requestedRuntimeConfig);
    const normalizedRuntimeConfig = await normalizeRuntimeConfigAdapterConfigsForPersistence(
      companyId,
      createInput.adapterType,
      requestedRuntimeConfig,
      normalizedAdapterConfig,
      req.actor,
    );
    await assertAgentEnvironmentSelection(companyId, createInput.adapterType, createInput.defaultEnvironmentId);
    await assertAgentDefaultEnvironmentSelection(companyId, createInput.defaultEnvironmentId, {
      allowedDrivers: allowedEnvironmentDriversForAgent(createInput.adapterType),
      allowedSandboxProviders: allowedSandboxProvidersForAgent(createInput.adapterType),
    });

    const createdAgent = await svc.create(companyId, {
      id: agentId,
      ...createInput,
      adapterConfig: normalizedAdapterConfig,
      runtimeConfig: normalizedRuntimeConfig,
      status: "idle",
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });
    const agent = await materializeDefaultInstructionsBundleForNewAgent(createdAgent, instructionsBundle);

    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.created",
      entityType: "agent",
      entityId: agent.id,
      details: {
        name: agent.name,
        role: agent.role,
        desiredSkills: desiredSkillAssignment.desiredSkills,
      },
    });
    const telemetryClient = getTelemetryClient();
    if (telemetryClient) {
      trackAgentCreated(telemetryClient, { agentRole: agent.role, agentId: agent.id });
    }

    await applyDefaultAgentTaskAssignGrant(
      companyId,
      agent.id,
      req.actor.type === "board" ? (req.actor.userId ?? null) : null,
    );
    await builtInAgentService(db).ensureCompanyDefaultAgentGrants(companyId);

    if (agent.budgetMonthlyCents > 0) {
      await budgets.upsertPolicy(
        companyId,
        {
          scopeType: "agent",
          scopeId: agent.id,
          amount: agent.budgetMonthlyCents,
          windowKind: "calendar_month_utc",
        },
        actor.actorType === "user" ? actor.actorId : null,
      );
    }

    res.status(201).json(redactAgentSecrets(
      agent,
      await resolveWorkspaceRuntimeViewer(access, req, agent.companyId),
    ));
  });

  router.patch("/agents/:id/permissions", validate(updateAgentPermissionsSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;

    if (req.actor.type === "agent") {
      const actorAgent = req.actor.agentId ? await svc.getById(req.actor.agentId) : null;
      if (!actorAgent || actorAgent.companyId !== existing.companyId) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      if (actorAgent.role !== "ceo") {
        res.status(403).json({ error: "Only CEO can manage permissions" });
        return;
      }
    } else {
      await assertBoardCanManageAgentsForCompany(req, existing.companyId);
    }

    const agent = await svc.updatePermissions(id, req.body);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    const effectiveCanAssignTasks =
      agent.role === "ceo" || Boolean(agent.permissions?.canCreateAgents) || req.body.canAssignTasks;
    await access.ensureMembership(agent.companyId, "agent", agent.id, "member", "active");
    await access.setPrincipalPermission(
      agent.companyId,
      "agent",
      agent.id,
      "tasks:assign",
      effectiveCanAssignTasks,
      req.actor.type === "board" ? (req.actor.userId ?? null) : null,
    );

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: agent.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.permissions_updated",
      entityType: "agent",
      entityId: agent.id,
      details: {
        canCreateAgents: agent.permissions?.canCreateAgents ?? false,
        canCreateSkills: agent.permissions?.canCreateSkills ?? true,
        canAssignTasks: effectiveCanAssignTasks,
        trustPreset: agent.permissions?.trustPreset ?? "standard",
      },
    });

    res.json(await buildAgentDetail(agent, {
      viewer: await resolveWorkspaceRuntimeViewer(access, req, agent.companyId),
    }));
  });

  router.patch("/agents/:id/instructions-path", validate(updateAgentInstructionsPathSchema), async (req, res) => {
    if (req.actor.type !== "board") {
      throw forbidden("Only board-authenticated callers can manage instructions path or bundle configuration");
    }

    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;

    await assertCanManageInstructionsPath(req, existing);

    const existingAdapterConfig = asRecord(existing.adapterConfig) ?? {};
    const explicitKey = asNonEmptyString(req.body.adapterConfigKey);
    const defaultKey = resolveInstructionsPathKey(existing.adapterType);
    const adapterConfigKey = explicitKey ?? defaultKey;
    if (!adapterConfigKey) {
      res.status(422).json({
        error: `No default instructions path key for adapter type '${existing.adapterType}'. Provide adapterConfigKey.`,
      });
      return;
    }

    const nextAdapterConfig: Record<string, unknown> = { ...existingAdapterConfig };
    if (req.body.path === null) {
      delete nextAdapterConfig[adapterConfigKey];
    } else {
      nextAdapterConfig[adapterConfigKey] = resolveInstructionsFilePath(req.body.path, existingAdapterConfig);
    }

    const syncedAdapterConfig = syncInstructionsBundleConfigFromFilePath(existing, nextAdapterConfig);
    const normalizedAdapterConfig = await secretsSvc.normalizeAdapterConfigForPersistence(
      existing.companyId,
      syncedAdapterConfig,
      { strictMode: strictSecretsMode, adapterType: existing.adapterType },
    );
    const actor = getActorInfo(req);
    const agent = await svc.update(
      id,
      { adapterConfig: normalizedAdapterConfig },
      {
        recordRevision: {
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
          source: "instructions_path_patch",
        },
      },
    );
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    const updatedAdapterConfig = asRecord(agent.adapterConfig) ?? {};
    const pathValue = asNonEmptyString(updatedAdapterConfig[adapterConfigKey]);

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.instructions_path_updated",
      entityType: "agent",
      entityId: agent.id,
      details: {
        adapterConfigKey,
        path: pathValue,
        cleared: req.body.path === null,
      },
    });

    res.json({
      agentId: agent.id,
      adapterType: agent.adapterType,
      adapterConfigKey,
      path: pathValue,
    });
  });

  router.get("/agents/:id/instructions-bundle", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;
    await assertCanReadAgent(req, existing);
    res.json(await instructions.getBundle(existing));
  });

  router.patch("/agents/:id/instructions-bundle", validate(updateAgentInstructionsBundleSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;
    await assertCanManageInstructionsPath(req, existing);
    // The server creates and writes the files below this directory. Compared with what GET shows.
    if (req.actor.type === "agent") {
      const shown = await instructions.getBundle(existing);
      assertNoAgentInstructionsConfigMutation(
        req,
        {
          ...(req.body.rootPath ? { instructionsRootPath: req.body.rootPath } : {}),
          ...(req.body.mode === "external" ? { instructionsBundleMode: "external" } : {}),
        },
        "adapterConfig",
        { instructionsRootPath: shown.rootPath, instructionsBundleMode: shown.mode },
      );
    }

    const actor = getActorInfo(req);
    const { bundle, adapterConfig } = await instructions.updateBundle(existing, req.body);
    const normalizedAdapterConfig = await secretsSvc.normalizeAdapterConfigForPersistence(
      existing.companyId,
      adapterConfig,
      { strictMode: strictSecretsMode, adapterType: existing.adapterType },
    );
    await svc.update(
      id,
      { adapterConfig: normalizedAdapterConfig },
      {
        recordRevision: {
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
          source: "instructions_bundle_patch",
        },
      },
    );

    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.instructions_bundle_updated",
      entityType: "agent",
      entityId: existing.id,
      details: {
        mode: bundle.mode,
        rootPath: bundle.rootPath,
        entryFile: bundle.entryFile,
        clearLegacyPromptTemplate: req.body.clearLegacyPromptTemplate === true,
      },
    });

    res.json(bundle);
  });

  router.get("/agents/:id/instructions-bundle/file", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;
    await assertCanReadAgent(req, existing);

    const relativePath = typeof req.query.path === "string" ? req.query.path : "";
    if (!relativePath.trim()) {
      res.status(422).json({ error: "Query parameter 'path' is required" });
      return;
    }

    res.json(await instructions.readFile(existing, relativePath));
  });

  router.put("/agents/:id/instructions-bundle/file", validate(upsertAgentInstructionsFileSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;
    await assertCanManageInstructionsPath(req, existing);

    const actor = getActorInfo(req);
    const result = await instructions.writeFile(existing, req.body.path, req.body.content, {
      clearLegacyPromptTemplate: req.body.clearLegacyPromptTemplate,
    });
    const normalizedAdapterConfig = await secretsSvc.normalizeAdapterConfigForPersistence(
      existing.companyId,
      result.adapterConfig,
      { strictMode: strictSecretsMode, adapterType: existing.adapterType },
    );
    await svc.update(
      id,
      { adapterConfig: normalizedAdapterConfig },
      {
        recordRevision: {
          createdByAgentId: actor.agentId,
          createdByUserId: actor.actorType === "user" ? actor.actorId : null,
          source: "instructions_bundle_file_put",
        },
      },
    );

    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.instructions_file_updated",
      entityType: "agent",
      entityId: existing.id,
      details: {
        path: result.file.path,
        size: result.file.size,
        clearLegacyPromptTemplate: req.body.clearLegacyPromptTemplate === true,
      },
    });

    res.json(result.file);
  });

  router.delete("/agents/:id/instructions-bundle/file", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;
    await assertCanManageInstructionsPath(req, existing);

    const relativePath = typeof req.query.path === "string" ? req.query.path : "";
    if (!relativePath.trim()) {
      res.status(422).json({ error: "Query parameter 'path' is required" });
      return;
    }

    const actor = getActorInfo(req);
    const result = await instructions.deleteFile(existing, relativePath);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.instructions_file_deleted",
      entityType: "agent",
      entityId: existing.id,
      details: {
        path: relativePath,
      },
    });

    res.json(result.bundle);
  });

  router.patch("/agents/:id", validate(updateAgentSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!existing) return;

    if (hasOwn(req.body as object, "permissions")) {
      res.status(422).json({ error: "Use /api/agents/:id/permissions for permission changes" });
      return;
    }

    // This route wrote `agents.budget_monthly_cents` — the display mirror — and
    // never the budget policy that actually enforces the cap
    // (`pauseScopeForBudget` reads the policy, not the column). It returned 200,
    // echoed the new value and recorded a config revision, so a cap raise made
    // here was indistinguishable from one that took effect while binding
    // nothing. It is also the only agent-reachable budget write, so the failure
    // absorbed real allocation decisions: two separate raises landed here and
    // silently did not apply.
    //
    // Rejecting rather than writing through on purpose. Write-through would
    // hand every agent the ability to raise its own enforcing cap, which is the
    // boundary `assertBoard` on the budgets route exists to hold — the fix has
    // to narrow what agents can write, never widen it. BLO-27626.
    if (hasOwn(req.body as object, "budgetMonthlyCents")) {
      res.status(422).json({
        error:
          "Changing a monthly budget cap requires a BOARD actor: enforcement reads "
          + "`budget_policies`, written only by PATCH /api/agents/:agentId/budgets, which is "
          + "board-only and refuses an agent. This route writes only the display mirror and "
          + "would not change enforcement.",
      });
      return;
    }

    const patchData = { ...(req.body as Record<string, unknown>) };
    const replaceAdapterConfig = patchData.replaceAdapterConfig === true;
    delete patchData.replaceAdapterConfig;
    const settingPauseMetadata =
      (hasOwn(patchData, "pauseReason") && patchData.pauseReason !== null) ||
      (hasOwn(patchData, "pausedAt") && patchData.pausedAt !== null);
    if (settingPauseMetadata && !hasOwn(patchData, "status")) {
      patchData.status = "paused";
    }
    if (hasOwn(patchData, "adapterConfig")) {
      const adapterConfig = asRecord(patchData.adapterConfig);
      if (!adapterConfig) {
        res.status(422).json({ error: "adapterConfig must be an object" });
        return;
      }
      const existingAdapterConfigForGuard = asRecord(existing.adapterConfig) ?? {};
      assertNoAgentAdapterConfigMutation(req, adapterConfig, "adapterConfig", {
        existingAdapterConfig: existingAdapterConfigForGuard,
        // The binding diff has to be taken against what will actually be
        // persisted, via the same helper the writer uses below: read from the
        // request body alone, every key this PATCH merely omits would read as a
        // binding removal.
        //
        // Deliberately pre-normalization: `normalizeAdapterConfigForPersistence`
        // can itself mint a `secret_ref` from a plain value (mediated secrets),
        // and that is the server's own write, not the caller's.
        effectiveAdapterConfig: resolveRawEffectiveAdapterConfigForPatch({
          existingAdapterConfig: existingAdapterConfigForGuard,
          requestedAdapterConfig: stripRedactedEnvBindingsFromAdapterConfig(
            adapterConfig,
            existingAdapterConfigForGuard,
          ),
          replaceAdapterConfig,
          changingAdapterType:
            typeof patchData.adapterType === "string" && patchData.adapterType !== existing.adapterType,
        }),
      });
      const changingInstructionsConfig = adapterConfigTouchesInstructionsConfig(adapterConfig);
      if (changingInstructionsConfig) {
        await assertCanManageInstructionsPath(req, existing);
      }
      patchData.adapterConfig = adapterConfig;
    }

    const requestedAdapterType = hasOwn(patchData, "adapterType")
      ? assertKnownAdapterType(patchData.adapterType as string | null | undefined)
      : existing.adapterType;
    // Pausing and resuming are board actions; this route must not be a way around that.
    if (req.actor.type === "agent" && existing.status === "paused" && liftsAgentPause(patchData)) {
      throw forbidden("Only a board actor can resume a paused agent.");
    }
    let requestedRuntimeConfig: Record<string, unknown> | null = null;
    if (hasOwn(patchData, "runtimeConfig")) {
      const runtimeConfig = asRecord(patchData.runtimeConfig);
      if (!runtimeConfig) {
        res.status(422).json({ error: "runtimeConfig must be an object" });
        return;
      }
      requestedRuntimeConfig = restoreRedactedRuntimeConfigValues(
        existing.runtimeConfig,
        runtimeConfig,
      );
      assertNoAgentRuntimeConfigAdapterConfigMutation(
        req,
        requestedRuntimeConfig,
        existing.runtimeConfig,
        asRecord(existing.adapterConfig) ?? {},
      );
    }
    const touchesAdapterConfiguration =
      hasOwn(patchData, "adapterType") ||
      hasOwn(patchData, "adapterConfig");
    const storedAdapterConfig = asRecord(existing.adapterConfig) ?? {};
    const requestedConfig = asRecord(patchData.adapterConfig);
    assertNoAgentHostExecutionChange(req, existing, {
      adapterType: requestedAdapterType,
      adapterConfig: resolveRawEffectiveAdapterConfigForPatch({
        existingAdapterConfig: storedAdapterConfig,
        requestedAdapterConfig:
          requestedConfig && stripRedactedEnvBindingsFromAdapterConfig(requestedConfig, storedAdapterConfig),
        replaceAdapterConfig,
        changingAdapterType: requestedAdapterType !== existing.adapterType,
      }),
      runtimeConfig: requestedRuntimeConfig ?? existing.runtimeConfig,
      defaultEnvironmentId: hasOwn(patchData, "defaultEnvironmentId")
        ? patchData.defaultEnvironmentId
        : existing.defaultEnvironmentId,
    });
    if (touchesAdapterConfiguration) {
      const existingAdapterConfig = asRecord(existing.adapterConfig) ?? {};
      const changingAdapterType =
        typeof patchData.adapterType === "string" && patchData.adapterType !== existing.adapterType;
      const rawRequestedAdapterConfig = hasOwn(patchData, "adapterConfig")
        ? (asRecord(patchData.adapterConfig) ?? {})
        : null;
      const requestedAdapterConfig = rawRequestedAdapterConfig
        ? stripRedactedEnvBindingsFromAdapterConfig(rawRequestedAdapterConfig, existingAdapterConfig)
        : null;
      if (
        requestedAdapterConfig
        && replaceAdapterConfig
        && KNOWN_INSTRUCTIONS_BUNDLE_KEYS.some((key) =>
          existingAdapterConfig[key] !== undefined && requestedAdapterConfig[key] === undefined,
        )
      ) {
        await assertCanManageInstructionsPath(req, existing);
      }
      let rawEffectiveAdapterConfig = resolveRawEffectiveAdapterConfigForPatch({
        existingAdapterConfig,
        requestedAdapterConfig,
        replaceAdapterConfig,
        changingAdapterType,
      });
      const effectiveAdapterConfig = applyCodexLocalKeyIsolation(
        existing.companyId,
        existing.id,
        requestedAdapterType,
        applyCreateDefaultsByAdapterType(
          requestedAdapterType,
          rawEffectiveAdapterConfig,
        ),
      );
      const normalizedEffectiveAdapterConfig = await normalizeMediatedAdapterConfigForPersistence({
        companyId: existing.companyId,
        adapterType: requestedAdapterType,
        adapterConfig: effectiveAdapterConfig,
        actor: req.actor,
        previous: { adapterType: existing.adapterType, adapterConfig: existingAdapterConfig },
      });
      // Normalization can turn a plain schema-secret value into a managed
      // secret_ref. Check the result as well as the raw request so that a
      // mediated binding cannot bypass the agent mutation guard.
      assertNoAgentAdapterConfigMutation(req, normalizedEffectiveAdapterConfig, "adapterConfig", {
        existingAdapterConfig,
      });
      patchData.adapterConfig = syncInstructionsBundleConfigFromFilePath(existing, normalizedEffectiveAdapterConfig);
      // The sync above re-derives the bundle keys from `instructionsFilePath`,
      // resolving a relative one against `adapterConfig.cwd`. Agents cannot
      // change `cwd` (`assertNoAgentHostExecutionChange` above), and this makes
      // sure that the bundle stays where it is whatever moves it. Check what is
      // actually written.
      //
      // The baseline is the stored config put through the same sync, not the
      // stored row: for a legacy relative `instructionsFilePath` the sync
      // rewrites the keys on every write, so diffing against the raw row would
      // refuse writes that move nothing — the BLO-32332 bug again, one step
      // later. Comparing sync(stored) with sync(next) asks only whether this
      // write moved the bundle.
      //
      // Gated on the actor here rather than relying on the guard's own
      // `actor.type !== "agent"` early return: that return is inside the
      // function body, so argument evaluation precedes it, and this baseline
      // syncs the *stored* config. A stored legacy relative
      // `instructionsFilePath` with no absolute `cwd` throws 422 in
      // `resolveLegacyInstructionsPath` — a shape `svc.create`/hire persist
      // unvalidated — so evaluating it for every actor would refuse the
      // human/board write that repairs it by supplying the missing `cwd`.
      // An agent sending that same write still fails, on the 422 rather than
      // a 403: the refusal is right (it relocates the bundle), the status
      // is not.
      if (req.actor.type === "agent") {
        assertNoAgentInstructionsConfigMutation(
          req,
          asRecord(patchData.adapterConfig),
          "adapterConfig",
          syncInstructionsBundleConfigFromFilePath(existing, existingAdapterConfig),
        );
      }
      // PATCH writes `adapterConfig` straight through to the service, so it was
      // the one skill-writing route with no skill validation at all — hire and
      // create already resolve strictly, and skills/sync at least resolves. That
      // gap is the path the BLO-7991 incident actually took: a `desiredSkills`
      // key naming a skill with no library row persisted with a 200 and then
      // simply failed to materialize at pod start, silently.
      //
      // Only the keys this write introduces are validated; keys already stored
      // stay tolerated so a since-deleted library row can't wedge the agent.
      const previouslyDesiredKeys = storedDesiredSkillKeys(existing.adapterConfig);
      const introducedDesiredSkillKeys = readPaperclipSkillSyncPreference(
        asRecord(patchData.adapterConfig) ?? {},
      ).desiredSkills.filter((key) => !previouslyDesiredKeys.has(key));
      if (introducedDesiredSkillKeys.length > 0) {
        const { unresolved } = await companySkills.resolveRequestedSkillEntries(
          existing.companyId,
          introducedDesiredSkillKeys.map((key) => ({ key, versionId: null })),
          { tolerateUnknownReferences: true },
        );
        assertNoUnresolvableNewDesiredSkills(unresolved, previouslyDesiredKeys);
      }
    }
    if (requestedRuntimeConfig) {
      const baseAdapterConfig = asRecord(patchData.adapterConfig) ?? asRecord(existing.adapterConfig) ?? {};
      patchData.runtimeConfig = await normalizeRuntimeConfigAdapterConfigsForPersistence(
        existing.companyId,
        requestedAdapterType,
        requestedRuntimeConfig,
        baseAdapterConfig,
        req.actor,
        {
          adapterType: existing.adapterType,
          runtimeConfig: existing.runtimeConfig,
          adapterConfig: asRecord(existing.adapterConfig) ?? null,
        },
      );
    }
    if (touchesAdapterConfiguration || Object.prototype.hasOwnProperty.call(patchData, "defaultEnvironmentId")) {
      await assertAgentDefaultEnvironmentSelection(
        existing.companyId,
        Object.prototype.hasOwnProperty.call(patchData, "defaultEnvironmentId")
          ? (typeof patchData.defaultEnvironmentId === "string" ? patchData.defaultEnvironmentId : null)
          : existing.defaultEnvironmentId,
        {
          allowedDrivers: allowedEnvironmentDriversForAgent(requestedAdapterType),
          allowedSandboxProviders: allowedSandboxProvidersForAgent(requestedAdapterType),
        },
      );
    }
    // Fail CLOSED on mixing: any patch that *touches* a consent-gated profile
    // field takes the protected branch, regardless of which other keys ride
    // along.  The previous `profileOnlyChange` form required *every* key to be
    // a profile field, so `{role, <any non-profile key>}` fell through to
    // `assertCanUpdateAgent`, which reaches `allow_self` for a self-PATCH and
    // let an agent write its own `role`/`name`/`title`/`capabilities` with no
    // change grant and no consent (BLO-27751).  This mirrors the
    // coordination-metadata path, which also fails closed on mixing.
    const touchesProfileFields = touchesAgentProfileChangeConsentFields(patchData);
    if (touchesProfileFields) {
      await assertCanApplyAgentProfileChange(req, existing);
      const mixesNonProfileKeys = Object.keys(patchData).some((key) =>
        !(AGENT_PROFILE_CHANGE_CONSENT_FIELDS as readonly string[]).includes(key),
      );
      // Consent for the profile diff must not authorize unrelated keys in a
      // mixed patch; require the ordinary update grant as well.
      if (mixesNonProfileKeys) await assertCanUpdateAgent(req, existing);
    } else {
      await assertCanUpdateAgent(req, existing);
    }

    // Deliberately after the authorization checks above and before `svc.update`:
    // an unauthorized PATCH must still fail on its own terms, and no masked
    // value may reach the column. See `restoreRedactedAgentMetadata`.
    if (hasOwn(patchData, "metadata")) {
      patchData.metadata = restoreRedactedAgentMetadata(patchData.metadata, existing.metadata);
    }

    const actor = getActorInfo(req);
    const agent = await svc.update(id, patchData, {
      keepPaused: req.actor.type === "agent",
      recordRevision: {
        createdByAgentId: actor.agentId,
        createdByUserId: actor.actorType === "user" ? actor.actorId : null,
        source: "patch",
      },
    });
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    // Clear the runtime session_id when the adapter type changes.  Sessions
    // are not portable across adapters (e.g. a claude_local devbox session
    // id has no corresponding ~/.claude/projects/ JSONL on the cluster
    // PVC, so claude_k8s passing it as `--resume <id>` fails with
    // `error_during_execution: "No conversation found with session ID"`).
    // The adapter should start fresh on the new substrate.
    if (existing.adapterType !== agent.adapterType) {
      await db
        .update(agentRuntimeState)
        .set({
          sessionId: null,
          stateJson: {},
          lastRunStatus: null,
          lastError: null,
          adapterType: agent.adapterType,
          updatedAt: new Date(),
        })
        .where(eq(agentRuntimeState.agentId, agent.id));

      // BLO-28865: the in-flight run's external-runtime reservation is not
      // portable across adapters either, and unlike the session id it is
      // load-bearing. `recordExpectedExternalRuntimeJobName` matches a
      // `launched` reservation by exact `expectedJobName` equality; the new
      // adapter presents a differently-prefixed Job name, so zero rows match
      // and every subsequent launch throws. The row stays unreleased, so it
      // keeps holding the agent's slot
      // (`external_runtime_reservations_active_slot_idx`) and ALL launches for
      // that agent stall -- not just the migrated one. Before this, recovery
      // was incidental: it arrived only when the orphaned Job exited on its
      // own or was force-killed at EXTERNAL_LIFECYCLE_HARD_STALE_MS (45 min).
      //
      // Cancel the in-flight runs instead of touching the reservation. This is
      // deliberate, and the ordering is the whole point: the reservation still
      // holds the OLD Job's name/UID, which is the only handle the cancel
      // cascade's exact-name delete has on it. `cancelRunInternal` finalizes
      // the run terminal, deletes that exact old-named Job, then promotes the
      // next queued run. The reaper releases the now-terminal run's
      // reservation on its next pass.
      //
      // Scoped to reservation HOLDERS specifically, not every active run for
      // the agent (which is what the pause path's `cancelActiveForAgent`
      // does). A `queued` run has never been dispatched, holds no reservation
      // and no Job, and would launch perfectly well under the new adapter --
      // killing it would be collateral damage from a config edit.
      //
      // Do NOT "fix" this by re-arming the reservation instead
      // (`rearmExternalRuntimeReservationForRetry`): it nulls jobName/jobUid,
      // which unwedges launches while abandoning a live pre-migration Job that
      // still holds node CPU and can still make model calls.
      //
      // Gate on the PREVIOUS adapter type: the stranded reservation and the
      // orphaned Job both belong to the substrate being migrated away from. A
      // process -> claude_k8s change has no external-lifecycle run to cancel.
      if (EXTERNAL_LIFECYCLE_ADAPTER_TYPE_SET.has(existing.adapterType)) {
        try {
          await heartbeat.cancelExternalRuntimeReservationHoldersForAgent(
            id,
            `Cancelled because the agent's adapter type changed from ${existing.adapterType} to ${agent.adapterType}`,
          );
        } catch (error) {
          // Non-fatal, and deliberately so: the adapter-type change itself has
          // already committed, and refusing to return it would leave the
          // caller believing the migration failed when it did not. The reaper
          // and alert still expose the stranded state if teardown fails.
          logger.warn(
            {
              err: error,
              agentId: id,
              from: existing.adapterType,
              to: agent.adapterType,
            },
            "adapter-type change: reservation-holder teardown failed",
          );
        }
      }
    }

    // Auto-wakeup when heartbeat.enabled flips false → true (BLO-13048).
    // K8s-Job adapters (opencode_k8s, claude_k8s) read heartbeat.enabled at
    // pod boot time; re-enabling via a plain PATCH leaves any stale pod dead
    // until the ~90-min stall guard fires. Triggering an immediate wakeup
    // here forces the control plane to recycle the stale Job and boot a fresh
    // pod with the flag enabled. This is safe for all adapter types — a
    // heartbeat.wakeup on an already-running agent is a no-op (skipped).
    const wasHeartbeatEnabled = parseSchedulerHeartbeatPolicy(existing.runtimeConfig).enabled;
    const isHeartbeatEnabled = parseSchedulerHeartbeatPolicy(agent.runtimeConfig).enabled;
    if (!wasHeartbeatEnabled && isHeartbeatEnabled) {
      try {
        await heartbeat.wakeup(id, {
          source: "on_demand",
          triggerDetail: "system",
          requestedByActorType: req.actor.type === "agent" ? "agent" : "user",
          requestedByActorId: req.actor.type === "agent" ? req.actor.agentId ?? null : req.actor.userId ?? null,
          reason: "heartbeat re-enabled",
          contextSnapshot: { trigger: "heartbeat_reenabled", triggeredBy: req.actor.type },
        });
      } catch {
        // Non-fatal: wakeup failure does not roll back the config update.
        // The agent will be picked up on its next scheduled heartbeat cycle.
      }
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "agent.updated",
      entityType: "agent",
      entityId: agent.id,
      details: summarizeAgentUpdateDetails(patchData),
    });

    // PEN-5225: the round-trip echo. An entitled editor must read back what it just saved —
    // handing it the sentinel here is how a masked value gets `PATCH`ed into live config.
    // (`stripRedactedEnvBindingsFromAdapterConfig` would restore it, but relying on the inverse
    // to undo a mask the response had no reason to apply is the wrong order of defences.)
    res.json(redactAgentSecrets(
      agent,
      await resolveWorkspaceRuntimeViewer(access, req, agent.companyId),
    ));
  });

  router.post("/agents/:id/pause", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    if (!(await getAccessibleAgent(req, res, id))) {
      return;
    }
    const agent = await svc.pause(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await heartbeat.cancelActiveForAgent(id);

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.paused",
      entityType: "agent",
      entityId: agent.id,
    });

    res.json(redactAgentSecrets(agent, await resolveWorkspaceRuntimeViewer(access, req, agent.companyId)));
  });

  router.post("/agents/:id/resume", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleAgent(req, res, id);
    if (!existing) {
      return;
    }
    if (existing.orgChainHealth?.status === "invalid_org_chain") {
      res.status(409).json({
        error: existing.orgChainHealth?.repairGuidance ?? "Repair this agent's reporting chain before resuming it",
      });
      return;
    }
    const agent = await svc.resume(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.resumed",
      entityType: "agent",
      entityId: agent.id,
    });

    res.json(redactAgentSecrets(agent, await resolveWorkspaceRuntimeViewer(access, req, agent.companyId)));
  });

  router.post("/agents/:id/clear-error", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleAgent(req, res, id);
    if (!existing) {
      return;
    }
    if (existing.orgChainHealth?.status === "invalid_org_chain") {
      res.status(409).json({
        error: existing.orgChainHealth?.repairGuidance ?? "Repair this agent's reporting chain before clearing its error",
      });
      return;
    }

    const agent = await svc.clearError(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.error_cleared",
      entityType: "agent",
      entityId: agent.id,
    });

    res.json(redactAgentSecrets(agent, await resolveWorkspaceRuntimeViewer(access, req, agent.companyId)));
  });

  router.post("/agents/:id/approve", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleAgent(req, res, id);
    if (!existing) {
      return;
    }
    if (existing.status !== "pending_approval") {
      res.status(409).json({ error: "Only pending approval agents can be approved" });
      return;
    }

    // Resolve the linked hire approval (clears it from the inbox) and run the
    // shared approval side effects: agent activation, budget policy, and the
    // hire-approved notification. Fall back to direct activation if no open
    // approval record exists (e.g. agents created before approvals were tracked).
    const decidedByUserId = req.actor.userId ?? "board";
    const openApproval = await approvalsSvc.findOpenHireApprovalForAgent(existing.companyId, id);

    let agent: Awaited<ReturnType<typeof svc.getById>> | null = null;
    if (openApproval) {
      await approvalsSvc.approve(openApproval.id, decidedByUserId);
      agent = await svc.getById(id);
    } else {
      const approval = await svc.activatePendingApproval(id);
      if (!approval) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      if (!approval.activated) {
        res.status(409).json({ error: "Only pending approval agents can be approved" });
        return;
      }
      agent = approval.agent;
    }

    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.approved",
      entityType: "agent",
      entityId: agent.id,
      details: { source: "agent_detail", approvalId: openApproval?.id ?? null },
    });

    res.json(redactAgentSecrets(agent, await resolveWorkspaceRuntimeViewer(access, req, agent.companyId)));
  });

  router.post("/agents/:id/terminate", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleAgent(req, res, id);
    if (!existing) {
      return;
    }

    // Terminating an agent that is still awaiting approval is the agent-detail
    // equivalent of rejecting the hire. When a linked hire approval is still
    // open, delegate to approvalsSvc.reject(), which both resolves the approval
    // (clearing the inbox "Approve/Reject" card) and terminates the agent.
    // Mirror the approve path's branch-or-fallback so we never terminate twice:
    // reject() already calls agentsSvc.terminate() internally.
    let agent: Awaited<ReturnType<typeof svc.terminate>> = null;
    if (existing.status === "pending_approval") {
      const openApproval = await approvalsSvc.findOpenHireApprovalForAgent(existing.companyId, id);
      if (openApproval) {
        await approvalsSvc.reject(openApproval.id, req.actor.userId ?? "board");
        agent = await svc.getById(id);
      }
    }
    if (!agent) {
      agent = await svc.terminate(id);
    }
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    const companyAgentRows = await db
      .select({
        id: agentsTable.id,
        companyId: agentsTable.companyId,
        name: agentsTable.name,
        reportsTo: agentsTable.reportsTo,
        status: agentsTable.status,
      })
      .from(agentsTable)
      .where(eq(agentsTable.companyId, agent.companyId));
    const invalidOrgChainDescendantIds = listInvalidOrgChainDescendantIds(id, companyAgentRows);
    const cancellation = await heartbeat.cancelInvocationsForAgents(
      [id, ...invalidOrgChainDescendantIds],
      "Cancelled because the agent was terminated or became invalid-org-chain under a terminated manager",
    );

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.terminated",
      entityType: "agent",
      entityId: agent.id,
      details: {
        invalidOrgChain: {
          descendantCount: invalidOrgChainDescendantIds.length,
          descendantIds: invalidOrgChainDescendantIds,
          state: invalidOrgChainDescendantIds.length > 0 ? "descendants_invalid_under_terminated_manager" : "none",
        },
        cancellation: {
          agentIds: cancellation.agentIds,
          runsCancelled: cancellation.runsCancelled,
          wakeupsCancelled: cancellation.wakeupsCancelled,
        },
      },
    });

    res.json(redactAgentSecrets(agent, await resolveWorkspaceRuntimeViewer(access, req, agent.companyId)));
  });

  router.delete("/agents/:id", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    if (!(await getAccessibleAgent(req, res, id))) {
      return;
    }
    const agent = await svc.remove(id);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.deleted",
      entityType: "agent",
      entityId: agent.id,
    });

    res.json({ ok: true });
  });

  router.get("/agents/:id/keys", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const agent = await getAccessibleAgent(req, res, id);
    if (!agent) {
      return;
    }
    const keys = await svc.listKeys(id);
    res.json(keys);
  });

  router.post("/agents/:id/keys", validate(createAgentKeySchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const agent = await getAccessibleAgent(req, res, id);
    if (!agent) {
      return;
    }
    const key = await svc.createApiKey(id, req.body.name, req.body.scope, {
      responsibleUserId: req.actor.userId ?? null,
    });

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.key_created",
      entityType: "agent",
      entityId: agent.id,
      details: {
        keyId: key.id,
        name: key.name,
        scope: key.scope,
        responsibleUserId: key.responsibleUserId,
      },
    });

    res.status(201).json(key);
  });

  router.delete("/agents/:id/keys/:keyId", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const keyId = req.params.keyId as string;
    const agent = await getAccessibleAgent(req, res, id);
    if (!agent) {
      return;
    }

    const key = await svc.getKeyById(keyId);
    if (!key || key.agentId !== agent.id) {
      res.status(404).json({ error: "Key not found" });
      return;
    }

    const revoked = await svc.revokeKey(agent.id, keyId);
    if (!revoked) {
      res.status(404).json({ error: "Key not found" });
      return;
    }

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.key_revoked",
      entityType: "agent",
      entityId: agent.id,
      details: { keyId: key.id, name: key.name },
    });

    res.json({ ok: true });
  });

  // Shared handler body for the wakeup-style endpoints. The two routes differ
  // only in:
  //  - `source` — the modern /wakeup endpoint reads it from the request body
  //    (timer|assignment|on_demand|automation) while the legacy
  //    /heartbeat/invoke endpoint hardcodes "on_demand", since it has only
  //    ever produced on-demand invocations.
  //  - skipped-response shape — the modern endpoint surfaces the rich
  //    SkippedWakeupResponse; the legacy endpoint stays on the simpler
  //    { status: "skipped" } shape for backward compat.
  type HeartbeatSource = "timer" | "assignment" | "on_demand" | "automation";
  type WakeupRouteOpts = {
    source: HeartbeatSource | undefined;
    skippedResponse: (agent: NonNullable<Awaited<ReturnType<typeof svc.getById>>>) => unknown | Promise<unknown>;
  };
  const handleWakeupRoute = async (
    req: Request,
    res: Response,
    opts: WakeupRouteOpts,
  ): Promise<void> => {
    const id = req.params.id as string;
    const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!agent) return;

    if (req.actor.type === "agent") {
      if (req.actor.agentId !== id) {
        res.status(403).json({ error: "Agent can only invoke itself" });
        return;
      }
    } else {
      await assertBoardCanManageAgentsForCompany(req, agent.companyId);
    }
    if (agent.orgChainHealth?.status === "invalid_org_chain") {
      res.status(409).json({
        error: agent.orgChainHealth?.repairGuidance ?? "Repair this agent's reporting chain before starting runs",
      });
      return;
    }

    const run = await heartbeat.wakeup(id, {
      source: opts.source,
      triggerDetail: req.body.triggerDetail ?? "manual",
      reason: req.body.reason ?? null,
      payload: req.body.payload ?? null,
      idempotencyKey: req.body.idempotencyKey ?? null,
      requestedByActorType: req.actor.type === "agent" ? "agent" : "user",
      requestedByActorId: req.actor.type === "agent" ? req.actor.agentId ?? null : req.actor.userId ?? null,
      contextSnapshot: {
        triggeredBy: req.actor.type,
        actorId: req.actor.type === "agent" ? req.actor.agentId : req.actor.userId,
        forceFreshSession: req.body.forceFreshSession === true,
      },
    });

    if (!run) {
      res.status(202).json(await opts.skippedResponse(agent));
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: agent.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: run.id,
      action: "heartbeat.invoked",
      entityType: "heartbeat_run",
      entityId: run.id,
      details: { agentId: id },
    });

    res.status(202).json(run);
  };

  router.post("/agents/:id/wakeup", validate(wakeAgentSchema), async (req, res) => {
    await handleWakeupRoute(req, res, {
      source: req.body.source,
      skippedResponse: (agent) => buildSkippedWakeupResponse(agent, req.body.payload ?? null),
    });
  });

  router.post("/agents/:id/heartbeat/invoke", async (req, res) => {
    // Legacy endpoint. Hardcodes `source: "on_demand"` (the prior behavior
    // before the wakeup/invoke convergence). Reads scope fields directly off
    // the body without `validate(wakeAgentSchema)` because callers — including
    // the e2e suite — post an empty body, and the schema rejects undefined
    // / missing bodies. Only forwards fields the caller actually supplied so
    // an empty body produces the original fixed-arg `heartbeat.invoke()`
    // shape exactly.
    const id = req.params.id as string;
    const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!agent) return;

    if (req.actor.type === "agent") {
      if (req.actor.agentId !== id) {
        res.status(403).json({ error: "Agent can only invoke itself" });
        return;
      }
    } else {
      await assertBoardCanManageAgentsForCompany(req, agent.companyId);
    }
    if (agent.orgChainHealth?.status === "invalid_org_chain") {
      res.status(409).json({
        error: agent.orgChainHealth?.repairGuidance ?? "Repair this agent's reporting chain before starting runs",
      });
      return;
    }

    const body = (req.body ?? {}) as Partial<{
      reason: unknown;
      payload: unknown;
      idempotencyKey: unknown;
      forceFreshSession: unknown;
      triggerDetail: unknown;
    }>;
    const contextSnapshot: Record<string, unknown> = {
      triggeredBy: req.actor.type,
      actorId: req.actor.type === "agent" ? req.actor.agentId : req.actor.userId,
    };
    if (body.forceFreshSession === true) {
      contextSnapshot.forceFreshSession = true;
    }
    const wakeOpts: Parameters<typeof heartbeat.wakeup>[1] = {
      source: "on_demand",
      triggerDetail: typeof body.triggerDetail === "string" ? body.triggerDetail as "manual" | "system" | "ping" | "callback" : "manual",
      requestedByActorType: req.actor.type === "agent" ? "agent" : "user",
      requestedByActorId: req.actor.type === "agent" ? req.actor.agentId ?? null : req.actor.userId ?? null,
      contextSnapshot,
    };
    if (typeof body.reason === "string" && body.reason.length > 0) {
      wakeOpts.reason = body.reason;
    }
    if (body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)) {
      wakeOpts.payload = body.payload as Record<string, unknown>;
    }
    if (typeof body.idempotencyKey === "string" && body.idempotencyKey.length > 0) {
      wakeOpts.idempotencyKey = body.idempotencyKey;
    }
    const run = await heartbeat.wakeup(id, wakeOpts);

    if (!run) {
      res.status(202).json({ status: "skipped" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: agent.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: run.id,
      action: "heartbeat.invoked",
      entityType: "heartbeat_run",
      entityId: run.id,
      details: { agentId: id },
    });

    res.status(202).json(run);
  });

  router.post("/agents/:id/claude-login", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const agent = await getAccessibleResource(req, res, svc.getById(id), "Agent not found");
    if (!agent) return;
    await assertBoardCanManageAgentsForCompany(req, agent.companyId);
    if (agent.adapterType !== "claude_local") {
      res.status(400).json({ error: "Login is only supported for claude_local agents" });
      return;
    }

    const config = asRecord(agent.adapterConfig) ?? {};
    const { config: runtimeConfig } = await secretsSvc.resolveAdapterConfigForRuntime(agent.companyId, config);
    const result = await runClaudeLogin({
      runId: `claude-login-${randomUUID()}`,
      agent: {
        id: agent.id,
        companyId: agent.companyId,
        name: agent.name,
        adapterType: agent.adapterType,
        adapterConfig: agent.adapterConfig,
      },
      config: runtimeConfig,
    });

    res.json(result);
  });

  router.get("/companies/:companyId/heartbeat-runs", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const agentId = req.query.agentId as string | undefined;
    // PEN-4902: `from` / `to` / `countOnly` used to be accepted and dropped on
    // the floor. A caller date-ranging runs got a 200, a plausible shape, and
    // the newest rows in the company under a window label — the answer looked
    // like data, so nothing re-checked it. Honoured here; unparseable is now a
    // 400 rather than a silent unbounded read.
    const createdAtWindow = parseRunCreatedAtWindow(req.query);
    const limitParam = req.query.limit as string | undefined;
    const limit = limitParam ? Math.max(1, Math.min(1000, parseInt(limitParam, 10) || 200)) : undefined;
    const summary = req.query.summary === "true" || req.query.summary === "1";
    if (req.query.countOnly === "true" || req.query.countOnly === "1") {
      res.json({ count: await heartbeat.countRuns(companyId, agentId, createdAtWindow) });
      return;
    }
    const runs = await heartbeat.list(companyId, agentId, limit, { summary, ...createdAtWindow });
    // PEN-3149 ruling, folded into PEN-3142. This is the bulk feed: without
    // it, narrowing the per-run `/log` body would be decorative, since the
    // same prose leaves here for every run in the company at once via the
    // `result_summary` / `result_result` / `result_message` projection.
    // Gated per owning agent, memoized, so a mixed page costs one decision
    // per distinct agent.
    const canReadTranscript = runTranscriptReadGate(req, access, companyId);
    res.json(
      await Promise.all(
        runs.map(async (run) =>
          (await canReadTranscript((run as { agentId?: string | null }).agentId ?? null))
            ? run
            : withholdRunTranscriptStateContent(run as unknown as Record<string, unknown>),
        ),
      ),
    );
  });

  router.get("/companies/:companyId/pr-review-queue", async (req, res) => {
    const companyId = req.params.companyId as string;
    // Read-only and company-scoped: agents need it to see which run holds a
    // `pr_review:<repo>:<n>` key without cluster access (BLO-31961).
    assertCompanyAccess(req, companyId);

    const { lookbackHours = 24, limit = 200 } = z.object({
      lookbackHours: z.coerce.number().int().min(1).max(168).optional(),
      limit: z.coerce.number().int().min(1).max(1000).optional(),
    }).parse(req.query);
    const now = new Date();
    const terminalCutoff = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000);

    const columns = {
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      agentName: agentsTable.name,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      contextSnapshot: heartbeatRuns.contextSnapshot,
      createdAt: heartbeatRuns.createdAt,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
    };
    const prReviewPredicate = and(
      or(
        sql`starts_with(${heartbeatRuns.contextWakeReason}, 'github_pr_')`,
        sql`${heartbeatRuns.contextSnapshot} ->> 'reviewKind' = 'pr_review'`,
      ),
      sql`case jsonb_typeof(${heartbeatRuns.contextSnapshot} -> 'githubPrNumber')
        when 'number' then pg_input_is_valid(${heartbeatRuns.contextSnapshot} ->> 'githubPrNumber', 'double precision')
        when 'string' then
          btrim(${heartbeatRuns.contextSnapshot} ->> 'githubPrNumber') ~ '^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?$'
          and pg_input_is_valid(btrim(${heartbeatRuns.contextSnapshot} ->> 'githubPrNumber'), 'double precision')
        else false
      end`,
    );
    const activePredicate = and(
      eq(heartbeatRuns.companyId, companyId),
      prReviewPredicate,
      inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
    );
    const [activeSummary, activeCandidates, oldestQueuedCandidates, terminalCandidates] = await db.transaction(async (tx) => {
      const baseQuery = () => tx
        .select(columns)
        .from(heartbeatRuns)
        .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id));
      const activeSummaryPromise = tx
        .select({
          agentId: heartbeatRuns.agentId,
          agentName: agentsTable.name,
          activeCount: sql<number>`count(*)::int`,
          queuedCount: sql<number>`count(*) filter (where ${heartbeatRuns.status} in ('queued', 'scheduled_retry'))::int`,
          oldestQueuedAt: sql<Date | string | null>`min(${heartbeatRuns.createdAt}) filter (where ${heartbeatRuns.status} in ('queued', 'scheduled_retry'))`,
        })
        .from(heartbeatRuns)
        .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
        .where(activePredicate)
        .groupBy(heartbeatRuns.agentId, agentsTable.name);
      const activeRowsPromise = baseQuery()
        .where(activePredicate)
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
        .limit(limit + 1);
      const oldestQueuedRowsPromise = tx
        .selectDistinctOn([heartbeatRuns.agentId], columns)
        .from(heartbeatRuns)
        .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            prReviewPredicate,
            inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]),
          ),
        )
        .orderBy(heartbeatRuns.agentId, asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id));
      const terminalRowsPromise = baseQuery()
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            prReviewPredicate,
            gte(heartbeatRuns.finishedAt, terminalCutoff),
          ),
        )
        .orderBy(desc(heartbeatRuns.finishedAt), desc(heartbeatRuns.id))
        .limit(limit + 1);

      return Promise.all([
        activeSummaryPromise,
        activeRowsPromise,
        oldestQueuedRowsPromise,
        terminalRowsPromise,
      ]);
    }, {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });

    const terminalRowsTruncated = terminalCandidates.length > limit;
    const activePrReviewRows = [...oldestQueuedCandidates, ...activeCandidates.slice(0, limit)]
      .filter((row, index, allRows) =>
        ["queued", "scheduled_retry", "running"].includes(row.status)
        && derivePaperclipPrReview(row.contextSnapshot) !== null
        && allRows.findIndex((candidate) => candidate.id === row.id) === index
      );
    const activeRowsTruncated = activeSummary.reduce((count, summary) => count + summary.activeCount, 0)
      > activePrReviewRows.length;
    const terminalRows = terminalCandidates.slice(0, limit).filter((row) =>
      row.finishedAt !== null && derivePaperclipPrReview(row.contextSnapshot) !== null
    );
    const rows = [...activePrReviewRows, ...terminalRows]
      .filter((row, index, allRows) => allRows.findIndex((candidate) => candidate.id === row.id) === index)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));

    const byAgent = new Map<string, {
      agentId: string;
      agentName: string;
      queuedCount: number;
      oldestQueuedAt: Date | null;
      runs: Array<Record<string, unknown>>;
    }>();

    for (const summary of activeSummary) {
      byAgent.set(summary.agentId, {
        agentId: summary.agentId,
        agentName: summary.agentName,
        queuedCount: summary.queuedCount,
        // BLO-20396: coerce at the boundary. `sql<Date | null>` only sets the
        // compile-time generic — drizzle's postgres-js driver runs
        // mapFromDriverValue for real column references, not for raw
        // expressions, so this aggregate arrives as a timestamp *string* and
        // calling .getTime() on it later 500s the whole endpoint.
        oldestQueuedAt: toDateOrNull(summary.oldestQueuedAt),
        runs: [],
      });
    }

    for (const row of rows) {
      const prReview = derivePaperclipPrReview(row.contextSnapshot);
      if (!prReview) continue;
      const group = byAgent.get(row.agentId) ?? {
        agentId: row.agentId,
        agentName: row.agentName,
        queuedCount: 0,
        oldestQueuedAt: null,
        runs: [],
      };
      const ageEnd = row.finishedAt ?? now;
      const disposition = row.status === "queued"
        ? "queued"
        : row.status === "scheduled_retry"
          ? "scheduled_retry"
          : row.status === "running"
            ? "dispatched"
            : row.status === "succeeded"
              ? "succeeded"
              : row.errorCode ?? row.status;
      group.runs.push({
        id: row.id,
        status: row.status,
        disposition,
        errorCode: row.errorCode,
        repoFullName: prReview.repoFullName,
        prNumber: prReview.prNumber,
        headSha: prReview.headSha,
        ageMs: Math.max(0, ageEnd.getTime() - row.createdAt.getTime()),
        createdAt: row.createdAt,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        scheduledRetryAt: row.scheduledRetryAt,
      });
      byAgent.set(row.agentId, group);
    }

    res.json({
      generatedAt: now,
      lookbackHours,
      detailLimit: limit,
      truncated: activeRowsTruncated || terminalRowsTruncated,
      truncatedSections: {
        activeRuns: activeRowsTruncated,
        terminalRuns: terminalRowsTruncated,
      },
      agents: [...byAgent.values()]
        .sort((a, b) => a.agentName.localeCompare(b.agentName) || a.agentId.localeCompare(b.agentId))
        .map((group) => ({
          agentId: group.agentId,
          agentName: group.agentName,
          queuedCount: group.queuedCount,
          oldestQueuedAt: group.oldestQueuedAt,
          oldestQueuedAgeMs: group.oldestQueuedAt
            ? Math.max(0, now.getTime() - group.oldestQueuedAt.getTime())
            : null,
          runs: group.runs,
        })),
    });
  });

  /**
   * Which agents cannot run right now, and until when (BLO-24011).
   *
   * A `scheduled_retry` park is invisible at fleet level today: the only way to
   * discover that an agent is parked is to invoke a heartbeat on it and notice
   * you got an existing run back. During the 2026-08-09 capacity incident that
   * meant a critical issue sat assigned to a frozen agent, looking owned,
   * because nothing answered "is this agent actually able to work?".
   *
   * Ordered soonest-due first so the tail of the list is the part that needs
   * attention, and `overdueMs` is computed server-side because a park whose due
   * time has passed without the sweep promoting it is a different failure from
   * a park that is simply long.
   *
   * Two units in the response, and they are not interchangeable (PEN-3607):
   * `agents[]` / `*RunCount` are per PARKED RUN, `*AgentCount` is per SEAT. One
   * seat can hold several overdue parks at once, which is what the production
   * measurement behind PEN-3607 actually looked like.
   */
  router.get("/companies/:companyId/parked-agents", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const { reason, limit = 200 } = z.object({
      reason: z.string().min(1).max(64).optional(),
      limit: z.coerce.number().int().min(1).max(1000).optional(),
    }).parse(req.query);

    const now = new Date();
    const rows = await db
      .select({
        runId: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        agentName: agentsTable.name,
        agentStatus: agentsTable.status,
        adapterType: agentsTable.adapterType,
        scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
        scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
        scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
        // PEN-3607: needed to tell a still-parked row from a promoted-but-
        // unclaimed one. Both answer "cannot run", but only the second is a
        // dispatch fault, and before this the two were indistinguishable
        // because only one of them was selected at all.
        runStatus: heartbeatRuns.status,
        // PEN-3607 (Ally review): the instant promotion moved this row into
        // `queued`. It is the ONLY field that separates "the promotion sweep
        // was slow" from "the dispatcher has not claimed it" — see the
        // `queuedForMs` comment below, and the column's own docblock in
        // `packages/db/src/schema/heartbeat_runs.ts`, which exists because
        // reading a promoted retry's backoff as dispatch wait is "the exact
        // false-stranded-run signal BLO-21116 exists to kill".
        queuedAt: heartbeatRuns.queuedAt,
        errorCode: heartbeatRuns.errorCode,
        createdAt: heartbeatRuns.createdAt,
        // The park metadata (advertised reset, clamped-from horizon) lives only
        // in result_json — the generated columns project summary/error, not these.
        resultJson: heartbeatRuns.resultJson,
      })
      .from(heartbeatRuns)
      .innerJoin(agentsTable, eq(agentsTable.id, heartbeatRuns.agentId))
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          // PEN-3607: `scheduled_retry` alone was a census of the wrong
          // population. `promoteScheduledRetryRun` (`heartbeat.ts`) flips a
          // due park to `queued` and deliberately does NOT clear
          // `scheduledRetryAt` / `scheduledRetryReason` /
          // `scheduledRetryAttempt`, so from the instant a park is promoted
          // it leaves this endpoint entirely — and if dispatch then never
          // claims it, the seat is dark and the census reads clean.
          //
          // Measured on UX Designer `bcba1cc7` (2026-09-29): four runs
          // `queued`, two carrying `ccrotate_capacity` parks ~29 h past due,
          // seat dark 33 h, and this endpoint returned `parkedCount: 2 ·
          // overdueCount: 0` with the agent absent. The one surface whose
          // stated job is "which agents cannot run right now, and until when"
          // was structurally unable to answer for the failure mode that had
          // actually taken a seat out.
          //
          // A promoted park is only counted once it is genuinely overdue
          // (`scheduledRetryAt <= now`), which is the same instant that made
          // it eligible for promotion. So the ordinary promote→claim transit
          // can appear here, but only for as long as it is actually waiting,
          // and `overdueMs` states exactly how long. A row whose due time is
          // still in the future is not overdue and is not admitted by this
          // arm at all. `runStatus` keeps the two populations separable.
          or(
            eq(heartbeatRuns.status, "scheduled_retry"),
            and(
              eq(heartbeatRuns.status, "queued"),
              isNotNull(heartbeatRuns.scheduledRetryAt),
              lte(heartbeatRuns.scheduledRetryAt, now),
            ),
          ),
          ...(reason ? [eq(heartbeatRuns.scheduledRetryReason, reason)] : []),
        ),
      )
      .orderBy(asc(heartbeatRuns.scheduledRetryAt))
      .limit(limit + 1);

    const truncated = rows.length > limit;
    // Same per-agent read decision the agents list applies, so an agent caller
    // sees exactly the agents it is already allowed to see — this endpoint adds
    // a schedule view, not a new visibility boundary.
    const visible = await filterAgentsForActor(
      req,
      rows.slice(0, limit).map((row) => ({ ...row, id: row.agentId, companyId })),
      companyId,
    );
    const parked = visible.map((row) => {
      const result = (row.resultJson ?? {}) as Record<string, unknown>;
      // Read through the writer's binding: `result` is `Record<string, unknown>`,
      // so a bare-literal property read here would not be type-checked and a
      // rename would silently null this field (BLO-35263).
      const advertisedResumeAt = result[CCROTATE_CAPACITY_ADVERTISED_RESUME_AT_KEY];
      const dueMs = row.scheduledRetryAt?.getTime() ?? null;
      const queuedAtMs = row.queuedAt?.getTime() ?? null;
      return {
        agentId: row.agentId,
        agentName: row.agentName,
        agentStatus: row.agentStatus,
        adapterType: row.adapterType,
        runId: row.runId,
        // `scheduled_retry` = still parked, waiting out its own horizon.
        // `queued` = the park already fired and promotion succeeded; what has
        // not happened is the dispatch claim. Callers triaging a dark seat
        // need that split, because the remedies are unrelated: the first is
        // provider capacity, the second is the dispatcher.
        //
        // For how long the dispatch claim has been outstanding read
        // `queuedForMs`, not `overdueMs` — on a `queued` row those are
        // different numbers, and only the first is the dispatcher's.
        runStatus: row.runStatus,
        reason: row.scheduledRetryReason,
        attempt: row.scheduledRetryAttempt,
        errorCode: row.errorCode,
        parkedSince: row.createdAt,
        scheduledRetryAt: row.scheduledRetryAt,
        retryInMs: dueMs === null ? null : Math.max(0, dueMs - now.getTime()),
        // How long past its OWN due time this park is — nothing more.
        //
        // On a `scheduled_retry` row that is the whole story: the sweep has
        // not promoted it, so due→now is the entire delay.
        //
        // On a `queued` row it spans park-due → promotion → now, so it is the
        // SUM of promotion lag and dispatch wait, and attributing all of it to
        // the dispatcher is wrong. A sweep wedged 28 h that promotes a due
        // park 10 min ago yields `overdueMs ≈ 29 h` on a run whose dispatch
        // wait is 10 min — the opposite triage conclusion. Use `queuedForMs`
        // to attribute the second span, and the difference for the first.
        overdueMs: dueMs === null ? null : Math.max(0, now.getTime() - dueMs),
        // Promotion instant (`heartbeat_runs.queued_at`), stamped by the exact
        // transition that moves a due park into `queued`. Null on a
        // `scheduled_retry` row, which has not been queued.
        queuedAt: row.runStatus === "queued" ? row.queuedAt : null,
        // Time this run has actually been waiting for a dispatch slot.
        //
        // Deliberately NOT `coalesce(queuedAt, scheduledRetryAt)`: that
        // fallback is precisely the park-due→now conflation above, so it would
        // reintroduce the overstatement on exactly the rows where the true
        // value is unknown. A `queued` row predating the `queued_at` stamp
        // therefore reports null — "dispatch wait unmeasurable on this row" —
        // rather than a number an operator would act on. `overdueMs` still
        // carries the honest upper bound there.
        queuedForMs:
          row.runStatus === "queued" && queuedAtMs !== null
            ? Math.max(0, now.getTime() - queuedAtMs)
            : null,
        // What the provider asked for, beside what we actually booked, so the
        // two can be compared without opening the run.
        penstockProvider: typeof result.penstockProvider === "string" ? result.penstockProvider : null,
        penstockModel: typeof result.penstockModel === "string" ? result.penstockModel : null,
        // PEN-3323: which *kind* of denial parked this run —
        // `penstock.model_capacity_unavailable` (429, pool exhausted) or
        // `penstock.model_temporarily_unavailable` (503, provider down). Both
        // book `scheduledRetryReason = "ccrotate_capacity"` deliberately, so
        // this is the only place the two are distinguishable, and without it
        // this endpoint could not tell an exhausted pool from a dead provider.
        //
        // Two limits on reading it, so nothing is built on it that it cannot
        // carry (see the writer's docblock in `ccrotate-capacity-retry.ts`):
        // it is present only while the run is *parked*, and it is not a
        // historical census.
        penstockReason: typeof result.penstockReason === "string" ? result.penstockReason : null,
        // BLO-42916: which gate probe produced the denial — "capacity" (the
        // cheap cached `GET /v1/pools/default/capacity`) or "messages_fallback"
        // (a real `POST /v1/messages` against the exhausted provider). Both
        // persist the same `penstockReason`, so without this a parked row
        // cannot say whether its re-probe spent provider inference quota —
        // which is the cost the 15m re-probe cadence assumes it is not paying.
        //
        // Same two limits as `penstockReason`: parked rows only, not a census.
        penstockProbePath: typeof result.penstockProbePath === "string" ? result.penstockProbePath : null,
        penstockRetryAfterSeconds:
          typeof result.penstockRetryAfterSeconds === "number" ? result.penstockRetryAfterSeconds : null,
        penstockAdvertisedResumeAt: typeof advertisedResumeAt === "string" ? advertisedResumeAt : null,
        capacityParkClampedFrom:
          typeof result.penstockCapacityParkClampedFrom === "string"
            ? result.penstockCapacityParkClampedFrom
            : null,
      };
    });

    // PEN-3607 (Ally review): `agents[]` is one entry per parked RUN, and since
    // the `queued` arm landed, several rows for one seat is the normal case
    // rather than a curiosity — the motivating production measurement was a
    // single dark seat (UX Designer `bcba1cc7`) holding TWO overdue
    // `ccrotate_capacity` rows. Nothing here dedupes, so the old
    // `parkedCount` / `overdueCount` counted runs while being read, on an
    // endpoint called `parked-agents`, as a count of seats.
    //
    // Both units are now published under names that say which they are. The
    // rename is deliberate over a silent redefinition: a stale caller reading
    // `overdueCount` gets `undefined` and fails loudly, where leaving the name
    // in place would have kept returning a plausible, wrong seat count.
    const overdueRuns = parked.filter((entry) => (entry.overdueMs ?? 0) > 0);
    res.json({
      generatedAt: now,
      reason: reason ?? null,
      limit,
      // NB: `limit` bounds ROWS, not seats, so a truncated response under-counts
      // agents as well as runs — treat both agent counts as lower bounds when
      // this is true.
      truncated,
      parkedRunCount: parked.length,
      overdueRunCount: overdueRuns.length,
      // The seat-level answer to the question this endpoint is named for. These
      // are what "how many agents cannot run right now" means; the run counts
      // above are how many parks those seats are holding between them.
      parkedAgentCount: new Set(parked.map((entry) => entry.agentId)).size,
      overdueAgentCount: new Set(overdueRuns.map((entry) => entry.agentId)).size,
      // One entry per parked RUN. A seat holding several parks appears once per
      // park; dedupe on `agentId` if you need seats.
      agents: parked,
    });
  });

  router.get("/companies/:companyId/live-runs", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    // `minCount` is a padding floor for callers that want a minimum number of
    // recent runs to render (e.g. dashboard cards). It must default to 0 so
    // callers asking for "live runs" get only actually-live runs — otherwise
    // every caller with no minCount param gets up to 50 historical runs
    // padded in and renders bogus "live" counts.
    const minCount = readLiveRunsQueryInt(req.query.minCount, 50, 0);
    const limit = readLiveRunsQueryInt(req.query.limit, 50, 50);

    const columns = {
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      status: heartbeatRuns.status,
      invocationSource: heartbeatRuns.invocationSource,
      triggerDetail: heartbeatRuns.triggerDetail,
      contextCommentId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'commentId'`.as("contextCommentId"),
      contextWakeCommentId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'wakeCommentId'`.as("contextWakeCommentId"),
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      createdAt: heartbeatRuns.createdAt,
      agentId: heartbeatRuns.agentId,
      agentName: agentsTable.name,
      adapterType: agentsTable.adapterType,
      logBytes: heartbeatRuns.logBytes,
      livenessState: heartbeatRuns.livenessState,
      livenessReason: heartbeatRuns.livenessReason,
      continuationAttempt: heartbeatRuns.continuationAttempt,
      lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
      nextAction: heartbeatRuns.nextAction,
      firstOutputAt: heartbeatRuns.firstOutputAt,
      lastOutputAt: heartbeatRuns.lastOutputAt,
      lastOutputSeq: heartbeatRuns.lastOutputSeq,
      lastOutputStream: heartbeatRuns.lastOutputStream,
      lastOutputBytes: heartbeatRuns.lastOutputBytes,
      processStartedAt: heartbeatRuns.processStartedAt,
      issueId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`.as("issueId"),
    };

    const liveRunsQuery = db
      .select(columns)
      .from(heartbeatRuns)
      .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["queued", "running"]),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt));

    const liveRuns = await liveRunsQuery.limit(limit);
    const targetRunCount = Math.min(minCount, limit);

    // PEN-3149 ruling, folded into PEN-3142. None of the columns selected above
    // carry transcript content — but `decorateActiveRunStatus` ADDS
    // `lastAssistantSnippet` and `currentStatusMessage` from the runtime-status
    // store, so the content arrives after the query, not in it. Reading the
    // column list alone says this route is clean; it is not.
    //
    // This is the widest of the run-state feeds: company-scoped rather than
    // per-issue, so it hands a peer every live agent's current prose in one
    // call with no per-run fetch. Narrowing the per-run routes while leaving
    // it open would have been decorative.
    const canReadTranscript = runTranscriptReadGate(req, access, companyId);
    const projectLiveRun = async (run: (typeof liveRuns)[number]) => {
      const decorated = {
        ...heartbeat.decorateActiveRunStatus(run),
        outputSilence: await heartbeat.buildRunOutputSilence(run),
      };
      return (await canReadTranscript(run.agentId ?? null))
        ? decorated
        : withholdRunTranscriptStateContent(decorated as unknown as Record<string, unknown>);
    };

    if (targetRunCount > 0 && liveRuns.length < targetRunCount) {
      const activeIds = liveRuns.map((r) => r.id);
      const recentRuns = await db
        .select(columns)
        .from(heartbeatRuns)
        .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            not(inArray(heartbeatRuns.status, ["queued", "running"])),
            ...(activeIds.length > 0 ? [not(inArray(heartbeatRuns.id, activeIds))] : []),
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt))
        .limit(targetRunCount - liveRuns.length);

      const rows = [...liveRuns, ...recentRuns];
      res.json(await Promise.all(rows.map(projectLiveRun)));
      return;
    }

    res.json(await Promise.all(liveRuns.map(projectLiveRun)));
  });

  router.get("/heartbeat-runs/:runId", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await getAccessibleResource(req, res, heartbeat.getRun(runId), "Heartbeat run not found");
    if (!run) return;
    const retryExhaustedReason = await heartbeat.getRetryExhaustedReason(runId);
    // BLO-29312: the run's own scheduledRetry* columns describe the park that
    // PRODUCED it, so they cannot answer "was this run retried?". Resolve the
    // outbound edge here so that question costs one read of this endpoint
    // rather than a reverse scan of the company run list.
    const retrySuccessor = await heartbeat.getRetrySuccessor(run);
    const decoratedRun = heartbeat.decorateActiveRunStatus(run);
    // PEN-3149 ruling, folded into PEN-3142: this route is on the run-STATE
    // side of the decision and stays 200 for every company peer — but the row
    // it returns is every column of `heartbeat_runs`, which carries captured
    // output and the adapter result blob. Same decider, same owning-agent
    // scope; only the transcript-bearing fields are projected out.
    const transcriptAccess = await decideRunTranscriptRead(req, access, run);
    const projectedRun = transcriptAccess.allowed
      ? decoratedRun
      : withholdRunTranscriptStateContent(decoratedRun as unknown as Record<string, unknown>);
    res.json(
      redactCurrentUserValue(
        {
          ...projectedRun,
          retryExhaustedReason,
          retrySuccessor,
          outputSilence: await heartbeat.buildRunOutputSilence(run),
        },
        await getCurrentUserRedactionOptions(),
      ),
    );
  });

  router.post("/heartbeat-runs/:runId/cancel", async (req, res) => {
    if (req.actor.type === "none") {
      throw unauthorized();
    }
    const runId = req.params.runId as string;
    // Fetch before authorizing: the recovery path below is scoped by the run's
    // owning agent, so the decision needs the run. `getAccessibleResource`
    // still enforces the company boundary for every actor type.
    const existing = await getAccessibleResource(req, res, heartbeat.getRun(runId), "Heartbeat run not found");
    if (!existing) return;

    // BLO-21947: board keeps unconditional cancel authority. An agent may also
    // cancel, but only a run (a) owned by an agent it manages and (b) provably
    // never dispatched. Before this, cancel was `assertBoard` outright, which
    // combined with `assertCanManageIssueMonitor` to leave a stranded run
    // repairable *only* by its own assignee — whose wake path is exactly what
    // is broken in this failure class — or by a human. A manager that detected
    // the strand, and that the productivity-review generator explicitly routes
    // these to, could not act on it.
    let strandedRecovery: ReturnType<typeof evaluateStrandedRunRecovery> | null = null;
    if (req.actor.type !== "board") {
      const decision = await access.decide({
        actor: req.actor,
        action: "run:recover_stranded",
        resource: { type: "agent", companyId: existing.companyId, agentId: existing.agentId },
      });
      if (!decision.allowed) {
        throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      }
      // The relation is authorized; the precondition is what makes the cancel
      // non-destructive. Keep it here rather than in `authorization.ts`, which
      // has no run data — mirroring how coordination-metadata authorizes the
      // relation and leaves the field allowlist to the route.
      strandedRecovery = evaluateStrandedRunRecovery(existing);
      if (!strandedRecovery.eligible) {
        throw forbidden(
          `Run is not eligible for non-board stranded-run recovery: ${strandedRecovery.reason}`,
          {
            runId: existing.id,
            runStatus: existing.status,
            runStartedAt: existing.startedAt ?? null,
            minAgeMs: STRANDED_RUN_RECOVERY_MIN_AGE_MS,
            allowedRelations: [
              "board user (any run, any status)",
              "an agent that manages the run's owning agent (undispatched runs only)",
            ],
          },
        );
      }
    }

    const run = await heartbeat.cancelRun(
      runId,
      strandedRecovery
        ? "Cancelled by a managing agent: run was never dispatched (stranded-run recovery)"
        : undefined,
    );

    if (run) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: run.companyId,
        actorType: actor.actorType,
        actorId: req.actor.type === "board" ? req.actor.userId ?? "board" : actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "heartbeat.cancelled",
        entityType: "heartbeat_run",
        entityId: run.id,
        details: {
          agentId: run.agentId,
          // Record the precondition that authorized a non-board cancel, so the
          // grant is auditable after the fact rather than only at decision time.
          ...(strandedRecovery?.eligible
            ? {
                strandedRunRecovery: true,
                undispatchedForMs: strandedRecovery.undispatchedForMs,
                minAgeMs: STRANDED_RUN_RECOVERY_MIN_AGE_MS,
              }
            : {}),
        },
      });
    }

    // PEN-3142 (Ally review 5449228335, late lens): on an already-terminal run
    // `cancelRun` mutates nothing and hands back the unmodified `getRun` row —
    // every column of `heartbeat_runs`, captured output included. Board actors
    // skip the decision above, so without this a board actor the `GET` sibling
    // withholds from (a `cloud_tenant` owner) reads the transcript with one POST.
    // Same decider, same projection as `GET /heartbeat-runs/:runId`.
    if (!run) {
      res.json(run);
      return;
    }
    const transcriptAccess = await decideRunTranscriptRead(req, access, run);
    res.json(
      transcriptAccess.allowed
        ? run
        : withholdRunTranscriptStateContent(run as unknown as Record<string, unknown>),
    );
  });

  router.post("/heartbeat-runs/:runId/watchdog-decisions", async (req, res) => {
    const runId = req.params.runId as string;
    const existing = await getAccessibleResource(req, res, heartbeat.getRun(runId), "Heartbeat run not found");
    if (!existing) return;
    const decision = typeof req.body?.decision === "string" ? req.body.decision : "";
    if (!["snooze", "continue", "dismissed_false_positive"].includes(decision)) {
      res.status(400).json({ error: "Unsupported watchdog decision" });
      return;
    }
    const evaluationIssueId = typeof req.body?.evaluationIssueId === "string" ? req.body.evaluationIssueId : null;
    const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 4000) : null;
    const snoozedUntil = decision === "snooze"
      ? new Date(String(req.body?.snoozedUntil ?? ""))
      : null;
    if (decision === "snooze" && (!snoozedUntil || Number.isNaN(snoozedUntil.getTime()) || snoozedUntil <= new Date())) {
      res.status(400).json({ error: "snoozedUntil must be a future ISO datetime" });
      return;
    }

    const row = await recovery.recordWatchdogDecision({
      runId: existing.id,
      actor: req.actor,
      decision: decision as "snooze" | "continue" | "dismissed_false_positive",
      evaluationIssueId,
      reason,
      snoozedUntil,
      createdByRunId: req.actor.runId ?? null,
    });

    res.json(row);
  });

  router.get("/heartbeat-runs/:runId/events", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await getAccessibleResource(req, res, heartbeat.getRun(runId), "Heartbeat run not found");
    if (!run) return;

    const afterSeq = Number(req.query.afterSeq ?? 0);
    const limit = Number(req.query.limit ?? 200);
    const normalizedAfterSeq = Number.isFinite(afterSeq) ? afterSeq : 0;
    const normalizedLimit = Number.isFinite(limit) ? limit : 200;

    // PEN-3142: run STATE stays company-readable, so this route keeps returning
    // 200 with the full event envelope (`seq` — which is the pagination cursor
    // every consumer depends on — plus `eventType`, `stream`, `level`, `color`,
    // `createdAt`). Only the transcript-bearing `message` / `payload` are
    // withheld from a caller that is neither the run's owner, in its manager
    // chain, a human operator, nor a `runs:read_transcript` grant holder.
    //
    // Withholding rather than 403 is the PEN-2777 shape the decision cites:
    // withhold the sensitive field, leave the resource readable. `/log` gets a
    // 403 instead because its entire body is transcript — there is no envelope
    // left to return.
    const transcriptAccess = await decideRunTranscriptRead(req, access, run);

    const events = await heartbeat.listEvents(runId, normalizedAfterSeq, normalizedLimit);
    // PEN-3895 / BLO-34738: an ALLOWED read that disclosed nothing is not a read.
    // This is a cursor-paged feed, so a live tailer sits on the empty tail of a
    // finished run and re-polls it indefinitely; auditing each of those booked a
    // row plus a write on the response path for a page that carried no transcript,
    // and made "who read this run's events" over-report by however often the
    // client happened to poll. Same reasoning already applied to `/log` below,
    // where the empty case arrives as a 404 instead of an empty array.
    //
    // The DENIED write stays unconditional, deliberately. A denial records an
    // ATTEMPT, which happened regardless of what the page would have contained —
    // and PEN-3142 added this route's denied-path audit precisely because it had
    // none, so suppressing it on an empty page would retire the control that row
    // exists to install. `eventCount: 0` is still recorded on that row.
    const disclosedNothing = transcriptAccess.allowed && events.length === 0;
    if (!disclosedNothing) {
      await logRunEventsAccessAudit(
        req,
        run,
        transcriptAccess.allowed ? "allowed" : "denied",
        { afterSeq: normalizedAfterSeq, limit: normalizedLimit, eventCount: events.length },
      );
    }

    const currentUserRedactionOptions = await getCurrentUserRedactionOptions();
    const redactedEvents = events.map((event) => {
      const scanned = redactCurrentUserValue({
        ...event,
        payload: redactEventPayload(event.payload),
      }, currentUserRedactionOptions);
      return transcriptAccess.allowed
        ? scanned
        : withholdRunEventTranscriptContent(scanned as Record<string, unknown>);
    });
    res.json(redactedEvents);
  });

  router.get("/heartbeat-runs/:runId/log", async (req, res) => {
    const runId = req.params.runId as string;
    const offset = Number(req.query.offset ?? 0);
    const normalizedOffset = Number.isFinite(offset) ? offset : 0;
    const limitBytes = readRunLogLimitBytes(req.query.limitBytes);
    const run = await heartbeat.getRunLogAccess(runId);
    if (!run) {
      res.status(404).json({ error: "Heartbeat run not found" });
      return;
    }

    // Preserve the cross-tenant not-found response while retaining an audit
    // record for attempts against a run that actually exists. This avoids an
    // existence oracle without silently dropping denied log-access events.
    if (!hasCompanyAccess(req, run.companyId)) {
      await logRunLogAccessAudit(req, run, "denied", { offset: normalizedOffset, limitBytes });
      res.status(404).json({ error: "Heartbeat run not found" });
      return;
    }

    try {
      assertCompanyAccess(req, run.companyId);
    } catch (error) {
      await logRunLogAccessAudit(req, run, "denied", { offset: normalizedOffset, limitBytes });
      throw error;
    }

    // PEN-3142: the whole response body is transcript, so an unentitled
    // same-company caller gets a 403 rather than a withheld projection.
    //
    // 403 and not 404: the run's EXISTENCE is company-readable by design
    // (`GET /heartbeat-runs/:runId` stays open, per the decision's run-state
    // carve-out), so there is no existence oracle left to protect here and a
    // 404 would only mislead. The cross-tenant 404 above is untouched — that is
    // the case where existence is the secret. The named boundary vocabulary
    // from the decider travels in the error details so a client can tell
    // "wrong tenant" (404), "not entitled to the transcript"
    // (403 `deny_missing_grant`), and "no such run" (404) apart.
    const transcriptAccess = await decideRunTranscriptRead(req, access, run);
    if (!transcriptAccess.allowed) {
      await logRunLogAccessAudit(req, run, "denied", { offset: normalizedOffset, limitBytes });
      throw forbidden(
        transcriptAccess.decision?.explanation ?? "Run transcript access is not permitted for this actor.",
        transcriptAccess.decision
          ? authorizationDeniedDetails(transcriptAccess.decision)
          : { reason: "deny_company_boundary" as const },
      );
    }

    // BLO-34738: audit AFTER `readLog` returns. It throws `notFound("Run log not found")` when the
    // run stored no log (`services/heartbeat.ts`), and a 404 that disclosed nothing is not a read —
    // auditing first booked `result: "allowed"` against it, so "who read this log" over-reported.
    // Denied-path audits stay before the response: those record an attempt, which did happen.
    const result = await heartbeat.readLog(run, {
      offset: normalizedOffset,
      limitBytes,
    });
    await logRunLogAccessAudit(req, run, "allowed", { offset: normalizedOffset, limitBytes });

    res.set("Cache-Control", "no-cache, no-store");
    res.json(result);
  });

  router.get("/heartbeat-runs/:runId/workspace-operations", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await getAccessibleResource(req, res, heartbeat.getRun(runId), "Heartbeat run not found");
    if (!run) return;

    const context = asRecord(run.contextSnapshot);
    const executionWorkspaceId = asNonEmptyString(context?.executionWorkspaceId);
    const operations = await workspaceOperations.listForRun(runId, executionWorkspaceId);
    // Same projection as the execution-workspace route: this endpoint answers with the identical
    // `WorkspaceOperation` rows carrying the same copied `command`/`cwd`, gated only on company
    // scope, so withholding on one route and not the other leaves the exit open one URL over.
    const viewer = await resolveWorkspaceRuntimeViewer(access, req, run.companyId);
    // PEN-3204: second, orthogonal gate — the captured OUTPUT narrows to the
    // run-transcript decision while the operation row stays company-readable.
    //
    // Scoped per operation rather than per route: `listForRun` deliberately also
    // returns run-less workspace-scoped cleanup rows, so the rows in this one
    // response do not all share this run's owner, and `run.agentId` is the wrong
    // answer for the cleanup ones.
    const owners = await workspaceOperations.owningAgentIdsByRunId(
      operations.map((op) => op.heartbeatRunId),
      run.companyId,
    );
    const projected = await withholdUnentitledWorkspaceOperationOutput(
      publicWorkspaceOperations(operations, viewer),
      owners,
      runTranscriptReadGate(req, access, run.companyId),
      boardActorIsTranscriptOperator(req, run.companyId),
    );
    res.json(redactCurrentUserValue(
      projected,
      await getCurrentUserRedactionOptions(),
    ));
  });

  router.get("/workspace-operations/:operationId/log", async (req, res) => {
    const operationId = req.params.operationId as string;
    const offset = Number(req.query.offset ?? 0);
    const normalizedOffset = Number.isFinite(offset) ? offset : 0;
    const limitBytes = readRunLogLimitBytes(req.query.limitBytes);
    const operation = await workspaceOperations.getById(operationId);
    if (!operation) {
      res.status(404).json({ error: "Workspace operation not found" });
      return;
    }

    const audit = (result: "allowed" | "denied", withheld?: boolean) => logLogAccessAudit(req, {
      companyId: operation.companyId,
      entityType: "workspace_operation",
      entityId: operation.id,
      runId: operation.heartbeatRunId,
      logStore: operation.logStore,
    }, result, { offset: normalizedOffset, limitBytes, withheld });

    // Same shape as `/heartbeat-runs/:runId/log` rather than `getAccessibleResource`: keep the
    // cross-tenant 404 so this route is not an existence oracle, without silently dropping the
    // denied access event. `getAccessibleResource`'s own doc block names audit-logged denials as
    // the case that should compose `hasCompanyAccess` directly.
    if (!hasCompanyAccess(req, operation.companyId)) {
      await audit("denied");
      res.status(404).json({ error: "Workspace operation not found" });
      return;
    }

    try {
      assertCompanyAccess(req, operation.companyId);
    } catch (error) {
      await audit("denied");
      throw error;
    }

    // PEN-3204 / merge of 2026-09-20, SUPERSEDED 2026-10-09 — kept because the half of it that
    // still holds is load-bearing. The merge left this route on BLO-34631's
    // `workspace_runtime:read` entitlement and deliberately did NOT also gate it on
    // `decideRunTranscriptRead`, reasoning that the entitlement answers the transcript question
    // more tightly: `workspace_runtime:read` is unmapped in `permissionForAction` and absent from
    // the same-company agent allow-list (`services/authorization.ts`), so NO agent actor resolves
    // `revealRuntimeConfig`.
    //
    // That reasoning is correct for AGENT actors and is still why this route needs no 403 for
    // them. It did NOT hold for human actors — see the divergence documented at the gate below,
    // which is now closed. The route IS additionally gated on `decideRunTranscriptRead` as of
    // that change, so read this paragraph as the agent-side rationale only.
    //
    // Still parked, and deliberately NOT changed by that fix: whether `runs:read_transcript`
    // should REACH this route. The gate below is an AND, so a grant holder who lacks
    // `workspace_runtime:read` still gets the masked body. Widening that is a product decision
    // about the grant's reach rather than a leak, and it wants BLO-34631's survey in hand.
    //
    // Viewer first: the audit record has to say whether this read actually disclosed anything, and
    // only the entitlement knows that. Resolved after the two denial paths, so a caller who never
    // clears company access costs no entitlement lookup.
    const viewer = await resolveWorkspaceRuntimeViewer(access, req, operation.companyId);
    // PEN-3204: AND the run-transcript decision onto the workspace-runtime entitlement, closing
    // the fail-open half of the paragraph above. That paragraph is right that
    // `workspace_runtime:read` is tighter than the transcript gate FOR AGENTS — it is absent from
    // the same-company agent allow-list (PEN-2852), so no agent resolves `revealRuntimeConfig`.
    // It does not hold for humans. The readers whose answer changes are exactly the ones the
    // entitlement admits but the transcript gate refuses, and there are two populations of them:
    //
    //   - Every non-viewer CLOUD-TENANT member, regardless of role — a Cloud owner or admin
    //     included (both are stamped `membershipRole: "owner"`, `middleware/auth.ts`).
    //     `boardActorIsTranscriptOperator` refuses `source: "cloud_tenant"` ahead of any role
    //     test (`routes/authz.ts`), and — absent an explicit `runs:read_transcript` grant — the
    //     decider then answers `deny_missing_grant`, because that grant is seeded for no human
    //     role (`grantsForHumanRole`). The entitlement does not deny them on fallthrough — the
    //     cloud-tenant branch of `services/authorization.ts` returns nothing for
    //     `workspace_runtime:read`, so it lands on the `!permissionKey` block and resolves
    //     `allow_simple_company_member` for any non-viewer member. This is a user-visible Cloud
    //     change: such a reader — a Cloud owner or admin included — now gets the masked body
    //     here, which is what both list routes already give the same actor.
    //   - Any SESSION member (or `board_key` actor — both load their membership rows from the
    //     DB) holding a role outside the transcript gate's union. This is the case the
    //     normalize-vs-raw divergence describes: the two gates read the SAME unconstrained
    //     `company_memberships.membership_role` text column in OPPOSITE failure directions:
    //
    //       - the transcript gate normalizes it (`normalizeHumanRole(v, "viewer")`, union
    //         `[owner, admin, operator, viewer]` + `member -> operator`) and so fails CLOSED on
    //         an unrecognized role — deliberate, see `boardActorIsTranscriptOperator`;
    //       - `workspace_runtime:read` tests the RAW column, `membershipRole !== "viewer"`
    //         (`services/authorization.ts`, `allow_simple_company_member`), and so fails OPEN.
    //
    //     A non-union role really is written: `middleware/auth.ts` persists the Cloud stack role
    //     verbatim for anything that is not owner/admin, and `stackMembershipRole` admits
    //     `support`, so a session actor reading that same membership row carries `support`.
    //
    // Both populations had the captured output withheld on BOTH list routes while this route —
    // one URL over — served the whole log body. That is the "gate on one sibling and not the
    // other" failure this series exists to close, reproduced by the very substitution that was
    // argued as tighter.
    //
    // Strictly narrowing, so it reopens nothing: no reader gains the body. Operator-grade
    // SESSION and `board_key` humans and the local board are admitted by the transcript gate as
    // before, and viewers and agents are already withheld by the entitlement. In particular this
    // is an AND and not an OR, so it does NOT widen `runs:read_transcript` into this route — that
    // remains the parked product question above, untouched.
    //
    // Owner resolution mirrors `withholdUnentitledWorkspaceOperationOutput` rather than
    // re-deriving it: a run-less operation has no owner to decide about, so it falls back to the
    // same human-operator test that helper uses, and withholds for everyone else.
    //
    // Only asked once the entitlement admits the reader: an AND cannot be turned true by its
    // second half, and the entitlement withholds every agent actor, so resolving the owner first
    // cost a `heartbeat_runs` SELECT on each `paperclip run workspace-log` poll that could never
    // disclose anything (Ally review 5473959448). The decision and the audit flag are unchanged.
    let revealLogContent = viewer.revealRuntimeConfig;
    if (revealLogContent) {
      const owners = await workspaceOperations.owningAgentIdsByRunId(
        [operation.heartbeatRunId],
        operation.companyId,
      );
      const ownerAgentId = operation.heartbeatRunId ? owners.get(operation.heartbeatRunId) : undefined;
      revealLogContent = ownerAgentId
        ? await runTranscriptReadGate(req, access, operation.companyId)(ownerAgentId)
        : boardActorIsTranscriptOperator(req, operation.companyId);
    }
    // BLO-34738: then `readLog`, and only then the audit. It throws
    // `notFound("Workspace operation log not found")` when the operation stored no log
    // (`services/workspace-operations.ts`), so auditing first booked `result: "allowed",
    // withheld: true` against a 404 that disclosed nothing — inaccurate on exactly the flag
    // BLO-34631 added for audit accuracy. Same ordering as `/heartbeat-runs/:runId/log`
    // deliberately: the two are one URL apart, and a split audit semantic across them is the
    // failure mode this series exists to close.
    const result = await workspaceOperations.readLog(operationId, {
      offset: normalizedOffset,
      limitBytes,
    });
    await audit("allowed", !revealLogContent);

    res.set("Cache-Control", "no-cache, no-store");
    // BLO-34631. `content` is the stored chunk verbatim — the write-time sanitizer is a heuristic
    // secret matcher, not a withholding boundary, so it lets host paths, repo layout and any
    // operator command echoed by `set -x` through. That is the same text `publicWorkspaceOperation`
    // withholds one projection over, so it is withheld on the same entitlement. Masked rather than
    // emptied, matching `publicRuntimeServices`: a withheld reader can still tell "this operation
    // logged nothing" from "the log was withheld". `redactCurrentUserValue` still runs for the
    // entitled reader, because write-time username censoring is not retroactive.
    res.json(redactCurrentUserValue(
      {
        ...result,
        content: revealLogContent
          ? result.content
          : maskWorkspaceRuntimeTextForRead(result.content),
      },
      await getCurrentUserRedactionOptions(),
    ));
  });

  router.get("/issues/:issueId/live-runs", async (req, res) => {
    const rawId = req.params.issueId as string;
    const issueSvc = issueService(db);
    const identifier = normalizeIssueIdentifier(rawId);
    const issue = await getAccessibleResource(
      req,
      res,
      identifier ? issueSvc.getByIdentifier(identifier) : issueSvc.getById(rawId),
      "Issue not found",
    );
    if (!issue) return;

    if (issue.status === "done" || issue.status === "cancelled") {
      res.json([]);
      return;
    }

    const selectLiveRuns = () => db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        invocationSource: heartbeatRuns.invocationSource,
        triggerDetail: heartbeatRuns.triggerDetail,
        contextCommentId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'commentId'`.as("contextCommentId"),
        contextWakeCommentId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'wakeCommentId'`.as("contextWakeCommentId"),
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
        agentId: heartbeatRuns.agentId,
        agentName: agentsTable.name,
        adapterType: agentsTable.adapterType,
        logBytes: heartbeatRuns.logBytes,
        livenessState: heartbeatRuns.livenessState,
        livenessReason: heartbeatRuns.livenessReason,
        continuationAttempt: heartbeatRuns.continuationAttempt,
        lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
        nextAction: heartbeatRuns.nextAction,
        firstOutputAt: heartbeatRuns.firstOutputAt,
        lastOutputAt: heartbeatRuns.lastOutputAt,
        lastOutputSeq: heartbeatRuns.lastOutputSeq,
        lastOutputStream: heartbeatRuns.lastOutputStream,
        lastOutputBytes: heartbeatRuns.lastOutputBytes,
        processStartedAt: heartbeatRuns.processStartedAt,
      })
      .from(heartbeatRuns)
      .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id));

    const liveRuns = issue.executionRunId
      ? await selectLiveRuns()
        .where(
          and(
            eq(heartbeatRuns.companyId, issue.companyId),
            eq(heartbeatRuns.id, issue.executionRunId),
            inArray(heartbeatRuns.status, ["queued", "running"]),
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt))
      : await selectLiveRuns()
        .where(
          and(
            eq(heartbeatRuns.companyId, issue.companyId),
            inArray(heartbeatRuns.status, ["queued", "running"]),
            sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`,
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt));

    // PEN-3149 ruling, folded into PEN-3142: `lastAssistantSnippet` reaches
    // this route too, and `currentStatusMessage` re-derives the same prose
    // from it — so both have to be closed here, not just the snippet.
    const canReadTranscript = runTranscriptReadGate(req, access, issue.companyId);
    res.json(await Promise.all(liveRuns.map(async (run) => {
      const decorated = {
        ...heartbeat.decorateActiveRunStatus(run, { companyId: issue.companyId, issueId: issue.id }),
        outputSilence: await heartbeat.buildRunOutputSilence({ ...run, companyId: issue.companyId }),
      };
      return (await canReadTranscript(run.agentId ?? null))
        ? decorated
        : withholdRunTranscriptStateContent(decorated as unknown as Record<string, unknown>);
    })));
  });

  router.get("/issues/:issueId/active-run", async (req, res) => {
    const rawId = req.params.issueId as string;
    const issueSvc = issueService(db);
    const identifier = normalizeIssueIdentifier(rawId);
    const issue = await getAccessibleResource(
      req,
      res,
      identifier ? issueSvc.getByIdentifier(identifier) : issueSvc.getById(rawId),
      "Issue not found",
    );
    if (!issue) return;

    let run = issue.executionRunId ? await heartbeat.getRunIssueSummary(issue.executionRunId) : null;
    if (
      run &&
      (
        (run.status !== "queued" && run.status !== "running") ||
        run.issueId !== issue.id
      )
    ) {
      run = null;
    }

    if (!run && issue.assigneeAgentId && issue.status === "in_progress") {
      const candidateRun = await heartbeat.getActiveRunIssueSummaryForAgent(issue.assigneeAgentId);
      const candidateIssueId = asNonEmptyString(candidateRun?.issueId);
      if (candidateRun && candidateIssueId === issue.id) {
        run = candidateRun;
      }
    }
    if (!run) {
      res.json(null);
      return;
    }

    const agent = await svc.getById(run.agentId);
    if (!agent) {
      res.json(null);
      return;
    }

    const decoratedRun = heartbeat.decorateActiveRunStatus(run, { companyId: issue.companyId, issueId: issue.id });
    // PEN-3149 ruling, folded into PEN-3142. Sibling of `/issues/:issueId/live-runs`
    // and reached by the same callers; it carries the same decorated
    // `lastAssistantSnippet` / `currentStatusMessage`. Gating one and not the
    // other is precisely the split-sibling failure this row's constraint #1
    // names, so both move together.
    //
    // The run is scoped to `run.agentId`, so the decision keys off the owning
    // agent exactly as the per-run route does. `agentId` / `agentName` /
    // `adapterType` are identity, not transcript, and stay readable.
    const transcriptAccess = await decideRunTranscriptRead(req, access, {
      companyId: issue.companyId,
      agentId: run.agentId ?? null,
    });
    const projectedRun = transcriptAccess.allowed
      ? decoratedRun
      : withholdRunTranscriptStateContent(decoratedRun as unknown as Record<string, unknown>);
    res.json({
      ...projectedRun,
      agentId: agent.id,
      agentName: agent.name,
      adapterType: agent.adapterType,
      outputSilence: await heartbeat.buildRunOutputSilence({ ...run, companyId: issue.companyId }),
    });
  });

  return router;
}
