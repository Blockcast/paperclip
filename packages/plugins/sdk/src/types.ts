/**
 * Core types for the Paperclip plugin worker-side SDK.
 *
 * These types define the stable public API surface that plugin workers import
 * from `@paperclipai/plugin-sdk`.  The host provides a concrete implementation
 * of `PluginContext` to the plugin at initialisation time.
 *
 * @see PLUGIN_SPEC.md §14 — SDK Surface
 * @see PLUGIN_SPEC.md §29.2 — SDK Versioning
 */

import type {
  PaperclipPluginManifestV1,
  PluginStateScopeKind,
  PluginEventType,
  PluginToolDeclaration,
  PluginLauncherDeclaration,
  Company,
  CompanySecret,
  SecretProviderDescriptor,
  Project,
  Issue,
  IssueComment,
  IssueDocument,
  IssueDocumentSummary,
  IssueRelationIssueSummary,
  IssueAssigneeAdapterOverrides,
  IssueThreadInteraction,
  SuggestTasksInteraction,
  AskUserQuestionsInteraction,
  RequestConfirmationInteraction,
  RequestCheckboxConfirmationInteraction,
  CreateIssueThreadInteraction,
  PluginIssueOriginKind,
  IssueSurfaceVisibility,
  PluginManagedAgentResolution,
  PluginManagedProjectResolution,
  PluginManagedRoutineResolution,
  PluginManagedSkillResolution,
  CompanySkill,
  Routine,
  RoutineRun,
  Agent,
  Goal,
  Milestone,
  HumanCompanyMembershipRole,
  InviteJoinType,
  MembershipStatus,
  PermissionKey,
  PrincipalPermissionGrant,
  PrincipalType,
  EnvSecretRefBinding,
} from "@paperclipai/shared";
import type {
  PluginEventOwnership,
  PluginEventOwnershipCheck,
  PluginFencingPrecondition,
  PluginPerformActionContext,
  WorkerToHostMethods,
} from "./protocol.js";

// ---------------------------------------------------------------------------
// Re-exports from @paperclipai/shared (plugin authors import from one place)
// ---------------------------------------------------------------------------

export type {
  PaperclipPluginManifestV1,
  PluginJobDeclaration,
  PluginWebhookDeclaration,
  PluginToolDeclaration,
  PluginEnvironmentDriverDeclaration,
  PluginEnvironmentTemplateConfigBinding,
  PluginManagedAgentDeclaration,
  PluginManagedAgentResolution,
  PluginManagedProjectDeclaration,
  PluginManagedProjectResolution,
  PluginManagedRoutineDeclaration,
  PluginManagedRoutineResolution,
  PluginManagedSkillDeclaration,
  PluginManagedSkillFileDeclaration,
  PluginManagedSkillResolution,
  CompanySkill,
  Routine,
  RoutineRun,
  PluginLocalFolderDeclaration,
  PluginCompanySettings,
  PluginManagedResourceKind,
  PluginManagedResourceRef,
  PluginUiSlotDeclaration,
  PluginUiDeclaration,
  PluginLauncherActionDeclaration,
  PluginLauncherRenderDeclaration,
  PluginLauncherDeclaration,
  PluginMinimumHostVersion,
  PluginDatabaseDeclaration,
  PluginApiRouteDeclaration,
  PluginApiRouteCompanyResolution,
  PluginObjectReferenceRefreshPolicy,
  PluginObjectReferenceProviderDeclaration,
  PluginRecord,
  PluginDatabaseNamespaceRecord,
  PluginMigrationRecord,
  PluginConfig,
  JsonSchema,
  PluginStatus,
  PluginCategory,
  PluginCapability,
  PluginUiSlotType,
  PluginUiSlotEntityType,
  PluginLauncherPlacementZone,
  PluginLauncherAction,
  PluginLauncherBounds,
  PluginLauncherRenderEnvironment,
  PluginStateScopeKind,
  PluginJobStatus,
  PluginJobRunStatus,
  PluginJobRunTrigger,
  PluginWebhookDeliveryStatus,
  PluginDatabaseCoreReadTable,
  PluginDatabaseMigrationStatus,
  PluginDatabaseNamespaceMode,
  PluginDatabaseNamespaceStatus,
  PluginApiRouteAuthMode,
  PluginApiRouteCheckoutPolicy,
  PluginApiRouteMethod,
  PluginEventType,
  PluginBridgeErrorCode,
  Company,
  CompanySecret,
  SecretProviderDescriptor,
  Project,
  Issue,
  IssueComment,
  IssueDocument,
  IssueDocumentSummary,
  IssueRelationIssueSummary,
  IssueThreadInteraction,
  SuggestTasksInteraction,
  AskUserQuestionsInteraction,
  RequestConfirmationInteraction,
  RequestCheckboxConfirmationInteraction,
  CreateIssueThreadInteraction,
  PluginIssueOriginKind,
  IssueSurfaceVisibility,
  Agent,
  Goal,
  HumanCompanyMembershipRole,
  InviteJoinType,
  MembershipStatus,
  PermissionKey,
  PrincipalPermissionGrant,
  PrincipalType,
  EnvSecretRefBinding,
} from "@paperclipai/shared";

// ---------------------------------------------------------------------------
// Scope key — identifies where plugin state is stored
// ---------------------------------------------------------------------------

/**
 * A scope key identifies the exact location where plugin state is stored.
 * Scope is partitioned by `scopeKind` and optional `scopeId`.
 *
 * Examples:
 * - `{ scopeKind: "instance" }` — single global value for the whole instance
 * - `{ scopeKind: "project", scopeId: "proj-uuid" }` — per-project state
 * - `{ scopeKind: "issue", scopeId: "iss-uuid" }` — per-issue state
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_state`
 */
export interface ScopeKey {
  /** What kind of Paperclip object this state is scoped to. */
  scopeKind: PluginStateScopeKind;
  /** UUID or text identifier for the scoped object. Omit for `instance` scope. */
  scopeId?: string;
  /** Optional sub-namespace within the scope to avoid key collisions. Defaults to `"default"`. */
  namespace?: string;
  /** The state key within the namespace. */
  stateKey: string;
}

export interface PluginStateListInput {
  /** Optional scope kind filter. Omit to scan all scopes owned by this plugin. */
  scopeKind?: PluginStateScopeKind;
  /** Optional scope id filter. */
  scopeId?: string;
  /** Optional namespace filter. Defaults are not implied for listing. */
  namespace?: string;
  /** Optional prefix match for state keys. */
  stateKeyPrefix?: string;
  /** Page size. The host caps this at 500. */
  limit?: number;
  /** Offset for deterministic paging. */
  offset?: number;
}

export interface PluginStateListEntry {
  scopeKind: PluginStateScopeKind;
  scopeId: string | null;
  namespace: string;
  stateKey: string;
  value: unknown;
  updatedAt: string;
}

export interface PluginStateListResult {
  entries: PluginStateListEntry[];
  hasMore: boolean;
}

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

/**
 * Optional filter applied when subscribing to an event. The host evaluates
 * the filter server-side so filtered-out events never cross the process boundary.
 *
 * All filter fields are optional. If omitted the plugin receives every event
 * of the subscribed type.
 *
 * @see PLUGIN_SPEC.md §16.1 — Event Filtering
 */
export interface EventFilter {
  /** Only receive events for this project. */
  projectId?: string;
  /** Only receive events for this company. */
  companyId?: string;
  /** Only receive events for this agent. */
  agentId?: string;
  /** Additional arbitrary filter fields. */
  [key: string]: unknown;
}

/**
 * Envelope wrapping every domain event delivered to a plugin worker.
 *
 * @see PLUGIN_SPEC.md §16 — Event System
 */
export interface PluginEvent<TPayload = unknown> {
  /** Unique event identifier (UUID). */
  eventId: string;
  /** The event type (e.g. `"issue.created"`). */
  eventType: PluginEventType | `plugin.${string}`;
  /** ISO 8601 timestamp when the event occurred. */
  occurredAt: string;
  /** ID of the actor that caused the event, if applicable. */
  actorId?: string;
  /** Type of actor: `"user"`, `"agent"`, `"system"`, or `"plugin"`. */
  actorType?: "user" | "agent" | "system" | "plugin";
  /** Primary entity involved in the event. */
  entityId?: string;
  /** Type of the primary entity. */
  entityType?: string;
  /** UUID of the company this event belongs to. */
  companyId: string;
  /** Typed event payload. */
  payload: TPayload;
  /**
   * The ownership generation the emitter asserted, stamped by the host after
   * its pre-dispatch check (BLO-31113). Present only when the emit carried an
   * `ownershipCheck`. Delivery alone still proves nothing — pass this object
   * as the `fencing` option of the mutation you act with, and the host
   * enforces it under a lock inside that mutation's transaction. See
   * {@link PluginEventOwnershipCheck}.
   */
  ownership?: PluginEventOwnership;
}

// ---------------------------------------------------------------------------
// Job context
// ---------------------------------------------------------------------------

/**
 * Context passed to a plugin job handler when the host triggers a scheduled run.
 *
 * @see PLUGIN_SPEC.md §13.6 — `runJob`
 */
export interface PluginJobContext {
  /** Stable job key matching the declaration in the manifest. */
  jobKey: string;
  /** UUID for this specific job run instance. */
  runId: string;
  /** What triggered this run. */
  trigger: "schedule" | "manual" | "retry";
  /** ISO 8601 timestamp when the run was scheduled to start. */
  scheduledAt: string;
  /**
   * Company this dispatch is scoped to, when the plugin has company-scoped
   * configuration. The host dispatches a scheduled job once per company that
   * has configured the plugin (BLO-20957), so a handler whose company-scoped
   * host calls (`ctx.issues.*`, `ctx.config.get(companyId)`, ...) pass this
   * value is granted exactly that company's invocation scope. `null`/absent
   * when the plugin has zero configured companies — such a dispatch has no
   * company scope and company-scoped host calls will be denied.
   */
  companyId?: string | null;
}

// ---------------------------------------------------------------------------
// Tool run context
// ---------------------------------------------------------------------------

/**
 * Run context passed to a plugin tool handler when an agent invokes the tool.
 *
 * @see PLUGIN_SPEC.md §13.10 — `executeTool`
 */
export interface ToolRunContext {
  /** UUID of the agent invoking the tool. */
  agentId: string;
  /** UUID of the current agent run. */
  runId: string;
  /** UUID of the company the run belongs to. */
  companyId: string;
  /** UUID of the project the run belongs to. */
  projectId: string;
}

/**
 * Result returned from a plugin tool handler.
 *
 * @see PLUGIN_SPEC.md §13.10 — `executeTool`
 */
