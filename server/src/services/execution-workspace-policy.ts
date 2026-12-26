import type {
  ExecutionWorkspaceMode,
  ExecutionWorkspaceStrategy,
  IssueExecutionWorkspaceSettings,
  ProjectExecutionWorkspaceDefaultMode,
  ProjectExecutionWorkspacePolicy,
} from "@paperclipai/shared";
import { asString, parseObject } from "../adapters/utils.js";

export type ParsedExecutionWorkspaceMode = Exclude<ExecutionWorkspaceMode, "inherit" | "reuse_existing">;

export const WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE = "workspace_worktree_requires_project";
export const WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION =
  "Attach a project to the task, or bind a reusable execution workspace, then retry.";
export const WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE =
  `This task is set to run in an isolated git worktree, but it has no project and no reusable execution workspace to create the worktree from. ${WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION}`;
export const WORKSPACE_PREFLIGHT_BLOCKED_ACTIVITY_ACTION = "issue.workspace_preflight_blocked";
export const WORKSPACE_PREFLIGHT_CLEARED_ACTIVITY_ACTION = "issue.workspace_preflight_cleared";
export const WORKSPACE_PREFLIGHT_STATE_ACTIVITY_ACTIONS = [
  WORKSPACE_PREFLIGHT_BLOCKED_ACTIVITY_ACTION,
  WORKSPACE_PREFLIGHT_CLEARED_ACTIVITY_ACTION,
] as const;

type WorkspaceStrategyType = ExecutionWorkspaceStrategy["type"];

export type UnrunnableWorktreeIssueRef = {
  projectId?: string | null;
  projectWorkspaceId?: string | null;
  executionWorkspaceId?: string | null;
  executionWorkspacePreference?: string | null;
};

function cloneRecord(value: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!value) return null;
  return { ...value };
}

// Distinguishes "an object whose fields can be overlaid one by one" from a
// scalar/array/null, which can only replace wholesale. parseObject is not usable
// here: it maps every non-object to `{}`, which would make a `null` overlay
// indistinguishable from an empty one and silently turn an explicit clear into
// an inherit.
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseExecutionWorkspaceStrategy(raw: unknown): ExecutionWorkspaceStrategy | null {
  const parsed = parseObject(raw);
  const type = asString(parsed.type, "");
  if (type !== "project_primary" && type !== "git_worktree" && type !== "adapter_managed" && type !== "cloud_sandbox") {
    return null;
  }
  return {
    type,
    ...(typeof parsed.baseRef === "string" ? { baseRef: parsed.baseRef } : {}),
    ...(typeof parsed.branchTemplate === "string" ? { branchTemplate: parsed.branchTemplate } : {}),
    ...(typeof parsed.worktreeParentDir === "string" ? { worktreeParentDir: parsed.worktreeParentDir } : {}),
    ...(typeof parsed.provisionCommand === "string" ? { provisionCommand: parsed.provisionCommand } : {}),
    ...(typeof parsed.teardownCommand === "string" ? { teardownCommand: parsed.teardownCommand } : {}),
    // BLO-19063: per-run worktree isolation. Only the explicit opt-in survives
    // the round trip; anything else falls back to the per_issue default rather
    // than persisting an unrecognized scope.
    ...(parsed.runScope === "per_run" || parsed.runScope === "per_issue"
      ? { runScope: parsed.runScope }
      : {}),
  };
}

export function resolveEffectiveWorkspaceStrategyType(
  mode: ParsedExecutionWorkspaceMode,
  config: Record<string, unknown> | null | undefined,
): WorkspaceStrategyType {
  const workspaceStrategy = parseObject(config?.workspaceStrategy);
  const type = asString(workspaceStrategy.type, "");
  if (type === "project_primary" || type === "git_worktree" || type === "adapter_managed" || type === "cloud_sandbox") {
    return type;
  }
  // Default mirrors workspace-runtime.ts realizeExecutionWorkspace: missing type -> "project_primary".
  // agent_default is a metadata-only mode that never creates a worktree, so it keeps "adapter_managed".
  return mode === "agent_default" ? "adapter_managed" : "project_primary";
}

