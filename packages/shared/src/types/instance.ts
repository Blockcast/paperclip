import type { FeedbackDataSharingPreference } from "./feedback.js";

export const DAILY_RETENTION_PRESETS = [3, 7, 14] as const;
export const WEEKLY_RETENTION_PRESETS = [1, 2, 4] as const;
export const MONTHLY_RETENTION_PRESETS = [1, 3, 6] as const;
// Min-staleness threshold (post-2026-05-06 RCA gate inversion). The
// constant name preserves on-disk compatibility with the
// `issueGraphLivenessAutoRecoveryLookbackHours` instance setting key, but
// the semantic is now: an issue must have been silently quiet for at
// least this many hours to be eligible for auto-recovery escalation.
// Default lowered from 24h to 6h after operator feedback that 24h is too
// long to wait when an issue is genuinely stuck with no active execution
// path and no human review in flight.
export const DEFAULT_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS = 6;
export const MIN_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS = 1;
export const MAX_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS = 24 * 30;

export interface BackupRetentionPolicy {
  dailyDays: (typeof DAILY_RETENTION_PRESETS)[number];
  weeklyWeeks: (typeof WEEKLY_RETENTION_PRESETS)[number];
  monthlyMonths: (typeof MONTHLY_RETENTION_PRESETS)[number];
}

export const DEFAULT_BACKUP_RETENTION: BackupRetentionPolicy = {
  dailyDays: 7,
  weeklyWeeks: 4,
  monthlyMonths: 1,
};

/**
 * Instance-wide execution policy.
 *
 * - `"any"` (default / absent): unrestricted — any environment driver (local,
 *   ssh, sandbox) may run agents. Preserves single-tenant / local-trusted
 *   behavior.
 * - `"kubernetes"`: force ALL agent execution onto the Kubernetes
 *   sandbox-provider environment and REFUSE local/in-process execution. Used by
 *   shared cloud (cloud_tenant) instances so untrusted tenant agents can never
 *   run in the server process or on an unsandboxed local/ssh adapter.
 */
export type InstanceExecutionMode = "kubernetes" | "any";

export interface InstanceGeneralSettings {
  censorUsernameInLogs: boolean;
  keyboardShortcuts: boolean;
  feedbackDataSharingPreference: FeedbackDataSharingPreference;
  backupRetention: BackupRetentionPolicy;
  /**
   * Shell command fired when an adapter run reports `provider_quota_exhausted`.
   * Typical use: `ccrotate next --yes` to rotate to a non-rate-limited account.
   * Reactive — runs after the failure surfaces. Debounced to once per 60s,
   * killed after 60s. If the server exits first, the command gets SIGTERM and no
   * further timeout, and writing to stdout/stderr can then kill it. If it must clean
   * up, it needs its own SIGTERM handler (such as a shell `trap ... TERM`); also start
   * it with `exec >>/path/to/hook.log 2>&1;` (the activity record then shows no
   * output), and limit its own runtime. Where the server is the container's main
   * process, it ends with the container. The result is taken when the shell exits:
   * run what recovery depends on in the foreground, or end the command with `wait`.
   */
  quotaExhaustedCmd: string | null;
  /**
   * Shell command fired before every agent run, after the run has been queued
   * but before the adapter spawns the agent process. Typical use:
   * `ccrotate snap --force; ccrotate next --yes` to refresh and rotate creds.
   * Synchronous — the run waits for the shell to exit (timeout 30s) before
   * proceeding, not for work it leaves in the background: run what the run
   * depends on in the foreground, or end the command with `wait`. Background
   * work still holding stdout/stderr at the timeout is killed. Set to null to disable.
   */
  preRunCmd: string | null;
  /**
   * Shell command fired after every agent run finishes (regardless of exit
   * status). Typical use: `ccrotate refresh-one` to keep the tier-cache warm
   * for the next run. Asynchronous — does not block run finalization.
   */
  postRunCmd: string | null;
  /**
   * Execution policy. Absent/`"any"` = unrestricted; `"kubernetes"` forces the
   * Kubernetes sandbox provider and denies local/ssh execution.
   */
  executionMode?: InstanceExecutionMode;
}

