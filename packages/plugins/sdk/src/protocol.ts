/**
 * JSON-RPC 2.0 message types and protocol helpers for the host ↔ worker IPC
 * channel.
 *
 * The Paperclip plugin runtime uses JSON-RPC 2.0 over stdio to communicate
 * between the host process and each plugin worker process. This module defines:
 *
 * - Core JSON-RPC 2.0 envelope types (request, response, notification, error)
 * - Standard and plugin-specific error codes
 * - Typed method maps for host→worker and worker→host calls
 * - Helper functions for creating well-formed messages
 *
 * @see PLUGIN_SPEC.md §12.1 — Process Model
 * @see PLUGIN_SPEC.md §13 — Host-Worker Protocol
 * @see https://www.jsonrpc.org/specification
 */

import type {
  PaperclipPluginManifestV1,
  PluginLauncherBounds,
  PluginLauncherRenderContextSnapshot,
  PluginLauncherRenderEnvironment,
  PluginStateScopeKind,
  Company,
  Project,
  Issue,
  IssueComment,
  IssueDocument,
  IssueDocumentSummary,
  IssueAssigneeAdapterOverrides,
  IssueThreadInteraction,
  CreateIssueThreadInteraction,
  PluginManagedAgentResolution,
  PluginManagedProjectResolution,
  PluginManagedRoutineResolution,
  PluginManagedSkillResolution,
  Routine,
  RoutineRun,
  Agent,
  Goal,
  Milestone,
  PluginLocalFolderDeclaration,
  PrincipalPermissionGrant,
  ExternalObjectStatusCategory,
  ExternalObjectStatusTone,
  ExternalObjectLivenessState,
  ExternalObjectMentionConfidence,
  ExternalObjectMentionSourceKind,
  EnvSecretRefBinding,
} from "@paperclipai/shared";
export type { PluginLauncherRenderContextSnapshot } from "@paperclipai/shared";

import type {
  PluginEvent,
  PluginIssueCheckoutOwnership,
  PluginIssueOrchestrationSummary,
  PluginIssueRelationSummary,
  PluginIssueSubtree,
  PluginIssueWakeupBatchResult,
  PluginIssueWakeupResult,
  PluginJobContext,
  PluginExecutionWorkspaceMetadata,
  PluginWorkspace,
  ToolRunContext,
  ToolResult,
  PluginLocalFolderListing,
  PluginLocalFolderStatus,
  PluginAccessInvite,
  PluginAccessMember,
  PluginAssignmentPreviewInput,
  PluginAuthorizationAuditEntry,
  PluginAuthorizationDecisionResult,
  PluginAuthorizationPolicyRecord,
  PluginAuthorizationPolicySummary,
} from "./types.js";
import type {
  PluginHealthDiagnostics,
  PluginApiRequestInput,
  PluginApiResponse,
  PluginConfigValidationResult,
  PluginWebhookInput,
  PluginWebhookResult,
} from "./define-plugin.js";

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 — Core Protocol Types
// ---------------------------------------------------------------------------

/** The JSON-RPC protocol version. Always `"2.0"`. */
export const JSONRPC_VERSION = "2.0" as const;

/**
 * A unique request identifier. JSON-RPC 2.0 allows strings or numbers;
 * we use strings (UUIDs or monotonic counters) for all Paperclip messages.
 */
export type JsonRpcId = string | number;

/**
 * Host-owned scope attached to a host→worker invocation. Workers may echo the
 * invocation id on nested worker→host calls, but they never author this scope.
 */
export interface JsonRpcInvocationScope {
  readonly companyId?: string | null;
}

export interface JsonRpcInvocationContext {
  readonly id: string;
  readonly scope: JsonRpcInvocationScope;
}

/**
 * A JSON-RPC 2.0 request message.
 *
 * The host sends requests to the worker (or vice versa) and expects a
 * matching response with the same `id`.
 */
export interface JsonRpcRequest<
  TMethod extends string = string,
  TParams = unknown,
> {
  readonly jsonrpc: typeof JSONRPC_VERSION;
  /** Unique request identifier. Must be echoed in the response. */
  readonly id: JsonRpcId;
  /** The RPC method name to invoke. */
  readonly method: TMethod;
  /** Structured parameters for the method call. */
  readonly params: TParams;
  /**
   * Host-issued metadata for the top-level plugin invocation that is currently
   * executing. The worker treats this as opaque and echoes only the id on
   * worker→host calls made from the same async execution context.
   */
  readonly paperclipInvocation?: PluginInvocationContext;
  /** Opaque top-level invocation id echoed by worker→host requests. */
  readonly paperclipInvocationId?: string;
}

/**
 * A JSON-RPC 2.0 success response.
 */
export interface JsonRpcSuccessResponse<TResult = unknown> {
  readonly jsonrpc: typeof JSONRPC_VERSION;
  /** Echoed request identifier. */
  readonly id: JsonRpcId;
  /** The method return value. */
  readonly result: TResult;
  readonly error?: never;
}

/**
 * A JSON-RPC 2.0 error object embedded in an error response.
 */
export interface JsonRpcError<TData = unknown> {
  /** Machine-readable error code. */
  readonly code: number;
  /** Human-readable error message. */
  readonly message: string;
  /** Optional structured error data. */
  readonly data?: TData;
}

/**
 * A JSON-RPC 2.0 error response.
 */
export interface JsonRpcErrorResponse<TData = unknown> {
  readonly jsonrpc: typeof JSONRPC_VERSION;
  /** Echoed request identifier. */
  readonly id: JsonRpcId | null;
  readonly result?: never;
  /** The error object. */
  readonly error: JsonRpcError<TData>;
}

/**
 * A JSON-RPC 2.0 response — either success or error.
 */
export type JsonRpcResponse<TResult = unknown, TData = unknown> =
  | JsonRpcSuccessResponse<TResult>
  | JsonRpcErrorResponse<TData>;

/**
 * A JSON-RPC 2.0 notification (a request with no `id`).
 *
 * Notifications are fire-and-forget — no response is expected.
 */
export interface JsonRpcNotification<
  TMethod extends string = string,
  TParams = unknown,
> {
  readonly jsonrpc: typeof JSONRPC_VERSION;
  readonly id?: never;
  /** The notification method name. */
  readonly method: TMethod;
  /** Structured parameters for the notification. */
  readonly params: TParams;
  /**
   * Host-issued metadata for host→worker push notifications such as events.
   * Worker→host notifications echo only `paperclipInvocationId`.
   */
  readonly paperclipInvocation?: PluginInvocationContext;
  /** Opaque top-level invocation id echoed by worker→host notifications. */
  readonly paperclipInvocationId?: string;
}

/**
 * Any well-formed JSON-RPC 2.0 message (request, response, or notification).
 */
export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcResponse
  | JsonRpcNotification;

// ---------------------------------------------------------------------------
// Error Codes
// ---------------------------------------------------------------------------

/**
 * Standard JSON-RPC 2.0 error codes.
 *
 * @see https://www.jsonrpc.org/specification#error_object
 */