export interface ToolResult {
  /** String content returned to the agent. Required for success responses. */
  content?: string;
  /** Structured data returned alongside or instead of string content. */
  data?: unknown;
  /** If present, indicates the tool call failed. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Plugin entity store
// ---------------------------------------------------------------------------

/**
 * Input for creating or updating a plugin-owned entity.
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_entities`
 */
export interface PluginEntityUpsert {
  /** Plugin-defined entity type (e.g. `"linear-issue"`, `"github-pr"`). */
  entityType: string;
  /** Scope where this entity lives. */
  scopeKind: PluginStateScopeKind;
  /** Optional scope ID. */
  scopeId?: string;
  /** External identifier in the remote system (e.g. Linear issue ID). */
  externalId?: string;
  /** Human-readable title for display in the Paperclip UI. */
  title?: string;
  /** Optional status string. */
  status?: string;
  /** Full entity data blob. Must be JSON-serializable. */
  data: Record<string, unknown>;
}

/**
 * A plugin-owned entity record as returned by `ctx.entities.list()`.
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_entities`
 */
export interface PluginEntityRecord {
  /** UUID primary key. */
  id: string;
  /** Plugin-defined entity type. */
  entityType: string;
  /** Scope kind. */
  scopeKind: PluginStateScopeKind;
  /** Scope ID, if any. */
  scopeId: string | null;
  /** External identifier, if any. */
  externalId: string | null;
  /** Human-readable title. */
  title: string | null;
  /** Status string. */
  status: string | null;
  /** Full entity data. */
  data: Record<string, unknown>;
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** ISO 8601 last-updated timestamp. */
  updatedAt: string;
}

/**
 * Query parameters for `ctx.entities.list()`.
 */
export interface PluginEntityQuery {
  /** Filter by entity type. */
  entityType?: string;
  /** Filter by scope kind. */
  scopeKind?: PluginStateScopeKind;
  /** Filter by scope ID. */
  scopeId?: string;
  /** Filter by external ID. */
  externalId?: string;
  /** Maximum number of results to return. */
  limit?: number;
  /** Number of results to skip (for pagination). */
  offset?: number;
}

// ---------------------------------------------------------------------------
// Project workspace metadata (read-only via ctx.projects)
// ---------------------------------------------------------------------------

/**
 * Mode of an execution workspace, as surfaced on {@link PluginWorkspace.mode}.
 *
 * Only `isolated_workspace` and `cloud_sandbox` guarantee the path is private
 * to one issue. `shared_workspace` and `operator_branch` are issue-*bound* but
 * point at a shared checkout.
 */
export type PluginWorkspaceMode =
  | "shared_workspace"
  | "isolated_workspace"
  | "operator_branch"
  | "adapter_managed"
  | "cloud_sandbox";

/**
 * Workspace metadata provided by the host. Plugins use this to resolve local
 * filesystem paths for file browsing, git, terminal, and process operations.
 *
 * @see PLUGIN_SPEC.md §7 — Project Workspaces
 * @see PLUGIN_SPEC.md §20 — Local Tooling
 */
export interface PluginWorkspace {
  /**
   * Primary key. Note this carries three namespaces depending on how the
   * workspace was resolved, and only `isIssueScoped` distinguishes them:
   * an `execution_workspaces.id` when `isIssueScoped` is `true`, a
   * `project_workspaces.id` when a project workspace row exists, and the
   * synthetic non-UUID `${projectId}:managed` for a managed checkout with no
   * row. Do not round-trip it into a lookup without checking which you hold.
   */
  id: string;
  /** UUID of the parent project. */
  projectId: string;
  /** Display name for this workspace. */
  name: string;
  /**
   * Absolute filesystem path to the workspace directory, on the machine the
   * plugin host runs on.
   */
  path: string;
  /**
   * Repository URL, when known. Optional for SDK back-compat — external
   * plugin authors constructing `PluginWorkspace` literals predate these
   * fields and would otherwise see a TypeScript breaking change.
   */
  repoUrl?: string | null;
  /** Checkout/ref requested for the workspace, when known. Optional for SDK back-compat. */
  repoRef?: string | null;
  /**
   * Default comparison ref for workspace tooling, when known. Optional for SDK
   * back-compat.
   *
   * Note the ref *namespace* differs by provenance: when `isIssueScoped` is
   * `true` this is the execution workspace's base ref, which is typically a
   * remote-tracking form (`origin/master`); otherwise it is the project's bare
   * configured ref (`master`). `git merge-base` accepts both, but
   * `rev-parse --verify` against an unfetched remote does not — fetch first, or
   * normalize, rather than assuming a namespace.
   */
  defaultRef?: string | null;
  /**
   * Branch checked out in this workspace, when it is an execution workspace
   * backed by a real branch. `null` for project-scoped workspaces, which are
   * not pinned to one branch. Optional for SDK back-compat.
   */
  branchName?: string | null;
  /** Whether this is the project's primary workspace. */
  isPrimary: boolean;
  /**
   * BLO-31349: **provenance**, not isolation. `true` means `path` was resolved
   * from the issue's own bound execution workspace; `false` means no live
   * workspace was bound and this is a project-scoped fallback.
   *
   * This does NOT tell you the path is private to the issue — `shared_workspace`
   * and `operator_branch` are issue-bound modes that resolve to a shared
   * checkout and still report `true`. To answer the isolation question, read
   * {@link PluginWorkspace.mode}.
   *
   * Only meaningful on `getWorkspaceForIssue`, which always sets it. The
   * project-scoped readers (`listWorkspaces`, `getPrimaryWorkspace`) leave it
   * undefined because the question does not apply to them. Optional for SDK
   * back-compat.
   */
  isIssueScoped?: boolean;
  /**
   * Mode of the bound execution workspace, when `isIssueScoped` is `true`.
   * `null` **or absent** for project-scoped results: `getWorkspaceForIssue`'s
   * fallback limb writes `null`, while the project-scoped readers
   * (`listWorkspaces`, `getPrimaryWorkspace`) leave it `undefined` for the same
   * reason they leave `isIssueScoped` undefined. Branch on truthiness or
   * compare against a specific mode — do NOT test `mode === null` to mean
   * "project-scoped", as that misses the `undefined` case.
   *
   * This is the field that answers "is this path private to my issue" — see
   * {@link PluginWorkspaceMode}. Optional for SDK back-compat.
   */
  mode?: PluginWorkspaceMode | null;
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** ISO 8601 last-updated timestamp. */
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Execution workspace metadata (read-only via ctx.executionWorkspaces)
// ---------------------------------------------------------------------------

/**
 * Plugin-safe execution workspace metadata provided by the host. This exposes
 * the local/repository coordinates plugins need for workspace tooling without
 * giving the SDK a host-owned diff engine.
 */
export interface PluginExecutionWorkspaceMetadata {
  /** UUID primary key. */
  id: string;
  /** UUID of the owning company. */
  companyId: string;
  /** UUID of the parent project. */
  projectId: string;
  /** UUID of the backing project workspace, when present. */
  projectWorkspaceId: string | null;
  /**
   * The workspace's own label (e.g. the branch slug), as stored on the row.
   * This is what `getWorkspaceForIssue` renders as {@link PluginWorkspace.name}
   * for an issue-scoped result, so a double that seeds workspaces should carry
   * it to label them the way the host does. Optional for SDK back-compat.
   */
  name?: string | null;
  /** Absolute filesystem path to the workspace when locally realized. */
  path: string | null;
  /** Current working directory for local workspace tooling. */
  cwd: string | null;
  /** Repository URL, when known. */
  repoUrl: string | null;
  /** Base ref configured for the workspace, when known. */
  baseRef: string | null;
  /** Branch name configured for the workspace, when known. */
  branchName: string | null;
  /** Host provider type for the realized workspace. */
  providerType: string | null;
  /**
   * BLO-31349: whether the host considers this workspace closed — its directory
   * may already have been torn down, so `cwd`/`path` can point at nothing.
   * `getWorkspaceForIssue` refuses to resolve a closed workspace and falls back
   * to the project-scoped result, so seed `closed: true` to exercise that
   * fallback in tests.
   *
   * Deliberately a host-computed boolean rather than the raw `status`/`closedAt`
   * columns: "closed" is `closedAt != null || status is archived/cleanup_failed`,
   * and a plugin re-deriving that from raw columns would very likely check
   * `closedAt` alone and miss `cleanup_failed`. Keeping the predicate on the
   * host side keeps it single-sourced. Optional for SDK back-compat; absent or
   * `false` both mean "not closed".
   */
  closed?: boolean;
  /**
   * Mode of this execution workspace — the field that answers whether its
   * path is private to one issue. Optional for SDK back-compat.
   *
   * Absent *or* `null` both mean "unspecified", and the test double substitutes
   * a concrete `shared_workspace` rather than passing the blank through — the
   * host's column is non-null, so an issue-scoped result always carries a real
   * mode. The substitute is deliberately one of the non-isolated modes: seeding
   * nothing must not read as a claim that the path is private. Seed the mode
   * explicitly if your plugin branches on isolation.
   */
  mode?: PluginWorkspaceMode | null;
  /** Provider metadata already safe for plugin consumption. */
  providerMetadata: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// Host API surfaces exposed via PluginContext
// ---------------------------------------------------------------------------

/**
 * `ctx.config` — read resolved operator configuration for this plugin.
 *
 * Plugin workers receive the resolved config at initialisation. Use `get()`
 * to access the current configuration at any time. The host calls
 * `configChanged` on the worker when the operator updates config at runtime.
 *
 * @see PLUGIN_SPEC.md §13.3 — `validateConfig`
 * @see PLUGIN_SPEC.md §13.4 — `configChanged`
 */
export interface PluginConfigClient {
  /**
   * Returns the resolved operator configuration for this plugin in a company.
   * When called during a host-scoped invocation, the host may derive the
   * companyId; otherwise callers must pass it explicitly.
   */
  get(companyId?: string): Promise<Record<string, unknown>>;
}

export interface PluginLocalFolderProblem {
  code:
    | "not_configured"
    | "not_absolute"
    | "missing"
    | "not_directory"
    | "not_readable"
    | "not_writable"
    | "missing_directory"
    | "missing_file"
    | "path_traversal"
    | "symlink_escape"
    | "atomic_write_failed";
  message: string;
  path?: string;
}

export interface PluginLocalFolderStatus {
  folderKey: string;
  configured: boolean;
  path: string | null;
  realPath: string | null;
  access: "read" | "readWrite";
  readable: boolean;
  writable: boolean;
  requiredDirectories: string[];
  requiredFiles: string[];
  missingDirectories: string[];
  missingFiles: string[];
  healthy: boolean;
  problems: PluginLocalFolderProblem[];
  checkedAt: string;
}

export interface PluginLocalFolderConfigureInput {
  companyId: string;
  folderKey: string;
  path: string;
  access?: "read" | "readWrite";
  requiredDirectories?: string[];
  requiredFiles?: string[];
}

export interface PluginLocalFolderListOptions {
  relativePath?: string | null;
  recursive?: boolean;
  maxEntries?: number;
}

export interface PluginLocalFolderEntry {
  path: string;
  name: string;
  kind: "file" | "directory";
  size: number | null;
  modifiedAt: string | null;
}

export interface PluginLocalFolderListing {
  folderKey: string;
  relativePath: string | null;
  entries: PluginLocalFolderEntry[];
  truncated: boolean;
}

export interface PluginLocalFoldersClient {
  /** Manifest-declared local folders for this plugin. */
  declarations(): import("@paperclipai/shared").PluginLocalFolderDeclaration[];
  /** Persist a company-scoped local folder path after validating it. */
  configure(input: PluginLocalFolderConfigureInput): Promise<PluginLocalFolderStatus>;
  /** Check the stored folder readiness for a company and folder key. */
  status(companyId: string, folderKey: string): Promise<PluginLocalFolderStatus>;
  /** List entries below a configured folder after containment checks. */
  list(companyId: string, folderKey: string, options?: PluginLocalFolderListOptions): Promise<PluginLocalFolderListing>;
  /** Read a UTF-8 text file below a configured folder after containment checks. */
  readText(companyId: string, folderKey: string, relativePath: string): Promise<string>;
  /** Write a UTF-8 text file below a configured folder using atomic rename. */
  writeTextAtomic(
    companyId: string,
    folderKey: string,
    relativePath: string,
    contents: string,
  ): Promise<PluginLocalFolderStatus>;
  /** Delete a file below a configured folder after containment checks. Missing files are treated as already deleted. */
  deleteFile(companyId: string, folderKey: string, relativePath: string): Promise<PluginLocalFolderStatus>;
}

/**
 * `ctx.events` — subscribe to and emit Paperclip domain events.
 *
 * Requires `events.subscribe` capability for `on()`.
 * Requires `events.emit` capability for `emit()`.
 *
 * @see PLUGIN_SPEC.md §16 — Event System
 */
export interface PluginEventsClient {
  /**
   * Subscribe to a core Paperclip domain event or a plugin-namespaced event.
   *
   * @param name - Event type, e.g. `"issue.created"` or `"plugin.@acme/linear.sync-done"`
   * @param fn - Async event handler
   */
  on(name: PluginEventType | `plugin.${string}`, fn: (event: PluginEvent) => Promise<void>): () => void;