export function resolvePinnedIssueWorkspaceStrategyType(input: {
  mode: ParsedExecutionWorkspaceMode;
  issueSettings: IssueExecutionWorkspaceSettings | null;
}): WorkspaceStrategyType {
  const strategyType = input.issueSettings?.workspaceStrategy?.type;
  if (
    strategyType === "project_primary" ||
    strategyType === "git_worktree" ||
    strategyType === "adapter_managed" ||
    strategyType === "cloud_sandbox"
  ) {
    return strategyType;
  }
  // When no explicit strategy type is set, mirror the runtime default (project_primary for most
  // modes; adapter_managed for agent_default). Mode alone never implies git_worktree.
  return input.mode === "agent_default" ? "adapter_managed" : "project_primary";
}

export function hasReusableExecutionWorkspaceBinding(issue: UnrunnableWorktreeIssueRef): boolean {
  return Boolean(
    issue.executionWorkspaceId &&
    (issue.executionWorkspacePreference === "reuse_existing" || issue.executionWorkspacePreference === "inherit"),
  );
}

export function isUnrunnableWorktreeCombo(input: {
  issue: UnrunnableWorktreeIssueRef;
  resolvedMode: ParsedExecutionWorkspaceMode;
  resolvedStrategy: string | null | undefined;
  reusableExecutionWorkspaceAvailable?: boolean | null;
  hasResolvablePriorSessionWorkspace?: boolean | null;
}): boolean {
  if (input.resolvedMode !== "isolated_workspace" && input.resolvedMode !== "operator_branch") return false;
  if (input.resolvedStrategy !== "git_worktree") return false;
  if (input.issue.projectId || input.issue.projectWorkspaceId) return false;
  const hasReusableWorkspace =
    input.reusableExecutionWorkspaceAvailable ?? hasReusableExecutionWorkspaceBinding(input.issue);
  if (hasReusableWorkspace) return false;
  return input.hasResolvablePriorSessionWorkspace !== true;
}

export function parseProjectExecutionWorkspacePolicy(raw: unknown): ProjectExecutionWorkspacePolicy | null {
  const parsed = parseObject(raw);
  if (Object.keys(parsed).length === 0) return null;
  const enabled = typeof parsed.enabled === "boolean" ? parsed.enabled : false;
  const workspaceStrategy = parseExecutionWorkspaceStrategy(parsed.workspaceStrategy);
  const defaultMode = asString(parsed.defaultMode, "");
  const defaultProjectWorkspaceId =
    typeof parsed.defaultProjectWorkspaceId === "string" ? parsed.defaultProjectWorkspaceId : undefined;
  const allowIssueOverride =
    typeof parsed.allowIssueOverride === "boolean" ? parsed.allowIssueOverride : undefined;
  const normalizedDefaultMode = (() => {
    if (
      defaultMode === "shared_workspace" ||
      defaultMode === "isolated_workspace" ||
      defaultMode === "operator_branch" ||
      defaultMode === "adapter_default"
    ) {
      return defaultMode as ProjectExecutionWorkspaceDefaultMode;
    }
    if (defaultMode === "project_primary") return "shared_workspace";
    if (defaultMode === "isolated") return "isolated_workspace";
    return undefined;
  })();
  return {
    enabled,
    ...(normalizedDefaultMode ? { defaultMode: normalizedDefaultMode } : {}),
    ...(allowIssueOverride !== undefined ? { allowIssueOverride } : {}),
    ...(defaultProjectWorkspaceId ? { defaultProjectWorkspaceId } : {}),
    ...(workspaceStrategy ? { workspaceStrategy } : {}),
    ...(parsed.workspaceRuntime && typeof parsed.workspaceRuntime === "object" && !Array.isArray(parsed.workspaceRuntime)
      ? { workspaceRuntime: { ...(parsed.workspaceRuntime as Record<string, unknown>) } }
      : {}),
    ...(parsed.branchPolicy && typeof parsed.branchPolicy === "object" && !Array.isArray(parsed.branchPolicy)
      ? { branchPolicy: { ...(parsed.branchPolicy as Record<string, unknown>) } }
      : {}),
    ...(parsed.pullRequestPolicy && typeof parsed.pullRequestPolicy === "object" && !Array.isArray(parsed.pullRequestPolicy)
      ? { pullRequestPolicy: { ...(parsed.pullRequestPolicy as Record<string, unknown>) } }
      : {}),
    ...(parsed.runtimePolicy && typeof parsed.runtimePolicy === "object" && !Array.isArray(parsed.runtimePolicy)
      ? { runtimePolicy: { ...(parsed.runtimePolicy as Record<string, unknown>) } }
      : {}),
    ...(parsed.cleanupPolicy && typeof parsed.cleanupPolicy === "object" && !Array.isArray(parsed.cleanupPolicy)
      ? { cleanupPolicy: { ...(parsed.cleanupPolicy as Record<string, unknown>) } }
      : {}),
    ...(parsed.authorizationPolicy && typeof parsed.authorizationPolicy === "object" && !Array.isArray(parsed.authorizationPolicy)
      ? { authorizationPolicy: { ...(parsed.authorizationPolicy as Record<string, unknown>) } }
      : {}),
  };
}