export interface InstanceExperimentalSettings {
  enableEnvironments: boolean;
  enableIsolatedWorkspaces: boolean;
  enableStreamlinedLeftNavigation: boolean;
  enableApps: boolean;
  enablePipelines: boolean;
  enableCases: boolean;
  enableConferenceRoomChat: boolean;
  enableTaskWatchdogs: boolean;
  enableIssuePlanDecompositions: boolean;
  enableExperimentalFileViewer: boolean;
  enableCloudSync: boolean;
  enableDoneExecutionGate: boolean;
  enableExternalObjects: boolean;
  enableSmokeLab: boolean;
  enableBuiltInAgents: boolean;
  enableSummaries: boolean;
  enableDecisions: boolean;
  enableGoalsSidebarLink: boolean;
  enableServerInfoDebugView: boolean;
  autoRestartDevServerWhenIdle: boolean;
  enableIssueGraphLivenessAutoRecovery: boolean;
  enableWorkspaceBranchReconcileForward: boolean;
  enableWorkspaceDirtyQuarantineRepair: boolean;
  /**
   * Worktree preview instances (`PAPERCLIP_IN_WORKTREE=true`) suppress the
   * heartbeat run engine by default so previews never self-execute tasks. When
   * this is enabled the worktree-instance scheduling suppression is lifted so
   * runs actually execute inside the preview. Ignored outside a worktree.
   */
  enableWorktreeRunExecution: boolean;
  /**
   * Server-managed cutoff recorded when worktree run execution is enabled in
   * this instance. Client PATCH payloads must not control this value.
   */
  worktreeRunExecutionActivatedAt: string | null;
  /**
   * Server-managed instance id captured with the cutoff so copied settings rows
   * from another instance fail closed.
   */
  worktreeRunExecutionActivationInstanceId: string | null;
  issueGraphLivenessAutoRecoveryLookbackHours: number;
}

export interface InstanceSettings {
  id: string;
  defaultEnvironmentId: string | null;
  general: InstanceGeneralSettings;
  experimental: InstanceExperimentalSettings;
  createdAt: Date;
  updatedAt: Date;
}

export interface IssueGraphLivenessAutoRecoveryPreviewItem {
  issueId: string;
  identifier: string | null;
  title: string;
  state: string;
  severity: string;
  reason: string;
  recoveryIssueId: string;
  recoveryIdentifier: string | null;
  recoveryTitle: string | null;
  recommendedOwnerAgentId: string | null;
  incidentKey: string;
  // Latest meaningful activity timestamp on the recovery issue (or oldest
  // activity in the dependency chain when the recovery issue is a self-leaf).
  // Null when no activity record is available (newly inserted issues
  // pre-`lastActivityAt` backfill, or rows not loaded from the activity map).
  latestDependencyUpdatedAt: string | null;
  dependencyPath: Array<{
    issueId: string;
    identifier: string | null;
    title: string;
    status: string;
  }>;
}

export interface IssueGraphLivenessAutoRecoveryPreview {
  lookbackHours: number;
  cutoff: string;
  generatedAt: string;
  findings: number;
  recoverableFindings: number;
  skippedOutsideLookback: number;
  // Re-escalation suppression, reported with the same field names the run
  // returns so preview and run compare directly (BLO-27676 review). Without
  // these the preview counted stale findings while the run created only the
  // unsuppressed ones, and `recoverableFindings` -- which the confirm dialog
  // renders as "Enable and create N" -- overstated the run by up to the 7d
  // target-state window per leaf.
  //
  // Aggregate across BOTH suppressors; the cooldown-only count is the
  // difference between the two.
  skippedReescalationCooldown: number;
  // Subset of the above attributable to the target-state gate.
  skippedUnchangedTarget: number;
  // The suppression windows this preview actually resolved. Reported so the
  // operator surface can state the bounds instead of restating them as
  // constants: both suppressors are time-bounded, and a UI string that says
  // "will not be re-raised" unqualified describes the unbounded behaviour the
  // 7d ceiling exists to prevent (BLO-27676 review). Deriving the numbers from
  // the response keeps the sentence true if either constant is ever tuned, or
  // if a caller overrides the windows via the documented rollback lever.
  reescalationCooldownMs: number;
  unchangedTargetSuppressionMs: number;
  items: IssueGraphLivenessAutoRecoveryPreviewItem[];
}