  /**
   * Subscribe to an event with an optional server-side filter.
   *
   * @param name - Event type
   * @param filter - Server-side filter evaluated before dispatching to the worker
   * @param fn - Async event handler
   * @returns An unsubscribe function that removes the handler
   */
  on(name: PluginEventType | `plugin.${string}`, filter: EventFilter, fn: (event: PluginEvent) => Promise<void>): () => void;

  /**
   * Emit a plugin-namespaced event. Other plugins with `events.subscribe` can
   * subscribe to it using `"plugin.<pluginId>.<eventName>"`.
   *
   * Requires the `events.emit` capability.
   *
   * Plugin-emitted events are automatically namespaced: if the plugin ID is
   * `"acme.linear"` and the event name is `"sync-done"`, the full event type
   * becomes `"plugin.acme.linear.sync-done"`.
   *
   * @see PLUGIN_SPEC.md §16.2 — Plugin-to-Plugin Events
   *
   * @param name - Bare event name (e.g. `"sync-done"`)
   * @param companyId - UUID of the company this event belongs to
   * @param payload - JSON-serializable event payload
   * @param options.ownershipCheck - Best-effort pre-dispatch ownership check.
   *
   * **This is not a fence, and the option is deliberately not called
   * `fencing`.** The `issues.*` and `state.set` options of that name mutate a
   * row, so the host takes the generation lock inside the mutation's own
   * transaction and holds it to commit — no interleaving is possible, and a
   * displaced caller's write cannot land. Event delivery is an in-memory
   * fan-out to subscriber handlers with no transaction to join, so no lock can
   * be held from the check through the dispatch.
   *
   * What you get: the host re-reads the generation immediately before fan-out
   * and refuses to dispatch if it is already gone. A steal committing in the
   * remaining window between that check and the fan-out still results in
   * delivery. Holding the share lock across the handlers would close it and is
   * rejected on purpose — handlers run arbitrary plugin code, so a slow or
   * wedged handler would block the steal path, reintroducing the
   * unstealable-fence failure this mechanism exists to prevent (BLO-31036).
   *
   * So delivery is a notification, not an authorization. What closes the gap
   * (BLO-31113): the host stamps the checked generation onto the delivered
   * event as `event.ownership`, and a subscriber passes that object as the
   * `fencing` option of the mutation it acts with. The host then enforces the
   * generation under a lock inside that mutation's own transaction, so a
   * superseded owner's event cannot be acted on however late it arrives. This
   * works for the emitting plugin's own handlers only; another plugin passing
   * the stamp is refused with `fencing_precondition_foreign`.
   *
   * @see PluginEventOwnershipCheck
   */
  emit(
    name: string,
    companyId: string,
    payload: unknown,
    options?: { ownershipCheck?: PluginEventOwnershipCheck },
  ): Promise<void>;
}

/**
 * `ctx.jobs` — register handlers for scheduled jobs declared in the manifest.
 *
 * Requires `jobs.schedule` capability.
 *
 * @see PLUGIN_SPEC.md §17 — Scheduled Jobs
 */
export interface PluginJobsClient {
  /**
   * Register a handler for a scheduled job.
   *
   * The `key` must match a `jobKey` declared in the plugin manifest.
   * The host calls this handler according to the job's declared `schedule`.
   *
   * @param key - Job key matching the manifest declaration
   * @param fn - Async job handler
   */
  register(key: string, fn: (job: PluginJobContext) => Promise<void>): void;
}

/**
 * A runtime launcher registration uses the same declaration shape as a
 * manifest launcher entry.
 */
export type PluginLauncherRegistration = PluginLauncherDeclaration;

/**
 * `ctx.launchers` — register launcher declarations at runtime.
 */
export interface PluginLaunchersClient {
  /**
   * Register launcher metadata for host discovery.
   *
   * If a launcher with the same id is registered more than once, the latest
   * declaration replaces the previous one.
   */
  register(launcher: PluginLauncherRegistration): void;
}

export interface PluginDatabaseClient {
  /** Host-derived PostgreSQL schema name for this plugin's namespace. */
  namespace: string;

  /** Run a restricted SELECT against the plugin namespace and whitelisted core tables. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;

  /** Run a restricted INSERT, UPDATE, or DELETE against the plugin namespace. */
  execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }>;
}

/**
 * `ctx.http` — make outbound HTTP requests.
 *
 * Requires `http.outbound` capability.
 *
 * @see PLUGIN_SPEC.md §15.1 — Capabilities: Runtime/Integration
 */
export interface PluginHttpClient {
  /**
   * Perform an outbound HTTP request.
   *
   * The host enforces `http.outbound` capability before allowing the call.
   * Plugins may also use standard Node `fetch` or other libraries directly —
   * this client exists for host-managed tracing and audit logging.
   *
   * @param url - Target URL
   * @param init - Standard `RequestInit` options
   * @returns The response
   */
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

/**
 * `ctx.secrets` — resolve secret references.
 *
 * Resolving plaintext requires `secrets.read-ref`; boolean verification requires
 * `secrets.verify-ref`.
 *
 * Plugins store shared `{ type: "secret_ref", secretId, version? }` bindings in
 * company-scoped config. This client resolves a bound ref through the
 * Paperclip secret provider system at execution time.
 *
 * @see PLUGIN_SPEC.md §22 — Secrets
 */
export interface PluginSecretsClient {
  /**
   * Resolve a secret reference to its current value.
   *
   * The reference must be the shared `secret_ref` object shape from plugin
   * config. Legacy string UUID references fail closed.
   *
   * Secret values are resolved at call time and must never be cached or
   * written to logs, config, or other persistent storage.
   *
   * @param secretRef - The secret reference object from plugin config
   * @returns The resolved secret value
   */
  resolve(
    secretRef: string | EnvSecretRefBinding,
    options?: { companyId?: string; configPath?: string },
  ): Promise<string>;

  /**
   * Compare a presented credential with a bound secret without returning the
   * secret value to the worker. Verification is metered on its own budget, so
   * invalid public requests cannot starve trusted resolution.
   * Requires `secrets.verify-ref`.
   *
   * Intended for authenticating a PUBLIC endpoint — a webhook bearer token —
   * where `resolve` would be wrong twice over: it would put the secret in the
   * worker, and an anonymous flood would exhaust the resolution budget that
   * genuine deliveries need.
   *
   * NOT SUPPORTED FOR EVERY SECRET. Verification compares digests, so it works
   * only where Paperclip holds a digest of the VALUE — secrets it wrote itself
   * (`local_encrypted`, and provider-managed versions). A version IMPORTED as
   * an external provider reference stores a fingerprint of the reference
   * instead, and there is no value digest to compare against. Those reject with
   * `secret_verifier_unsupported` rather than returning `false`, because a
   * confident `false` would be indistinguishable from a wrong credential and
   * would silently reject every genuine one.
   *
   * Handle that rejection: it is a permanent configuration fault for the
   * company, not a failed authentication. Read the code from the thrown error's
   * `data.code` — `error.code` is the numeric JSON-RPC code, and the message is
   * prose, not a contract.
   *
   * @returns `true` when the presented value matches, `false` when it does not
   * @throws when the bound secret has no value verifier (`secret_verifier_unsupported`)
   */
  verify(
    secretRef: string | EnvSecretRefBinding,
    presented: string,
    options?: { companyId?: string; configPath?: string },
  ): Promise<boolean>;

  /** List all secrets for a company. Requires `secrets.list`. */
  list(companyId: string): Promise<CompanySecret[]>;

  /** List available secret providers. Requires `secrets.list`. */
  providers(companyId: string): Promise<SecretProviderDescriptor[]>;

  /** Create a new secret. Requires `secrets.manage`. */
  create(
    companyId: string,
    data: { name: string; value: string; provider?: string; description?: string | null; externalRef?: string | null },
  ): Promise<CompanySecret>;

  /** Rotate a secret's value. Requires `secrets.manage`. */
  rotate(id: string, data: { value: string; externalRef?: string | null }): Promise<CompanySecret>;

  /** Update secret metadata. Requires `secrets.manage`. */
  update(id: string, data: { name?: string; description?: string | null; externalRef?: string | null }): Promise<CompanySecret>;

  /** Delete a secret. Requires `secrets.manage`. */
  remove(id: string): Promise<{ ok: true }>;
}

/**
 * Input for writing a plugin activity log entry.
 *
 * @see PLUGIN_SPEC.md §21.4 — Activity Log Changes
 */
export interface PluginActivityLogEntry {
  /** UUID of the company this activity belongs to. Required for auditing. */
  companyId: string;
  /** Human-readable description of the activity. */
  message: string;
  /** Optional entity type this activity relates to. */
  entityType?: string;
  /** Optional entity ID this activity relates to. */
  entityId?: string;
  /** Optional additional metadata. */
  metadata?: Record<string, unknown>;
}

/**
 * `ctx.activity` — write plugin-originated activity log entries.
 *
 * Requires `activity.log.write` capability.
 *
 * @see PLUGIN_SPEC.md §21.4 — Activity Log Changes
 */
export interface PluginActivityClient {
  /**
   * Write an activity log entry attributed to this plugin.
   *
   * The host writes the entry with `actor_type = plugin` and
   * `actor_id = <pluginId>`.
   *
   * @param entry - The activity log entry to write
   */
  log(entry: PluginActivityLogEntry): Promise<void>;
}

/**
 * `ctx.state` — read and write plugin-scoped key-value state.
 *
 * Each plugin gets an isolated namespace: state written by plugin A can never
 * be read or overwritten by plugin B. Within a plugin, state is partitioned by
 * a five-part composite key: `(pluginId, scopeKind, scopeId, namespace, stateKey)`.
 *
 * **Scope kinds**
 *
 * | `scopeKind` | `scopeId` | Typical use |
 * |-------------|-----------|-------------|
 * | `"instance"` | omit | Global flags, last full-sync timestamps |
 * | `"company"` | company UUID | Per-company sync cursors |
 * | `"project"` | project UUID | Per-project settings, branch tracking |
 * | `"project_workspace"` | workspace UUID | Per-workspace state |
 * | `"agent"` | agent UUID | Per-agent memory |
 * | `"issue"` | issue UUID | Idempotency keys, linked external IDs |
 * | `"goal"` | goal UUID | Per-goal progress |
 * | `"run"` | run UUID | Per-run checkpoints |
 *
 * **Namespaces**
 *
 * The optional `namespace` field (default: `"default"`) lets you group related
 * keys within a scope without risking collisions between different logical
 * subsystems inside the same plugin.
 *
 * **Security**
 *
 * Never store resolved secret values. Store only secret references and resolve
 * them at call time via `ctx.secrets.resolve()`.
 *
 * @example
 * ```ts
 * // Instance-global flag
 * await ctx.state.set({ scopeKind: "instance", stateKey: "schema-version" }, 2);
 *
 * // Idempotency key per issue
 * const synced = await ctx.state.get({ scopeKind: "issue", scopeId: issueId, stateKey: "synced-to-linear" });
 * if (!synced) {
 *   await syncToLinear(issueId);
 *   await ctx.state.set({ scopeKind: "issue", scopeId: issueId, stateKey: "synced-to-linear" }, true);
 * }
 *
 * // Per-project, namespaced for two integrations
 * await ctx.state.set({ scopeKind: "project", scopeId: projectId, namespace: "linear", stateKey: "cursor" }, cursor);
 * await ctx.state.set({ scopeKind: "project", scopeId: projectId, namespace: "github", stateKey: "last-event" }, eventId);
 * ```
 *
 * `plugin.state.read` capability required for `get()`.
 * `plugin.state.write` capability required for `set()` and `delete()`.
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_state`
 */
export interface PluginStateClient {
  /**
   * Read a state value.
   *
   * Returns the stored JSON value as-is, or `null` if no entry has been set
   * for this scope+key combination. Falsy values (`false`, `0`, `""`) are
   * returned correctly and are not confused with "not set".
   *
   * @param input - Scope key identifying the entry to read
   * @returns The stored JSON value, or `null` if no value has been set
   */
  get(input: ScopeKey): Promise<unknown>;