export function gateProjectExecutionWorkspacePolicy(
  projectPolicy: ProjectExecutionWorkspacePolicy | null,
  isolatedWorkspacesEnabled: boolean,
): ProjectExecutionWorkspacePolicy | null {
  if (!isolatedWorkspacesEnabled) return null;
  return projectPolicy;
}

type ParseIssueExecutionWorkspaceSettingsOptions = {
  includeEnvironmentId?: boolean;
};

export function parseIssueExecutionWorkspaceSettings(
  raw: unknown,
  options: ParseIssueExecutionWorkspaceSettingsOptions = {},
): IssueExecutionWorkspaceSettings | null {
  const parsed = parseObject(raw);
  if (Object.keys(parsed).length === 0) return null;
  const workspaceStrategy = parseExecutionWorkspaceStrategy(parsed.workspaceStrategy);
  const mode = asString(parsed.mode, "");
  const normalizedMode = (() => {
    if (
      mode === "inherit" ||
      mode === "shared_workspace" ||
      mode === "isolated_workspace" ||
      mode === "operator_branch" ||
      mode === "reuse_existing" ||
      mode === "agent_default"
    ) {
      return mode;
    }
    if (mode === "project_primary") return "shared_workspace";
    if (mode === "isolated") return "isolated_workspace";
    return "";
  })();
  return {
    ...(normalizedMode
      ? { mode: normalizedMode as IssueExecutionWorkspaceSettings["mode"] }
      : {}),
    ...(options.includeEnvironmentId && (typeof parsed.environmentId === "string" || parsed.environmentId === null)
      ? { environmentId: parsed.environmentId }
      : {}),
    ...(workspaceStrategy ? { workspaceStrategy } : {}),
    ...(parsed.workspaceRuntime && typeof parsed.workspaceRuntime === "object" && !Array.isArray(parsed.workspaceRuntime)
      ? { workspaceRuntime: { ...(parsed.workspaceRuntime as Record<string, unknown>) } }
      : {}),
  };
}

export type ExecutionWorkspaceEnvironmentSource =
  | "agent"
  | "instance"
  | "default";

export type ExecutionWorkspaceEnvironmentResolution = {
  environmentId: string;
  source: ExecutionWorkspaceEnvironmentSource;
};

export function resolveExecutionWorkspaceEnvironmentId(input: {
  agentDefaultEnvironmentId: string | null;
  instanceDefaultEnvironmentId: string | null;
  localDefaultEnvironmentId: string;
}): ExecutionWorkspaceEnvironmentResolution {
  if (input.agentDefaultEnvironmentId) {
    return {
      environmentId: input.agentDefaultEnvironmentId,
      source: "agent",
    };
  }
  if (input.instanceDefaultEnvironmentId) {
    return {
      environmentId: input.instanceDefaultEnvironmentId,
      source: "instance",
    };
  }
  return {
    environmentId: input.localDefaultEnvironmentId,
    source: "default",
  };
}