export const JSONRPC_ERROR_CODES = {
  /** Invalid JSON was received by the server. */
  PARSE_ERROR: -32700,
  /** The JSON sent is not a valid Request object. */
  INVALID_REQUEST: -32600,
  /** The method does not exist or is not available. */
  METHOD_NOT_FOUND: -32601,
  /** Invalid method parameter(s). */
  INVALID_PARAMS: -32602,
  /** Internal JSON-RPC error. */
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcErrorCode =
  (typeof JSONRPC_ERROR_CODES)[keyof typeof JSONRPC_ERROR_CODES];

/**
 * The fields an `issues.update` patch may name. The host and the test harness refuse the whole
 * patch otherwise. `id` and `companyId` are accepted only unchanged.
 */
export const PLUGIN_ISSUE_PATCH_KEYS: readonly string[] = [
  "id", "companyId",
  "title", "description", "status", "priority", "assigneeAgentId", "assigneeUserId", "billingCode",
  "originKind", "originId", "originRunId", "requestDepth", "blockedByIssueIds", "labelIds",
  "executionWorkspaceId", "executionWorkspacePreference", "executionWorkspaceSettings",
  "projectId", "projectWorkspaceId", "milestoneId", "estimate",
  // Sent by the Linear plugin's webhook sync. Not a column, so nothing is written for it.
  "dueDate",
];

/**
 * Paperclip plugin-specific error codes.
 *
 * These live in the JSON-RPC "server error" reserved range (-32000 to -32099)
 * as specified by JSON-RPC 2.0 for implementation-defined server errors.
 *
 * @see PLUGIN_SPEC.md §19.7 — Error Propagation Through The Bridge
 */
export const PLUGIN_RPC_ERROR_CODES = {
  /** The worker process is not running or not reachable. */
  WORKER_UNAVAILABLE: -32000,
  /** The plugin does not have the required capability for this operation. */
  CAPABILITY_DENIED: -32001,
  /** The worker reported an unhandled error during method execution. */
  WORKER_ERROR: -32002,
  /** The method call timed out waiting for the worker response. */
  TIMEOUT: -32003,
  /** The worker does not implement the requested optional method. */
  METHOD_NOT_IMPLEMENTED: -32004,
  /** The worker→host call attempted to escape the current invocation company scope. */
  INVOCATION_SCOPE_DENIED: -32005,
  /** A catch-all for errors that do not fit other categories. */
  UNKNOWN: -32099,
} as const;

export type PluginRpcErrorCode =
  (typeof PLUGIN_RPC_ERROR_CODES)[keyof typeof PLUGIN_RPC_ERROR_CODES];

// ---------------------------------------------------------------------------
// Invocation scope metadata
// ---------------------------------------------------------------------------

/**
 * Company scope attached by the host to one top-level plugin invocation.
 * Absence of this metadata means the invocation is instance/global scoped.
 */
export interface PluginInvocationScope {
  companyId?: string | null;
}

/**
 * Opaque invocation metadata generated by the host. Workers must not derive or
 * mutate this. They only echo the id on nested worker→host RPC calls.
 */
export interface PluginInvocationContext {
  id: string;
  scope: PluginInvocationScope;
}

/**
 * Context provided to host-side worker→host handlers after the worker echoes a
 * host-issued invocation id.
 */
export interface WorkerHostCallContext {
  invocationScope?: PluginInvocationScope | null;
  invalidInvocationScope?: boolean;
}

// ---------------------------------------------------------------------------
// Host → Worker Method Signatures (§13 Host-Worker Protocol)
// ---------------------------------------------------------------------------

/**
 * Input for the `initialize` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.1 — `initialize`
 */
export interface InitializeParams {
  /** Full plugin manifest snapshot. */
  manifest: PaperclipPluginManifestV1;
  /** Bootstrap configuration. Company-scoped config is read via `ctx.config.get(companyId)`. */
  config: Record<string, unknown>;
  /**
   * Sole configured company, when the host can prove this worker has exactly
   * one company-scoped config. This scopes legacy setup-time host calls
   * without exposing another company's configuration.
   */
  companyId?: string | null;
  /** Instance-level metadata. */
  instanceInfo: {
    /** UUID of this Paperclip instance. */
    instanceId: string;
    /** Semver version of the running Paperclip host. */
    hostVersion: string;
  };
  /** Host API version. */
  apiVersion: number;
  /** Host-derived plugin database namespace, when the manifest declares database access. */
  databaseNamespace?: string | null;
}

/**
 * Result returned by the `initialize` RPC method.
 */
export interface InitializeResult {
  /** Whether initialization succeeded. */
  ok: boolean;
  /** Optional methods the worker has implemented (e.g. "validateConfig", "onEvent"). */
  supportedMethods?: string[];
}

/**
 * Input for the `configChanged` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.4 — `configChanged`
 */
export interface ConfigChangedParams {
  /** The newly resolved company-scoped configuration. */
  config: Record<string, unknown>;
  /** Company whose plugin config changed. */
  companyId?: string | null;
}

/**
 * Input for the `validateConfig` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.3 — `validateConfig`
 */
export interface ValidateConfigParams {
  /** The configuration to validate. */
  config: Record<string, unknown>;
}

/**
 * Input for the `onEvent` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.5 — `onEvent`
 */
export interface OnEventParams {
  /** The domain event to deliver. */
  event: PluginEvent;
}

/**
 * Input for the `runJob` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.6 — `runJob`
 */
export interface RunJobParams {
  /** Job execution context. */
  job: PluginJobContext;
}

/**
 * Input for the `getData` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.8 — `getData`
 */
export interface GetDataParams {
  /** Plugin-defined data key (e.g. `"sync-health"`). */
  key: string;
  /** Host-authorized active company scope, when this bridge call is company-scoped. */
  companyId?: string | null;
  /** Context and query parameters from the UI. */
  params: Record<string, unknown>;
  /** Optional launcher/container metadata from the host render environment. */
  renderEnvironment?: PluginLauncherRenderContextSnapshot | null;
}

/**
 * A fencing generation the caller must still hold for a mutating host call to be
 * applied. Accepted by exactly four methods today — `state.set`,
 * `issues.create`, `issues.update` and `issues.createComment` — because the host
 * asserts it per method rather than generically; it is not an `issues.*`-wide
 * facility. Notably `issues.updateComment` does not take one: the key it
 * requires is already scoped per installation, so it cannot reach a row this
 * plugin did not write, and no caller has needed to fence an edit. Adding it
 * there is a host change, not just a type change.
 *
 * A plugin can enforce its own fence on its own database writes, but not on a
 * host RPC — leaving a check-before-act window between "am I still the owner?"
 * and the call. Supplying this closes it: the host takes a share lock on the
 * named row inside the very transaction that performs the mutation and holds it
 * to commit, so a concurrent steal either loses (and the mutation proceeds) or
 * wins (and the mutation is rejected). There is no interleaving.
 *
 * This type is only accepted where that guarantee is actually available, which
 * means a database mutation the host can wrap in one transaction. Event
 * delivery is not one: see {@link PluginEventOwnershipCheck}, which is a
 * deliberately separate, weaker type so that a caller cannot mistake a
 * best-effort pre-dispatch check for this fence.
 *
 * `table` and the keys of `match` are resolved inside *this plugin's own*
 * database namespace, which the host derives from the authenticated plugin — a
 * plugin cannot name another schema, so this grants no additional SQL reach.
 *
 * Omit it and the call behaves exactly as it always has; this is opt-in.
 *
 * Rejection surfaces as an error carrying `code: "fencing_generation_lost"`, so
 * a caller can distinguish "I was displaced" from "the RPC failed".
 */
export type PluginFencingPrecondition = {
  /** Table in the calling plugin's namespace that holds the generation. */
  table: string;
  /** Column -> required value. One row must match all of them. */
  match: Record<string, string | number | null>;
  /**
   * Optional. When present it must equal the calling plugin's key, or the
   * mutation is refused with `fencing_precondition_foreign`. It exists so a
   * {@link PluginEventOwnership} stamp can be passed straight through as
   * `fencing`: an event from another plugin names a table in *that* plugin's
   * namespace, and resolving it against the caller's own namespace could match
   * an unrelated same-named table and admit the mutation.
   */
  pluginKey?: string;
};

/** Error code returned when a supplied {@link PluginFencingPrecondition} no longer holds. */
export const PLUGIN_FENCING_GENERATION_LOST_CODE = "fencing_generation_lost";

/**
 * Error code returned when a `state.set` carrying `ifMatch` finds the stored
 * value is no longer the one the caller read.
 *
 * Distinct from {@link PLUGIN_FENCING_GENERATION_LOST_CODE} because the two
 * answer different questions: the fence says "you were displaced as owner",
 * this says "your read went stale". A plugin holding its generation can still
 * lose this race to another writer of the same key.
 */
export const PLUGIN_STATE_PRECONDITION_FAILED_CODE = "state_precondition_failed";

/**
 * The ownership check for `events.emit`. **On its own this is not a fence**,
 * and it is a separate type from {@link PluginFencingPrecondition} for that
 * reason — but since BLO-31113 it travels with the event, which is what makes
 * the end-to-end contract enforceable.
 *
 * At emit: the host re-reads this generation immediately before fan-out and
 * refuses to dispatch if it is already gone. A steal committing between that
 * check and the fan-out still results in delivery. Holding the share lock
 * across the handlers would close that window and is rejected on purpose:
 * handlers run arbitrary plugin code, so a slow or wedged handler would block
 * the steal path, reintroducing the unstealable-fence failure this mechanism
 * exists to prevent (BLO-31036).
 *
 * At delivery: the host stamps the checked generation onto the envelope as
 * {@link PluginEvent.ownership}. A subscriber acting on the event passes that
 * object as the `fencing` option of its `state.set` / `issues.*` mutation, and
 * the host takes the share lock inside *that* mutation's transaction — so a
 * superseded generation cannot be acted on, however late it is delivered.
 * That is the authoritative point, and it is the point of action rather than
 * the point of delivery, which is the only place the lock can be held without
 * blocking a steal on handler code.
 *
 * Therefore: **delivery is a notification; `fencing: event.ownership` is the
 * authorization.** A subscriber that acts without passing it has no guarantee.
 *
 * Scope: the stamp names a table in the *emitting* plugin's namespace, so it
 * is enforceable only by the emitting plugin's own handlers. Another plugin
 * passing it is refused with `fencing_precondition_foreign` rather than
 * resolved against the wrong schema.
 */
export type PluginEventOwnershipCheck = {
  /** Table in the calling plugin's namespace that holds the generation. */
  table: string;
  /** Column -> required value. One row must match all of them. */
  match: Record<string, string | number | null>;
};

/**
 * The generation stamped onto a delivered {@link PluginEvent} by the host when
 * its emit carried an {@link PluginEventOwnershipCheck}. Shaped as a
 * {@link PluginFencingPrecondition} so it can be passed through unchanged as
 * `fencing`; `pluginKey` is the emitting plugin, set by the host.
 */
export type PluginEventOwnership = PluginEventOwnershipCheck & { pluginKey: string };

/**
 * Input for the `performAction` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.9 — `performAction`
 */
export type PluginPerformActionActorType = "user" | "agent" | "system";

export interface PluginPerformActionActorContext {
  /** Authenticated principal type resolved by the Paperclip host. */
  type: PluginPerformActionActorType;
  /** Authenticated board user id when `type === "user"`, otherwise null. */
  userId: string | null;
  /** Authenticated agent id when `type === "agent"`, otherwise null. */
  agentId: string | null;
  /** Authenticated heartbeat/run id when available. */
  runId: string | null;
  /** Company id authorized by the host bridge for this action, when applicable. */
  companyId: string | null;
}

export interface PluginPerformActionContext {
  /** Immutable authenticated actor context supplied by the host. */
  actor: Readonly<PluginPerformActionActorContext>;
  /** Convenience alias for `actor.companyId`. */
  companyId: string | null;
}

export interface PerformActionParams {
  /** Plugin-defined action key (e.g. `"resync"`). */
  key: string;
  /** Host-authorized active company scope, when this bridge call is company-scoped. */
  companyId?: string | null;
  /** Action parameters from the UI. */
  params: Record<string, unknown>;
  /** Authenticated actor context resolved by the host, never by caller params. */
  actorContext?: PluginPerformActionActorContext | null;
  /** Optional launcher/container metadata from the host render environment. */
  renderEnvironment?: PluginLauncherRenderContextSnapshot | null;
}

/**
 * Input for the `executeTool` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.10 — `executeTool`
 */
export interface ExecuteToolParams {
  /** Tool name (without plugin namespace prefix). */
  toolName: string;
  /** Parsed parameters matching the tool's declared schema. */
  parameters: unknown;
  /** Agent run context. */
  runContext: ToolRunContext;
}

export interface PluginExternalObjectUrlCandidate {
  sanitizedCanonicalUrl: string;
  sanitizedDisplayUrl: string;
  canonicalIdentityHash: string;
  canonicalIdentity: Record<string, unknown>;
  redactedMatchedText: string;
}

export interface PluginExternalObjectSourceContext {
  companyId: string;
  sourceIssueId: string;
  sourceKind: ExternalObjectMentionSourceKind;
  sourceRecordId: string | null;
  documentKey: string | null;
  propertyKey: string | null;
}

export interface DetectExternalObjectsParams {
  companyId: string;
  urls: PluginExternalObjectUrlCandidate[];
  sourceContext: PluginExternalObjectSourceContext;
}

export interface PluginExternalObjectDetection {
  urlIdentityHash: string;
  providerKey: string;
  objectType: string;
  externalId: string;
  displayKey?: string | null;
  iconKey?: string | null;
  displayTitle?: string | null;
  confidence?: ExternalObjectMentionConfidence;
}

export interface DetectExternalObjectsResult {
  detections: PluginExternalObjectDetection[];
}

export interface PluginExternalObjectRecordSnapshot {
  id: string;
  companyId: string;
  providerKey: string;
  objectType: string;
  externalId: string;
  sanitizedCanonicalUrl: string | null;
  canonicalIdentityHash: string | null;
  displayKey: string | null;
  iconKey: string | null;
  displayTitle: string | null;
  statusKey: string | null;
  statusLabel: string | null;
  statusIconKey: string | null;
  statusCategory: ExternalObjectStatusCategory;
  statusTone: ExternalObjectStatusTone;
  liveness: ExternalObjectLivenessState;
  isTerminal: boolean;
  data: Record<string, unknown>;
  remoteVersion: string | null;
  etag: string | null;
}

export interface ResolveExternalObjectParams {
  companyId: string;
  providerKey: string;
  objectType: string;
  externalId: string;
  object: PluginExternalObjectRecordSnapshot;
}

export interface PluginExternalObjectResolvedSnapshot {
  displayKey?: string | null;
  iconKey?: string | null;
  displayTitle?: string | null;
  statusKey?: string | null;
  statusLabel?: string | null;
  statusIconKey?: string | null;
  statusCategory: ExternalObjectStatusCategory;
  statusTone: ExternalObjectStatusTone;
  isTerminal?: boolean;
  data?: Record<string, unknown>;
  remoteVersion?: string | null;
  etag?: string | null;
  ttlSeconds?: number;
}

export type PluginExternalObjectResolveResult =
  | { ok: true; snapshot: PluginExternalObjectResolvedSnapshot }
  | {
      ok: false;
      liveness: Extract<ExternalObjectLivenessState, "auth_required" | "unreachable">;
      errorCode: string;
      errorMessage?: string | null;
      retryAfterSeconds?: number;
    };

export interface RefreshExternalObjectsParams {
  companyId: string;
  objects: PluginExternalObjectRecordSnapshot[];
}

export interface RefreshExternalObjectsResult {
  results: Array<{
    objectId: string;
    result: PluginExternalObjectResolveResult;
  }>;
}

export interface PluginEnvironmentDiagnostic {
  severity: "info" | "warning" | "error";
  message: string;
  code?: string;
  details?: Record<string, unknown>;
}

export interface PluginEnvironmentDriverBaseParams {
  driverKey: string;
  companyId: string;
  environmentId: string;
  issueId?: string | null;
  config: Record<string, unknown>;
}

export interface PluginEnvironmentValidateConfigParams {
  driverKey: string;
  config: Record<string, unknown>;
}

export interface PluginEnvironmentValidationResult {
  ok: boolean;
  warnings?: string[];
  errors?: string[];
  normalizedConfig?: Record<string, unknown>;
}

export interface PluginEnvironmentProbeParams extends PluginEnvironmentDriverBaseParams {}

export interface PluginEnvironmentProbeResult {
  ok: boolean;
  summary?: string;
  diagnostics?: PluginEnvironmentDiagnostic[];
  metadata?: Record<string, unknown>;
}

export interface PluginEnvironmentLease {
  providerLeaseId: string | null;
  metadata?: Record<string, unknown>;
  expiresAt?: string | null;
}

export interface PluginEnvironmentAcquireLeaseParams extends PluginEnvironmentDriverBaseParams {
  runId: string;
  workspaceMode?: string;
  requestedCwd?: string;
  agentId?: string;
  executionWorkspaceId?: string | null;
  /**
   * The harness/adapter type for THIS run (the agent's adapter), so a single
   * environment can serve mixed harnesses. When omitted, the driver falls back to
   * the environment's configured default adapter. A provider that materializes a
   * per-run sandbox should use this to select the runtime image and per-run env.
   */
  adapterType?: string;
}

export interface PluginEnvironmentResumeLeaseParams extends PluginEnvironmentDriverBaseParams {
  providerLeaseId: string;
  leaseMetadata?: Record<string, unknown>;
}

/**
 * BLO-20795: the host persists its lease row only *after* this RPC resolves,
 * so a host crash or a lost database write in between makes crash recovery
 * replay the release with the same `providerLeaseId`. Implementations MUST be
 * idempotent — releasing an already-gone resource resolves, it does not throw.
 */
export interface PluginEnvironmentReleaseLeaseParams extends PluginEnvironmentDriverBaseParams {
  providerLeaseId: string | null;
  leaseMetadata?: Record<string, unknown>;
}

export interface PluginEnvironmentDestroyLeaseParams extends PluginEnvironmentReleaseLeaseParams {}

export interface PluginEnvironmentRealizeWorkspaceParams extends PluginEnvironmentDriverBaseParams {
  lease: PluginEnvironmentLease;
  workspace: {
    localPath?: string;
    remotePath?: string;
    mode?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface PluginEnvironmentRealizeWorkspaceResult {
  cwd: string;
  metadata?: Record<string, unknown>;
}

export interface PluginEnvironmentExecuteParams extends PluginEnvironmentDriverBaseParams {
  lease: PluginEnvironmentLease;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

export interface PluginEnvironmentExecuteResult {
  exitCode: number | null;
  signal?: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  metadata?: Record<string, unknown>;
}

export type PluginEnvironmentInteractiveSetupStatus =
  | "starting"
  | "waiting_for_user"
  | "capturing"
  | "promoted"
  | "cancelled"
  | "timed_out"
  | "failed"
  | "missing";

export type PluginEnvironmentInteractiveSetupConnectionType =
  | "ssh"
  | (string & {});

export type PluginEnvironmentTemplateRefKind =
  | "snapshot"
  | "image"
  | "provider_template"
  | "unknown"
  | (string & {});

export interface PluginEnvironmentInteractiveSetupConnectionSummary {
  type: PluginEnvironmentInteractiveSetupConnectionType;
  username?: string | null;
  hostRedacted: boolean;
  portRedacted: boolean;
  commandRedacted?: boolean;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface PluginEnvironmentInteractiveSetupConnectionPayload {
  type: PluginEnvironmentInteractiveSetupConnectionType;
  command?: string | null;
  token?: string | null;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface PluginEnvironmentInteractiveSetupSession {
  providerLeaseId: string | null;
  status: PluginEnvironmentInteractiveSetupStatus;
  connectionSummary: PluginEnvironmentInteractiveSetupConnectionSummary | null;
  connectionPayload?: PluginEnvironmentInteractiveSetupConnectionPayload | null;
  expiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface PluginEnvironmentStartInteractiveSetupParams extends PluginEnvironmentDriverBaseParams {
  sessionId: string;
  sourceTemplateRef?: string | null;
  sourceTemplateKind?: PluginEnvironmentTemplateRefKind | null;
  connectionExpiresInMinutes?: number | null;
  expiresAt?: string | null;
}

export interface PluginEnvironmentGetInteractiveSetupParams extends PluginEnvironmentDriverBaseParams {
  providerLeaseId: string | null;
  setupMetadata?: Record<string, unknown>;
  includeConnectionPayload?: boolean;
  connectionExpiresInMinutes?: number | null;
}

export interface PluginEnvironmentCaptureTemplateParams extends PluginEnvironmentDriverBaseParams {
  providerLeaseId: string | null;
  setupMetadata?: Record<string, unknown>;
  sourceTemplateRef?: string | null;
  previousTemplateRef?: string | null;
  templateLabel?: string | null;
  timeoutMs?: number | null;
}

export interface PluginEnvironmentCaptureTemplateResult {
  templateRef: string;
  templateKind: PluginEnvironmentTemplateRefKind;
  metadata?: Record<string, unknown>;
}

export interface PluginEnvironmentCancelInteractiveSetupParams extends PluginEnvironmentDriverBaseParams {
  providerLeaseId: string | null;
  setupMetadata?: Record<string, unknown>;
  reason?: string | null;
}

export interface PluginEnvironmentCancelInteractiveSetupResult {
  status: Extract<PluginEnvironmentInteractiveSetupStatus, "cancelled" | "timed_out" | "failed" | "missing">;
  metadata?: Record<string, unknown>;
}

export interface PluginEnvironmentDeleteTemplateParams extends PluginEnvironmentDriverBaseParams {
  templateRef: string;
  templateKind?: PluginEnvironmentTemplateRefKind;
  metadata?: Record<string, unknown>;
  reason?: string | null;
}

export interface PluginEnvironmentDeleteTemplateResult {
  deleted: boolean;
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// UI launcher / modal host interaction payloads
// ---------------------------------------------------------------------------

/**
 * Bounds request issued by a plugin UI running inside a host-managed launcher
 * container such as a modal, drawer, or popover.
 */
export interface PluginModalBoundsRequest {
  /** High-level size preset requested from the host. */
  bounds: PluginLauncherBounds;
  /** Optional explicit width override in CSS pixels. */
  width?: number;
  /** Optional explicit height override in CSS pixels. */
  height?: number;
  /** Optional lower bounds for host resizing decisions. */
  minWidth?: number;
  minHeight?: number;
  /** Optional upper bounds for host resizing decisions. */
  maxWidth?: number;
  maxHeight?: number;
}

/**
 * Reason metadata supplied by host-managed close lifecycle callbacks.
 */
export interface PluginRenderCloseEvent {
  reason:
    | "escapeKey"
    | "backdrop"
    | "hostNavigation"
    | "programmatic"
    | "submit"
    | "unknown";
  nativeEvent?: unknown;
}

/**
 * Map of host→worker RPC method names to their `[params, result]` types.
 *
 * This type is the single source of truth for all methods the host can call
 * on a worker. Used by both the host dispatcher and the worker handler to
 * ensure type safety across the IPC boundary.
 */
export interface HostToWorkerMethods {
  /** @see PLUGIN_SPEC.md §13.1 */
  initialize: [params: InitializeParams, result: InitializeResult];
  /** @see PLUGIN_SPEC.md §13.2 */
  health: [params: Record<string, never>, result: PluginHealthDiagnostics];
  /** @see PLUGIN_SPEC.md §12.5 */
  shutdown: [params: Record<string, never>, result: void];
  /** @see PLUGIN_SPEC.md §13.3 */
  validateConfig: [params: ValidateConfigParams, result: PluginConfigValidationResult];
  /** @see PLUGIN_SPEC.md §13.4 */
  configChanged: [params: ConfigChangedParams, result: void];
  /** @see PLUGIN_SPEC.md §13.5 */
  onEvent: [params: OnEventParams, result: void];
  /** @see PLUGIN_SPEC.md §13.6 */
  runJob: [params: RunJobParams, result: void];
  /** @see PLUGIN_SPEC.md §13.7 */
  handleWebhook: [params: PluginWebhookInput, result: PluginWebhookResult | void];
  /** Scoped plugin API route dispatch. */
  handleApiRequest: [params: PluginApiRequestInput, result: PluginApiResponse];
  /** @see PLUGIN_SPEC.md §13.8 */
  getData: [params: GetDataParams, result: unknown];
  /** @see PLUGIN_SPEC.md §13.9 */
  performAction: [params: PerformActionParams, result: unknown];
  /** @see PLUGIN_SPEC.md §13.10 */
  executeTool: [params: ExecuteToolParams, result: ToolResult];
  detectExternalObjects: [
    params: DetectExternalObjectsParams,
    result: DetectExternalObjectsResult,
  ];
  resolveExternalObject: [
    params: ResolveExternalObjectParams,
    result: PluginExternalObjectResolveResult,
  ];
  refreshExternalObjects: [
    params: RefreshExternalObjectsParams,
    result: RefreshExternalObjectsResult,
  ];
  environmentValidateConfig: [
    params: PluginEnvironmentValidateConfigParams,
    result: PluginEnvironmentValidationResult,
  ];
  environmentProbe: [
    params: PluginEnvironmentProbeParams,
    result: PluginEnvironmentProbeResult,
  ];
  environmentAcquireLease: [
    params: PluginEnvironmentAcquireLeaseParams,
    result: PluginEnvironmentLease,
  ];
  environmentResumeLease: [
    params: PluginEnvironmentResumeLeaseParams,
    result: PluginEnvironmentLease,
  ];
  environmentReleaseLease: [
    params: PluginEnvironmentReleaseLeaseParams,
    result: void,
  ];
  environmentDestroyLease: [
    params: PluginEnvironmentDestroyLeaseParams,
    result: void,
  ];
  environmentRealizeWorkspace: [
    params: PluginEnvironmentRealizeWorkspaceParams,
    result: PluginEnvironmentRealizeWorkspaceResult,
  ];
  environmentExecute: [
    params: PluginEnvironmentExecuteParams,
    result: PluginEnvironmentExecuteResult,
  ];
  environmentStartInteractiveSetup: [
    params: PluginEnvironmentStartInteractiveSetupParams,
    result: PluginEnvironmentInteractiveSetupSession,
  ];
  environmentGetInteractiveSetup: [
    params: PluginEnvironmentGetInteractiveSetupParams,
    result: PluginEnvironmentInteractiveSetupSession,
  ];
  environmentCaptureTemplate: [
    params: PluginEnvironmentCaptureTemplateParams,
    result: PluginEnvironmentCaptureTemplateResult,
  ];
  environmentCancelInteractiveSetup: [
    params: PluginEnvironmentCancelInteractiveSetupParams,
    result: PluginEnvironmentCancelInteractiveSetupResult,
  ];
  environmentDeleteTemplate: [
    params: PluginEnvironmentDeleteTemplateParams,
    result: PluginEnvironmentDeleteTemplateResult,
  ];
}

/** Union of all host→worker method names. */
export type HostToWorkerMethodName = keyof HostToWorkerMethods;

/** Required methods the worker MUST implement. */
export const HOST_TO_WORKER_REQUIRED_METHODS: readonly HostToWorkerMethodName[] = [
  "initialize",
  "health",
  "shutdown",
] as const;

/** Optional methods the worker MAY implement. */
export const HOST_TO_WORKER_OPTIONAL_METHODS: readonly HostToWorkerMethodName[] = [
  "validateConfig",
  "configChanged",
  "onEvent",
  "runJob",
  "handleWebhook",
  "handleApiRequest",
  "getData",
  "performAction",
  "executeTool",
  "detectExternalObjects",
  "resolveExternalObject",
  "refreshExternalObjects",
  "environmentValidateConfig",
  "environmentProbe",
  "environmentAcquireLease",
  "environmentResumeLease",
  "environmentReleaseLease",
  "environmentDestroyLease",
  "environmentRealizeWorkspace",
  "environmentExecute",
  "environmentStartInteractiveSetup",
  "environmentGetInteractiveSetup",
  "environmentCaptureTemplate",
  "environmentCancelInteractiveSetup",
  "environmentDeleteTemplate",
] as const;

// ---------------------------------------------------------------------------
// Worker → Host Method Signatures (SDK client calls)
// ---------------------------------------------------------------------------

/**
 * Map of worker→host RPC method names to their `[params, result]` types.
 *
 * These represent the SDK client calls that the worker makes back to the
 * host to access platform services (state, entities, config, etc.).
 */
export interface WorkerToHostMethods {
  // Config
  "config.get": [params: { companyId?: string }, result: Record<string, unknown>];

  // Trusted local folders
  "localFolders.declarations": [
    params: Record<string, never>,
    result: PluginLocalFolderDeclaration[],
  ];
  "localFolders.configure": [
    params: {
      companyId: string;
      folderKey: string;
      path: string;
      access?: "read" | "readWrite";
      requiredDirectories?: string[];
      requiredFiles?: string[];
    },
    result: PluginLocalFolderStatus,
  ];
  "localFolders.status": [
    params: { companyId: string; folderKey: string },
    result: PluginLocalFolderStatus,
  ];
  "localFolders.list": [
    params: { companyId: string; folderKey: string; relativePath?: string | null; recursive?: boolean; maxEntries?: number },
    result: PluginLocalFolderListing,
  ];
  "localFolders.readText": [
    params: { companyId: string; folderKey: string; relativePath: string },
    result: string,
  ];
  "localFolders.writeTextAtomic": [
    params: {
      companyId: string;
      folderKey: string;
      relativePath: string;
      contents: string;
    },
    result: PluginLocalFolderStatus,
  ];
  "localFolders.deleteFile": [
    params: { companyId: string; folderKey: string; relativePath: string },
    result: PluginLocalFolderStatus,
  ];

  // State
  "state.get": [
    params: { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string },
    result: unknown,
  ];
  "state.list": [
    params: { scopeKind?: string; scopeId?: string; namespace?: string; stateKeyPrefix?: string; limit?: number; offset?: number },
    result: {
      entries: Array<{
        scopeKind: PluginStateScopeKind;
        scopeId: string | null;
        namespace: string;
        stateKey: string;
        value: unknown;
        updatedAt: string;
      }>;
      hasMore: boolean;
    },
  ];
  "state.set": [
    params: {
      scopeKind: string;
      scopeId?: string;
      namespace?: string;
      stateKey: string;
      value: unknown;
      fencing?: PluginFencingPrecondition;
      ifMatch?: unknown;
    },
    result: void,
  ];
  "state.delete": [
    params: { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string },
    result: void,
  ];

  // Restricted plugin database namespace
  "db.namespace": [
    params: Record<string, never>,
    result: string,
  ];
  "db.query": [
    params: { sql: string; params?: unknown[] },
    result: unknown[],
  ];
  "db.execute": [
    params: { sql: string; params?: unknown[] },
    result: { rowCount: number },
  ];

  // Entities
  "entities.upsert": [
    params: {
      entityType: string;
      scopeKind: PluginStateScopeKind;
      scopeId?: string;
      externalId?: string;
      title?: string;
      status?: string;
      data: Record<string, unknown>;
    },
    result: {
      id: string;
      entityType: string;
      scopeKind: PluginStateScopeKind;
      scopeId: string | null;
      externalId: string | null;
      title: string | null;
      status: string | null;
      data: Record<string, unknown>;
      createdAt: string;
      updatedAt: string;
    },
  ];
  "entities.list": [
    params: {
      entityType?: string;
      scopeKind?: PluginStateScopeKind;
      scopeId?: string;
      externalId?: string;
      limit?: number;
      offset?: number;
    },
    result: Array<{
      id: string;
      entityType: string;
      scopeKind: PluginStateScopeKind;
      scopeId: string | null;
      externalId: string | null;
      title: string | null;
      status: string | null;
      data: Record<string, unknown>;
      createdAt: string;
      updatedAt: string;
    }>,
  ];

  // Events
  "events.emit": [
    params: {
      name: string;
      companyId: string;
      payload: unknown;
      /**
       * Pre-dispatch ownership check, stamped onto the delivered event as
       * `ownership`. Not a fence by itself — see {@link PluginEventOwnershipCheck}.
       */
      ownershipCheck?: PluginEventOwnershipCheck;
    },
    result: void,
  ];
  "events.subscribe": [
    params: { eventPattern: string; filter?: Record<string, unknown> | null },
    result: void,
  ];

  // HTTP
  "http.fetch": [
    params: { url: string; init?: Record<string, unknown> },
    result: { status: number; statusText: string; headers: Record<string, string>; body: string },
  ];

  // Approvals
  "approvals.resolve": [
    params: {
      companyId: string;
      approvalId: string;
      decision: "approve" | "reject" | "revise";
      decidedByUserId: string;
      decisionNote?: string | null;
    },
    result: {
      id: string;
      companyId: string;
      type: string;
      status: string;
      requestedByAgentId: string | null;
      requestedByUserId: string | null;
      decisionNote: string | null;
      decidedByUserId: string | null;
      decidedAt: string | null;
      createdAt: string;
      updatedAt: string;
      applied: boolean;
    },
  ];

  // Secrets
  "secrets.resolve": [
    params: { secretRef: string | EnvSecretRefBinding; companyId?: string; configPath?: string },
    result: string,
  ];
  "secrets.verify": [
    params: {
      secretRef: string | EnvSecretRefBinding;
      presented: string;
      companyId?: string;
      configPath?: string;
    },
    result: boolean,
  ];
  "secrets.list": [
    params: { companyId: string },
    result: Array<{
      id: string; companyId: string; name: string; provider: string;
      externalRef: string | null; latestVersion: number;
      description: string | null; createdByAgentId: string | null;
      createdByUserId: string | null; createdAt: Date | string; updatedAt: Date | string;
    }>,
  ];
  "secrets.providers": [
    params: { companyId: string },
    result: Array<{ id: string; label: string; requiresExternalRef: boolean }>,
  ];
  "secrets.create": [
    params: {
      companyId: string; name: string; value: string;
      provider?: string; description?: string | null; externalRef?: string | null;
    },
    result: {
      id: string; companyId: string; name: string; provider: string;
      externalRef: string | null; latestVersion: number;
      description: string | null; createdByAgentId: string | null;
      createdByUserId: string | null; createdAt: Date | string; updatedAt: Date | string;
    },
  ];
  "secrets.rotate": [
    params: { id: string; value: string; externalRef?: string | null },
    result: {
      id: string; companyId: string; name: string; provider: string;
      externalRef: string | null; latestVersion: number;
      description: string | null; createdByAgentId: string | null;
      createdByUserId: string | null; createdAt: Date | string; updatedAt: Date | string;
    },
  ];
  "secrets.update": [
    params: { id: string; name?: string; description?: string | null; externalRef?: string | null },
    result: {
      id: string; companyId: string; name: string; provider: string;
      externalRef: string | null; latestVersion: number;
      description: string | null; createdByAgentId: string | null;
      createdByUserId: string | null; createdAt: Date | string; updatedAt: Date | string;
    },
  ];
  "secrets.remove": [
    params: { id: string },
    result: { ok: true },
  ];

  // Activity
  "activity.log": [
    params: {
      companyId: string;
      message: string;
      entityType?: string;
      entityId?: string;
      metadata?: Record<string, unknown>;
    },
    result: void,
  ];

  // Costs / finance
  /**
   * Record a settlement-side finance event (`finance_events`), NOT a `cost_events`
   * row. Adapters already emit `cost_events` for agent traffic; writing there from a
   * plugin would double-count. This surface exists so an external biller (a proxy, a
   * provider invoice export) can be reconciled against that self-reported estimate.
   *
   * Idempotent on `(companyId, externalInvoiceId)` — a repeat call returns the
   * existing row with `created: false` instead of inserting a duplicate.
   */
  "costs.finance.create": [
    params: {
      companyId: string;
      eventKind: string;
      biller: string;
      provider?: string;
      model?: string;
      amountCents: number;
      currency?: string;
      /** `true` when the amount is derived from an estimate rather than a settled invoice. */
      estimated?: boolean;
      quantity?: number;
      unit?: string;
      /** Stable external key; the idempotency key for this write. */
      externalInvoiceId?: string;
      description?: string;
      /** ISO 8601. */
      occurredAt: string;
      metadata?: Record<string, unknown>;
    },
    result: { id: string; created: boolean },
  ];

  // Metrics
  "metrics.write": [
    params: {
      name: string;
      value: number;
      tags?: Record<string, string>;
      /** Owning tenant for `plugin_logs.company_id` (cascade-delete scope). `null`/omitted = instance-scope. */
      companyId?: string | null;
    },
    result: void,
  ];

  /**
   * Record a DURATION observation into a real Prometheus histogram (PEN-5140).
   *
   * Distinct from `metrics.write`, which is a counter increment. A counter
   * pair can only yield a mean, and a mean is what hides a heavy tail; this
   * carries bucket boundaries so `histogram_quantile` works. `seconds`, per
   * Prometheus convention, whatever unit the plugin measured in.
   *
   * Gated by the existing `metrics.write` capability on purpose: it publishes
   * the same class of plugin-authored telemetry to the same registry, so a
   * separate capability would force a manifest migration on every installed
   * plugin to buy no additional containment.
   */
  "metrics.observe": [
    params: {
      name: string;
      /** Duration in SECONDS. Must be finite and >= 0. */
      seconds: number;
    },
    result: void,
  ];

  // Telemetry
  "telemetry.track": [
    params: { eventName: string; dimensions?: Record<string, string | number | boolean> },
    result: void,
  ];

  // Logger
  "log": [
    params: {
      level: "info" | "warn" | "error" | "debug";
      message: string;
      meta?: Record<string, unknown>;
      /** Owning tenant for `plugin_logs.company_id` (cascade-delete scope). `null`/omitted = instance-scope. */
      companyId?: string | null;
    },
    result: void,
  ];

  // Companies (read)
  "companies.list": [
    params: { limit?: number; offset?: number },
    result: Company[],
  ];
  "companies.get": [
    params: { companyId: string },
    result: Company | null,
  ];

  // Users (read) — for cross-system identity mapping (Linear assignees,
  // Slack DMs, etc.). Requires `users.read` capability.
  "users.get": [
    params: { userId: string },
    result: { id: string; email: string; name: string } | null,
  ];
  "users.findByEmail": [
    params: { email: string },
    result: { id: string; email: string; name: string } | null,
  ];

  // Projects (read)
  "projects.list": [
    params: { companyId: string; limit?: number; offset?: number },
    result: Project[],
  ];
  "projects.get": [
    params: { projectId: string; companyId: string },
    result: Project | null,
  ];
  "projects.listWorkspaces": [
    params: { projectId: string; companyId: string },
    result: PluginWorkspace[],
  ];
  "projects.getPrimaryWorkspace": [
    params: { projectId: string; companyId: string },
    result: PluginWorkspace | null,
  ];
  "projects.getWorkspaceForIssue": [
    params: { issueId: string; companyId: string },
    result: PluginWorkspace | null,
  ];
  "executionWorkspaces.get": [
    params: {
      workspaceId: string;
      companyId: string;
    },
    result: PluginExecutionWorkspaceMetadata | null,
  ];
  "projects.managed.get": [
    params: { projectKey: string; companyId: string },
    result: PluginManagedProjectResolution,
  ];
  "projects.managed.reconcile": [
    params: { projectKey: string; companyId: string },
    result: PluginManagedProjectResolution,
  ];
  "projects.managed.reset": [
    params: { projectKey: string; companyId: string },
    result: PluginManagedProjectResolution,
  ];
  "routines.managed.get": [
    params: { routineKey: string; companyId: string },
    result: PluginManagedRoutineResolution,
  ];
  "routines.managed.reconcile": [
    params: {
      routineKey: string;
      companyId: string;
      assigneeAgentId?: string | null;
      projectId?: string | null;
    },
    result: PluginManagedRoutineResolution,
  ];
  "routines.managed.reset": [
    params: {
      routineKey: string;
      companyId: string;
      assigneeAgentId?: string | null;
      projectId?: string | null;
    },
    result: PluginManagedRoutineResolution,
  ];
  "routines.managed.update": [
    params: {
      routineKey: string;
      companyId: string;
      status?: string;
    },
    result: Routine,
  ];
  "routines.managed.run": [
    params: {
      routineKey: string;
      companyId: string;
      assigneeAgentId?: string | null;
      projectId?: string | null;
    },
    result: RoutineRun,
  ];
  "skills.managed.get": [
    params: { skillKey: string; companyId: string },
    result: PluginManagedSkillResolution,
  ];
  "skills.managed.reconcile": [
    params: { skillKey: string; companyId: string },
    result: PluginManagedSkillResolution,
  ];
  "skills.managed.reset": [
    params: { skillKey: string; companyId: string },
    result: PluginManagedSkillResolution,
  ];

  // Issues
  "issues.list": [
    params: {
      companyId: string;
      projectId?: string;
      assigneeAgentId?: string;
      originKind?: string;
      originKindPrefix?: string;
      originId?: string;
      /**
       * Filter by the secondary origin dedup key (see `issues.create`'s
       * `originFingerprint`). Used to look up a cover/incident by its
       * dedup slot rather than by the specific instance that created it.
       */
      originFingerprint?: string;
      status?: string;
      includePluginOperations?: boolean;
      limit?: number;
      offset?: number;
    },
    result: Issue[],
  ];
  "issues.get": [
    params: { issueId: string; companyId: string },
    result: Issue | null,
  ];
  /**
   * Look up a paperclip issue by its Linear-side issue id (UUID), via
   * the host's `linear_issue_links` table. Returns null when no link
   * row exists for (companyId, linearIssueId). Closes a dedup gap in
   * the Linear plugin's webhook create flow: without this, mirrors
   * already written by the host's allocator path (parent originKind
   * != 'plugin:paperclip-plugin-linear') are invisible to the plugin's
   * existing originKind+originId check and the webhook fires a second
   * mirror create — looping under identifier_provider='linear'.
   */
  "issues.getByLinearIssueId": [
    params: { linearIssueId: string; companyId: string },
    result: Issue | null,
  ];
  "issues.linkLinearIssue": [
    params: {
      issueId: string;
      companyId: string;
      linearIssueId: string;
      linearIdentifier: string;
      replaceExisting?: boolean;
    },
    result: void,
  ];
  "issues.create": [
    params: {
      companyId: string;
      projectId?: string;
      goalId?: string;
      parentId?: string;
      inheritExecutionWorkspaceFromIssueId?: string;
      title: string;
      description?: string;
      status?: string;
      priority?: string;
      assigneeAgentId?: string;
      assigneeUserId?: string | null;
      requestDepth?: number;
      billingCode?: string | null;
      assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null;
      surfaceVisibility?: string | null;
      originKind?: string | null;
      originId?: string | null;
      originRunId?: string | null;
      /**
       * Secondary dedup key, orthogonal to `originId`. A partial unique
       * index scoped to a specific `originKind` on
       * `(companyId, originKind, originFingerprint)` lets a plugin claim a
       * dedup slot atomically: the losing concurrent `create()` call
       * rejects with a 23505 conflict instead of both callers reading "no
       * existing row" and creating duplicates. Leave unset for the default
       * `'default'` column value (excluded from every such partial index).
       */
      originFingerprint?: string | null;
      blockedByIssueIds?: string[];
      labelIds?: string[];
      executionWorkspaceId?: string | null;
      executionWorkspacePreference?: string | null;
      executionWorkspaceSettings?: Record<string, unknown> | null;
      actorAgentId?: string | null;
      actorUserId?: string | null;
      actorRunId?: string | null;
      /**
       * Mirror an existing Linear issue. When set, the host skips
       * Linear's IssueCreate (for linear-provider companies) and writes
       * a linear_issue_links row binding this paperclip issue to the
       * supplied Linear issue. Use from Linear-side webhooks/sync that
       * import an existing Linear issue rather than create one.
       */
      linkedLinearIssue?: { id: string; identifier: string };
      fencing?: PluginFencingPrecondition;
    },
    result: Issue,
  ];
  "issues.update": [
    params: {
      issueId: string;
      patch: Record<string, unknown>;
      companyId: string;
      fencing?: PluginFencingPrecondition;
    },
    result: Issue,
  ];
  "issues.relations.get": [
    params: { issueId: string; companyId: string },
    result: PluginIssueRelationSummary,
  ];
  "issues.relations.setBlockedBy": [
    params: {
      issueId: string;
      companyId: string;
      blockedByIssueIds: string[];
      actorAgentId?: string | null;
      actorUserId?: string | null;
      actorRunId?: string | null;
    },
    result: PluginIssueRelationSummary,
  ];
  "issues.relations.addBlockers": [
    params: {
      issueId: string;
      companyId: string;
      blockerIssueIds: string[];
      actorAgentId?: string | null;
      actorUserId?: string | null;
      actorRunId?: string | null;
    },
    result: PluginIssueRelationSummary,
  ];
  "issues.relations.removeBlockers": [
    params: {
      issueId: string;
      companyId: string;
      blockerIssueIds: string[];
      actorAgentId?: string | null;
      actorUserId?: string | null;
      actorRunId?: string | null;
    },
    result: PluginIssueRelationSummary,
  ];
  "issues.assertCheckoutOwner": [
    params: {
      issueId: string;
      companyId: string;
      actorAgentId: string;
      actorRunId: string;
    },
    result: PluginIssueCheckoutOwnership,
  ];
  "issues.getSubtree": [
    params: {
      issueId: string;
      companyId: string;
      includeRoot?: boolean;
      includeRelations?: boolean;
      includeDocuments?: boolean;
      includeActiveRuns?: boolean;
      includeAssignees?: boolean;
    },
    result: PluginIssueSubtree,
  ];
  "issues.requestWakeup": [
    params: {
      issueId: string;
      companyId: string;
      reason?: string;
      contextSource?: string;
      idempotencyKey?: string | null;
      commentId?: string;
      actorAgentId?: string | null;
      actorUserId?: string | null;
      actorRunId?: string | null;
    },
    result: PluginIssueWakeupResult,
  ];
  "issues.requestWakeups": [
    params: {
      issueIds: string[];
      companyId: string;
      reason?: string;
      contextSource?: string;
      idempotencyKeyPrefix?: string | null;
      actorAgentId?: string | null;
      actorUserId?: string | null;
      actorRunId?: string | null;
    },
    result: PluginIssueWakeupBatchResult[],
  ];
  "issues.summaries.getOrchestration": [
    params: {
      issueId: string;
      companyId: string;
      includeSubtree?: boolean;
      billingCode?: string | null;
    },
    result: PluginIssueOrchestrationSummary,
  ];
  "issues.listComments": [
    params: { issueId: string; companyId: string },
    result: IssueComment[],
  ];
  "issues.createComment": [
    params: {
      issueId: string;
      body: string;
      companyId: string;
      authorAgentId?: string;
      fencing?: PluginFencingPrecondition;
      /**
       * Dedup key, scoped to this plugin *installation*: the host namespaces it
       * as `plugin:<pluginId>:<key>`, so a natural key cannot collide with
       * another plugin's or with a server-internal one. `pluginId` is the
       * install row's id, not the manifest `pluginKey`, but that row and its id
       * are retained by the default (soft) uninstall and reused on reinstall, so
       * keys keep matching across an uninstall/reinstall cycle. They are
       * orphaned only by a purge (`DELETE /api/plugins/:pluginId?purge=true`) or
       * a table reseed, and that boundary fails in the safe direction (an extra
       * comment, never a wrong body handed back).
       * A second create carrying a key already written to this issue returns
       * the existing comment —
       * `deduplicated: true` — instead of inserting, atomically in the database,
       * so it holds across replicas and across concurrent deliveries. Empty and
       * whitespace-only strings are treated as omitted. Omit for today's
       * behaviour: no key means no dedup.
       *
       * Caveat when combined with `fencing`: the generation is asserted *before*
       * the dedup lookup, so a duplicate delivery arriving after the generation
       * has advanced throws a fencing error rather than returning the existing
       * comment. Treat that error as "may already be applied".
       */
      idempotencyKey?: string | null;
    },
    result: IssueComment & { deduplicated?: boolean },
  ];
  "issues.updateComment": [
    params: {
      issueId: string;
      /**
       * The key the comment was created with — same value, unnamespaced; the
       * host re-applies its `plugin:<pluginId>:` prefix. Required, and it is
       * the authorization as much as the lookup: a comment can only be edited
       * by the installation that wrote it, so there is no way to reach a
       * human's comment or another plugin's. Empty and whitespace-only strings
       * are rejected rather than treated as omitted.
       */
      idempotencyKey: string;
      /** Replacement body. Overwrites; there is no patch/append form. */
      body: string;
      companyId: string;
      /**
       * Must match the `authorAgentId` the comment was created with — the
       * uniqueness scope is `(issue, author, key)`, so a mismatch resolves to a
       * different row or to none.
       */
      authorAgentId?: string;
    },
    /** `null` when no live comment of this installation's carries that key. */
    result: IssueComment | null,
  ];
  "issues.createInteraction": [
    params: {
      issueId: string;
      companyId: string;
      interaction: CreateIssueThreadInteraction;
      authorAgentId?: string | null;
    },
    result: IssueThreadInteraction,
  ];

  // Projects write (Lucitra extension)
  "projects.create": [
    params: {
      companyId: string;
      name: string;
      description?: string;
      status?: string;
      targetDate?: string;
      color?: string;
    },
    result: Project,
  ];
  "projects.update": [
    params: {
      projectId: string;
      companyId: string;
      patch: Record<string, unknown>;
    },
    result: Project,
  ];

  // Labels (Lucitra extension)
  "labels.list": [
    params: { companyId: string },
    result: Array<{ id: string; name: string; color: string; companyId: string }>,
  ];
  "labels.create": [
    params: { companyId: string; name: string; color: string },
    result: { id: string; name: string; color: string; companyId: string } | null,
  ];

  // Plugins (Lucitra extension)
  "plugins.list": [
    params: { status?: string },
    result: Array<{
      id: string;
      pluginKey: string;
      packageName: string;
      version: string;
      status: string;
    }>,
  ];
  "plugins.upgrade": [
    params: { pluginId: string; version?: string },
    result: {
      oldVersion: string;
      newVersion: string;
      status: string;
      addedCapabilities: string[];
    },
  ];

  // Issue Documents
  "issues.documents.list": [
    params: { issueId: string; companyId: string },
    result: IssueDocumentSummary[],
  ];
  "issues.documents.get": [
    params: { issueId: string; key: string; companyId: string },
    result: IssueDocument | null,
  ];
  "issues.documents.upsert": [
    params: {
      issueId: string;
      key: string;
      body: string;
      companyId: string;
      title?: string;
      format?: string;
      changeSummary?: string;
    },
    result: IssueDocument,
  ];
  "issues.documents.delete": [
    params: { issueId: string; key: string; companyId: string },
    result: void,
  ];

  // Agents (read)
  "agents.list": [
    params: { companyId: string; status?: string; limit?: number; offset?: number },
    result: Agent[],
  ];
  "agents.get": [
    params: { agentId: string; companyId: string },
    result: Agent | null,
  ];

  // Agents (write)
  "agents.pause": [
    params: { agentId: string; companyId: string },
    result: Agent,
  ];
  "agents.resume": [
    params: { agentId: string; companyId: string },
    result: Agent,
  ];
  "agents.invoke": [
    params: {
      agentId: string;
      companyId: string;
      prompt: string;
      reason?: string;
      /**
       * Stable identifier for the unit of work this invoke represents, e.g.
       * `pr_review:<repo>:<number>`. Wakes carrying different task keys are
       * never coalesced into one another's runs; wakes sharing a task key are.
       * Omit only when every invoke is genuinely independent work.
       */
      taskKey?: string;
      /**
       * Delivery-level dedup key, e.g. a GitHub `x-github-delivery` GUID.
       * A repeat invoke with the same key returns the original run instead of
       * queueing a second one.
       */
      idempotencyKey?: string;
    },
    result: { runId: string; deduplicated?: boolean },
  ];
  "agents.updateAdapterOverrides": [
    params: { agentId: string; companyId: string; overrides: Record<string, unknown> | null },
    result: Agent,
  ];
  "agents.managed.get": [
    params: { agentKey: string; companyId: string },
    result: PluginManagedAgentResolution,
  ];
  "agents.managed.reconcile": [
    params: { agentKey: string; companyId: string },
    result: PluginManagedAgentResolution,
  ];
  "agents.managed.reset": [
    params: { agentKey: string; companyId: string },
    result: PluginManagedAgentResolution,
  ];

  // Agent Sessions
  "agents.sessions.create": [
    params: { agentId: string; companyId: string; taskKey?: string; reason?: string },
    result: { sessionId: string; agentId: string; companyId: string; status: "active" | "closed"; createdAt: string },
  ];
  "agents.sessions.list": [
    params: { agentId: string; companyId: string },
    result: Array<{ sessionId: string; agentId: string; companyId: string; status: "active" | "closed"; createdAt: string }>,
  ];
  "agents.sessions.sendMessage": [
    params: { sessionId: string; companyId: string; prompt: string; reason?: string },
    result: { runId: string },
  ];
  "agents.sessions.close": [
    params: { sessionId: string; companyId: string },
    result: void,
  ];

  // Goals
  "goals.list": [
    params: { companyId: string; level?: string; status?: string; limit?: number; offset?: number },
    result: Goal[],
  ];
  "goals.get": [
    params: { goalId: string; companyId: string },
    result: Goal | null,
  ];
  "goals.create": [
    params: {
      companyId: string;
      title: string;
      description?: string;
      level?: string;
      status?: string;
      parentId?: string;
      ownerAgentId?: string;
      targetDate?: string | null;
    },
    result: Goal,
  ];
  "goals.update": [
    params: {
      goalId: string;
      patch: Record<string, unknown>;
      companyId: string;
    },
    result: Goal,
  ];

  // Milestones
  "milestones.list": [
    params: { companyId: string; projectId?: string; limit?: number; offset?: number },
    result: Milestone[],
  ];
  "milestones.create": [
    params: {
      companyId: string;
      name: string;
      projectId?: string | null;
      description?: string | null;
      targetDate?: string | null;
      sortOrder?: number;
    },
    result: Milestone,
  ];

  // Access
  "access.members.list": [
    params: { companyId: string; includeArchived?: boolean },
    result: PluginAccessMember[],
  ];
  "access.members.get": [
    params: { memberId: string; companyId: string },
    result: PluginAccessMember | null,
  ];
  /** A `membershipRole`, or a restore from `archived`, also needs `authorization.grants.write`. */
  "access.members.update": [
    params: {
      memberId: string;
      companyId: string;
      patch: {
        membershipRole?: string | null;
        status?: "pending" | "active" | "suspended";
      };
    },
    result: PluginAccessMember,
  ];
  "access.invites.list": [
    params: {
      companyId: string;
      state?: "active" | "revoked" | "accepted" | "expired";
      limit?: number;
      offset?: number;
    },
    result: { invites: PluginAccessInvite[]; nextOffset: number | null },
  ];
  "access.invites.create": [
    params: {
      companyId: string;
      allowedJoinTypes?: "human" | "agent" | "both";
      humanRole?: string | null;
      defaultsPayload?: Record<string, unknown> | null;
      agentMessage?: string | null;
    },
    result: PluginAccessInvite & { token: string },
  ];
  "access.invites.revoke": [
    params: { inviteId: string; companyId: string },
    result: PluginAccessInvite,
  ];

  // Authorization
  "authorization.grants.list": [
    params: { companyId: string; principalType?: string; principalId?: string },
    result: PrincipalPermissionGrant[],
  ];
  "authorization.grants.set": [
    params: {
      companyId: string;
      principalType: string;
      principalId: string;
      grants: Array<{ permissionKey: string; scope?: Record<string, unknown> | null }>;
      grantedByUserId?: string | null;
    },
    result: PrincipalPermissionGrant[],
  ];
  "authorization.policies.summary": [
    params: { companyId: string },
    result: PluginAuthorizationPolicySummary,
  ];
  "authorization.policies.get": [
    params: { companyId: string; resourceType: "company" | "agent" | "project" | "issue"; resourceId: string },
    result: PluginAuthorizationPolicyRecord | null,
  ];
  "authorization.policies.update": [
    params: {
      companyId: string;
      resourceType: "company" | "agent" | "project" | "issue";
      resourceId: string;
      policy: Record<string, unknown> | null;
    },
    result: PluginAuthorizationPolicyRecord,
  ];
  "authorization.policies.previewAssignment": [
    params: PluginAssignmentPreviewInput,
    result: PluginAuthorizationDecisionResult,
  ];
  "authorization.policies.explainAssignment": [
    params: PluginAssignmentPreviewInput,
    result: PluginAuthorizationDecisionResult,
  ];
  "authorization.audit.search": [
    params: {
      companyId: string;
      action?: string;
      actorType?: string;
      actorId?: string;
      entityType?: string;
      entityId?: string;
      decision?: string;
      limit?: number;
      offset?: number;
    },
    result: PluginAuthorizationAuditEntry[],
  ];
}

/** Union of all worker→host method names. */
export type WorkerToHostMethodName = keyof WorkerToHostMethods;

// ---------------------------------------------------------------------------
// Worker→Host Notification Types (fire-and-forget, no response)
// ---------------------------------------------------------------------------

/**
 * Typed parameter shapes for worker→host JSON-RPC notifications.
 *
 * Notifications are fire-and-forget — the worker does not wait for a response.
 * These are used for streaming events and logging, not for request-response RPCs.
 */
export interface WorkerToHostNotifications {
  /**
   * Forward a stream event to connected SSE clients.
   *
   * Emitted by the worker for each event on a stream channel. The host
   * publishes to the PluginStreamBus, which fans out to all SSE clients
   * subscribed to the (pluginId, channel, companyId) tuple.
   *
   * The `event` payload is JSON-serializable and sent as SSE `data:`.
   * The default SSE event type is `"message"`.
   */
  "streams.emit": {
    channel: string;
    companyId: string;
    event: unknown;
  };

  /**
   * Signal that a stream channel has been opened.
   *
   * Emitted when the worker calls `ctx.streams.open(channel, companyId)`.
   * UI clients may use this to display a "connected" indicator or begin
   * buffering input. The host tracks open channels so it can emit synthetic
   * close events if the worker crashes.
   */
  "streams.open": {
    channel: string;
    companyId: string;
  };

  /**
   * Signal that a stream channel has been closed.
   *
   * Emitted when the worker calls `ctx.streams.close(channel)`, or
   * synthetically by the host when a worker process exits with channels
   * still open. UI clients should treat this as terminal and disconnect
   * the SSE connection.
   */
  "streams.close": {
    channel: string;
    companyId: string;
  };
}

/** Union of all worker→host notification method names. */
export type WorkerToHostNotificationName = keyof WorkerToHostNotifications;

// ---------------------------------------------------------------------------
// Typed Request / Response Helpers
// ---------------------------------------------------------------------------

/**
 * A typed JSON-RPC request for a specific host→worker method.
 */
export type HostToWorkerRequest<M extends HostToWorkerMethodName> =
  JsonRpcRequest<M, HostToWorkerMethods[M][0]>;

/**
 * A typed JSON-RPC success response for a specific host→worker method.
 */
export type HostToWorkerResponse<M extends HostToWorkerMethodName> =
  JsonRpcSuccessResponse<HostToWorkerMethods[M][1]>;

/**
 * A typed JSON-RPC request for a specific worker→host method.
 */
export type WorkerToHostRequest<M extends WorkerToHostMethodName> =
  JsonRpcRequest<M, WorkerToHostMethods[M][0]>;

/**
 * A typed JSON-RPC success response for a specific worker→host method.
 */
export type WorkerToHostResponse<M extends WorkerToHostMethodName> =
  JsonRpcSuccessResponse<WorkerToHostMethods[M][1]>;

// ---------------------------------------------------------------------------
// Message Factory Functions
// ---------------------------------------------------------------------------

/** Counter for generating unique request IDs when no explicit ID is provided. */
let _nextId = 1;

/** Wrap around before reaching Number.MAX_SAFE_INTEGER to prevent precision loss. */
const MAX_SAFE_RPC_ID = Number.MAX_SAFE_INTEGER - 1;

/**
 * Create a JSON-RPC 2.0 request message.
 *
 * @param method - The RPC method name
 * @param params - Structured parameters
 * @param id - Optional explicit request ID (auto-generated if omitted)
 */
export function createRequest<TMethod extends string>(
  method: TMethod,
  params: unknown,
  id?: JsonRpcId,
): JsonRpcRequest<TMethod> {
  if (_nextId >= MAX_SAFE_RPC_ID) {
    _nextId = 1;
  }
  return {
    jsonrpc: JSONRPC_VERSION,
    id: id ?? _nextId++,
    method,
    params,
  };
}

/**
 * Create a JSON-RPC 2.0 success response.
 *
 * @param id - The request ID being responded to
 * @param result - The result value
 */
export function createSuccessResponse<TResult>(
  id: JsonRpcId,
  result: TResult,
): JsonRpcSuccessResponse<TResult> {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    result,
  };
}

/**
 * Create a JSON-RPC 2.0 error response.
 *
 * @param id - The request ID being responded to (null if the request ID could not be determined)
 * @param code - Machine-readable error code
 * @param message - Human-readable error message
 * @param data - Optional structured error data
 */
export function createErrorResponse<TData = unknown>(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: TData,
): JsonRpcErrorResponse<TData> {
  const response: JsonRpcErrorResponse<TData> = {
    jsonrpc: JSONRPC_VERSION,
    id,
    error: data !== undefined
      ? { code, message, data }
      : { code, message } as JsonRpcError<TData>,
  };
  return response;
}

/**
 * Create a JSON-RPC 2.0 notification (fire-and-forget, no response expected).
 *
 * @param method - The notification method name
 * @param params - Structured parameters
 */
export function createNotification<TMethod extends string>(
  method: TMethod,
  params: unknown,
): JsonRpcNotification<TMethod> {
  return {
    jsonrpc: JSONRPC_VERSION,
    method,
    params,
  };
}

// ---------------------------------------------------------------------------
// Type Guards
// ---------------------------------------------------------------------------

/**
 * Check whether a value is a well-formed JSON-RPC 2.0 request.
 *
 * A request has `jsonrpc: "2.0"`, a string `method`, and an `id`.
 */
export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.jsonrpc === JSONRPC_VERSION &&
    typeof obj.method === "string" &&
    "id" in obj &&
    obj.id !== undefined &&
    obj.id !== null
  );
}

/**
 * Check whether a value is a well-formed JSON-RPC 2.0 notification.
 *
 * A notification has `jsonrpc: "2.0"`, a string `method`, but no `id`.
 */
export function isJsonRpcNotification(
  value: unknown,
): value is JsonRpcNotification {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.jsonrpc === JSONRPC_VERSION &&
    typeof obj.method === "string" &&
    !("id" in obj)
  );
}

/**
 * Check whether a value is a well-formed JSON-RPC 2.0 response (success or error).
 */
export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.jsonrpc === JSONRPC_VERSION &&
    "id" in obj &&
    ("result" in obj || "error" in obj)
  );
}

/**
 * Check whether a JSON-RPC response is a success response.
 */
export function isJsonRpcSuccessResponse(
  response: JsonRpcResponse,
): response is JsonRpcSuccessResponse {
  return "result" in response && !("error" in response && response.error !== undefined);
}

/**
 * Check whether a JSON-RPC response is an error response.
 */
export function isJsonRpcErrorResponse(
  response: JsonRpcResponse,
): response is JsonRpcErrorResponse {
  return "error" in response && response.error !== undefined;
}

// ---------------------------------------------------------------------------
// Serialization Helpers
// ---------------------------------------------------------------------------

/**
 * Line delimiter for JSON-RPC messages over stdio.
 *
 * Each message is a single line of JSON terminated by a newline character.
 * This follows the newline-delimited JSON (NDJSON) convention.
 */
export const MESSAGE_DELIMITER = "\n" as const;

/**
 * Serialize a JSON-RPC message to a newline-delimited string for transmission
 * over stdio.
 *
 * @param message - Any JSON-RPC message (request, response, or notification)
 * @returns The JSON string terminated with a newline
 */
export function serializeMessage(message: JsonRpcMessage): string {
  return JSON.stringify(message) + MESSAGE_DELIMITER;
}

/**
 * Parse a JSON string into a JSON-RPC message.
 *
 * Returns the parsed message or throws a `JsonRpcParseError` if the input
 * is not valid JSON or does not conform to the JSON-RPC 2.0 structure.
 *
 * @param line - A single line of JSON text (with or without trailing newline)
 * @returns The parsed JSON-RPC message
 * @throws {JsonRpcParseError} If parsing fails
 */
export function parseMessage(line: string): JsonRpcMessage {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    throw new JsonRpcParseError("Empty message");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new JsonRpcParseError(`Invalid JSON: ${trimmed.slice(0, 200)}`);
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new JsonRpcParseError("Message must be a JSON object");
  }

  const obj = parsed as Record<string, unknown>;

  if (obj.jsonrpc !== JSONRPC_VERSION) {
    throw new JsonRpcParseError(
      `Invalid or missing jsonrpc version (expected "${JSONRPC_VERSION}", got ${JSON.stringify(obj.jsonrpc)})`,
    );
  }

  // It's a valid JSON-RPC 2.0 envelope — return as-is and let the caller
  // use the type guards for more specific classification.
  return parsed as JsonRpcMessage;
}

// ---------------------------------------------------------------------------
// Error Classes
// ---------------------------------------------------------------------------

/**
 * Error thrown when a JSON-RPC message cannot be parsed.
 */
export class JsonRpcParseError extends Error {
  override readonly name = "JsonRpcParseError";
  constructor(message: string) {
    super(message);
  }
}

/**
 * Error thrown when a JSON-RPC call fails with a structured error response.
 *
 * Captures the full `JsonRpcError` so callers can inspect the code and data.
 */
export class JsonRpcCallError extends Error {
  override readonly name = "JsonRpcCallError";
  /** The JSON-RPC error code. */
  readonly code: number;
  /** Optional structured error data from the response. */
  readonly data: unknown;

  constructor(error: JsonRpcError) {
    super(error.message);
    this.code = error.code;
    this.data = error.data;
  }
}

// ---------------------------------------------------------------------------
// Reset helper (testing only)
// ---------------------------------------------------------------------------

/**
 * Reset the internal request ID counter. **For testing only.**
 *
 * @internal
 */
export function _resetIdCounter(): void {
  _nextId = 1;
}