  /**
   * List state values owned by this plugin.
   *
   * Results are isolated to the current plugin and returned in deterministic
   * scope/key order. Use `limit` + `offset` for bounded scans.
   *
   * @param input - Optional filters and pagination options
   * @returns Matching state entries and whether another page exists
   */
  list(input?: PluginStateListInput): Promise<PluginStateListResult>;

  /**
   * Write a state value. Creates the row if it does not exist; replaces it
   * atomically (upsert) if it does. Safe to call concurrently.
   *
   * Any JSON-serializable value is accepted: objects, arrays, strings,
   * numbers, booleans, and `null`.
   *
   * @param input - Scope key identifying the entry to write
   * @param value - JSON-serializable value to store
   * @param options.fencing - Only apply the write while this fencing generation
   *   is still held. The host takes a share lock on the named row inside the
   *   upsert's own transaction and holds it to commit, so a concurrent steal
   *   cannot land between the check and the write. Rejection throws with
   *   `code: "fencing_generation_lost"`.
   * @param options.ifMatch - Compare-and-swap: only apply the write while the
   *   stored value is still exactly this. Pass the value a preceding `get()`
   *   returned to make a read-modify-write safe against a concurrent writer of
   *   the same key — the host performs the comparison and the write in one
   *   statement, so nothing can interleave between them. Rejection throws with
   *   `code: "state_precondition_failed"`, which the caller is expected to
   *   handle by retrying against a fresh `get()` or abandoning the write; it is
   *   never silently absorbed. A missing row also rejects: the value that was
   *   read is gone, so writing it back would be a lost update.
   *
   *   Composes with `fencing`, and answers a different question — the fence
   *   asks "am I still the owner?", this asks "is my read still current?".
   */
  set(
    input: ScopeKey,
    value: unknown,
    options?: { fencing?: PluginFencingPrecondition; ifMatch?: unknown },
  ): Promise<void>;

  /**
   * Delete a state value. No-ops silently if the entry does not exist
   * (idempotent by design — safe to call without prior `get()`).
   *
   * @param input - Scope key identifying the entry to delete
   */
  delete(input: ScopeKey): Promise<void>;
}

/**
 * `ctx.entities` — create and query plugin-owned entity records.
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_entities`
 */
export interface PluginEntitiesClient {
  /**
   * Create or update a plugin entity record (upsert by `externalId` within
   * the given scope, or by `id` if provided).
   *
   * @param input - Entity data to upsert
   */
  upsert(input: PluginEntityUpsert): Promise<PluginEntityRecord>;

  /**
   * Query plugin entity records.
   *
   * @param query - Filter criteria
   * @returns Matching entity records
   */
  list(query: PluginEntityQuery): Promise<PluginEntityRecord[]>;
}

/**
 * `ctx.projects` — read project and workspace metadata.
 *
 * Requires `projects.read` capability.
 * Requires `project.workspaces.read` capability for workspace operations.
 *
 * @see PLUGIN_SPEC.md §7 — Project Workspaces
 */
export interface PluginProjectsClient {
  /**
   * List projects visible to the plugin.
   *
   * Requires the `projects.read` capability.
   */
  list(input: { companyId: string; limit?: number; offset?: number }): Promise<Project[]>;

  /**
   * Get a single project by ID.
   *
   * Requires the `projects.read` capability.
   */
  get(projectId: string, companyId: string): Promise<Project | null>;

  /** Create a new project. Requires `projects.create`. Lucitra extension. */
  create(input: { companyId: string; name: string; description?: string; status?: string; targetDate?: string; color?: string }): Promise<Project>;

  /** Update a project. Requires `projects.update`. Lucitra extension. */
  update(projectId: string, patch: Record<string, unknown>, companyId: string): Promise<Project>;

  /**
   * List all workspaces attached to a project.
   *
   * @param projectId - UUID of the project
   * @param companyId - UUID of the company that owns the project
   * @returns All workspaces for the project, ordered with primary first
   */
  listWorkspaces(projectId: string, companyId: string): Promise<PluginWorkspace[]>;

  /**
   * Get the primary workspace for a project.
   *
   * @param projectId - UUID of the project
   * @param companyId - UUID of the company that owns the project
   * @returns The primary workspace, or `null` if no workspace is configured
   */
  getPrimaryWorkspace(projectId: string, companyId: string): Promise<PluginWorkspace | null>;

  /**
   * Resolve the working directory for an issue.
   *
   * Prefers the issue's own bound execution workspace — the per-issue worktree
   * or sandbox an agent actually works in — and only falls back to the
   * project-scoped primary workspace when the issue has none.
   *
   * Read {@link PluginWorkspace.isIssueScoped} for **provenance** — where the
   * path came from:
   *
   * - `true` — `path` is the bound execution workspace's local `cwd`, and
   *   `branchName` is the branch checked out there.
   * - `false` — the issue has no live execution workspace, so `path` is the
   *   shared project checkout. Under an `isolated_workspace` policy this is
   *   the directory the policy exists to keep work *out* of; prefer
   *   read-only use, or provision a workspace first.
   *
   * Read {@link PluginWorkspace.mode} for **isolation** — whether the path is
   * private to this issue. `isIssueScoped: true` alone does not establish that:
   * `shared_workspace` and `operator_branch` are issue-bound modes that resolve
   * to a shared checkout. Check `mode` before assuming a write is confined to
   * this issue.
   *
   * `path` is the local `cwd`, never `agentCwd` — the latter is the
   * adapter-session path and points at the remote host for ssh-transport
   * realizations, which is not where the plugin host runs.
   *
   * A closed or archived workspace is treated as absent — in any mode, not just
   * `isolated_workspace` — because its directory may already have been torn
   * down.
   *
   * @param issueId - UUID of the issue
   * @param companyId - UUID of the company that owns the issue
   * @returns The issue's execution workspace when one is bound and live,
   *   otherwise the project's primary workspace with `isIssueScoped: false`;
   *   `null` if the issue has no project, or the project has no workspace
   *
   * @see PLUGIN_SPEC.md §20 — Local Tooling
   */
  getWorkspaceForIssue(issueId: string, companyId: string): Promise<PluginWorkspace | null>;

  /** Resolve and reconcile manifest-declared plugin-managed projects by stable key. Requires `projects.managed`. */
  managed: {
    get(projectKey: string, companyId: string): Promise<PluginManagedProjectResolution>;
    reconcile(projectKey: string, companyId: string): Promise<PluginManagedProjectResolution>;
    reset(projectKey: string, companyId: string): Promise<PluginManagedProjectResolution>;
  };
}

/**
 * `ctx.executionWorkspaces` — read execution workspace metadata.
 *
 * Requires `execution.workspaces.read`.
 */
export interface PluginExecutionWorkspacesClient {
  /**
   * Return plugin-safe metadata for an execution workspace. The host enforces
   * company access before returning any workspace coordinates.
   */
  get(workspaceId: string, companyId: string): Promise<PluginExecutionWorkspaceMetadata | null>;
}

/**
 * `ctx.routines` — resolve and reconcile plugin-managed Paperclip routines.
 *
 * Requires `routines.managed` capability.
 */
export interface PluginRoutinesClient {
  managed: {
    get(routineKey: string, companyId: string): Promise<PluginManagedRoutineResolution>;
    reconcile(
      routineKey: string,
      companyId: string,
      overrides?: { assigneeAgentId?: string | null; projectId?: string | null },
    ): Promise<PluginManagedRoutineResolution>;
    reset(
      routineKey: string,
      companyId: string,
      overrides?: { assigneeAgentId?: string | null; projectId?: string | null },
    ): Promise<PluginManagedRoutineResolution>;
    update(
      routineKey: string,
      companyId: string,
      patch: { status?: string },
    ): Promise<Routine>;
    run(
      routineKey: string,
      companyId: string,
      overrides?: { assigneeAgentId?: string | null; projectId?: string | null },
    ): Promise<RoutineRun>;
  };
}

/**
 * `ctx.skills` — resolve and reconcile plugin-managed company skills.
 *
 * Requires `skills.managed` capability.
 */
export interface PluginSkillsClient {
  managed: {
    get(skillKey: string, companyId: string): Promise<PluginManagedSkillResolution>;
    reconcile(skillKey: string, companyId: string): Promise<PluginManagedSkillResolution>;
    reset(skillKey: string, companyId: string): Promise<PluginManagedSkillResolution>;
  };
}

/**
 * `ctx.data` — register `getData` handlers that back `usePluginData()` in the
 * plugin's frontend components.
 *
 * The plugin's UI calls `usePluginData(key, params)` which routes through the
 * host bridge to the worker's registered handler.
 *
 * @see PLUGIN_SPEC.md §13.8 — `getData`
 */
export interface PluginDataClient {
  /**
   * Register a handler for a plugin-defined data key.
   *
   * @param key - Stable string identifier for this data type (e.g. `"sync-health"`)
   * @param handler - Async function that receives request params and returns JSON-serializable data
   */
  register(key: string, handler: (params: Record<string, unknown>) => Promise<unknown>): void;
}

/**
 * `ctx.actions` — register `performAction` handlers that back
 * `usePluginAction()` in the plugin's frontend components.
 *
 * @see PLUGIN_SPEC.md §13.9 — `performAction`
 */
export interface PluginActionsClient {
  /**
   * Register a handler for a plugin-defined action key.
   *
   * @param key - Stable string identifier for this action (e.g. `"resync"`)
   * @param handler - Async function that receives action params plus immutable host actor context and returns a result
   */
  register(
    key: string,
    handler: (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>,
  ): void;
}

/**
 * `ctx.tools` — register handlers for agent tools declared in the manifest.
 *
 * Requires `agent.tools.register` capability.
 *
 * Tool names are automatically namespaced by plugin ID at runtime.
 *
 * @see PLUGIN_SPEC.md §11 — Agent Tools
 */
export interface PluginToolsClient {
  /**
   * Register a handler for a plugin-contributed agent tool.
   *
   * @param name - Tool name matching the manifest declaration (without namespace prefix)
   * @param declaration - Tool metadata (displayName, description, parametersSchema)
   * @param fn - Async handler that executes the tool
   */
  register(
    name: string,
    declaration: Pick<PluginToolDeclaration, "displayName" | "description" | "parametersSchema">,
    fn: (params: unknown, runCtx: ToolRunContext) => Promise<ToolResult>,
  ): void;
}

/**
 * `ctx.logger` — structured logging from the plugin worker.
 *
 * Log output is captured by the host, stored, and surfaced in the plugin
 * health dashboard.
 *
 * @see PLUGIN_SPEC.md §26.1 — Logging
 */
export interface PluginLogger {
  /** Log an informational message. */
  info(message: string, meta?: Record<string, unknown>): void;
  /** Log a warning. */
  warn(message: string, meta?: Record<string, unknown>): void;
  /** Log an error. */
  error(message: string, meta?: Record<string, unknown>): void;
  /** Log a debug message (may be suppressed in production). */
  debug(message: string, meta?: Record<string, unknown>): void;
}

// ---------------------------------------------------------------------------
// Plugin metrics
// ---------------------------------------------------------------------------

/**
 * `ctx.costs` — record settlement-side finance events.
 *
 * Requires `costs.write` capability.
 *
 * This writes `finance_events`, **not** `cost_events`. Execution adapters already
 * emit a `cost_events` row per run from their own token accounting; a plugin writing
 * there would double-count the same traffic. `finance_events` is the settlement ledger
 * that sits alongside those estimates, so an external biller can be reconciled against
 * what the adapters self-reported.
 *
 * @see PLUGIN_SPEC.md §15.1 — Capabilities: Data Write
 */
export interface PluginCostsClient {
  /**
   * Record a finance event.
   *
   * Idempotent on `(companyId, externalInvoiceId)`: calling again with the same
   * `externalInvoiceId` returns the existing row with `created: false` rather than
   * inserting a duplicate. Always supply a stable `externalInvoiceId` for anything
   * a scheduled job may re-run.
   *
   * Set `estimated: true` whenever the amount is derived from an estimate rather
   * than a settled invoice.
   */
  recordFinanceEvent(
    params: WorkerToHostMethods["costs.finance.create"][0],
  ): Promise<WorkerToHostMethods["costs.finance.create"][1]>;
}

/**
 * `ctx.metrics` — write plugin-contributed metrics.
 *
 * Requires `metrics.write` capability.
 *
 * @see PLUGIN_SPEC.md §15.1 — Capabilities: Data Write
 */
export interface PluginMetricsClient {
  /**
   * Write a numeric metric data point.
   *
   * @param name - Metric name (plugin-namespaced by the host)
   * @param value - Numeric value
   * @param tags - Optional key-value tags for filtering
   */
  write(name: string, value: number, tags?: Record<string, string>): Promise<void>;