export function defaultIssueExecutionWorkspaceSettingsForProject(
  projectPolicy: ProjectExecutionWorkspacePolicy | null,
): IssueExecutionWorkspaceSettings | null {
  if (!projectPolicy?.enabled) return null;
  return {
    mode:
      projectPolicy.defaultMode === "isolated_workspace"
        ? "isolated_workspace"
        : projectPolicy.defaultMode === "operator_branch"
          ? "operator_branch"
          : projectPolicy.defaultMode === "adapter_default"
            ? "agent_default"
            : "shared_workspace",
  };
}

export function issueExecutionWorkspaceModeForPersistedWorkspace(
  mode: string | null | undefined,
): IssueExecutionWorkspaceSettings["mode"] {
  if (mode === null || mode === undefined) {
    return "agent_default";
  }
  if (mode === "isolated_workspace" || mode === "operator_branch" || mode === "shared_workspace") {
    return mode;
  }
  if (mode === "adapter_managed" || mode === "cloud_sandbox") {
    return "agent_default";
  }
  return "shared_workspace";
}

export function resolveExecutionWorkspaceMode(input: {
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  issueSettings: IssueExecutionWorkspaceSettings | null;
  legacyUseProjectWorkspace: boolean | null;
}): ParsedExecutionWorkspaceMode {
  const issueMode = input.issueSettings?.mode;
  if (issueMode && issueMode !== "inherit" && issueMode !== "reuse_existing") {
    return issueMode;
  }
  if (input.projectPolicy?.enabled) {
    if (input.projectPolicy.defaultMode === "isolated_workspace") return "isolated_workspace";
    if (input.projectPolicy.defaultMode === "operator_branch") return "operator_branch";
    if (input.projectPolicy.defaultMode === "adapter_default") return "agent_default";
    return "shared_workspace";
  }
  if (input.legacyUseProjectWorkspace === false) {
    return "agent_default";
  }
  return "shared_workspace";
}

export function buildExecutionWorkspaceAdapterConfig(input: {
  agentConfig: Record<string, unknown>;
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  issueSettings: IssueExecutionWorkspaceSettings | null;
  mode: ParsedExecutionWorkspaceMode;
  legacyUseProjectWorkspace: boolean | null;
}): Record<string, unknown> {
  const nextConfig = { ...input.agentConfig };
  const projectHasPolicy = Boolean(input.projectPolicy?.enabled);
  const issueHasWorkspaceOverrides = Boolean(
    input.issueSettings?.mode ||
    input.issueSettings?.workspaceStrategy ||
    input.issueSettings?.workspaceRuntime,
  );
  const hasWorkspaceControl = projectHasPolicy || issueHasWorkspaceOverrides || input.legacyUseProjectWorkspace === false;

  if (hasWorkspaceControl) {
    if (input.mode === "isolated_workspace") {
      const strategy =
        input.issueSettings?.workspaceStrategy ??
        input.projectPolicy?.workspaceStrategy ??
        parseExecutionWorkspaceStrategy(nextConfig.workspaceStrategy) ??
        ({ type: "git_worktree" } satisfies ExecutionWorkspaceStrategy);
      nextConfig.workspaceStrategy = strategy as unknown as Record<string, unknown>;
    } else {
      delete nextConfig.workspaceStrategy;
    }

    if (input.mode === "agent_default") {
      delete nextConfig.workspaceRuntime;
    } else if (input.issueSettings?.workspaceRuntime) {
      nextConfig.workspaceRuntime = cloneRecord(input.issueSettings.workspaceRuntime) ?? undefined;
    } else if (input.projectPolicy?.workspaceRuntime) {
      nextConfig.workspaceRuntime = cloneRecord(input.projectPolicy.workspaceRuntime) ?? undefined;
    }
  }

  return nextConfig;
}

/**
 * BLO-19063: the `workspaceStrategy` that workspace realization will actually
 * see, i.e. after the issue-level adapterConfig overlay.
 *
 * `buildExecutionWorkspaceAdapterConfig` resolves the strategy across the three
 * *policy* layers, but it is not the last word: `mergeModelProfileAdapterConfig`
 * shallow-spreads `issue.assigneeAdapterOverrides.adapterConfig` over its
 * result, and that object is free-form (`z.record(z.string(), z.unknown())`,
 * `validators/issue.ts`) and overlaid last. So an issue override carrying
 * `workspaceStrategy` silently replaces the policy-resolved one — including
 * re-introducing it after the mode gate above deleted it.
 *
 * That is the merged value `realizeExecutionWorkspace` reads `runScope` from, so
 * anything predicting realization has to read it from here too. Both callers
 * share this one function precisely so the prediction cannot drift from the
 * merge: `mergeModelProfileAdapterConfig` uses it to *produce* the merged
 * strategy, and `executionWorkspaceUsesPerRunScope` uses it to *predict* the
 * same value before the merge exists.
 *
 * Returns `{ present: false }` when no layer supplies a strategy, which is
 * distinct from supplying an empty one: the caller must delete the key rather
 * than write `undefined`.
 *
 * BLO-23144 (1): the overlay is applied FIELD BY FIELD, not wholesale. This
 * function used to mirror the outer shallow spread exactly — an overlay
 * `workspaceStrategy` replaced the policy-resolved one entirely. But
 * `workspaceStrategy` is an object, so an issue override that only meant to
 * retarget one field (`{ type: "git_worktree", baseRef: "release" }`) also
 * silently dropped every field it failed to mention — including `runScope`.
 * An agent configured fleet-wide as `per_run` therefore reverted to `per_issue`
 * for any issue carrying its own strategy, with nothing in the config or the
 * logs saying so. That is the same silent-downgrade shape as the bug PR #1154
 * fixed one level up: isolation that reads as configured and delivers none.
 *
 * Explicit still beats implicit — an overlay that names `runScope: "per_issue"`
 * genuinely downgrades, because its own key wins the field-level spread. Only
 * *omission* now inherits instead of clearing.
 *
 * A non-object overlay value (`null`, a string, an array) still replaces
 * wholesale: that is an explicit clear/reset, and merging into it is not
 * meaningful. So does an overlay that switches `type`: field-wise inheritance
 * only makes sense between two descriptions of the same strategy type.
 */
export function resolveOverlaidWorkspaceStrategy(input: {
  baseConfig: Record<string, unknown>;
  issueAdapterConfig: Record<string, unknown> | null | undefined;
}): { present: boolean; value: unknown } {
  // Presence is tracked with Object.hasOwn rather than a value check so an own
  // key set to `undefined` still counts as supplied, exactly as `{...base,
  // ...overlay}` would treat it.
  const overlaySupplies = Boolean(input.issueAdapterConfig)
    && Object.hasOwn(input.issueAdapterConfig as Record<string, unknown>, "workspaceStrategy");
  const baseSupplies = Object.hasOwn(input.baseConfig, "workspaceStrategy");
  if (!overlaySupplies && !baseSupplies) return { present: false, value: undefined };
  if (!overlaySupplies) return { present: true, value: input.baseConfig.workspaceStrategy };
  const overlayValue = (input.issueAdapterConfig as Record<string, unknown>).workspaceStrategy;
  if (!baseSupplies) return { present: true, value: overlayValue };
  const baseValue = input.baseConfig.workspaceStrategy;
  if (!isPlainRecord(baseValue) || !isPlainRecord(overlayValue)) {
    return { present: true, value: overlayValue };
  }
  // The field-wise merge is only meaningful while both layers describe the
  // *same* strategy type. Each `type` has its own field set, so an overlay that
  // switches type would otherwise inherit the previous type's leftovers — a
  // `project_primary` strategy still carrying `worktreeParentDir` and
  // `runScope`. `parseExecutionWorkspaceStrategy` whitelists fields without
  // cross-checking them against `type`, so nothing downstream would reject it.
  // A type switch is a fresh start, exactly as the pre-BLO-23144 wholesale
  // replace gave it; only same-type overlays inherit by omission. An overlay
  // that omits `type` is not a switch — it inherits the base type, which is the
  // BLO-23144 case this whole function exists for.
  const switchesType = Object.hasOwn(overlayValue, "type")
    && overlayValue.type !== baseValue.type;
  if (switchesType) return { present: true, value: overlayValue };
  return { present: true, value: { ...baseValue, ...overlayValue } };
}