  /**
   * Record a duration observation into a real Prometheus histogram
   * (PEN-5140), so `histogram_quantile` can read quantiles off it.
   *
   * Use this, not {@link write}, whenever the question is "how long did this
   * take" and the answer's SHAPE matters. `write` is a counter increment: a
   * pair of counters yields a mean, and a mean cannot distinguish a uniformly
   * slow population from a fast one with a heavy tail. That distinction is
   * the whole content of a latency regression.
   *
   * Requires the `metrics.write` capability — the same one {@link write}
   * needs, so no manifest change is required to start calling this.
   *
   * @param name - Metric name, same shape rules and same per-plugin name
   *   budget as {@link write}. A name used here and on {@link write} spends
   *   one budget slot, not two.
   * @param seconds - Duration in SECONDS, not milliseconds. Divide first if
   *   you measured with `performance.now()`.
   */
  observe(name: string, seconds: number): Promise<void>;
}

/**
 * `ctx.telemetry` — emit plugin-scoped telemetry to the host's external
 * telemetry pipeline.
 *
 * Requires `telemetry.track` capability.
 */
export interface PluginTelemetryClient {
  /**
   * Track a plugin telemetry event.
   *
   * The host prefixes the final event name as `plugin.<pluginId>.<eventName>`
   * before forwarding it to the shared telemetry client.
   *
   * @param eventName - Bare plugin event slug (for example `"sync_completed"`)
   * @param dimensions - Optional structured dimensions
   */
  track(
    eventName: string,
    dimensions?: Record<string, string | number | boolean>,
  ): Promise<void>;
}

/**
 * `ctx.companies` — read company metadata.
 *
 * Requires `companies.read` capability.
 */
export interface PluginCompaniesClient {
  /**
   * List companies visible to this plugin.
   */
  list(input?: { limit?: number; offset?: number }): Promise<Company[]>;

  /**
   * Get one company by ID.
   */
  get(companyId: string): Promise<Company | null>;
}

/**
 * Public user identity. Returned by `ctx.users.*` lookups so plugins can
 * resolve a Paperclip user record to email/name for cross-system mapping
 * (Linear assignees, Slack DMs, etc.). Authentication-sensitive fields
 * (`emailVerified`, `image`, `createdAt`) intentionally omitted.
 */
export interface PluginUser {
  id: string;
  email: string;
  name: string;
}

/**
 * `ctx.users` — read instance user identity for cross-system mapping.
 *
 * Requires `users.read` capability. Lazy-on-first-need: plugins typically
 * use `findByEmail` to resolve a Linear/Slack user's email back to a
 * Paperclip user id for assignment, then cache the mapping in plugin state.
 *
 * Scoped at the instance level (not per-company) since `auth_users` is
 * itself instance-global. Company-scoped checks are the caller's
 * responsibility — pair with `instanceUserRoles` or company membership
 * lookups when "is this user a member of company X?" matters.
 */
export interface PluginUsersClient {
  /** Get one user by id. Returns null when not found. */
  get(userId: string): Promise<PluginUser | null>;

  /**
   * Find a user by exact email match. Returns null when no user has that
   * email. `email` is matched case-insensitively against the stored value.
   */
  findByEmail(email: string): Promise<PluginUser | null>;
}

/**
 * `ctx.issues.documents` — read and write issue documents.
 *
 * Requires:
 * - `issue.documents.read` for `list` and `get`
 * - `issue.documents.write` for `upsert` and `delete`
 *
 * @see PLUGIN_SPEC.md §14 — SDK Surface
 */
export interface PluginIssueDocumentsClient {
  /**
   * List all documents attached to an issue.
   *
   * Returns summary metadata (id, key, title, format, timestamps) without
   * the full document body. Use `get()` to fetch a specific document's body.
   *
   * Requires the `issue.documents.read` capability.
   */
  list(issueId: string, companyId: string): Promise<IssueDocumentSummary[]>;

  /**
   * Get a single document by key, including its full body content.
   *
   * Returns `null` if no document exists with the given key.
   *
   * Requires the `issue.documents.read` capability.
   *
   * @param issueId - UUID of the issue
   * @param key - Document key (e.g. `"plan"`, `"design-spec"`)
   * @param companyId - UUID of the company
   */
  get(issueId: string, key: string, companyId: string): Promise<IssueDocument | null>;

  /**
   * Create or update a document on an issue.
   *
   * If a document with the given key already exists, it is updated and a new
   * revision is created. If it does not exist, it is created.
   *
   * Requires the `issue.documents.write` capability.
   *
   * @param input - Document data including issueId, key, body, and optional title/format/changeSummary
   */
  upsert(input: {
    issueId: string;
    key: string;
    body: string;
    companyId: string;
    title?: string;
    format?: string;
    changeSummary?: string;
  }): Promise<IssueDocument>;

  /**
   * Delete a document and all its revisions.
   *
   * No-ops silently if the document does not exist (idempotent).
   *
   * Requires the `issue.documents.write` capability.
   *
   * @param issueId - UUID of the issue
   * @param key - Document key to delete
   * @param companyId - UUID of the company
   */
  delete(issueId: string, key: string, companyId: string): Promise<void>;
}

export interface PluginIssueMutationActor {
  /** Agent that initiated the plugin operation, when the plugin is acting from an agent run. */
  actorAgentId?: string | null;
  /** Board/user that initiated the plugin operation, when known. */
  actorUserId?: string | null;
  /** Heartbeat run that initiated the operation. Required for checkout-aware agent actions. */
  actorRunId?: string | null;
}

export interface PluginIssueRelationSummary {
  blockedBy: IssueRelationIssueSummary[];
  blocks: IssueRelationIssueSummary[];
}

export interface PluginIssueRelationsClient {
  /** Read blocker relationships for an issue. Requires `issue.relations.read`. */
  get(issueId: string, companyId: string): Promise<PluginIssueRelationSummary>;
  /** Replace the issue's blocked-by relation set. Requires `issue.relations.write`. */
  setBlockedBy(
    issueId: string,
    blockedByIssueIds: string[],
    companyId: string,
    actor?: PluginIssueMutationActor,
  ): Promise<PluginIssueRelationSummary>;
  /** Add one or more blockers while preserving existing blockers. Requires `issue.relations.write`. */
  addBlockers(
    issueId: string,
    blockerIssueIds: string[],
    companyId: string,
    actor?: PluginIssueMutationActor,
  ): Promise<PluginIssueRelationSummary>;
  /** Remove one or more blockers while preserving all other blockers. Requires `issue.relations.write`. */
  removeBlockers(
    issueId: string,
    blockerIssueIds: string[],
    companyId: string,
    actor?: PluginIssueMutationActor,
  ): Promise<PluginIssueRelationSummary>;
}

export interface PluginIssueCheckoutOwnership {
  issueId: string;
  status: Issue["status"];
  assigneeAgentId: string | null;
  checkoutRunId: string | null;
  adoptedFromRunId: string | null;
}

export interface PluginIssueWakeupResult {
  queued: boolean;
  runId: string | null;
  /**
   * PEN-6121 — when `queued` is false, the host's own token for WHY no run was
   * enqueued (e.g. `heartbeat.cooldown`, `company.inactive`,
   * `worktree_execution_cutoff`). `null` when a run was queued, and also `null`
   * when the host declined without recording a cause.
   *
   * ⛔ Absent/`null` means "not recorded", NEVER "no cause". A host predating
   * this field omits it entirely, and optional chaining renders that
   * identically to a recorded `null` — so do not read absence as evidence the
   * wake succeeded. `queued` is the only field that answers that.
   *
   * Exists because `queued: false` alone is a six-way disjunction — heartbeats
   * disabled, cooldown, inactive company, scheduling suppressed, worktree
   * cutoff, or a capacity deferral — and a dropped wake whose reason is a
   * disjunction cannot be triaged. The same vocabulary is used for the
   * THROWING half: those arrive as `PluginRpcError.data.code`, so one consumer
   * can record one cause whichever way the host dropped it. Six DISTINCT tokens
   * throw, across two layers — `issue.no_assignee`, `issue.not_wakeable`,
   * `issue.blocked`, `budget.blocked` and `company.inactive` from the plugin
   * host's own pre-checks (PEN-6229), and `budget.blocked`, `company.inactive`,
   * `agent.not_invokable` from `enqueueWakeup` downstream (PEN-6121). The two
   * shared tokens are shared deliberately: a reader triaging by cause wants the
   * gate, not the layer that happened to ask first.
   *
   * ⛔ The pre-wake BUDGET pre-check emits two of them, and that is not an
   * inconsistency. `budgets.getInvocationBlock` answers two questions under one
   * return: five of its six branches are budget hard-stops, the sixth is an
   * operator pause (`company.status === "paused"` with
   * `pauseReason !== "budget"`). Coding that one `budget.blocked` would make
   * the cause read "budget" for an administrative pause — and a confidently
   * WRONG cause is worse for triage than the `null` this field exists to
   * replace. It maps to `company.inactive`, which is also what `enqueueWakeup`
   * calls the same condition downstream.
   *
   * ⛔ Treat the token set as OPEN. It is documentation, not a closed union,
   * and the column that stores it carries no CHECK constraint for exactly that
   * reason — a consumer that switches exhaustively on today's list will go
   * silently wrong on the next gate someone codes.
   */
  undeliveredReason?: string | null;
  /**
   * PEN-6121 — true when the host committed a `scheduled_retry` run and will
   * re-drive this wake itself when provider capacity returns. The delivery is
   * late, not lost, so a caller counting dropped wakes must not count it.
   */
  deferredForCapacity?: boolean;
}

export interface PluginIssueWakeupBatchResult {
  issueId: string;
  queued: boolean;
  runId: string | null;
}

export interface PluginIssueRunSummary {
  id: string;
  issueId: string | null;
  agentId: string;
  status: string;
  invocationSource: string;
  triggerDetail: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  createdAt: string;
}

export interface PluginIssueApprovalSummary {
  issueId: string;
  id: string;
  type: string;
  status: string;
  requestedByAgentId: string | null;
  requestedByUserId: string | null;
  decidedByUserId: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface PluginIssueCostSummary {
  costCents: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  billingCode: string | null;
}

export interface PluginBudgetIncidentSummary {
  id: string;
  scopeType: string;
  scopeId: string;
  metric: string;
  windowKind: string;
  thresholdType: string;
  amountLimit: number;
  amountObserved: number;
  status: string;
  approvalId: string | null;
  createdAt: string;
}

export interface PluginIssueInvocationBlockSummary {
  issueId: string;
  agentId: string;
  scopeType: "company" | "agent" | "project";
  scopeId: string;
  scopeName: string;
  reason: string;
}

export interface PluginIssueOrchestrationSummary {
  issueId: string;
  companyId: string;
  subtreeIssueIds: string[];
  relations: Record<string, PluginIssueRelationSummary>;
  approvals: PluginIssueApprovalSummary[];
  runs: PluginIssueRunSummary[];
  costs: PluginIssueCostSummary;
  openBudgetIncidents: PluginBudgetIncidentSummary[];
  invocationBlocks: PluginIssueInvocationBlockSummary[];
}

export interface PluginIssueSubtreeOptions {
  /** Include the root issue in the result. Defaults to true. */
  includeRoot?: boolean;
  /** Include blocker relationship summaries keyed by issue ID. */
  includeRelations?: boolean;
  /** Include issue document summaries keyed by issue ID. */
  includeDocuments?: boolean;
  /** Include queued/running heartbeat runs keyed by issue ID. */
  includeActiveRuns?: boolean;
  /** Include assignee summaries keyed by agent ID. */
  includeAssignees?: boolean;
}

export interface PluginIssueAssigneeSummary {
  id: string;
  name: string;
  role: string;
  title: string | null;
  status: Agent["status"];
}

export interface PluginIssueSubtree {
  rootIssueId: string;
  companyId: string;
  issueIds: string[];
  issues: Issue[];
  relations?: Record<string, PluginIssueRelationSummary>;
  documents?: Record<string, IssueDocumentSummary[]>;
  activeRuns?: Record<string, PluginIssueRunSummary[]>;
  assignees?: Record<string, PluginIssueAssigneeSummary>;
}

export interface PluginIssueSummariesClient {
  /**
   * Read the compact orchestration inputs a workflow plugin needs for an
   * issue or issue subtree. Requires `issues.orchestration.read`.
   */
  getOrchestration(input: {
    issueId: string;
    companyId: string;
    includeSubtree?: boolean;
    billingCode?: string | null;
  }): Promise<PluginIssueOrchestrationSummary>;
}

/**
 * `ctx.issues` — read and mutate issues plus comments.
 *
 * Requires:
 * - `issues.read` for read operations
 * - `issues.create` for create
 * - `issues.update` for update
 * - `issues.checkout` for checkout ownership assertions
 * - `issues.wakeup` for assignment wakeup requests
 * - `issues.orchestration.read` for orchestration summaries
 * - `issue.comments.read` for `listComments`
 * - `issue.comments.create` for `createComment`
 * - `issue.comments.update` for `updateComment`
 * - `issue.interactions.create` for `createInteraction`, `suggestTasks`, `askUserQuestions`, `requestConfirmation`, and `requestCheckboxConfirmation`
 * - `issue.documents.read` for `documents.list` and `documents.get`
 * - `issue.documents.write` for `documents.upsert` and `documents.delete`
 */
export interface PluginIssuesClient {
  list(input: {
    companyId: string;
    projectId?: string;
    assigneeAgentId?: string;
    originKind?: PluginIssueOriginKind;
    originKindPrefix?: string;
    originId?: string;
    /** Filter by the secondary origin dedup key — see `create`'s `originFingerprint`. */
    originFingerprint?: string;
    status?: Issue["status"];
    includePluginOperations?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<Issue[]>;
  get(issueId: string, companyId: string): Promise<Issue | null>;
  /**
   * Look up a paperclip issue by its Linear-side issue id (UUID), via
   * the host's `linear_issue_links` table. Returns null when no link
   * row exists for (companyId, linearIssueId). Required for the Linear
   * plugin's pre-create dedup so it can detect mirrors written by the
   * host's allocator path that the plugin's existing originKind+originId
   * lookup misses (those mirrors carry a different originKind on the
   * paperclip row but appear in linear_issue_links). Requires `issues.read`.
   */
  getByLinearIssueId(input: { linearIssueId: string; companyId: string }): Promise<Issue | null>;
  /**
   * Bind an existing Paperclip issue to an existing Linear issue in the
   * host's `linear_issue_links` table. Requires `issues.update`.
   */
  linkLinearIssue(input: {
    issueId: string;
    companyId: string;
    linearIssueId: string;
    linearIdentifier: string;
    replaceExisting?: boolean;
  }): Promise<void>;
  create(input: {
    companyId: string;
    projectId?: string;
    goalId?: string;
    parentId?: string;
    inheritExecutionWorkspaceFromIssueId?: string;
    title: string;
    description?: string;
    status?: Issue["status"];
    priority?: Issue["priority"];
    assigneeAgentId?: string;
    assigneeUserId?: string | null;
    requestDepth?: number;
    billingCode?: string | null;
    assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null;
    surfaceVisibility?: IssueSurfaceVisibility;
    originKind?: PluginIssueOriginKind;
    originId?: string | null;
    originRunId?: string | null;
    /**
     * Secondary dedup key, orthogonal to `originId`. Some origin kinds carry
     * a partial unique DB index on `(companyId, originKind,
     * originFingerprint)`; a `create()` call that collides with an existing
     * open row for that slot rejects with a 409 conflict (message includes
     * "conflict") instead of silently racing a duplicate into existence.
     * Omit to use the `'default'` column value, which every such index
     * excludes.
     */
    originFingerprint?: string | null;
    blockedByIssueIds?: string[];
    labelIds?: string[];
    executionWorkspaceId?: string | null;
    executionWorkspacePreference?: string | null;
    executionWorkspaceSettings?: Record<string, unknown> | null;
    actor?: PluginIssueMutationActor;
    /**
     * Mirror an existing Linear issue. When set, the host skips Linear's
     * IssueCreate API call (for linear-provider companies) and writes a
     * linear_issue_links row binding this paperclip issue to the supplied
     * Linear issue. Use from Linear-side webhooks/sync that import an
     * existing Linear issue rather than create one — without this, post-
     * cutover imports duplicate Linear issues and the resulting host link
     * row points at the duplicate, not the original.
     */
    linkedLinearIssue?: { id: string; identifier: string };
    /**
     * Only create the issue while this fencing generation is still held. The
     * host checks it under a share lock inside the create transaction, so a
     * displaced caller cannot file an issue behind the current owner's back.
     */
    fencing?: PluginFencingPrecondition;
  }): Promise<Issue>;
  /** The host refuses the whole patch if it names a field it does not allow. */
  update(
    issueId: string,
    patch: Partial<Pick<
      Issue,
      | "title"
      | "description"
      | "status"
      | "priority"
      | "assigneeAgentId"
      | "assigneeUserId"
      | "billingCode"
      | "originKind"
      | "originId"
      | "originRunId"
      | "requestDepth"
      | "executionWorkspaceId"
      | "executionWorkspacePreference"
      | "projectId"
      | "projectWorkspaceId"
      | "milestoneId"
    >> & {
      estimate?: number | null;
      blockedByIssueIds?: string[];
      labelIds?: string[];
      executionWorkspaceSettings?: Record<string, unknown> | null;
      /**
       * Compare-and-set on the issue's execution-lock columns, evaluated as a
       * write precondition inside `updateIssue`'s transaction. When the pinned
       * value does not match, the update applies nothing and throws a 409
       * whose message ends in "before the update could be applied".
       *
       * Pass `null` for both to mean "only apply this if no run holds the
       * issue". Any plugin that transitions an issue it does not itself hold
       * should do so: `updateIssue` clears all four lock columns on a
       * transition out of `in_progress`, so an unguarded status write silently
       * evicts whatever run was working the row (BLO-29908).
       *
       * Pinning one column is not sufficient — an issue can be held via
       * `checkoutRunId` with `executionRunId` still null (BLO-19749).
       */
      expectedCurrentCheckoutRunId?: string | null;
      expectedCurrentExecutionRunId?: string | null;
    },
    companyId: string,
    actor?: PluginIssueMutationActor,
    options?: {
      /**
       * Only apply the patch while this fencing generation is still held.
       *
       * Distinct from the `expectedCurrent*` preconditions above: those compare
       * columns of *this* issue against a snapshot, while this locks a row in
       * the calling plugin's own schema for the life of the update transaction.
       * That is what makes it a fence rather than a barrier — a steal cannot
       * commit between the check and the write.
       */
      fencing?: PluginFencingPrecondition;
    },
  ): Promise<Issue>;
  assertCheckoutOwner(input: {
    issueId: string;
    companyId: string;
    actorAgentId: string;
    actorRunId: string;
  }): Promise<PluginIssueCheckoutOwnership>;
  /**
   * Read a root issue's descendants with optional relation/document/run/assignee
   * summaries. Requires `issue.subtree.read`.
   */
  getSubtree(
    issueId: string,
    companyId: string,
    options?: PluginIssueSubtreeOptions,
  ): Promise<PluginIssueSubtree>;
  requestWakeup(
    issueId: string,
    companyId: string,
    options?: {
      reason?: string;
      contextSource?: string;
      idempotencyKey?: string | null;
      /** Comment on this issue that the woken run should treat as its wake comment. */
      commentId?: string;
    } & PluginIssueMutationActor,
  ): Promise<PluginIssueWakeupResult>;
  requestWakeups(
    issueIds: string[],
    companyId: string,
    options?: {
      reason?: string;
      contextSource?: string;
      idempotencyKeyPrefix?: string | null;
    } & PluginIssueMutationActor,
  ): Promise<PluginIssueWakeupBatchResult[]>;
  listComments(issueId: string, companyId: string): Promise<IssueComment[]>;
  createComment(
    issueId: string,
    body: string,
    companyId: string,
    options?: {
      authorAgentId?: string;
      /**
       * Only write the comment while this fencing generation is still held.
       * Checked under a share lock inside the insert's transaction.
       */
      fencing?: PluginFencingPrecondition;
      /**
       * Dedup key, scoped to this plugin *installation*: the host namespaces it
       * as `plugin:<pluginId>:<key>`, so a natural key (a delivery id,
       * `comment:<id>`) cannot collide with another plugin's or with a
       * server-internal one. `pluginId` is the install row's id, not the
       * manifest `pluginKey`, but that row and its id are retained by the
       * default (soft) uninstall and reused on reinstall, so keys keep matching
       * across an uninstall/reinstall cycle. They are orphaned only by a purge
       * (`DELETE /api/plugins/:pluginId?purge=true`) or a table reseed, and that
       * boundary fails in the safe direction (an extra comment, never a wrong
       * body handed back). A second create
       * carrying a key already written to this issue returns the existing
       * comment — `deduplicated: true` — instead
       * of inserting, atomically in the database, so it holds across replicas
       * and across concurrent deliveries. Empty and whitespace-only strings are
       * treated as omitted. Omit for today's behaviour: no key means no dedup.
       *
       * Caveat when combined with `fencing`: the generation is asserted *before*
       * the dedup lookup, so a duplicate delivery arriving after the generation
       * has advanced throws a fencing error rather than returning the existing
       * comment. Treat that error as "may already be applied", not as "not
       * written".
       */
      idempotencyKey?: string | null;
    },
  ): Promise<IssueComment & { deduplicated?: boolean }>;
  /**
   * Rewrite the body of a comment this installation created with
   * `createComment` and an `idempotencyKey`.
   *
   * Pass the same unnamespaced key; the host re-applies its
   * `plugin:<pluginId>:` prefix, which is why this can only ever reach your own
   * comments — there is no update-by-comment-id form, so a human's comment or
   * another plugin's is unreachable by construction.
   *
   * Resolves to `null` when nothing matches: the comment was created without a
   * key, was created by a different `authorAgentId` (the scope is
   * `(issue, author, key)`), or has since been deleted. Treat that as "nothing
   * of mine to edit" — the usual fallback is `createComment` with the same key.
   *
   * The body is replaced wholesale; concurrent callers writing the same edit
   * converge on it rather than inserting.
   */
  updateComment(
    issueId: string,
    idempotencyKey: string,
    body: string,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<IssueComment | null>;
  createInteraction(
    issueId: string,
    interaction: CreateIssueThreadInteraction,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<IssueThreadInteraction>;
  suggestTasks(
    issueId: string,
    interaction: Omit<Extract<CreateIssueThreadInteraction, { kind: "suggest_tasks" }>, "kind">,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<SuggestTasksInteraction>;
  askUserQuestions(
    issueId: string,
    interaction: Omit<Extract<CreateIssueThreadInteraction, { kind: "ask_user_questions" }>, "kind">,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<AskUserQuestionsInteraction>;
  requestConfirmation(
    issueId: string,
    interaction: Omit<Extract<CreateIssueThreadInteraction, { kind: "request_confirmation" }>, "kind">,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<RequestConfirmationInteraction>;
  requestCheckboxConfirmation(
    issueId: string,
    interaction: Omit<Extract<CreateIssueThreadInteraction, { kind: "request_checkbox_confirmation" }>, "kind">,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<RequestCheckboxConfirmationInteraction>;
  /** Read and write issue documents. Requires `issue.documents.read` / `issue.documents.write`. */
  documents: PluginIssueDocumentsClient;
  /** Read and write blocker relationships. */
  relations: PluginIssueRelationsClient;
  /** Read compact orchestration summaries. */
  summaries: PluginIssueSummariesClient;
}

/**
 * `ctx.agents` — read and manage agents.
 *
 * Requires `agents.read` for reads; `agents.pause` / `agents.resume` /
 * `agents.invoke` for write operations.
 */
export interface PluginAgentsClient {
  list(input: { companyId: string; status?: Agent["status"]; limit?: number; offset?: number }): Promise<Agent[]>;
  get(agentId: string, companyId: string): Promise<Agent | null>;
  /** Pause an agent. Throws if agent is terminated or not found. Requires `agents.pause`. */
  pause(agentId: string, companyId: string): Promise<Agent>;
  /** Resume a paused agent (sets status to idle). Throws if terminated, pending_approval, or not found. Requires `agents.resume`. */
  resume(agentId: string, companyId: string): Promise<Agent>;
  /**
   * Invoke (wake up) an agent with a prompt payload. Throws if paused, terminated, pending_approval, or not found. Requires `agents.invoke`.
   *
   * Pass `taskKey` whenever concurrent invokes represent *different* units of
   * work (e.g. `pr_review:<repo>:<number>`). Invokes that omit it are treated
   * as independent and are never coalesced with each other. Pass
   * `idempotencyKey` (e.g. a webhook delivery id) to make redelivery safe.
   */
  invoke(
    agentId: string,
    companyId: string,
    opts: { prompt: string; reason?: string; taskKey?: string; idempotencyKey?: string },
  ): Promise<{ runId: string; deduplicated?: boolean }>;
  /**
   * Set or clear a company agent's adapter override. The override is overlaid on
   * the agent's base adapter config (e.g. to repoint traffic at a different
   * endpoint); passing `null` clears it: the keys the override set go back to what they were, and
   * other keys are left alone. A clear does nothing if already cleared, and throws if one of those
   * keys was edited since.
   * `env` is merged by name into the stored `env`: a name you leave out stays, also one from an
   * earlier override, so clear first to drop it. A change of `env` or `headers` throws if the stored one
   * holds a plain value, because a clear could not restore it. Standard headers such as `accept` do not count.
   * Both throw, and change nothing, if that would change what runs on the Paperclip server: on an
   * adapter that can run there, only `model` can be set or cleared. A board user has to do the rest.
   * Throws if the agent is not found or not owned by the company. Requires `agents.adapter.write`.
   */
  updateAdapterOverrides(agentId: string, companyId: string, overrides: Record<string, unknown> | null): Promise<Agent>;
  /** Resolve and reconcile manifest-declared plugin-managed agents by stable key. Requires `agents.managed`. */
  managed: {
    get(agentKey: string, companyId: string): Promise<PluginManagedAgentResolution>;
    reconcile(agentKey: string, companyId: string): Promise<PluginManagedAgentResolution>;
    reset(agentKey: string, companyId: string): Promise<PluginManagedAgentResolution>;
  };
  /** Create, message, and close agent chat sessions. Requires `agent.sessions.*` capabilities. */
  sessions: PluginAgentSessionsClient;
}

// ---------------------------------------------------------------------------
// Agent Sessions — two-way chat with agents
// ---------------------------------------------------------------------------

/**
 * Represents an active conversational session with an agent.
 * Maps to an `AgentTaskSession` row on the host.
 */
export interface AgentSession {
  sessionId: string;
  agentId: string;
  companyId: string;
  status: "active" | "closed";
  createdAt: string;
}

/**
 * A streaming event received during a session's `sendMessage` call.
 * Delivered via JSON-RPC notifications from host to worker.
 */
export interface AgentSessionEvent {
  sessionId: string;
  runId: string;
  seq: number;
  /** The kind of event: "chunk" for output data, "status" for run state changes, "done" for end-of-stream, "error" for failures. */
  eventType: "chunk" | "status" | "done" | "error";
  stream: "stdout" | "stderr" | "system" | null;
  message: string | null;
  payload: Record<string, unknown> | null;
}

/**
 * Result of sending a message to a session.
 */
export interface AgentSessionSendResult {
  runId: string;
}

/**
 * `ctx.agents.sessions` — create, message, and close agent chat sessions.
 *
 * Requires `agent.sessions.create` for create, `agent.sessions.list` for list,
 * `agent.sessions.send` for sendMessage, `agent.sessions.close` for close.
 */
export interface PluginAgentSessionsClient {
  /** Create a new conversational session with an agent. Requires `agent.sessions.create`. */
  create(agentId: string, companyId: string, opts?: {
    taskKey?: string;
    reason?: string;
  }): Promise<AgentSession>;

  /** List active sessions for an agent owned by this plugin. Requires `agent.sessions.list`. */
  list(agentId: string, companyId: string): Promise<AgentSession[]>;

  /**
   * Send a message to a session and receive streaming events via the `onEvent` callback.
   * Returns immediately with `{ runId }`. Events are delivered asynchronously.
   * Requires `agent.sessions.send`.
   */
  sendMessage(sessionId: string, companyId: string, opts: {
    prompt: string;
    reason?: string;
    onEvent?: (event: AgentSessionEvent) => void;
  }): Promise<AgentSessionSendResult>;

  /** Close a session, releasing resources. Requires `agent.sessions.close`. */
  close(sessionId: string, companyId: string): Promise<void>;
}

/**
 * `ctx.goals` — read and mutate goals.
 *
 * Requires:
 * - `goals.read` for read operations
 * - `goals.create` for create
 * - `goals.update` for update
 */
export interface PluginGoalsClient {
  list(input: {
    companyId: string;
    level?: Goal["level"];
    status?: Goal["status"];
    limit?: number;
    offset?: number;
  }): Promise<Goal[]>;
  get(goalId: string, companyId: string): Promise<Goal | null>;
  create(input: {
    companyId: string;
    title: string;
    description?: string;
    level?: Goal["level"];
    status?: Goal["status"];
    parentId?: string;
    ownerAgentId?: string;
    targetDate?: string | null;
  }): Promise<Goal>;
  update(
    goalId: string,
    patch: Partial<Pick<
      Goal,
      "title" | "description" | "level" | "status" | "parentId" | "ownerAgentId" | "targetDate"
    >>,
    companyId: string,
  ): Promise<Goal>;
}

/**
 * `ctx.milestones` — read and write milestones.
 *
 * `list` requires `milestones.read`; `create` requires `milestones.write`.
 */
export interface PluginMilestonesClient {
  list(input: {
    companyId: string;
    projectId?: string;
    limit?: number;
    offset?: number;
  }): Promise<Milestone[]>;
  create(input: {
    companyId: string;
    name: string;
    projectId?: string | null;
    description?: string | null;
    targetDate?: string | null;
    sortOrder?: number;
  }): Promise<Milestone>;
}

// ---------------------------------------------------------------------------
// Plugin management client (Lucitra extension)
// ---------------------------------------------------------------------------

/**
 * Client for discovering and managing installed plugins.
 *
 * Requires `plugins.read` for list operations and `plugins.upgrade` for
 * triggering upgrades.
 *
 * @see PLUGIN_SPEC.md §15 — Capability Model (Lucitra extension)
 */
export interface PluginPluginsClient {
  /** List installed plugins, optionally filtered by status. */
  list(options?: { status?: string }): Promise<Array<{
    id: string;
    pluginKey: string;
    packageName: string;
    version: string;
    status: string;
  }>>;

  /** Trigger upgrade for a plugin. Returns old/new version and resulting status. */
  upgrade(pluginId: string, version?: string): Promise<{
    oldVersion: string;
    newVersion: string;
    status: string;
    addedCapabilities: string[];
  }>;
}

// Access and Authorization
// ---------------------------------------------------------------------------

export interface PluginAccessMember {
  id: string;
  companyId: string;
  principalType: PrincipalType;
  principalId: string;
  status: MembershipStatus;
  membershipRole: string | null;
  grants: PrincipalPermissionGrant[];
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface PluginAccessInvite {
  id: string;
  companyId: string | null;
  inviteType: string;
  allowedJoinTypes: InviteJoinType;
  defaultsPayload: Record<string, unknown> | null;
  expiresAt: Date | string;
  invitedByUserId: string | null;
  revokedAt: Date | string | null;
  acceptedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  state: "active" | "revoked" | "accepted" | "expired";
}

export interface PluginAccessMembersClient {
  list(input: { companyId: string; includeArchived?: boolean }): Promise<PluginAccessMember[]>;
  get(memberId: string, companyId: string): Promise<PluginAccessMember | null>;
  /**
   * Needs `access.members.write`. Sending `membershipRole`, or updating an archived
   * user (which restores their role's default grants), also needs
   * `authorization.grants.write`. Send only the fields you change.
   */
  update(
    memberId: string,
    patch: {
      membershipRole?: HumanCompanyMembershipRole | null;
      status?: Extract<MembershipStatus, "pending" | "active" | "suspended">;
    },
    companyId: string,
  ): Promise<PluginAccessMember>;
}

export interface PluginAccessInvitesClient {
  list(input: {
    companyId: string;
    state?: PluginAccessInvite["state"];
    limit?: number;
    offset?: number;
  }): Promise<{ invites: PluginAccessInvite[]; nextOffset: number | null }>;
  create(input: {
    companyId: string;
    allowedJoinTypes?: InviteJoinType;
    humanRole?: HumanCompanyMembershipRole | null;
    defaultsPayload?: Record<string, unknown> | null;
    agentMessage?: string | null;
  }): Promise<PluginAccessInvite & { token: string }>;
  revoke(inviteId: string, companyId: string): Promise<PluginAccessInvite>;
}

export interface PluginAccessClient {
  /** Read and update company memberships. Requires `access.members.*`. */
  members: PluginAccessMembersClient;
  /** Read, create, and revoke company invites. Requires `access.invites.*`. */
  invites: PluginAccessInvitesClient;
}

export interface PluginAuthorizationPolicySummary {
  companyId: string;
  permissionsMode: "simple";
  memberCount: number;
  activeMemberCount: number;
  grantCount: number;
  advancedPolicyAvailable: false;
}

export interface PluginAuthorizationPolicyRecord {
  resourceType: "company" | "agent" | "project" | "issue";
  resourceId: string;
  companyId: string;
  policy: Record<string, unknown> | null;
  updatedAt: Date | string | null;
}

export interface PluginAssignmentPreviewInput {
  companyId: string;
  actor:
    | { type: "board"; userId?: string | null; companyIds?: string[]; isInstanceAdmin?: boolean }
    | { type: "agent"; agentId: string; companyId: string };
  target: {
    issueId?: string | null;
    projectId?: string | null;
    parentIssueId?: string | null;
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
    status?: string | null;
  };
}

export interface PluginAuthorizationDecisionResult {
  allowed: boolean;
  action: string;
  explanation: string;
  reason: string;
  grant?: {
    principalType: PrincipalType;
    principalId: string;
    permissionKey: PermissionKey;
    scope: Record<string, unknown> | null;
  };
}

export interface PluginAuthorizationAuditEntry {
  id: string;
  companyId: string;
  actorType: string;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  details: Record<string, unknown> | null;
  createdAt: Date | string;
}

export interface PluginAuthorizationClient {
  grants: {
    list(input: { companyId: string; principalType?: PrincipalType; principalId?: string }): Promise<PrincipalPermissionGrant[]>;
    set(input: {
      companyId: string;
      principalType: PrincipalType;
      principalId: string;
      grants: Array<{ permissionKey: PermissionKey; scope?: Record<string, unknown> | null }>;
      grantedByUserId?: string | null;
    }): Promise<PrincipalPermissionGrant[]>;
  };
  policies: {
    summary(companyId: string): Promise<PluginAuthorizationPolicySummary>;
    get(input: { companyId: string; resourceType: PluginAuthorizationPolicyRecord["resourceType"]; resourceId: string }): Promise<PluginAuthorizationPolicyRecord | null>;
    update(input: {
      companyId: string;
      resourceType: PluginAuthorizationPolicyRecord["resourceType"];
      resourceId: string;
      policy: Record<string, unknown> | null;
    }): Promise<PluginAuthorizationPolicyRecord>;
    previewAssignment(input: PluginAssignmentPreviewInput): Promise<PluginAuthorizationDecisionResult>;
    explainAssignment(input: PluginAssignmentPreviewInput): Promise<PluginAuthorizationDecisionResult>;
  };
  audit: {
    search(input: {
      companyId: string;
      action?: string;
      actorType?: string;
      actorId?: string;
      entityType?: string;
      entityId?: string;
      decision?: string;
      limit?: number;
      offset?: number;
    }): Promise<PluginAuthorizationAuditEntry[]>;
  };
}

// ---------------------------------------------------------------------------
// Streaming (worker → UI push channel)
// ---------------------------------------------------------------------------

/**
 * `ctx.streams` — push real-time events from the worker to the plugin UI.
 *
 * The worker opens a named channel, emits events on it, and closes it when
 * done. On the UI side, `usePluginStream(channel)` receives these events in
 * real time via SSE.
 *
 * Streams are scoped to `(pluginId, channel, companyId)`. Multiple UI clients
 * can subscribe to the same channel concurrently.
 *
 * @example
 * ```ts
 * // Worker: stream chat tokens to the UI
 * ctx.streams.open("chat", companyId);
 * for await (const token of tokenStream) {
 *   ctx.streams.emit("chat", { type: "token", text: token });
 * }
 * ctx.streams.close("chat");
 * ```
 *
 * @see usePluginStream in `@paperclipai/plugin-sdk/ui`
 */
export interface PluginStreamsClient {
  /**
   * Open a named stream channel. Optional — `emit()` implicitly opens if needed.
   * Sends a `stream:open` event to connected UI clients.
   */
  open(channel: string, companyId: string): void;

  /**
   * Push an event to all UI clients subscribed to this channel.
   *
   * @param channel - Stream channel name (e.g. `"chat"`, `"logs"`)
   * @param event - JSON-serializable event payload
   */
  emit(channel: string, event: unknown): void;

  /**
   * Close a stream channel. Sends a `stream:close` event to connected UI
   * clients so they know no more events will arrive.
   */
  close(channel: string): void;
}

// ---------------------------------------------------------------------------
// Full plugin context
// ---------------------------------------------------------------------------

/**
 * The full plugin context object passed to the plugin worker at initialisation.
 *
 * This is the central interface plugin authors use to interact with the host.
 * Every client is capability-gated: calling a client method without the
 * required capability declared in the manifest results in a runtime error.
 *
 * @example
 * ```ts
 * import { definePlugin } from "@paperclipai/plugin-sdk";
 *
 * export default definePlugin({
 *   async setup(ctx) {
 *     ctx.events.on("issue.created", async (event) => {
 *       ctx.logger.info("Issue created", { issueId: event.entityId });
 *     });
 *
 *     ctx.data.register("sync-health", async ({ companyId }) => {
 *       const state = await ctx.state.get({ scopeKind: "company", scopeId: String(companyId), stateKey: "last-sync" });
 *       return { lastSync: state };
 *     });
 *   },
 * });
 * ```
 *
 * @see PLUGIN_SPEC.md §14 — SDK Surface
 */
export interface PluginContext {
  /** The plugin's manifest as validated at install time. */
  manifest: PaperclipPluginManifestV1;

  /** Read resolved operator configuration. */
  config: PluginConfigClient;

  /** Configure and safely access trusted company-scoped local folders. */
  localFolders: PluginLocalFoldersClient;

  /** Subscribe to and emit domain events. Requires `events.subscribe` / `events.emit`. */
  events: PluginEventsClient;

  /** Register handlers for scheduled jobs. Requires `jobs.schedule`. */
  jobs: PluginJobsClient;

  /** Register launcher metadata that the host can surface in plugin UI entry points. */
  launchers: PluginLaunchersClient;

  /** Restricted plugin-owned database namespace. Requires database namespace capabilities. */
  db: PluginDatabaseClient;

  /** Make outbound HTTP requests. Requires `http.outbound`. */
  http: PluginHttpClient;

  /** Resolve or verify secret references. Requires the corresponding secrets capability. */
  secrets: PluginSecretsClient;

  /** Write activity log entries. Requires `activity.log.write`. */
  activity: PluginActivityClient;

  /** Read and write scoped plugin state. Requires `plugin.state.read` / `plugin.state.write`. */
  state: PluginStateClient;

  /** Create and query plugin-owned entity records. */
  entities: PluginEntitiesClient;

  /** Read project and workspace metadata. Requires `projects.read` / `project.workspaces.read`. */
  projects: PluginProjectsClient;

  /** Read execution workspace metadata. Requires `execution.workspaces.read`. */
  executionWorkspaces: PluginExecutionWorkspacesClient;

  /** Resolve and reconcile plugin-managed routines. Requires `routines.managed`. */
  routines: PluginRoutinesClient;

  /** Resolve and reconcile plugin-managed company skills. Requires `skills.managed`. */
  skills: PluginSkillsClient;

  /** Read company metadata. Requires `companies.read`. */
  companies: PluginCompaniesClient;

  /** Read instance user identity. Requires `users.read`. */
  users: PluginUsersClient;

  /** Read and write issues, comments, and documents. Requires issue capabilities. */
  issues: PluginIssuesClient;

  /** Read and create labels. Requires `labels.read` / `labels.create`. Lucitra extension. */
  labels: {
    list(companyId: string): Promise<Array<{ id: string; name: string; color: string; companyId: string }>>;
    create(companyId: string, name: string, color: string): Promise<{ id: string; name: string; color: string; companyId: string } | null>;
  };

  /** Discover and manage installed plugins. Requires `plugins.read` / `plugins.upgrade`. Lucitra extension. */
  plugins: PluginPluginsClient;

  /** Read and manage agents. Requires `agents.read` for reads; `agents.pause` / `agents.resume` / `agents.invoke` for write ops. */
  agents: PluginAgentsClient;

  /** Read and mutate goals. Requires `goals.read` for reads; `goals.create` / `goals.update` for write ops. */
  goals: PluginGoalsClient;

  /** Read milestones. Requires `milestones.read`. */
  milestones: PluginMilestonesClient;

  /** Read and manage access memberships and invites. Requires `access.*` capabilities. */
  access: PluginAccessClient;

  /** Read and manage authorization grants, policy summaries, previews, and audit entries. Requires `authorization.*` capabilities. */
  authorization: PluginAuthorizationClient;

  /** Register getData handlers for the plugin's UI components. */
  data: PluginDataClient;

  /** Register performAction handlers for the plugin's UI components. */
  actions: PluginActionsClient;

  /** Push real-time events from the worker to the plugin UI via SSE. */
  streams: PluginStreamsClient;

  /** Register agent tool handlers. Requires `agent.tools.register`. */
  tools: PluginToolsClient;

  /** Record settlement-side finance events. Requires `costs.write`. */
  costs: PluginCostsClient;

  /** Write plugin metrics. Requires `metrics.write`. */
  metrics: PluginMetricsClient;

  /** Emit plugin-scoped external telemetry. Requires `telemetry.track`. */
  telemetry: PluginTelemetryClient;

  /** Structured logger. Output is captured and surfaced in the plugin health dashboard. */
  logger: PluginLogger;

  /**
   * Generic JSON-RPC escape hatch. Lets plugins invoke any host method
   * by name, including methods added to the wire protocol after the
   * SDK's typed clients were published. Capability checks still apply
   * — the host rejects calls the plugin's manifest doesn't authorize.
   *
   * Prefer the typed clients (`ctx.projects.update`, etc.) when they
   * exist. This is the unsafe-but-flexible fallback for forward
   * compatibility. The caller is responsible for shape validation on
   * params and the return value.
   *
   * @example
   *   const updated = await ctx.rpc.call("projects.update", {
   *     projectId: "abc",
   *     patch: { name: "New name" },
   *     companyId: "xyz",
   *   });
   */
  rpc: PluginRpcClient;
}

/**
 * Generic RPC client — for forward-compat access to host methods that
 * predate the typed SDK clients on the operator's installed version.
 */
export interface PluginRpcClient {
  call<TResult = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<TResult>;
}