/**
 * BLO-19063: will this issue's workspace be realized with a per-run scope?
 *
 * `runScope` can be set on any of three policy layers — issue settings, project
 * policy, or the agent's `adapterConfig` — and the precedence between them (plus
 * the mode gating that drops `workspaceStrategy` entirely outside
 * `isolated_workspace`) lives in `buildExecutionWorkspaceAdapterConfig`. So this
 * asks that function rather than re-deriving the chain: the reuse guard must see
 * exactly the strategy realization will see, and a second copy of the precedence
 * would be free to drift away from it.
 *
 * `issueAdapterConfig` is then layered on for the same reason — see
 * `resolveOverlaidWorkspaceStrategy`. Reading the policy layers alone left this
 * predicate disagreeing with realization whenever an issue override supplied a
 * strategy, which is both a false negative (restore a `per_run` workspace, the
 * exact isolation failure this guard exists to prevent) and a false positive
 * (provision a fresh workspace for a run that did not need one).
 *
 * The comparison is `=== "per_run"` on the raw string to match
 * `resolveExecutionWorkspaceRunScope` in workspace-runtime.ts, which normalises
 * every other value to `per_issue`.
 */
export function executionWorkspaceUsesPerRunScope(input: {
  agentConfig: Record<string, unknown>;
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  issueSettings: IssueExecutionWorkspaceSettings | null;
  mode: ParsedExecutionWorkspaceMode;
  legacyUseProjectWorkspace: boolean | null;
  issueAdapterConfig?: Record<string, unknown> | null;
}): boolean {
  const strategy = resolveOverlaidWorkspaceStrategy({
    baseConfig: buildExecutionWorkspaceAdapterConfig(input),
    issueAdapterConfig: input.issueAdapterConfig,
  });
  return asString(parseObject(strategy.value).runScope, "") === "per_run";
}

/**
 * BLO-31443: will this run work in a durable git worktree, resolved the same
 * way realization resolves it?
 *
 * Deliberately mode-INDEPENDENT, because "a worktree exists" and "workspace
 * isolation was requested" are different questions and the divergence is
 * reachable three ways: `buildExecutionWorkspaceAdapterConfig` only strips
 * `workspaceStrategy` for non-isolated modes when `hasWorkspaceControl` holds,
 * the issue `adapterConfig` overlay can re-introduce it after that strip, and
 * `realizeExecutionWorkspace` itself branches solely on
 * `workspaceStrategy.type !== "git_worktree"` and never consults the mode. So
 * an agent-level or issue-level strategy yields a real worktree while
 * `workspaceIsolationRequested` (mode-derived) reads false.
 *
 * `buildK8sRunIsolationDescriptor` already follows that same principle for
 * `workspaceRoot` — it keys `hasProvisionedWorktree` off the realized strategy
 * and warns against trusting workspace *intent*. This predicate is the
 * pre-realization half of it, needed because the writer reservation is bound
 * long before a strategy is realized.
 *
 * The `=== "git_worktree"` comparison matches `realizeExecutionWorkspace`,
 * which treats every other value as `project_primary`.
 */
export function executionWorkspaceUsesGitWorktree(input: {
  agentConfig: Record<string, unknown>;
  projectPolicy: ProjectExecutionWorkspacePolicy | null;
  issueSettings: IssueExecutionWorkspaceSettings | null;
  mode: ParsedExecutionWorkspaceMode;
  legacyUseProjectWorkspace: boolean | null;
  issueAdapterConfig?: Record<string, unknown> | null;
}): boolean {
  const strategy = resolveOverlaidWorkspaceStrategy({
    baseConfig: buildExecutionWorkspaceAdapterConfig(input),
    issueAdapterConfig: input.issueAdapterConfig,
  });
  return asString(parseObject(strategy.value).type, "") === "git_worktree";
}
