import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { agents } from "@paperclipai/db";
import { sessionCodec as codexSessionCodec } from "@paperclipai/adapter-codex-local/server";
import { logger } from "../middleware/logger.js";
import { KNOWN_ISOLATION_MODES } from "../services/metrics.js";
import { resolveAgentEmptyWorkspaceSourceDir, resolveDefaultAgentWorkspaceDir } from "../home-paths.js";
import {
  applyPersistedExecutionWorkspaceConfig,
  assertGitSensitiveAdapterWorkspaceValid,
  assertGitWorktreeBaseWorkspaceReady,
  assertPushCapabilityCheckoutValid,
  buildExplicitResumeSessionOverride,
  buildEffectiveRunSessionConfigMetadata,
  buildEffectiveRunWorkspaceConfigMetadata,
  shouldUseRepoLessFallbackWorkspaceSource,
  buildWorkspaceConfigFreshnessOperation,
  computeK8sIsolationRetryDelayMs,
  computeSessionCompactionReason,
  sessionRotationInputTokens,
  countConsecutiveFailedOrZeroTokenResumes,
  deriveTaskKeyWithHeartbeatFallback,
  evaluatePreferredProjectWorkspaceRealization,
  isNonPrimaryWorkspaceTarget,
  isWorkspaceLessFallbackCwdForOtherIsolationMode,
  isK8sIsolationRetryDeferred,
  isBranchClaimRetryDeferred,
  isQueuedRunAdmissionDeferred,
  logK8sGuardDecision,
  resolveProjectPrimaryWorkspaceId,
  extractWakeCommentIds,
  formatRuntimeWorkspaceWarningLog,
  mergeExecutionWorkspaceMetadataForPersistence,
  mergeCoalescedContextSnapshot,
  preflightLowTrustWorkspaceIsolation,
  prioritizeProjectWorkspaceCandidatesForRun,
  parseSessionCompactionPolicy,
  provisionExecutionWorkspaceForFreshnessDecision,
  resolveExecutionWorkspaceConfigFreshness,
  resolveExecutionWorkspaceReuseRequestForIssue,
  resolveExecutionWorkspaceReuseProvisioningPolicy,
  buildK8sRunIsolationDescriptor,
  resolveK8sRunIsolationIdentity,
  resolveNextSessionState,
  resolveTaskSessionConfigFreshness,
  requiresPushCapabilityPreflight,
  resolveWorkspaceAfterLowTrustPreflight,
  resolveRuntimeSessionParamsForWorkspace,
  scopeSessionParamsToIsolation,
  sessionParamsMatchIsolation,
  shouldDeferFollowupWakeForSameIssue,
  stripHostWorkspaceProvisionForLowTrustSandbox,
  stripK8sIsolationOwnedEnv,
  stripWorkspaceRuntimeFromExecutionRunConfig,
  shouldResetTaskSessionForModelChange,
  stripConfiguredModelFromSessionParams,
  stripPaperclipSessionMetadataFromSessionParams,
  normalizeSessionParams,
  shouldResetTaskSessionForWake,
  describeSessionResetReason,
  mergeModelProfileAdapterConfig,
  resolveContainedWorkspaceSubpath,
  resolveRepoRelativeWorkspaceCwd,
  type ResolvedWorkspaceForRunSuccess,
} from "../services/heartbeat.js";
import { buildK8sRunIsolationDescriptorFromWorkspace } from "./helpers/k8s-isolation-descriptor.ts";
import { applyRunScopeToBranchName } from "../services/workspace-runtime.js";
import {
  buildExecutionWorkspaceAdapterConfig,
  executionWorkspaceUsesPerRunScope,
} from "../services/execution-workspace-policy.js";
import type { TrustPresetResolution } from "../services/trust-preset-resolver.js";

const execFile = promisify(execFileCallback);

afterEach(() => {
  vi.restoreAllMocks();
});

function buildResolvedWorkspace(
  overrides: Partial<ResolvedWorkspaceForRunSuccess> = {},
): ResolvedWorkspaceForRunSuccess {
  return {
    cwd: "/tmp/project",
    source: "project_primary",
    projectId: "project-1",
    workspaceId: "workspace-1",
    repoUrl: null,
    repoRef: null,
    workspaceHints: [],
    warnings: [],
    ...overrides,
  };
}

type WorkspaceValidationInput = Parameters<typeof assertGitSensitiveAdapterWorkspaceValid>[0];

function buildWorkspaceValidationInput(
  overrides: Partial<WorkspaceValidationInput> = {},
): WorkspaceValidationInput {
  return {
    adapterType: "codex_local",
    agentId: "agent-1",
    issue: {
      id: "issue-1",
      identifier: "PAP-1",
      projectId: "project-1",
      projectWorkspaceId: "workspace-1",
    },
    resolvedWorkspace: buildResolvedWorkspace(),
    executionWorkspace: {
      baseCwd: "/tmp/project",
      source: "project_primary",
      projectId: "project-1",
      workspaceId: "workspace-1",
      repoUrl: null,
      repoRef: null,
      strategy: "project_primary",
      cwd: "/tmp/project",
      branchName: null,
      worktreePath: null,
      warnings: [],
      created: false,
      baseRefSha: null,
    },
    persistedExecutionWorkspace: {
      id: "execution-workspace-1",
      companyId: "company-1",
      projectId: "project-1",
      projectWorkspaceId: "workspace-1",
      sourceIssueId: "issue-1",
      mode: "project_workspace",
      strategyType: "project_primary",
      name: "Primary workspace",
      status: "active",
      cwd: "/tmp/project",
      repoUrl: null,
      baseRef: null,
      branchName: null,
      providerType: "local_path",
      providerRef: null,
      derivedFromExecutionWorkspaceId: null,
      lastUsedAt: new Date("2026-06-06T00:00:00.000Z"),
      openedAt: new Date("2026-06-06T00:00:00.000Z"),
      closedAt: null,
      cleanupEligibleAt: null,
      cleanupReason: null,
      config: null,
      metadata: null,
      createdAt: new Date("2026-06-06T00:00:00.000Z"),
      updatedAt: new Date("2026-06-06T00:00:00.000Z"),
    },
    executionTarget: { kind: "local" },
    ...overrides,
  };
}

async function runGit(cwd: string, args: string[]) {
  await execFile("git", args, { cwd });
}

async function createGitCheckout(options: { withRemote: boolean }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-push-preflight-"));
  await runGit(root, ["init"]);
  if (options.withRemote) {
    await runGit(root, ["remote", "add", "origin", "https://github.com/example/repo.git"]);
  }
  return root;
}

async function expectWorkspaceValidationFailure(
  input: WorkspaceValidationInput,
  reason: string,
  message: string,
) {
  await expect(assertGitSensitiveAdapterWorkspaceValid(input)).rejects.toMatchObject({
    code: "workspace_validation_failed",
    message: expect.stringContaining(message),
    resultJson: {
      workspaceValidation: expect.objectContaining({
        reason,
        adapterType: input.adapterType,
        issueId: input.issue?.id,
      }),
    },
  });
}

function buildAgent(adapterType: string, runtimeConfig: Record<string, unknown> = {}) {
  return {
    id: "agent-1",
    companyId: "company-1",
    projectId: null,
    goalId: null,
    name: "Agent",
    role: "engineer",
    title: null,
    icon: null,
    status: "running",
    reportsTo: null,
    capabilities: null,
    adapterType,
    adapterConfig: {},
    runtimeConfig,
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    permissions: {},
    lastHeartbeatAt: null,
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as typeof agents.$inferSelect;
}

describe("k8s adapters default to session rotation (BLO-8827)", () => {
  // opencode_k8s / claude_k8s sessions re-inflate to 220-290k raw input tokens
  // per wake; the lossy /compact gate can't hold and they eventually overflow
  // the model window (and drove 8Gi OOMs). They had NO ADAPTER_SESSION_MANAGEMENT
  // entry and aren't legacy-sessioned, so rotation was disabled by default.
  // Default them to rotation-enabled with a raw-input ceiling under the smallest
  // mainstream window (claude 200k) so the session rotates to a fresh one before
  // it overflows.
  const K8S_DEFAULT = {
    enabled: true,
    maxSessionRuns: 200,
    maxRawInputTokens: 150_000,
    maxSessionAgeHours: 72,
    maxConsecutiveFailedResumes: 3,
  };

  // Full toEqual (not just enabled+maxRawInputTokens) so a fat-fingered
  // secondary trigger (maxSessionRuns/maxSessionAgeHours) can't silently
  // disable two of the three rotation paths without failing a test.
  it("defaults opencode_k8s to rotation with the full k8s policy", () => {
    expect(parseSessionCompactionPolicy(buildAgent("opencode_k8s"))).toEqual(K8S_DEFAULT);
  });

  it("defaults claude_k8s to rotation with the full k8s policy", () => {
    expect(parseSessionCompactionPolicy(buildAgent("claude_k8s"))).toEqual(K8S_DEFAULT);
  });

  it("honors a per-agent maxRawInputTokens override and merges the rest from the k8s default", () => {
    const policy = parseSessionCompactionPolicy(
      buildAgent("opencode_k8s", {
        heartbeat: { sessionCompaction: { maxRawInputTokens: 180_000 } },
      }),
    );
    // Partial override: only maxRawInputTokens changes; the other fields still
    // come from K8S_AGENT_SESSION_POLICY (proves merge, not replace).
    expect(policy).toEqual({ ...K8S_DEFAULT, maxRawInputTokens: 180_000 });
  });

  it("honors a per-agent enabled:false override to disable rotation for a k8s agent", () => {
    // The advertised escape hatch: an operator can turn rotation OFF for a
    // specific k8s agent. evaluateSessionCompaction short-circuits on
    // !policy.enabled, so this genuinely disables it.
    const policy = parseSessionCompactionPolicy(
      buildAgent("claude_k8s", {
        heartbeat: { sessionCompaction: { enabled: false } },
      }),
    );
    expect(policy).toEqual({ ...K8S_DEFAULT, enabled: false });
  });
});

describe("computeSessionCompactionReason fires rotation at the k8s ceiling (BLO-8827)", () => {
  // parseSessionCompactionPolicy tests above prove the k8s DEFAULT is 150k. These
  // prove the CONSUMER actually rotates at that ceiling: the >= comparator, the
  // non-cached rawInputTokens field, and trigger precedence. Without this layer a
  // regression in the decision wiring (wrong operator, wrong field, reordered
  // triggers) would pass every policy-shape assertion yet silently stop rotating —
  // the exact BLO-8827 failure mode. Driven by the real resolved policy (not a
  // hand-built literal) so the default and the decision can't drift apart.
  const k8sPolicy = (adapter: string, runtimeConfig: Record<string, unknown> = {}) =>
    parseSessionCompactionPolicy(buildAgent(adapter, runtimeConfig));

  it("rotates opencode_k8s exactly at the 150k raw-input ceiling (>= is inclusive)", () => {
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("opencode_k8s"),
        runsCount: 1,
        latestRawInputTokens: 150_000,
        sessionAgeHours: 0,
      }),
    ).toBe("session raw input reached 150,000 tokens (threshold 150,000)");
  });

  it("rotates claude_k8s at the 150k ceiling too", () => {
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("claude_k8s"),
        runsCount: 1,
        latestRawInputTokens: 150_000,
        sessionAgeHours: 0,
      }),
    ).not.toBeNull();
  });

  // BLO-29842: pins what FEEDS the ceiling, not just the comparator above. Cache
  // creation used to be folded into `inputTokens`; once split out, a trigger that
  // reads `inputTokens` alone silently under-counts the prompt by the entire
  // cache-write volume and rotates far too late. These fail if
  // sessionRotationInputTokens reverts to `.inputTokens`.
  it("counts cache writes toward the rotation trigger's input basis", () => {
    // Neither leg reaches the ceiling alone; together they land exactly on it.
    expect(
      sessionRotationInputTokens({ rawInputTokens: 90_000, rawCacheCreationInputTokens: 60_000 }),
    ).toBe(150_000);
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("claude_k8s"),
        runsCount: 1,
        latestRawInputTokens: sessionRotationInputTokens({
          rawInputTokens: 90_000,
          rawCacheCreationInputTokens: 60_000,
        }),
        sessionAgeHours: 0,
      }),
    ).not.toBeNull();
  });

  it("excludes cache reads from the rotation trigger's input basis", () => {
    // Cache reads bill at ~0.1x and are not prompt re-inflation, so a session
    // that is almost entirely cache hits must NOT be rotated by this trigger.
    expect(
      sessionRotationInputTokens({ rawInputTokens: 1_000, rawCachedInputTokens: 400_000 }),
    ).toBe(1_000);
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("claude_k8s"),
        runsCount: 1,
        latestRawInputTokens: sessionRotationInputTokens({
          rawInputTokens: 1_000,
          rawCachedInputTokens: 400_000,
        }),
        sessionAgeHours: 0,
      }),
    ).toBeNull();
  });

  it("reports no rotation basis for an absent or empty usage blob", () => {
    expect(sessionRotationInputTokens(null)).toBeNull();
    expect(sessionRotationInputTokens({})).toBeNull();
  });

  it("does not rotate one token below the ceiling", () => {
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("opencode_k8s"),
        runsCount: 1,
        latestRawInputTokens: 149_999,
        sessionAgeHours: 0,
      }),
    ).toBeNull();
  });

  it("does not rotate a cache-heavy wake whose non-cached raw input stays low", () => {
    // The caller feeds readRawUsageTotals' NON-cached rawInputTokens here, so a wake
    // that re-reads a large cached working set but only adds a little fresh input must
    // NOT rotate — the ceiling gates re-inflation across wakes, not cache hits.
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("opencode_k8s"),
        runsCount: 1,
        latestRawInputTokens: 40_000,
        sessionAgeHours: 0,
      }),
    ).toBeNull();
  });

  it("does not rotate before usage is recorded (null raw input)", () => {
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("opencode_k8s"),
        runsCount: 1,
        latestRawInputTokens: null,
        sessionAgeHours: 0,
      }),
    ).toBeNull();
  });

  it("honors a per-agent maxRawInputTokens override end-to-end: 150k no longer rotates, 180k does", () => {
    const policy = k8sPolicy("opencode_k8s", {
      heartbeat: { sessionCompaction: { maxRawInputTokens: 180_000 } },
    });
    expect(
      computeSessionCompactionReason({ policy, runsCount: 1, latestRawInputTokens: 150_000, sessionAgeHours: 0 }),
    ).toBeNull();
    expect(
      computeSessionCompactionReason({ policy, runsCount: 1, latestRawInputTokens: 180_000, sessionAgeHours: 0 }),
    ).toBe("session raw input reached 180,000 tokens (threshold 180,000)");
  });

  it("checks the runs ceiling before the raw-input ceiling (precedence)", () => {
    // Both runs (201 > 200) and raw input (200k >= 150k) are over threshold; runs is
    // evaluated first, so its reason wins.
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("opencode_k8s"),
        runsCount: 201,
        latestRawInputTokens: 200_000,
        sessionAgeHours: 0,
      }),
    ).toBe("session exceeded 200 runs");
  });

  it("rotates on the 72h age ceiling when runs and raw input are under threshold", () => {
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("opencode_k8s"),
        runsCount: 1,
        latestRawInputTokens: 10,
        sessionAgeHours: 72,
      }),
    ).toBe("session age reached 72 hours");
  });

  it("never rotates an adapter-managed agent whose thresholds are all zero", () => {
    // claude_local has native compaction → ADAPTER_MANAGED policy (all thresholds 0).
    // Every trigger guards on `> 0`, so even absurd inputs produce no rotation reason.
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("claude_local"),
        runsCount: 10_000,
        latestRawInputTokens: 5_000_000,
        sessionAgeHours: 9_999,
        consecutiveFailedOrZeroTokenResumes: 9_999,
      }),
    ).toBeNull();
  });
});

describe("consecutive zero-token/failed resume rotation trigger (BLO-10889 / BLO-10866 WS2)", () => {
  const k8sPolicy = (adapter: string, runtimeConfig: Record<string, unknown> = {}) =>
    parseSessionCompactionPolicy(buildAgent(adapter, runtimeConfig));

  it("rotates once the consecutive-failure count reaches the k8s default threshold of 3", () => {
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("claude_k8s"),
        runsCount: 1,
        latestRawInputTokens: 0,
        sessionAgeHours: 0,
        consecutiveFailedOrZeroTokenResumes: 3,
      }),
    ).toBe("session had 3 consecutive zero-token/failed resumes (threshold 3)");
  });

  it("does not rotate below the threshold", () => {
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("claude_k8s"),
        runsCount: 1,
        latestRawInputTokens: 0,
        sessionAgeHours: 0,
        consecutiveFailedOrZeroTokenResumes: 2,
      }),
    ).toBeNull();
  });

  it("defaults to 0 (never fires) when the caller omits the field, preserving old callers", () => {
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("claude_k8s"),
        runsCount: 1,
        latestRawInputTokens: 0,
        sessionAgeHours: 0,
      }),
    ).toBeNull();
  });

  it("takes precedence over the runs/raw-input/age triggers", () => {
    // All four thresholds are exceeded; consecutive-failure must win because a
    // poisoned session that never does model work will never trip the others.
    expect(
      computeSessionCompactionReason({
        policy: k8sPolicy("claude_k8s"),
        runsCount: 500,
        latestRawInputTokens: 500_000,
        sessionAgeHours: 200,
        consecutiveFailedOrZeroTokenResumes: 5,
      }),
    ).toBe("session had 5 consecutive zero-token/failed resumes (threshold 3)");
  });

  it("honors a per-agent maxConsecutiveFailedResumes override", () => {
    const policy = k8sPolicy("opencode_k8s", {
      heartbeat: { sessionCompaction: { maxConsecutiveFailedResumes: 1 } },
    });
    expect(
      computeSessionCompactionReason({
        policy,
        runsCount: 1,
        latestRawInputTokens: 0,
        sessionAgeHours: 0,
        consecutiveFailedOrZeroTokenResumes: 1,
      }),
    ).toBe("session had 1 consecutive zero-token/failed resumes (threshold 1)");
  });

  it("disables the trigger entirely when set to 0", () => {
    const policy = k8sPolicy("claude_k8s", {
      heartbeat: { sessionCompaction: { maxConsecutiveFailedResumes: 0 } },
    });
    expect(
      computeSessionCompactionReason({
        policy,
        runsCount: 1,
        latestRawInputTokens: 0,
        sessionAgeHours: 0,
        consecutiveFailedOrZeroTokenResumes: 1_000,
      }),
    ).toBeNull();
  });

  it("counts a prefix of zero-token or unsuccessful-terminal runs, stopping at the first productive one", () => {
    const zeroTokenFailed = { status: "failed", usageJson: { inputTokens: 0, outputTokens: 0 } };
    const zeroTokenCancelled = { status: "cancelled", usageJson: null };
    const productive = { status: "succeeded", usageJson: { inputTokens: 500, outputTokens: 20 } };
    expect(
      countConsecutiveFailedOrZeroTokenResumes([zeroTokenFailed, zeroTokenCancelled, zeroTokenFailed, productive]),
    ).toBe(3);
  });

  it("resets to 0 when the newest run in the list is productive", () => {
    const productive = { status: "succeeded", usageJson: { inputTokens: 500, outputTokens: 20 } };
    const zeroTokenFailed = { status: "failed", usageJson: { inputTokens: 0, outputTokens: 0 } };
    expect(countConsecutiveFailedOrZeroTokenResumes([productive, zeroTokenFailed, zeroTokenFailed])).toBe(0);
  });

  it("does not count a still-running run as a failed resume", () => {
    const running = { status: "running", usageJson: null };
    expect(countConsecutiveFailedOrZeroTokenResumes([running])).toBe(0);
  });

  it("counts a terminal-unsuccessful run even when it burned real tokens (e.g. cancelled mid-flight)", () => {
    const failedWithTokens = { status: "failed", usageJson: { inputTokens: 40_000, outputTokens: 100 } };
    expect(countConsecutiveFailedOrZeroTokenResumes([failedWithTokens])).toBe(1);
  });

  it("returns 0 for an empty run list", () => {
    expect(countConsecutiveFailedOrZeroTokenResumes([])).toBe(0);
  });
});

const hermesSessionCodec = {
  deserialize(raw: unknown) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const sessionId = typeof record.sessionId === "string" && record.sessionId.trim() ? record.sessionId.trim() : null;
    return sessionId ? { sessionId } : null;
  },
  serialize(params: Record<string, unknown> | null) {
    if (!params) return null;
    const sessionId = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : null;
    return sessionId ? { sessionId } : null;
  },
  getDisplayId(params: Record<string, unknown> | null) {
    return typeof params?.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : null;
  },
};

const truncatingHermesSessionCodec = {
  ...hermesSessionCodec,
  getDisplayId(params: Record<string, unknown> | null) {
    const sessionId = hermesSessionCodec.getDisplayId(params);
    return sessionId ? sessionId.slice(0, 16) : null;
  },
};

function lowTrustResolution(): TrustPresetResolution {
  return {
    kind: "low_trust_review",
    preset: "low_trust_review",
    boundary: {
      mode: "low_trust_review",
      companyId: "company-1",
      rootIssueId: "issue-1",
    },
    sourcePresets: { agent: "low_trust_review" },
  };
}

function standardTrustResolution(): TrustPresetResolution {
  return {
    kind: "standard",
    preset: "standard",
    boundary: null,
    sourcePresets: {},
  };
}

function buildIssueAncestryDb(rows: Array<{ id: string; companyId: string; parentId: string | null }>) {
  const queue = [...rows];
  return {
    select: () => ({
      from: () => ({
        where: () => {
          const row = queue.shift();
          return Promise.resolve(row ? [row] : []);
        },
      }),
    }),
  };
}

describe("assertGitSensitiveAdapterWorkspaceValid", () => {
  it("rejects a project-workspace-linked issue that is missing its project id before adapter launch", async () => {
    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        issue: {
          id: "issue-1",
          identifier: "PAP-1",
          projectId: null,
          projectWorkspaceId: "workspace-1",
        },
      }),
      "missing_project_id",
      "linked to a project workspace but has no project id",
    );
  });

  it("rejects a git-sensitive local adapter when effective cwd differs from the persisted workspace cwd", async () => {
    const input = buildWorkspaceValidationInput();

    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        executionWorkspace: {
          ...input.executionWorkspace,
          cwd: "/tmp/agent-fallback",
        },
      }),
      "persisted_cwd_mismatch",
      'resolved adapter cwd "/tmp/agent-fallback"',
    );
  });

  it("rejects a workspace-linked issue when no execution workspace was persisted", async () => {
    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        persistedExecutionWorkspace: null,
      }),
      "missing_persisted_execution_workspace",
      "requires a project execution workspace",
    );
  });

  it("rejects a workspace-linked issue when no effective adapter cwd was resolved", async () => {
    const input = buildWorkspaceValidationInput();

    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        executionWorkspace: {
          ...input.executionWorkspace,
          cwd: null,
        },
      }),
      "missing_effective_cwd",
      "no adapter cwd was resolved",
    );
  });

  it("rejects a persisted execution workspace linked to a different project workspace", async () => {
    const input = buildWorkspaceValidationInput();

    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        persistedExecutionWorkspace: {
          ...input.persistedExecutionWorkspace!,
          projectWorkspaceId: "workspace-other",
        },
      }),
      "project_workspace_mismatch",
      'expected project workspace "workspace-1"',
    );
  });

  it("rejects a persisted execution workspace missing its project workspace id", async () => {
    const input = buildWorkspaceValidationInput();

    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        persistedExecutionWorkspace: {
          ...input.persistedExecutionWorkspace!,
          projectWorkspaceId: null,
        },
      }),
      "persisted_workspace_missing_project_workspace_id",
      "has no project workspace id",
    );
  });

  it("rejects a workspace-linked issue that would launch from the agent fallback cwd", async () => {
    const input = buildWorkspaceValidationInput();
    const fallbackCwd = resolveDefaultAgentWorkspaceDir("agent-1");

    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        executionWorkspace: {
          ...input.executionWorkspace,
          cwd: fallbackCwd,
        },
        persistedExecutionWorkspace: {
          ...input.persistedExecutionWorkspace!,
          cwd: fallbackCwd,
        },
      }),
      "fallback_agent_home_cwd",
      "would launch from agent fallback cwd",
    );
  });

  it("rejects a git worktree persisted workspace when cwd differs from providerRef", async () => {
    const input = buildWorkspaceValidationInput();

    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        executionWorkspace: {
          ...input.executionWorkspace,
          strategy: "git_worktree",
          cwd: "/tmp/worktree-current",
        },
        persistedExecutionWorkspace: {
          ...input.persistedExecutionWorkspace!,
          strategyType: "git_worktree",
          cwd: "/tmp/worktree-current",
          providerRef: "/tmp/worktree-expected",
        },
      }),
      "git_worktree_provider_ref_mismatch",
      'expected git worktree "/tmp/worktree-expected"',
    );
  });

  it("rejects a git worktree persisted workspace when the checked-out branch differs from the recorded branch", async () => {
    const repoRoot = await createGitCheckout({ withRemote: false });
    const worktreeParent = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-branch-worktree-"));
    const worktreePath = path.join(worktreeParent, "workspace");
    const recordedBranch = "PAP-1-recorded-branch";
    const actualBranch = "PAP-1-push-pr-head";
    try {
      await runGit(repoRoot, ["config", "user.email", "test@example.com"]);
      await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
      await fs.writeFile(path.join(repoRoot, "README.md"), "initial\n", "utf8");
      await runGit(repoRoot, ["add", "README.md"]);
      await runGit(repoRoot, ["commit", "-m", "Initial commit"]);
      await runGit(repoRoot, ["worktree", "add", "-b", recordedBranch, worktreePath, "HEAD"]);
      await runGit(worktreePath, ["checkout", "-b", actualBranch]);

      const input = buildWorkspaceValidationInput();
      await expectWorkspaceValidationFailure(
        buildWorkspaceValidationInput({
          resolvedWorkspace: buildResolvedWorkspace({ cwd: worktreePath }),
          executionWorkspace: {
            ...input.executionWorkspace,
            strategy: "git_worktree",
            baseCwd: repoRoot,
            cwd: worktreePath,
            branchName: recordedBranch,
            worktreePath,
          },
          persistedExecutionWorkspace: {
            ...input.persistedExecutionWorkspace!,
            strategyType: "git_worktree",
            cwd: worktreePath,
            providerType: "git_worktree",
            providerRef: worktreePath,
            branchName: recordedBranch,
          },
        }),
        "git_worktree_branch_mismatch",
        `expected git worktree branch "${recordedBranch}"`,
      );
    } finally {
      await fs.rm(repoRoot, { recursive: true, force: true });
      await fs.rm(worktreeParent, { recursive: true, force: true });
    }
  });

  it("rejects a workspace-linked issue when adapter cwd has no git metadata", async () => {
    const input = buildWorkspaceValidationInput();
    const cwd = "/tmp/paperclip-workspace-without-git-metadata";

    await expectWorkspaceValidationFailure(
      buildWorkspaceValidationInput({
        resolvedWorkspace: buildResolvedWorkspace({ cwd }),
        executionWorkspace: {
          ...input.executionWorkspace,
          baseCwd: cwd,
          cwd,
        },
        persistedExecutionWorkspace: {
          ...input.persistedExecutionWorkspace!,
          cwd,
        },
      }),
      "missing_git_metadata",
      "has no .git metadata",
    );
  });

  it("does not apply the git-sensitive workspace guard to non-local execution targets", async () => {
    const input = buildWorkspaceValidationInput();

    await expect(
      assertGitSensitiveAdapterWorkspaceValid(
        buildWorkspaceValidationInput({
          executionTarget: { kind: "cloud" },
          executionWorkspace: {
            ...input.executionWorkspace,
            cwd: "/tmp/agent-fallback",
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });
});

// BLO-18760: which runs get the repo-less workspace-less fallback source.
describe("shouldUseRepoLessFallbackWorkspaceSource", () => {
  it("applies only to cloning adapters under run isolation", () => {
    // The bug's population: claude_k8s bootstraps by cloning its resolved cwd,
    // and only `run` isolation uses that cwd purely as a clone source.
    expect(
      shouldUseRepoLessFallbackWorkspaceSource({ adapterType: "claude_k8s", k8sIsolationMode: "run" }),
    ).toBe(true);

    expect(
      shouldUseRepoLessFallbackWorkspaceSource({ adapterType: "codex_k8s", k8sIsolationMode: "run" }),
    ).toBe(true);

    // shared/workspace isolation launch *from* the agent home, so it must stay
    // the persistent directory or warm-session continuity breaks.
    for (const mode of ["shared", "workspace", null, undefined] as const) {
      expect(
        shouldUseRepoLessFallbackWorkspaceSource({ adapterType: "claude_k8s", k8sIsolationMode: mode }),
      ).toBe(false);
    }

    // Adapters that do not clone their cwd are unaffected.
    for (const adapterType of ["opencode_k8s", "codex_local", "claude_local", "", null, undefined] as const) {
      expect(
        shouldUseRepoLessFallbackWorkspaceSource({ adapterType, k8sIsolationMode: "run" }),
      ).toBe(false);
    }
  });
});

// BLO-18760 (review follow-up): the saved-session cwd early return in
// `resolveWorkspaceForRun` is screened only by `isUnsafeSessionWorkspaceCwd`,
// which knows about system temp roots and nothing about isolation. The session
// cwd is persisted per (agent, adapter, task) and replayed on every resume,
// while isolation is decided per *run* — so without this predicate a cwd chosen
// under one mode is silently inherited by a run in the other.
describe("isWorkspaceLessFallbackCwdForOtherIsolationMode", () => {
  const agentId = "blo-18760-isolation-mismatch-agent";
  const agentHomeDir = resolveDefaultAgentWorkspaceDir(agentId);
  const repoLessDir = resolveAgentEmptyWorkspaceSourceDir(agentId);
  const check = (
    sessionCwd: string | null | undefined,
    k8sIsolationMode: "shared" | "run" | "workspace" | null | undefined,
    adapterType: string | null | undefined = "claude_k8s",
  ) =>
    isWorkspaceLessFallbackCwdForOtherIsolationMode({
      sessionCwd,
      agentId,
      adapterType,
      k8sIsolationMode,
    });

  it("declines the persistent agent home when the run wants a repo-less source (shared -> run)", () => {
    // The agent home carries a real `.git` from unrelated prior runs. Reused
    // here it would skip the repo-less selection entirely and get the run
    // parked by the BLO-18147 dispatch guard — re-opening the strand this
    // change exists to close, just reached via a resumed session.
    expect(check(agentHomeDir, "run")).toBe(true);
  });

  it("declines the repo-less source when the run wants the agent home (run -> shared)", () => {
    // The decisive direction: a shared run would adopt empty-workspaces/<agent>
    // as its *live* cwd and write a `.git` into it, destroying the repo-less
    // invariant every later run-isolated launch depends on. The downstream
    // session/workspace mismatch check fires only after executionWorkspace is
    // realized, so it cannot prevent this inheritance.
    for (const mode of ["shared", "workspace", null, undefined] as const) {
      expect(check(repoLessDir, mode)).toBe(true);
    }
  });

  it("allows each fallback dir under the mode that actually selects it", () => {
    // Not a blanket ban on the fallback dirs — only on crossing modes.
    expect(check(repoLessDir, "run")).toBe(false);
    expect(check(agentHomeDir, "shared")).toBe(false);
    expect(check(agentHomeDir, "workspace")).toBe(false);
  });

  it("leaves every other resumable cwd alone", () => {
    // AC #3: workspace-bound issues must not regress. Project workspaces,
    // per-run worktrees and operator branches are none of our business, and
    // neither is another agent's fallback dir.
    const otherAgentHome = resolveDefaultAgentWorkspaceDir("some-other-agent");
    const otherAgentRepoLess = resolveAgentEmptyWorkspaceSourceDir("some-other-agent");
    for (const cwd of [
      "/paperclip/instances/default/projects/acme/checkout",
      "/runtime-cache/paperclip-runs/run-123/workspace",
      otherAgentHome,
      otherAgentRepoLess,
      "",
      null,
      undefined,
    ]) {
      for (const mode of ["run", "shared", "workspace", null] as const) {
        expect(check(cwd, mode)).toBe(false);
      }
    }
  });

  it("is inert for adapters that do not take the repo-less path", () => {
    // Non-cloning adapters never select empty-workspaces, so their saved agent
    // home stays reusable under every mode. Their repo-less dir is still
    // declined: nothing should ever be running live out of it.
    for (const adapterType of ["opencode_k8s", "codex_local", "claude_local", null] as const) {
      expect(check(agentHomeDir, "run", adapterType)).toBe(false);
      expect(check(repoLessDir, "run", adapterType)).toBe(true);
    }
  });

  it("normalizes paths rather than comparing raw strings", () => {
    // A trailing slash or a `..` hop is the same directory; the screen must not
    // be defeated by however the cwd happened to be serialized into the session.
    expect(check(`${repoLessDir}/`, "shared")).toBe(true);
    expect(check(path.join(repoLessDir, "..", path.basename(repoLessDir)), "shared")).toBe(true);
    expect(check(`${agentHomeDir}/`, "run")).toBe(true);
  });
});

describe("assertGitSensitiveAdapterWorkspaceValid rejects unsafe claude_k8s bootstrap", () => {
  const agentId = "blo-18147-test-agent";
  const fallbackCwd = resolveDefaultAgentWorkspaceDir(agentId);
  const fallbackInput = (overrides: Partial<WorkspaceValidationInput> = {}) =>
    buildWorkspaceValidationInput({
      adapterType: "claude_k8s",
      agentId,
      issue: {
        id: "issue-1",
        identifier: "PAP-1",
        projectId: null,
        projectWorkspaceId: null,
      },
      resolvedWorkspace: buildResolvedWorkspace({
        cwd: fallbackCwd,
        source: "agent_home",
        projectId: null,
        workspaceId: null,
      }),
      executionWorkspace: {
        ...buildWorkspaceValidationInput().executionWorkspace,
        baseCwd: fallbackCwd,
        cwd: fallbackCwd,
        source: "agent_home",
      },
      persistedExecutionWorkspace: null,
      executionTarget: { kind: "remote" },
      k8sRunIsolation: { isolationMode: "run" },
      ...overrides,
    });

  afterEach(async () => {
    await fs.rm(fallbackCwd, { recursive: true, force: true });
  });

  it("rejects run isolation cloning a git checkout from the agent-home fallback", async () => {
    await fs.mkdir(fallbackCwd, { recursive: true });
    await runGit(fallbackCwd, ["init"]);
    await expectWorkspaceValidationFailure(
      fallbackInput(),
      "k8s_agent_home_git_bootstrap_unsupported",
      "Refusing to dispatch claude_k8s run isolation from the fallback cwd",
    );
  });

  it("rejects the fallback cwd even when the resolver labels it project_primary", async () => {
    await fs.mkdir(fallbackCwd, { recursive: true });
    await runGit(fallbackCwd, ["init"]);
    await expectWorkspaceValidationFailure(
      fallbackInput({
        resolvedWorkspace: buildResolvedWorkspace({ cwd: fallbackCwd, source: "project_primary" }),
      }),
      "k8s_agent_home_git_bootstrap_unsupported",
      "Refusing to dispatch claude_k8s run isolation from the fallback cwd",
    );
  });

  it("allows shared isolation because it does not clone the source checkout", async () => {
    await fs.mkdir(fallbackCwd, { recursive: true });
    await runGit(fallbackCwd, ["init"]);
    await expect(
      assertGitSensitiveAdapterWorkspaceValid(
        fallbackInput({ k8sRunIsolation: { isolationMode: "shared" } }),
      ),
    ).resolves.toBeUndefined();
  });

  it("allows run isolation from a non-git agent-home source", async () => {
    await fs.mkdir(fallbackCwd, { recursive: true });
    await expect(assertGitSensitiveAdapterWorkspaceValid(fallbackInput())).resolves.toBeUndefined();
  });

  // BLO-18760: the workspace-less fallback now resolves to a repo-less
  // sibling dir instead of the persistent agent home, so the guard's cwd
  // path-equality test no longer matches. It must keep probing that source by
  // its "agent_home" label — otherwise the fix would silently disable the
  // guard rather than satisfy it.
  it("still probes the repo-less fallback source, which is not the agent-home path", async () => {
    const emptySourceCwd = resolveAgentEmptyWorkspaceSourceDir(agentId);
    expect(path.resolve(emptySourceCwd)).not.toBe(path.resolve(fallbackCwd));
    // Lock the sibling invariant executably, not just "differs from": git
    // resolves a repository by walking *up*, so nesting this under the
    // checkout-bearing agent home would make the pod's `rev-parse --verify
    // HEAD` succeed against the parent and silently reintroduce the clone.
    // A later path cleanup must fail here rather than in the field.
    expect(path.resolve(emptySourceCwd).startsWith(`${path.resolve(fallbackCwd)}${path.sep}`)).toBe(
      false,
    );
    expect(path.dirname(path.resolve(emptySourceCwd))).not.toBe(path.resolve(fallbackCwd));
    // A repo-less source is exactly the state the resolver hands over: the
    // probe confirms not_a_checkout, so dispatch proceeds and the pod's own
    // `rev-parse --verify HEAD` fails into its non-fatal empty-workspace
    // branch instead of exiting 128.
    await fs.mkdir(emptySourceCwd, { recursive: true });
    try {
      await expect(
        assertGitSensitiveAdapterWorkspaceValid(
          fallbackInput({
            resolvedWorkspace: buildResolvedWorkspace({ cwd: emptySourceCwd, source: "agent_home" }),
            executionWorkspace: {
              ...buildWorkspaceValidationInput().executionWorkspace,
              baseCwd: emptySourceCwd,
              cwd: emptySourceCwd,
              source: "agent_home",
            },
          }),
        ),
      ).resolves.toBeUndefined();

      // ...and if that directory ever acquires a checkout, the guard must
      // still refuse rather than hand the pod a clone source.
      await runGit(emptySourceCwd, ["init"]);
      await expectWorkspaceValidationFailure(
        fallbackInput({
          resolvedWorkspace: buildResolvedWorkspace({ cwd: emptySourceCwd, source: "agent_home" }),
          executionWorkspace: {
            ...buildWorkspaceValidationInput().executionWorkspace,
            baseCwd: emptySourceCwd,
            cwd: emptySourceCwd,
            source: "agent_home",
          },
        }),
        "k8s_agent_home_git_bootstrap_unsupported",
        "Refusing to dispatch claude_k8s run isolation from the fallback cwd",
      );
    } finally {
      await fs.rm(emptySourceCwd, { recursive: true, force: true });
    }
  });

  // BLO-18760 follow-up: only the *first* workspace-less run carries
  // source="agent_home". That cwd is persisted into the task session, so every
  // resume resolves the identical directory back as source="task_session".
  // Gating the probe on the label alone would cover run 1 and skip runs 2..n,
  // letting a resumed run hand claude_k8s a clone source that had since
  // acquired a `.git` — the exact fail-closed invariant BLO-18147 established.
  it("still probes the repo-less fallback source when a resumed run relabels it task_session", async () => {
    const emptySourceCwd = resolveAgentEmptyWorkspaceSourceDir(agentId);
    const resumedInput = () =>
      fallbackInput({
        resolvedWorkspace: buildResolvedWorkspace({ cwd: emptySourceCwd, source: "task_session" }),
        executionWorkspace: {
          ...buildWorkspaceValidationInput().executionWorkspace,
          baseCwd: emptySourceCwd,
          cwd: emptySourceCwd,
          source: "task_session",
        },
      });

    await fs.mkdir(emptySourceCwd, { recursive: true });
    try {
      // Still clean on resume: the probe confirms not_a_checkout and the run
      // proceeds, so this guard does not park otherwise-healthy resumptions.
      await expect(assertGitSensitiveAdapterWorkspaceValid(resumedInput())).resolves.toBeUndefined();

      // ...but once it acquires a checkout the resumed run must be refused too,
      // not just the first one.
      await runGit(emptySourceCwd, ["init"]);
      await expectWorkspaceValidationFailure(
        resumedInput(),
        "k8s_agent_home_git_bootstrap_unsupported",
        "Refusing to dispatch claude_k8s run isolation from the fallback cwd",
      );
    } finally {
      await fs.rm(emptySourceCwd, { recursive: true, force: true });
    }
  });

  it("rejects when the git checkout probe fails indeterminately instead of confirming a non-checkout", async () => {
    await fs.mkdir(path.dirname(fallbackCwd), { recursive: true });
    // A regular file at the fallback cwd path makes the "git rev-parse" probe
    // fail with ENOTDIR, not ENOENT and not git's "not a git repository"
    // fatal — the same shape of ambiguous failure a storage-layer fault would
    // produce. The guard must reject dispatch rather than read this as proof
    // the cwd isn't a checkout.
    await fs.writeFile(fallbackCwd, "not a directory");
    await expectWorkspaceValidationFailure(
      fallbackInput(),
      "k8s_agent_home_git_bootstrap_unsupported",
      "Refusing to dispatch claude_k8s run isolation from the fallback cwd",
    );
  });

  it("rejects when the git checkout probe stalls past its timeout", async () => {
    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-stalled-git-"));
    const previousPath = process.env.PATH;
    const previousTimeout = process.env.PAPERCLIP_STRICT_GIT_CHECKOUT_PROBE_TIMEOUT_MS;
    try {
      // The stall must stay far enough above the budget below that a probe
      // which ignores its timeout cannot squeak in under it on a fast runner.
      await fs.writeFile(path.join(fakeBin, "git"), "#!/bin/sh\nsleep 20\n", { mode: 0o755 });
      process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;
      process.env.PAPERCLIP_STRICT_GIT_CHECKOUT_PROBE_TIMEOUT_MS = "200";
      await fs.mkdir(fallbackCwd, { recursive: true });

      const startedAt = Date.now();
      await expectWorkspaceValidationFailure(
        fallbackInput(),
        "k8s_agent_home_git_bootstrap_unsupported",
        "Refusing to dispatch claude_k8s run isolation from the fallback cwd",
      );
      // Boundedness, not latency: the probe's own deadline is 200ms, so a
      // healthy run lands at ~200-400ms including spawn overhead. 5s gives
      // that >10x headroom for merge-queue CPU contention (BLO-22985) while
      // staying 4x under the 20s stall above, so a probe that ignores its
      // timeout still fails here rather than passing on a widened budget.
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousTimeout === undefined) delete process.env.PAPERCLIP_STRICT_GIT_CHECKOUT_PROBE_TIMEOUT_MS;
      else process.env.PAPERCLIP_STRICT_GIT_CHECKOUT_PROBE_TIMEOUT_MS = previousTimeout;
      await fs.rm(fakeBin, { recursive: true, force: true });
    }
  });

  it("rejects when the fallback cwd exists but git cannot be resolved", async () => {
    const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-empty-git-path-"));
    const previousPath = process.env.PATH;
    try {
      await fs.mkdir(fallbackCwd, { recursive: true });
      await runGit(fallbackCwd, ["init"]);
      process.env.PATH = fakeBin;

      await expectWorkspaceValidationFailure(
        fallbackInput(),
        "k8s_agent_home_git_bootstrap_unsupported",
        "Refusing to dispatch claude_k8s run isolation from the fallback cwd",
      );
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await fs.rm(fakeBin, { recursive: true, force: true });
    }
  });

  it("allows stateless dispatch without issue context", async () => {
    await fs.mkdir(fallbackCwd, { recursive: true });
    await runGit(fallbackCwd, ["init"]);
    await expect(
      assertGitSensitiveAdapterWorkspaceValid(fallbackInput({ issue: null })),
    ).resolves.toBeUndefined();
  });

  it("does not reject a claude_k8s run bound to a project workspace", async () => {
    await expect(
      assertGitSensitiveAdapterWorkspaceValid(
        buildWorkspaceValidationInput({
          adapterType: "claude_k8s",
          executionTarget: { kind: "remote" },
          k8sRunIsolation: { isolationMode: "run" },
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("does not apply the k8s agent-home guard to opencode_k8s (BLO-18145: observed healthy through the same incident window)", async () => {
    await fs.mkdir(fallbackCwd, { recursive: true });
    await runGit(fallbackCwd, ["init"]);
    await expect(
      assertGitSensitiveAdapterWorkspaceValid(
        buildWorkspaceValidationInput({
          adapterType: "opencode_k8s",
          issue: {
            id: "issue-1",
            identifier: "PAP-1",
            projectId: null,
            projectWorkspaceId: null,
          },
          resolvedWorkspace: buildResolvedWorkspace({
            cwd: fallbackCwd,
            source: "agent_home",
            projectId: null,
            workspaceId: null,
          }),
          executionWorkspace: {
            ...buildWorkspaceValidationInput().executionWorkspace,
            baseCwd: fallbackCwd,
            cwd: fallbackCwd,
            source: "agent_home",
          },
          persistedExecutionWorkspace: null,
          executionTarget: { kind: "remote" },
          k8sRunIsolation: { isolationMode: "run" },
        }),
      ),
    ).resolves.toBeUndefined();
  });
});

describe("assertGitWorktreeBaseWorkspaceReady", () => {
  it("rejects projectless isolated git worktrees that resolved to agent_home", async () => {
    const fallbackCwd = resolveDefaultAgentWorkspaceDir("agent-1");

    await expect(assertGitWorktreeBaseWorkspaceReady({
      requestedExecutionWorkspaceMode: "isolated_workspace",
      config: { workspaceStrategy: { type: "git_worktree" } },
      issue: {
        id: "issue-1",
        identifier: "PAP-1",
        projectId: null,
        projectWorkspaceId: null,
        executionWorkspaceId: null,
        executionWorkspacePreference: "isolated_workspace",
      },
      base: {
        baseCwd: fallbackCwd,
        source: "agent_home",
        projectId: null,
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
      },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      message: expect.stringContaining("needs a project / project workspace or a reusable execution workspace"),
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_base_agent_home",
          issueId: "issue-1",
          resolvedWorkspaceSource: "agent_home",
          requestedExecutionWorkspaceMode: "isolated_workspace",
          workspaceStrategyType: "git_worktree",
        }),
      },
    });
  });

  it("rejects operator-branch git worktrees that resolved to agent_home", async () => {
    const fallbackCwd = resolveDefaultAgentWorkspaceDir("agent-1");

    await expect(assertGitWorktreeBaseWorkspaceReady({
      requestedExecutionWorkspaceMode: "operator_branch",
      config: { workspaceStrategy: { type: "git_worktree" } },
      issue: {
        id: "issue-1",
        identifier: "PAP-1",
        projectId: null,
        projectWorkspaceId: null,
      },
      base: {
        baseCwd: fallbackCwd,
        source: "agent_home",
        projectId: null,
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
      },
    })).rejects.toMatchObject({
      code: "workspace_validation_failed",
      resultJson: {
        workspaceValidation: expect.objectContaining({
          reason: "git_worktree_base_agent_home",
          requestedExecutionWorkspaceMode: "operator_branch",
        }),
      },
    });
  });

  it("rejects isolated git worktrees when the resolved base is not a git checkout", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-non-git-workspace-"));
    try {
      await expect(assertGitWorktreeBaseWorkspaceReady({
        requestedExecutionWorkspaceMode: "isolated_workspace",
        config: { workspaceStrategy: { type: "git_worktree" } },
        issue: {
          id: "issue-1",
          identifier: "PAP-1",
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
        },
        base: {
          baseCwd: cwd,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: "https://github.com/example/repo.git",
          repoRef: "origin/master",
        },
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        message: expect.stringContaining("is not a git checkout"),
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: "git_worktree_base_not_git_checkout",
            issueId: "issue-1",
            resolvedWorkspaceSource: "project_primary",
            resolvedWorkspaceCwd: cwd,
          }),
        },
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("names the refused setting when the server's git does not use the resolved base", async () => {
    const cwd = await createGitCheckout({ withRemote: false });
    try {
      await runGit(cwd, ["config", "filter.a=b.clean", "cat"]);
      await expect(assertGitWorktreeBaseWorkspaceReady({
        requestedExecutionWorkspaceMode: "isolated_workspace",
        config: { workspaceStrategy: { type: "git_worktree" } },
        issue: { id: "issue-1", identifier: "PAP-1", projectId: "project-1", projectWorkspaceId: "workspace-1" },
        base: {
          baseCwd: cwd,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: null,
        },
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        message: expect.stringContaining('its config sets "filter.a=b.clean"'),
        resultJson: {
          workspaceValidation: expect.objectContaining({ reason: "git_repository_check_failed", issueId: "issue-1" }),
        },
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("allows isolated git worktrees when the resolved base is a git checkout", async () => {
    const cwd = await createGitCheckout({ withRemote: false });
    try {
      await expect(assertGitWorktreeBaseWorkspaceReady({
        requestedExecutionWorkspaceMode: "isolated_workspace",
        config: { workspaceStrategy: { type: "git_worktree" } },
        issue: {
          id: "issue-1",
          identifier: "PAP-1",
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
        },
        base: {
          baseCwd: cwd,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: "https://github.com/example/repo.git",
          repoRef: "origin/master",
        },
      })).resolves.toBeUndefined();
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("does not require git for shared project-primary workspaces", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-shared-workspace-"));
    try {
      await expect(assertGitWorktreeBaseWorkspaceReady({
        requestedExecutionWorkspaceMode: "shared_workspace",
        config: { workspaceStrategy: { type: "git_worktree" } },
        issue: {
          id: "issue-1",
          identifier: "PAP-1",
          projectId: "project-1",
          projectWorkspaceId: "workspace-1",
        },
        base: {
          baseCwd: cwd,
          source: "project_primary",
          projectId: "project-1",
          workspaceId: "workspace-1",
          repoUrl: null,
          repoRef: null,
        },
      })).resolves.toBeUndefined();
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("allows isolated workspace with no explicit strategy type even when base is agent_home", async () => {
    // No workspaceStrategy.type → realizeExecutionWorkspace defaults to project_primary (not git_worktree),
    // so the guard must not fire. This prevents false workspace_validation_failed for configs that omit type.
    const fallbackCwd = resolveDefaultAgentWorkspaceDir("agent-1");
    await expect(assertGitWorktreeBaseWorkspaceReady({
      requestedExecutionWorkspaceMode: "isolated_workspace",
      config: {},
      issue: {
        id: "issue-1",
        identifier: "PAP-1",
        projectId: null,
        projectWorkspaceId: null,
      },
      base: {
        baseCwd: fallbackCwd,
        source: "agent_home",
        projectId: null,
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
      },
    })).resolves.toBeUndefined();
  });

  it("allows operator-branch workspace with no explicit strategy type even when base is agent_home", async () => {
    const fallbackCwd = resolveDefaultAgentWorkspaceDir("agent-1");
    await expect(assertGitWorktreeBaseWorkspaceReady({
      requestedExecutionWorkspaceMode: "operator_branch",
      config: {},
      issue: {
        id: "issue-1",
        identifier: "PAP-1",
        projectId: null,
        projectWorkspaceId: null,
      },
      base: {
        baseCwd: fallbackCwd,
        source: "agent_home",
        projectId: null,
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
      },
    })).resolves.toBeUndefined();
  });
});

describe("assertPushCapabilityCheckoutValid", () => {
  it("rejects a GitHub PR workflow checkout without a configured push remote", async () => {
    const cwd = await createGitCheckout({ withRemote: false });
    try {
      await expect(assertPushCapabilityCheckoutValid({
        enabled: true,
        issue: {
          id: "issue-1",
          identifier: "PAP-1",
        },
        cwd,
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        message: expect.stringContaining("has no configured push remote"),
        resultJson: {
          workspaceValidation: expect.objectContaining({
            reason: "missing_git_push_remote",
            issueId: "issue-1",
            executionWorkspaceCwd: cwd,
          }),
        },
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("does not report a missing push remote when the server's git refuses the checkout", async () => {
    const cwd = await createGitCheckout({ withRemote: true });
    try {
      await runGit(cwd, ["config", "filter.a=b.clean", "cat"]);
      await expect(assertPushCapabilityCheckoutValid({
        enabled: true,
        issue: { id: "issue-1", identifier: "PAP-1" },
        cwd,
      })).rejects.toMatchObject({
        code: "workspace_validation_failed",
        message: expect.stringContaining('its config sets "filter.a=b.clean"'),
        resultJson: {
          workspaceValidation: {
            reason: "git_repository_check_failed",
            issueId: "issue-1",
            issueIdentifier: "PAP-1",
            executionWorkspaceCwd: cwd,
          },
        },
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("allows a GitHub PR workflow checkout when a push remote is configured", async () => {
    const cwd = await createGitCheckout({ withRemote: true });
    try {
      await expect(assertPushCapabilityCheckoutValid({
        enabled: true,
        issue: {
          id: "issue-1",
          identifier: "PAP-1",
        },
        cwd,
      })).resolves.toBeUndefined();
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("requiresPushCapabilityPreflight", () => {
  it("only enables the guard when the issue explicitly mentions the GitHub PR workflow skill", () => {
    expect(requiresPushCapabilityPreflight({
      adapterType: "codex_local",
      issueId: "issue-1",
      explicitRunScopedSkillKeys: ["paperclipai/bundled/software-development/github-pr-workflow"],
    })).toBe(true);

    expect(requiresPushCapabilityPreflight({
      adapterType: "codex_local",
      issueId: "issue-1",
      explicitRunScopedSkillKeys: [],
    })).toBe(false);

    expect(requiresPushCapabilityPreflight({
      adapterType: "cursor-cloud",
      issueId: "issue-1",
      explicitRunScopedSkillKeys: ["paperclipai/bundled/software-development/github-pr-workflow"],
    })).toBe(false);
  });
});

describe("stripHostWorkspaceProvisionForLowTrustSandbox", () => {
  it("removes only the host-side provision command for sandbox-backed low-trust runs", () => {
    const config = {
      workspaceStrategy: {
        type: "git_worktree",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
        provisionCommand: "bash ./scripts/provision-worktree.sh",
        teardownCommand: "bash ./scripts/teardown-worktree.sh",
      },
      workspaceRuntime: {
        services: [{ name: "web" }],
      },
    };

    const result = stripHostWorkspaceProvisionForLowTrustSandbox({
      config,
      trustPreset: lowTrustResolution(),
      selectedEnvironmentDriver: "sandbox",
    });

    expect(result).not.toBe(config);
    expect(result.workspaceStrategy).toEqual({
      type: "git_worktree",
      branchTemplate: "{{issue.identifier}}-{{slug}}",
      teardownCommand: "bash ./scripts/teardown-worktree.sh",
    });
    expect(result.workspaceRuntime).toBe(config.workspaceRuntime);
    expect(config.workspaceStrategy.provisionCommand).toBe("bash ./scripts/provision-worktree.sh");
  });

  it("preserves provision commands for standard-trust runs", () => {
    const config = {
      workspaceStrategy: {
        type: "git_worktree",
        provisionCommand: "bash ./scripts/provision-worktree.sh",
      },
    };

    expect(stripHostWorkspaceProvisionForLowTrustSandbox({
      config,
      trustPreset: standardTrustResolution(),
      selectedEnvironmentDriver: "sandbox",
    })).toBe(config);
  });

  it("preserves provision commands when a low-trust run is not sandbox-backed", () => {
    const config = {
      workspaceStrategy: {
        type: "git_worktree",
        provisionCommand: "bash ./scripts/provision-worktree.sh",
      },
    };

    expect(stripHostWorkspaceProvisionForLowTrustSandbox({
      config,
      trustPreset: lowTrustResolution(),
      selectedEnvironmentDriver: "local",
    })).toBe(config);
  });
});

describe("preflightLowTrustWorkspaceIsolation", () => {
  it("fails non-sandbox low-trust runs before the caller reaches host workspace side effects", async () => {
    let hostWorkspaceSideEffectReached = false;

    await expect((async () => {
      await preflightLowTrustWorkspaceIsolation({
        trustPreset: lowTrustResolution(),
        isolatedWorkspacesEnabled: true,
        effectiveExecutionWorkspaceMode: "isolated_workspace",
        issue: {
          companyId: "company-1",
          id: "issue-1",
          projectId: "project-1",
        },
        resolveSelectedEnvironmentDriver: async () => "local",
      });
      hostWorkspaceSideEffectReached = true;
    })()).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({
        code: "low_trust_requires_sandbox_environment",
      }),
    });

    expect(hostWorkspaceSideEffectReached).toBe(false);
  });

  it("returns the sandbox driver for sandbox-backed low-trust runs", async () => {
    await expect(preflightLowTrustWorkspaceIsolation({
      trustPreset: lowTrustResolution(),
      isolatedWorkspacesEnabled: true,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
      issue: {
        companyId: "company-1",
        id: "issue-1",
        projectId: "project-1",
      },
      resolveSelectedEnvironmentDriver: async () => "sandbox",
    })).resolves.toBe("sandbox");
  });

  it("allows child issues inside a rootIssueId low-trust boundary during workspace preflight", async () => {
    await expect(preflightLowTrustWorkspaceIsolation({
      db: buildIssueAncestryDb([
        { id: "issue-child", companyId: "company-1", parentId: "issue-1" },
        { id: "issue-1", companyId: "company-1", parentId: null },
      ]) as any,
      trustPreset: lowTrustResolution(),
      isolatedWorkspacesEnabled: true,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
      issue: {
        companyId: "company-1",
        id: "issue-child",
        projectId: null,
      },
      resolveSelectedEnvironmentDriver: async () => "sandbox",
    })).resolves.toBe("sandbox");
  });
});

describe("resolveWorkspaceAfterLowTrustPreflight", () => {
  it("fails non-sandbox low-trust runs before resolving workspaces", async () => {
    let workspaceResolverReached = false;

    await expect(resolveWorkspaceAfterLowTrustPreflight({
      trustPreset: lowTrustResolution(),
      isolatedWorkspacesEnabled: true,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
      issue: {
        companyId: "company-1",
        id: "issue-1",
        projectId: "project-1",
      },
      resolveSelectedEnvironmentDriver: async () => "local",
      resolveWorkspace: async () => {
        workspaceResolverReached = true;
        return buildResolvedWorkspace();
      },
    })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({
        code: "low_trust_requires_sandbox_environment",
      }),
    });

    expect(workspaceResolverReached).toBe(false);
  });

  it("preserves standard-trust workspace resolution", async () => {
    const workspace = buildResolvedWorkspace({ cwd: "/tmp/standard-workspace" });

    await expect(resolveWorkspaceAfterLowTrustPreflight({
      trustPreset: standardTrustResolution(),
      isolatedWorkspacesEnabled: false,
      effectiveExecutionWorkspaceMode: "shared_workspace",
      issue: {
        companyId: "company-1",
        id: "issue-1",
        projectId: "project-1",
      },
      resolveSelectedEnvironmentDriver: async () => {
        throw new Error("standard trust should not inspect the environment driver");
      },
      resolveWorkspace: async () => workspace,
    })).resolves.toEqual({
      selectedEnvironmentDriver: null,
      workspace,
    });
  });
});

describe("resolveRuntimeSessionParamsForWorkspace", () => {
  it("migrates fallback workspace sessions to project workspace when project cwd becomes available", () => {
    const agentId = "agent-123";
    const fallbackCwd = resolveDefaultAgentWorkspaceDir(agentId);

    const result = resolveRuntimeSessionParamsForWorkspace({
      agentId,
      previousSessionParams: {
        sessionId: "session-1",
        cwd: fallbackCwd,
        workspaceId: "workspace-1",
      },
      resolvedWorkspace: buildResolvedWorkspace({ cwd: "/tmp/new-project-cwd" }),
    });

    expect(result.sessionParams).toMatchObject({
      sessionId: "session-1",
      cwd: "/tmp/new-project-cwd",
      workspaceId: "workspace-1",
    });
    expect(result.warning).toContain("Attempting to resume session");
  });

  it("does not migrate when previous session cwd is not the fallback workspace", () => {
    const result = resolveRuntimeSessionParamsForWorkspace({
      agentId: "agent-123",
      previousSessionParams: {
        sessionId: "session-1",
        cwd: "/tmp/some-other-cwd",
        workspaceId: "workspace-1",
      },
      resolvedWorkspace: buildResolvedWorkspace({ cwd: "/tmp/new-project-cwd" }),
    });

    expect(result.sessionParams).toEqual({
      sessionId: "session-1",
      cwd: "/tmp/some-other-cwd",
      workspaceId: "workspace-1",
    });
    expect(result.warning).toBeNull();
  });

  it("does not migrate when resolved workspace id differs from previous session workspace id", () => {
    const agentId = "agent-123";
    const fallbackCwd = resolveDefaultAgentWorkspaceDir(agentId);

    const result = resolveRuntimeSessionParamsForWorkspace({
      agentId,
      previousSessionParams: {
        sessionId: "session-1",
        cwd: fallbackCwd,
        workspaceId: "workspace-1",
      },
      resolvedWorkspace: buildResolvedWorkspace({
        cwd: "/tmp/new-project-cwd",
        workspaceId: "workspace-2",
      }),
    });

    expect(result.sessionParams).toEqual({
      sessionId: "session-1",
      cwd: fallbackCwd,
      workspaceId: "workspace-1",
    });
    expect(result.warning).toBeNull();
  });
});

describe("applyPersistedExecutionWorkspaceConfig", () => {
  it("does not add workspace runtime when only the project workspace had manual runtime config", () => {
    const result = applyPersistedExecutionWorkspaceConfig({
      config: {},
      workspaceConfig: null,
      mode: "isolated_workspace",
    });

    expect("workspaceRuntime" in result).toBe(false);
  });

  it("applies explicit persisted execution workspace runtime config when present", () => {
    const result = applyPersistedExecutionWorkspaceConfig({
      config: {},
      workspaceConfig: {
        provisionCommand: null,
        teardownCommand: null,
        cleanupCommand: null,
        desiredState: null,
        workspaceRuntime: {
          services: [{ name: "workspace-web" }],
        },
      },
      mode: "isolated_workspace",
    });

    expect(result.workspaceRuntime).toEqual({
      services: [{ name: "workspace-web" }],
    });
  });
});

describe("mergeExecutionWorkspaceMetadataForPersistence", () => {
  it("merges config snapshot for newly realized workspaces", () => {
    expect(mergeExecutionWorkspaceMetadataForPersistence({
      existingMetadata: null,
      source: "task_session",
      createdByRuntime: true,
      configSnapshot: {
        environmentId: "env-new",
        provisionCommand: "bash ./scripts/provision.sh",
      },
      shouldReuseExisting: false,
      baseRef: null,
      baseRefSha: null,
    })).toEqual({
      source: "task_session",
      createdByRuntime: true,
      config: {
        environmentId: "env-new",
        provisionCommand: "bash ./scripts/provision.sh",
        teardownCommand: null,
        cleanupCommand: null,
        desiredState: null,
        serviceStates: null,
        workspaceRuntime: null,
      },
    });
  });

  it("preserves persisted config snapshot when reusing an existing workspace", () => {
    expect(mergeExecutionWorkspaceMetadataForPersistence({
      existingMetadata: {
        config: {
          environmentId: "env-old",
          provisionCommand: "bash ./scripts/existing-provision.sh",
        },
      },
      source: "task_session",
      createdByRuntime: false,
      configSnapshot: {
        environmentId: "env-new",
        provisionCommand: "bash ./scripts/new-provision.sh",
      },
      shouldReuseExisting: true,
      baseRef: null,
      baseRefSha: null,
    })).toEqual({
      config: {
        environmentId: "env-old",
        provisionCommand: "bash ./scripts/existing-provision.sh",
      },
      source: "task_session",
      createdByRuntime: false,
    });
  });

  it.each([true, false])("keeps a recorded base SHA, created %s (BLO-65274)", (created) => {
    expect(mergeExecutionWorkspaceMetadataForPersistence({
      existingMetadata: { baseRefSnapshot: { baseRef: "origin/master", resolvedSha: "old-sha" } },
      source: "task_session",
      createdByRuntime: created,
      configSnapshot: null,
      shouldReuseExisting: true,
      baseRef: "origin/master",
      baseRefSha: "new-sha",
    }).baseRefSnapshot).toEqual({ baseRef: "origin/master", resolvedSha: "old-sha" });
  });

  it("records the resolved base ref SHA for newly realized workspaces", () => {
    expect(mergeExecutionWorkspaceMetadataForPersistence({
      existingMetadata: null,
      source: "task_session",
      createdByRuntime: true,
      configSnapshot: null,
      shouldReuseExisting: false,
      baseRef: "origin/main",
      baseRefSha: "abc1234567890",
    })).toEqual({
      source: "task_session",
      createdByRuntime: true,
      baseRefSnapshot: {
        baseRef: "origin/main",
        resolvedSha: "abc1234567890",
      },
    });
  });
});

type WorkspaceConfigMetadata = ReturnType<typeof buildEffectiveRunWorkspaceConfigMetadata>;

function buildWorkspaceConfigMetadata(
  overrides: Partial<Parameters<typeof buildEffectiveRunWorkspaceConfigMetadata>[0]> = {},
) {
  return buildEffectiveRunWorkspaceConfigMetadata({
    mode: "isolated_workspace",
    projectId: "project-1",
    projectWorkspaceId: "workspace-1",
    strategyType: "git_worktree",
    workspaceStrategy: {
      type: "git_worktree",
      baseRef: "origin/main",
      branchTemplate: "{{issue.identifier}}-{{slug}}",
      worktreeParentDir: ".paperclip/worktrees",
    },
    repoUrl: "https://github.com/example/repo.git",
    repoRef: "origin/main",
    configSnapshot: {
      provisionCommand: "pnpm install",
      teardownCommand: "pnpm stop",
      cleanupCommand: "pnpm clean",
      desiredState: "running",
      serviceStates: { "0": "running" },
      workspaceRuntime: {
        services: [{ name: "web", command: "pnpm dev", port: 3100 }],
      },
    },
    environment: {
      selectedEnvironmentId: "environment-1",
      driver: "local",
      config: { provider: "local" },
    },
    realization: {
      environmentDriver: "local",
      environmentProvider: "local",
    },
    evaluatedAt: "2026-06-26T00:00:00.000Z",
    ...overrides,
  });
}

function persistedWorkspaceConfigFingerprint(metadata: WorkspaceConfigMetadata) {
  return {
    configFingerprint: {
      version: metadata.version,
      workspaceHash: metadata.fingerprint,
      categories: metadata.categories,
      categoryFingerprints: metadata.categoryFingerprints,
      lastEvaluatedAt: metadata.evaluatedAt,
    },
  };
}

describe("effective run execution workspace config freshness", () => {
  it("reuses an existing workspace when the stored workspace fingerprint is unchanged", () => {
    const metadata = buildWorkspaceConfigMetadata();

    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: persistedWorkspaceConfigFingerprint(metadata),
      nextMetadata: metadata,
    });

    expect(decision).toMatchObject({
      action: "reuse",
      shouldReuseExisting: true,
      shouldRefreshConfigSnapshot: false,
      changedCategories: [],
      storedFingerprintPresent: true,
    });
  });

  it("refreshes metadata and config for runtime-service-only drift without replacing the workspace", () => {
    const base = buildWorkspaceConfigMetadata();
    const next = buildWorkspaceConfigMetadata({
      configSnapshot: {
        provisionCommand: "pnpm install",
        teardownCommand: "pnpm stop",
        cleanupCommand: "pnpm clean",
        desiredState: "running",
        serviceStates: { "0": "running" },
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev -- --host 0.0.0.0", port: 3200 }],
        },
      },
    });

    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: persistedWorkspaceConfigFingerprint(base),
      nextMetadata: next,
    });

    expect(decision).toMatchObject({
      action: "refresh",
      shouldReuseExisting: true,
      shouldRefreshConfigSnapshot: true,
      changedCategories: ["runtimeServices"],
    });

    const metadata = mergeExecutionWorkspaceMetadataForPersistence({
      existingMetadata: {
        config: {
          workspaceRuntime: { services: [{ name: "web", command: "pnpm dev", port: 3100 }] },
        },
        ...persistedWorkspaceConfigFingerprint(base),
      },
      source: "task_session",
      createdByRuntime: false,
      configSnapshot: {
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev -- --host 0.0.0.0", port: 3200 }],
        },
        desiredState: "running",
        serviceStates: { "0": "running" },
      },
      shouldReuseExisting: true,
      shouldRefreshConfigSnapshot: true,
      workspaceConfigMetadata: next,
      baseRef: "origin/main",
      baseRefSha: "abc123",
    });

    expect(metadata?.config).toMatchObject({
      workspaceRuntime: {
        services: [{ name: "web", command: "pnpm dev -- --host 0.0.0.0", port: 3200 }],
      },
    });
    expect(metadata?.configFingerprint).toMatchObject({
      workspaceHash: next.fingerprint,
      categories: next.categories,
    });
  });

  it.each([
    {
      name: "mode",
      category: "mode",
      next: buildWorkspaceConfigMetadata({ mode: "shared_workspace" }),
    },
    {
      name: "workspace strategy",
      category: "strategy",
      next: buildWorkspaceConfigMetadata({
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "origin/main",
          branchTemplate: "custom-{{issue.identifier}}",
          worktreeParentDir: ".paperclip/worktrees",
        },
      }),
    },
    {
      name: "project workspace",
      category: "projectWorkspace",
      next: buildWorkspaceConfigMetadata({ projectWorkspaceId: "workspace-2" }),
    },
    {
      name: "base ref",
      category: "repo",
      next: buildWorkspaceConfigMetadata({
        repoRef: "origin/release",
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "origin/release",
          branchTemplate: "{{issue.identifier}}-{{slug}}",
          worktreeParentDir: ".paperclip/worktrees",
        },
      }),
    },
    {
      name: "environment realization",
      category: "environment",
      next: buildWorkspaceConfigMetadata({
        environment: {
          selectedEnvironmentId: "environment-2",
          driver: "sandbox",
          config: { provider: "daytona" },
        },
        realization: {
          environmentDriver: "sandbox",
          environmentProvider: "daytona",
        },
      }),
    },
  ] as const)("replaces the workspace when $name changes", ({ category, next }) => {
    const base = buildWorkspaceConfigMetadata();

    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: persistedWorkspaceConfigFingerprint(base),
      nextMetadata: next,
    });

    expect(decision.action).toBe("replace");
    expect(decision.shouldReuseExisting).toBe(false);
    expect(decision.changedCategories).toContain(category);
  });

  it("keeps replacement-class drift visible when explicit reuse restores the old workspace", () => {
    const base = buildWorkspaceConfigMetadata();
    const next = buildWorkspaceConfigMetadata({
      repoRef: "origin/release",
      workspaceStrategy: {
        type: "git_worktree",
        baseRef: "origin/release",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
        worktreeParentDir: ".paperclip/worktrees",
      },
      configSnapshot: {
        provisionCommand: "pnpm install --frozen-lockfile",
      },
    });

    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: persistedWorkspaceConfigFingerprint(base),
      nextMetadata: next,
    });
    const policy = resolveExecutionWorkspaceReuseProvisioningPolicy({
      requestedShouldReuseExisting: true,
      workspaceConfigFreshness: decision,
    });

    expect(decision.action).toBe("replace");
    expect(policy).toEqual({
      shouldRestoreExistingWorkspace: true,
      shouldRefreshWorkspaceConfigSnapshot: false,
      shouldPersistLatestWorkspaceConfigMetadata: false,
    });

    const metadata = mergeExecutionWorkspaceMetadataForPersistence({
      existingMetadata: {
        config: {
          provisionCommand: "pnpm install",
        },
        ...persistedWorkspaceConfigFingerprint(base),
      },
      source: "task_session",
      createdByRuntime: false,
      configSnapshot: {
        provisionCommand: "pnpm install --frozen-lockfile",
      },
      shouldReuseExisting: policy.shouldRestoreExistingWorkspace,
      shouldRefreshConfigSnapshot: policy.shouldRefreshWorkspaceConfigSnapshot,
      workspaceConfigMetadata: policy.shouldPersistLatestWorkspaceConfigMetadata ? next : null,
      baseRef: "origin/release",
      baseRefSha: "release-sha",
    });

    expect(metadata?.config).toEqual({
      provisionCommand: "pnpm install",
    });
    expect(metadata?.configFingerprint).toMatchObject({
      workspaceHash: base.fingerprint,
      categories: base.categories,
    });
    expect(metadata?.configFingerprint).not.toMatchObject({
      workspaceHash: next.fingerprint,
    });
  });

  it("fails loudly when explicit reuse restore errors", async () => {
    const base = buildWorkspaceConfigMetadata();
    const next = buildWorkspaceConfigMetadata({
      repoRef: "origin/release",
      workspaceStrategy: {
        type: "git_worktree",
        baseRef: "origin/release",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
        worktreeParentDir: ".paperclip/worktrees",
      },
    });
    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: persistedWorkspaceConfigFingerprint(base),
      nextMetadata: next,
    });
    const realizeWorkspace = vi.fn(async () => ({ id: "fallback-workspace", warnings: [] }));

    await expect(provisionExecutionWorkspaceForFreshnessDecision({
      requestedShouldReuseExisting: true,
      existingExecutionWorkspaceId: "workspace-old",
      issueRef: { id: "issue-1", identifier: "PAP-42" },
      runId: "run-1",
      workspaceConfigFreshness: decision,
      restoreExistingWorkspace: async () => {
        throw new Error("restore command failed");
      },
      realizeWorkspace,
    })).rejects.toThrow(/restore command failed/);
    expect(realizeWorkspace).not.toHaveBeenCalled();
  });

  it.each([
    { name: "missing", status: null },
    { name: "archived", status: "archived" },
  ])("fails loudly when the inherited workspace row is $name", async ({ status }) => {
    const reuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: "workspace-old",
      issueExecutionWorkspacePreference: "reuse_existing",
      existingExecutionWorkspaceStatus: status,
    });

    expect(reuseRequest).toEqual({
      requestedExecutionWorkspaceId: "workspace-old",
      requestedShouldReuseExisting: true,
      existingExecutionWorkspaceAvailable: false,
    });

    const metadata = buildWorkspaceConfigMetadata();
    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: reuseRequest.requestedShouldReuseExisting &&
        reuseRequest.existingExecutionWorkspaceAvailable,
      existingWorkspaceMetadata: null,
      nextMetadata: metadata,
    });
    const realizeWorkspace = vi.fn(async () => ({ id: "fallback-workspace", warnings: [] }));

    await expect(provisionExecutionWorkspaceForFreshnessDecision({
      requestedShouldReuseExisting: reuseRequest.requestedShouldReuseExisting,
      existingExecutionWorkspaceId: reuseRequest.requestedExecutionWorkspaceId,
      issueRef: { id: "issue-1", identifier: "PAP-42" },
      runId: "run-1",
      workspaceConfigFreshness: decision,
      restoreExistingWorkspace: reuseRequest.existingExecutionWorkspaceAvailable
        ? async () => ({ id: "workspace-old", warnings: [] })
        : null,
      realizeWorkspace,
    })).rejects.toThrow(/could not be restored/);
    expect(realizeWorkspace).not.toHaveBeenCalled();
  });

  it("fails loudly when explicit reuse restore returns no workspace", async () => {
    const metadata = buildWorkspaceConfigMetadata();
    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: persistedWorkspaceConfigFingerprint(metadata),
      nextMetadata: metadata,
    });
    const realizeWorkspace = vi.fn(async () => ({ id: "fallback-workspace", warnings: [] }));

    await expect(provisionExecutionWorkspaceForFreshnessDecision({
      requestedShouldReuseExisting: true,
      existingExecutionWorkspaceId: "workspace-old",
      issueRef: { id: "issue-1", identifier: "PAP-42" },
      runId: "run-1",
      workspaceConfigFreshness: decision,
      restoreExistingWorkspace: async () => null,
      realizeWorkspace,
    })).rejects.toThrow(/could not be restored/);
    expect(realizeWorkspace).not.toHaveBeenCalled();
  });

  it("formats a safe workspace operation payload for config drift decisions", () => {
    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: persistedWorkspaceConfigFingerprint(buildWorkspaceConfigMetadata()),
      nextMetadata: buildWorkspaceConfigMetadata({
        configSnapshot: {
          workspaceRuntime: {
            services: [{ name: "web", command: "pnpm dev -- --host 0.0.0.0", port: 3200 }],
          },
        },
      }),
    });

    const operation = buildWorkspaceConfigFreshnessOperation({
      decision,
      hasExistingWorkspace: true,
      reuseRequested: true,
      workspaceReused: true,
      configSnapshotRefreshed: true,
      previousWorkspaceId: "workspace-old",
      activeWorkspaceId: "workspace-old",
    });

    expect(operation).toMatchObject({
      metadata: {
        kind: "config_freshness",
        action: "refresh",
        changedCategories: ["lifecycleCommands", "runtimeServices"],
        changedCategoryLabels: ["workspace lifecycle commands", "runtime services"],
        reuseRequested: true,
        workspaceReused: true,
        configSnapshotRefreshed: true,
        previousWorkspaceId: "workspace-old",
        activeWorkspaceId: "workspace-old",
      },
      system: expect.stringContaining("refreshed execution workspace config"),
    });
    const serialized = JSON.stringify(operation);
    expect(serialized).toContain("runtime services");
    expect(serialized).not.toContain("pnpm dev");
    expect(serialized).not.toContain("0.0.0.0");
  });

  it("does not record a freshness operation when an unchanged workspace is simply reused", () => {
    const metadata = buildWorkspaceConfigMetadata();
    const decision = resolveExecutionWorkspaceConfigFreshness({
      hasExistingWorkspace: true,
      existingWorkspaceMetadata: persistedWorkspaceConfigFingerprint(metadata),
      nextMetadata: metadata,
    });

    expect(buildWorkspaceConfigFreshnessOperation({
      decision,
      hasExistingWorkspace: true,
      reuseRequested: true,
      workspaceReused: true,
      configSnapshotRefreshed: false,
      previousWorkspaceId: "workspace-1",
      activeWorkspaceId: "workspace-1",
    })).toBeNull();
  });
});

describe("stripWorkspaceRuntimeFromExecutionRunConfig", () => {
  it("removes workspace runtime before heartbeat execution", () => {
    const input = {
      cwd: "/tmp/project",
      workspaceStrategy: {
        type: "git_worktree",
      },
      workspaceRuntime: {
        services: [{ name: "web" }],
      },
    };

    const result = stripWorkspaceRuntimeFromExecutionRunConfig(input);

    expect(result).toEqual({
      cwd: "/tmp/project",
      workspaceStrategy: {
        type: "git_worktree",
      },
    });
    expect(input.workspaceRuntime).toEqual({
      services: [{ name: "web" }],
    });
  });
});

describe("shouldResetTaskSessionForWake", () => {
  it("resets session context on assignment wake", () => {
    expect(shouldResetTaskSessionForWake({ wakeReason: "issue_assigned" })).toBe(true);
  });

  it("resets session context on execution review wakes", () => {
    expect(shouldResetTaskSessionForWake({ wakeReason: "execution_review_requested" })).toBe(true);
  });

  it("resets session context on execution approval wakes", () => {
    expect(shouldResetTaskSessionForWake({ wakeReason: "execution_approval_requested" })).toBe(true);
  });

  it("resets session context on execution changes-requested wakes", () => {
    expect(shouldResetTaskSessionForWake({ wakeReason: "execution_changes_requested" })).toBe(true);
  });

  it("preserves session context on timer heartbeats", () => {
    expect(shouldResetTaskSessionForWake({ wakeSource: "timer" })).toBe(false);
  });

  it("preserves session context on manual on-demand invokes by default", () => {
    expect(
      shouldResetTaskSessionForWake({
        wakeSource: "on_demand",
        wakeTriggerDetail: "manual",
      }),
    ).toBe(false);
  });

  it("resets session context when a fresh session is explicitly requested", () => {
    expect(
      shouldResetTaskSessionForWake({
        wakeSource: "on_demand",
        wakeTriggerDetail: "manual",
        forceFreshSession: true,
      }),
    ).toBe(true);
  });

  it("resets session context for accepted planning confirmations that refresh workspace selection", () => {
    expect(
      shouldResetTaskSessionForWake({
        wakeReason: "issue_commented",
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
        forceFreshSession: true,
        workspaceRefreshReason: "accepted_plan_confirmation",
      }),
    ).toBe(true);
  });

  it("does not reset session context on mention wake comment", () => {
    expect(
      shouldResetTaskSessionForWake({
        wakeReason: "issue_comment_mentioned",
        wakeCommentId: "comment-1",
      }),
    ).toBe(false);
  });

  it("does not reset session context when commentId is present", () => {
    expect(
      shouldResetTaskSessionForWake({
        wakeReason: "issue_commented",
        commentId: "comment-2",
      }),
    ).toBe(false);
  });

  it("does not reset for comment wakes", () => {
    expect(shouldResetTaskSessionForWake({ wakeReason: "issue_commented" })).toBe(false);
  });

  it("does not reset when wake reason is missing", () => {
    expect(shouldResetTaskSessionForWake({})).toBe(false);
  });

  it("does not reset session context on callback on-demand invokes", () => {
    expect(
      shouldResetTaskSessionForWake({
        wakeSource: "on_demand",
        wakeTriggerDetail: "callback",
      }),
    ).toBe(false);
  });
});

describe("shouldDeferFollowupWakeForSameIssue", () => {
  it("defers a same-agent follow-up for mention-style comment wakes while a run is active", () => {
    expect(
      shouldDeferFollowupWakeForSameIssue({
        activeRunStatus: "running",
        isSameExecutionAgent: true,
        wakeCommentId: "comment-1",
        forceFreshSession: false,
      }),
    ).toBe(true);
  });

  it("defers a same-agent follow-up when a fresh session is explicitly requested", () => {
    expect(
      shouldDeferFollowupWakeForSameIssue({
        activeRunStatus: "running",
        isSameExecutionAgent: true,
        wakeCommentId: null,
        forceFreshSession: true,
      }),
    ).toBe(true);
  });

  it("does not defer when the existing run is only queued", () => {
    expect(
      shouldDeferFollowupWakeForSameIssue({
        activeRunStatus: "queued",
        isSameExecutionAgent: true,
        wakeCommentId: null,
        forceFreshSession: true,
      }),
    ).toBe(false);
  });

  it("does not defer normal same-agent wakes without a comment or fresh-session request", () => {
    expect(
      shouldDeferFollowupWakeForSameIssue({
        activeRunStatus: "running",
        isSameExecutionAgent: true,
        wakeCommentId: null,
        forceFreshSession: false,
      }),
    ).toBe(false);
  });
});

describe("shouldResetTaskSessionForModelChange", () => {
  it("resets when configured model differs from persisted session model", () => {
    expect(
      shouldResetTaskSessionForModelChange({
        configuredModel: "gpt-5.4-mini",
        taskSessionParams: {
          sessionId: "thread-1",
          __paperclipConfiguredModel: "opencode/mimo-v2-pro-free",
        },
      }),
    ).toBe(true);
  });

  it("does not reset when models match", () => {
    expect(
      shouldResetTaskSessionForModelChange({
        configuredModel: "gpt-5.4-mini",
        taskSessionParams: {
          sessionId: "thread-1",
          __paperclipConfiguredModel: "gpt-5.4-mini",
        },
      }),
    ).toBe(false);
  });

  it("does not reset when persisted session model is missing", () => {
    expect(
      shouldResetTaskSessionForModelChange({
        configuredModel: "gpt-5.4-mini",
        taskSessionParams: {
          sessionId: "thread-1",
        },
      }),
    ).toBe(false);
  });

  it("does not reset when configured model is missing", () => {
    expect(
      shouldResetTaskSessionForModelChange({
        configuredModel: null,
        taskSessionParams: {
          sessionId: "thread-1",
          __paperclipConfiguredModel: "gpt-5.4-mini",
        },
      }),
    ).toBe(false);
  });

  it("does not reset when task session params are missing", () => {
    expect(
      shouldResetTaskSessionForModelChange({
        configuredModel: "gpt-5.4-mini",
        taskSessionParams: null,
      }),
    ).toBe(false);
  });
});

type SessionConfigMetadata = Awaited<ReturnType<typeof buildEffectiveRunSessionConfigMetadata>>;

async function buildSessionConfigMetadata(
  overrides: Partial<Parameters<typeof buildEffectiveRunSessionConfigMetadata>[0]> = {},
) {
  return buildEffectiveRunSessionConfigMetadata({
    adapterType: "codex_local",
    effectiveAdapterConfig: {
      command: "codex",
      model: "gpt-5.4-mini",
      env: {
        OPENAI_API_KEY: "resolved-secret-value",
        PLAIN_FLAG: "plain-value",
      },
    },
    agentRuntimeConfig: {
      heartbeat: {
        maxConcurrentRuns: 1,
      },
    },
    modelProfile: null,
    issueOverrides: null,
    workspaceConfig: {
      requestedMode: "agent_default",
      effectiveMode: "agent_default",
      projectConfigRevisionAt: "2026-06-01T00:00:00.000Z",
    },
    environment: {
      selectionSource: "default",
      selectedEnvironmentId: "environment-1",
      selectedEnvironment: {
        id: "environment-1",
        driver: "local",
        configRevisionAt: "2026-06-01T00:00:00.000Z",
      },
    },
    environmentEnv: {
      ENVIRONMENT_FLAG: "enabled",
    },
    projectEnv: {
      PROJECT_FLAG: "enabled",
    },
    routineEnv: null,
    secretManifest: [
      {
        configPath: "env.OPENAI_API_KEY",
        envKey: "OPENAI_API_KEY",
        secretId: "secret-1",
        bindingId: "binding-1",
        secretKey: "openai-api-key",
        version: 7,
        provider: "local_encrypted",
        outcome: "success",
      },
    ],
    runtimeSkills: [
      {
        key: "paperclip",
        runtimeName: "paperclip",
        source: "/tmp/paperclip/runtime-skills/paperclip",
        versionId: null,
        currentVersionId: "skill-version-1",
        sourceStatus: "available",
        missingDetail: null,
      },
    ],
    agentConfigRevision: {
      id: "agent-config-revision-1",
      changedKeys: ["adapterConfig"],
      configRevisionAt: "2026-06-01T00:00:00.000Z",
    },
    ...overrides,
  });
}

function sessionParamsWithConfigMetadata(
  metadata: SessionConfigMetadata,
  configuredModel = "gpt-5.4-mini",
) {
  return {
    sessionId: "thread-1",
    __paperclipConfiguredModel: configuredModel,
    __paperclipConfigFingerprint: metadata.fingerprint,
    __paperclipConfigFingerprintVersion: metadata.version,
    __paperclipConfigCategories: metadata.categories,
    __paperclipConfigCategoryFingerprints: metadata.categoryFingerprints,
  };
}

describe("effective run session config freshness", () => {
  it("resets when effective adapter config changes after model/profile/env resolution", async () => {
    const base = await buildSessionConfigMetadata();
    const next = await buildSessionConfigMetadata({
      effectiveAdapterConfig: {
        command: "codex",
        model: "gpt-5.4-mini",
        approvalPolicy: "never",
      },
    });

    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4-mini",
      taskSessionParams: sessionParamsWithConfigMetadata(base),
      configMetadata: next,
    });

    expect(decision).toMatchObject({
      reset: true,
      changedCategories: ["adapterConfig"],
    });
    expect(decision.reasons.join("\n")).toContain("adapter config");
  });

  it("keeps model-only compatibility as an additional reset reason", async () => {
    const base = await buildSessionConfigMetadata();

    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4-mini",
      taskSessionParams: sessionParamsWithConfigMetadata(base, "opencode/mimo-v2-pro-free"),
      configMetadata: base,
    });

    expect(decision.reset).toBe(true);
    expect(decision.reasons).toEqual([
      'configured model changed from "opencode/mimo-v2-pro-free" to "gpt-5.4-mini"',
    ]);
  });

  it("freshens legacy task sessions that lack versioned config metadata", async () => {
    const metadata = await buildSessionConfigMetadata();

    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4-mini",
      taskSessionParams: {
        sessionId: "thread-1",
        __paperclipConfiguredModel: "gpt-5.4-mini",
      },
      configMetadata: metadata,
    });

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toEqual(metadata.categories);
    expect(decision.reasons).toEqual(["effective run configuration fingerprint metadata is missing"]);
  });

  it("uses persisted fingerprint metadata even when an adapter codec omits it from resume params", async () => {
    const metadata = await buildSessionConfigMetadata();
    const persistedParams = sessionParamsWithConfigMetadata(metadata);

    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4-mini",
      taskSessionParams: persistedParams,
      configMetadata: metadata,
    });

    expect(decision.reset).toBe(false);
    expect(decision.reasons).toEqual([]);
  });

  it("preserves legacy metadata gaps only for active accepted-plan continuation sessions", async () => {
    const metadata = await buildSessionConfigMetadata();

    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4-mini",
      taskSessionParams: {
        sessionId: "thread-1",
        __paperclipConfiguredModel: "gpt-5.4-mini",
      },
      configMetadata: metadata,
      preserveLegacySessionWithoutConfigMetadata: true,
    });

    expect(decision.reset).toBe(false);
    expect(decision.changedCategories).toEqual([]);
    expect(decision.reasons).toEqual([]);
  });

  it("names safe categories for model profile, issue override, env, secret, and runtime skill drift", async () => {
    const base = await buildSessionConfigMetadata();
    const cases: Array<{
      name: string;
      category: string;
      metadata: SessionConfigMetadata;
    }> = [
      {
        name: "model profile",
        category: "modelProfile",
        metadata: await buildSessionConfigMetadata({
          modelProfile: {
            requested: "cheap",
            applied: true,
            configSource: "agent_runtime",
          },
        }),
      },
      {
        name: "issue overrides",
        category: "issueOverrides",
        metadata: await buildSessionConfigMetadata({
          issueOverrides: {
            adapterConfig: {
              reasoningEffort: "high",
            },
          },
        }),
      },
      {
        name: "project env bindings",
        category: "envBindings",
        metadata: await buildSessionConfigMetadata({
          projectEnv: {
            PROJECT_FLAG: "enabled",
            NEW_PROJECT_FLAG: "present",
          },
        }),
      },
      {
        name: "secret version",
        category: "secrets",
        metadata: await buildSessionConfigMetadata({
          secretManifest: [
            {
              configPath: "env.OPENAI_API_KEY",
              envKey: "OPENAI_API_KEY",
              secretId: "secret-1",
              bindingId: "binding-1",
              secretKey: "openai-api-key",
              version: 8,
              provider: "local_encrypted",
              outcome: "success",
            },
          ],
        }),
      },
      {
        name: "runtime skills",
        category: "runtimeSkills",
        metadata: await buildSessionConfigMetadata({
          runtimeSkills: [
            {
              key: "paperclip",
              runtimeName: "paperclip",
              source: "/tmp/paperclip/runtime-skills/paperclip",
              versionId: null,
              currentVersionId: "skill-version-2",
              sourceStatus: "available",
              missingDetail: null,
            },
          ],
        }),
      },
    ];

    for (const testCase of cases) {
      const decision = resolveTaskSessionConfigFreshness({
        hasTaskSession: true,
        configuredModel: "gpt-5.4-mini",
        taskSessionParams: sessionParamsWithConfigMetadata(base),
        configMetadata: testCase.metadata,
      });

      expect(decision.reset, testCase.name).toBe(true);
      expect(decision.changedCategories, testCase.name).toContain(testCase.category);
    }
  });

  it("detects instructions content drift without storing the contents", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-session-fingerprint-"));
    const instructionsPath = path.join(root, "AGENTS.md");
    await fs.writeFile(instructionsPath, "Version one instructions.\n", "utf8");
    const base = await buildSessionConfigMetadata({
      effectiveAdapterConfig: {
        command: "codex",
        model: "gpt-5.4-mini",
        instructionsBundleMode: "managed",
        instructionsRootPath: root,
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: instructionsPath,
      },
    });
    await fs.writeFile(instructionsPath, "Version two instructions.\n", "utf8");
    const next = await buildSessionConfigMetadata({
      effectiveAdapterConfig: {
        command: "codex",
        model: "gpt-5.4-mini",
        instructionsBundleMode: "managed",
        instructionsRootPath: root,
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: instructionsPath,
      },
    });

    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4-mini",
      taskSessionParams: sessionParamsWithConfigMetadata(base),
      configMetadata: next,
    });

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toContain("instructions");
    expect(next.fingerprints.sessionFingerprint.canonicalJson).not.toContain("Version two instructions");
  });

  it("does not read unbounded legacy instructions paths for config fingerprints", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-session-fingerprint-"));
    const instructionsPath = path.join(root, "AGENTS.md");
    await fs.writeFile(instructionsPath, "Legacy direct-path instructions.\n", "utf8");
    const metadata = await buildSessionConfigMetadata({
      effectiveAdapterConfig: {
        command: "codex",
        model: "gpt-5.4-mini",
        instructionsFilePath: instructionsPath,
      },
    });

    const canonical = metadata.fingerprints.sessionFingerprint.canonicalJson;

    expect(canonical).toContain("missing_absolute_root");
    expect(canonical).not.toContain("Legacy direct-path instructions");
    expect(canonical).not.toContain("contentHash");
  });

  it("does not include raw secret or plain env values in canonical session metadata", async () => {
    const metadata = await buildSessionConfigMetadata();
    const canonical = metadata.fingerprints.sessionFingerprint.canonicalJson;

    expect(canonical).toContain("secret-1");
    expect(canonical).toContain('"version":7');
    expect(canonical).not.toContain("resolved-secret-value");
    expect(canonical).not.toContain("plain-value");
    expect(canonical).not.toContain("enabled");
    expect(canonical).not.toContain("openai-api-key");
  });
});

describe("stripConfiguredModelFromSessionParams", () => {
  it("removes the internal model key from persisted session params", () => {
    expect(
      stripConfiguredModelFromSessionParams({
        sessionId: "thread-1",
        __paperclipConfiguredModel: "gpt-5.4-mini",
      }),
    ).toEqual({ sessionId: "thread-1" });
  });

  it("returns null when session params are missing", () => {
    expect(stripConfiguredModelFromSessionParams(null)).toBeNull();
    expect(stripConfiguredModelFromSessionParams(undefined)).toBeNull();
  });

  it("returns a copy without mutating the input", () => {
    const input = { sessionId: "thread-1", __paperclipConfiguredModel: "gpt-5.4-mini" };
    const result = stripConfiguredModelFromSessionParams(input);
    expect(result).not.toBe(input);
    expect(input.__paperclipConfiguredModel).toBe("gpt-5.4-mini");
  });

  it("returns an empty object when only the internal model key is present (caller must normalize)", () => {
    const stripped = stripConfiguredModelFromSessionParams({
      __paperclipConfiguredModel: "gpt-5.4-mini",
    });
    expect(stripped).toEqual({});
    // Callers that forward params to adapters must normalize {} back to null so
    // the pre-PR null contract is preserved (adapters distinguishing {} from null).
    expect(normalizeSessionParams(stripped)).toBeNull();
  });
});

describe("stripPaperclipSessionMetadataFromSessionParams", () => {
  it("removes all internal Paperclip session metadata before adapter invocation", () => {
    expect(
      stripPaperclipSessionMetadataFromSessionParams({
        sessionId: "thread-1",
        cwd: "/tmp/project",
        __paperclipConfiguredModel: "gpt-5.4-mini",
        __paperclipConfigFingerprint: "v1:sha256:abc",
        __paperclipConfigFingerprintVersion: 1,
        __paperclipConfigCategories: ["adapterConfig"],
        __paperclipConfigCategoryFingerprints: { adapterConfig: "v1:sha256:def" },
      }),
    ).toEqual({
      sessionId: "thread-1",
      cwd: "/tmp/project",
    });
  });
});

describe("normalizeSessionParams", () => {
  it("collapses an empty object to null", () => {
    expect(normalizeSessionParams({})).toBeNull();
  });

  it("returns null for null or undefined inputs", () => {
    expect(normalizeSessionParams(null)).toBeNull();
    expect(normalizeSessionParams(undefined)).toBeNull();
  });

  it("preserves a non-empty object", () => {
    const params = { sessionId: "thread-1" };
    expect(normalizeSessionParams(params)).toBe(params);
  });
});

describe("K8s session isolation metadata", () => {
  const isolation = {
    isolationMode: "workspace" as const,
    isolationKey: "workspace:workspace-1",
    workspaceRoot: "/tmp/workspace-1",
    homeRoot: "/tmp/home",
    sessionRoot: "/tmp/session",
    cacheRoot: "/tmp/home/.cache",
    tmpRoot: "/tmp/home/.cache/tmp",
    storage: {
      workspace: "persistent" as const,
      home: "persistent" as const,
      session: "persistent" as const,
      cache: "ephemeral" as const,
    },
    sessionScope: {
      taskKey: "issue-1",
      isolationKey: "workspace:workspace-1",
    },
  };

  it("backs off isolation-writer contention without creating a terminal run", () => {
    expect(computeK8sIsolationRetryDelayMs(1)).toBe(15_000);
    expect(computeK8sIsolationRetryDelayMs(2)).toBe(30_000);
    expect(computeK8sIsolationRetryDelayMs(6)).toBe(300_000);
    expect(computeK8sIsolationRetryDelayMs(100)).toBe(300_000);

    const now = new Date("2026-07-14T12:00:00.000Z");
    expect(isK8sIsolationRetryDeferred({
      paperclipK8sIsolationRetryAt: "2026-07-14T12:00:01.000Z",
    }, now)).toBe(true);
    expect(isK8sIsolationRetryDeferred({
      paperclipK8sIsolationRetryAt: "2026-07-14T11:59:59.000Z",
    }, now)).toBe(false);
    expect(isK8sIsolationRetryDeferred({
      paperclipK8sIsolationRetryAt: "invalid",
    }, now)).toBe(false);

    expect(isBranchClaimRetryDeferred({
      paperclipBranchClaimRetryAt: "2026-07-14T12:00:01.000Z",
    }, now)).toBe(true);
    expect(isBranchClaimRetryDeferred({
      paperclipBranchClaimRetryAt: "2026-07-14T11:59:59.000Z",
    }, now)).toBe(false);
    expect(isBranchClaimRetryDeferred({
      paperclipBranchClaimRetryAt: "invalid",
    }, now)).toBe(false);
  });

  // BLO-21602: deferRunForBranchClaimConflict stamps paperclipBranchClaimRetryAt
  // on the run's contextSnapshot, mirroring the K8s isolation backoff stamp
  // above. Queued-run admission must honor it via isQueuedRunAdmissionDeferred
  // everywhere it previously only checked isK8sIsolationRetryDeferred, or a
  // branch-conflict-deferred run is immediately eligible again and repeatedly
  // performs setup, conflict, and requeue instead of honoring the backoff.
  it("backs off branch-claim contention without creating a terminal run", () => {
    const now = new Date("2026-07-14T12:00:00.000Z");
    expect(isBranchClaimRetryDeferred({
      paperclipBranchClaimRetryAt: "2026-07-14T12:00:01.000Z",
    }, now)).toBe(true);
    expect(isBranchClaimRetryDeferred({
      paperclipBranchClaimRetryAt: "2026-07-14T11:59:59.000Z",
    }, now)).toBe(false);
    expect(isBranchClaimRetryDeferred({
      paperclipBranchClaimRetryAt: "invalid",
    }, now)).toBe(false);
  });

  it("isQueuedRunAdmissionDeferred combines the K8s isolation and branch-claim backoff stamps", () => {
    const now = new Date("2026-07-14T12:00:00.000Z");
    // Neither stamp present.
    expect(isQueuedRunAdmissionDeferred({}, now)).toBe(false);
    // Only the K8s isolation stamp is still in the future.
    expect(isQueuedRunAdmissionDeferred({
      paperclipK8sIsolationRetryAt: "2026-07-14T12:00:01.000Z",
    }, now)).toBe(true);
    // Only the branch-claim stamp is still in the future -- this is the case
    // the queued-run admission bug missed before this fix.
    expect(isQueuedRunAdmissionDeferred({
      paperclipBranchClaimRetryAt: "2026-07-14T12:00:01.000Z",
    }, now)).toBe(true);
    // Both stamps present but expired.
    expect(isQueuedRunAdmissionDeferred({
      paperclipK8sIsolationRetryAt: "2026-07-14T11:59:59.000Z",
      paperclipBranchClaimRetryAt: "2026-07-14T11:59:59.000Z",
    }, now)).toBe(false);
  });

  it("returns null for non-K8s adapters", () => {
    expect(
      buildK8sRunIsolationDescriptorFromWorkspace({
        adapterType: "opencode_local",
        runId: "run-1",
        companyId: "company-1",
        agentId: "agent-1",
        taskKey: "issue-1",
        statelessPrReview: false,
        executionWorkspace: {
          cwd: "/tmp/workspace-1",
          source: "project_primary",
          strategy: "project_primary",
        },
        effectiveExecutionWorkspaceMode: "shared_workspace",
      }),
    ).toBeNull();
  });

  it("builds deterministic workspace isolation metadata for K8s adapters", () => {
    expect(
      buildK8sRunIsolationDescriptorFromWorkspace({
        adapterType: "opencode_k8s",
        runId: "run-1",
        companyId: "company-1",
        agentId: "agent-1",
        taskKey: "issue-1",
        statelessPrReview: false,
        executionWorkspace: {
          cwd: "/tmp/workspace-1",
          source: "task_session",
          strategy: "git_worktree",
        },
        persistedExecutionWorkspaceId: "execution-workspace-1",
        effectiveExecutionWorkspaceMode: "isolated_workspace",
      }),
    ).toMatchObject({
      isolationMode: "workspace",
      isolationKey: "workspace:execution-workspace-1",
      workspaceRoot: "/tmp/workspace-1",
      homeRoot: "/paperclip/instances/default/data/k8s-isolation/workspaces/execution-workspace-1/home",
      sessionRoot: "/paperclip/instances/default/data/k8s-isolation/workspaces/execution-workspace-1/session",
      cacheRoot: "/runtime-cache/paperclip-workspaces/execution-workspace-1/cache",
      tmpRoot: "/runtime-cache/t/8b627b2473789b18",
      storage: {
        workspace: "persistent",
        home: "persistent",
        session: "persistent",
        cache: "ephemeral",
      },
      sessionScope: {
        taskKey: "issue-1",
        isolationKey: "workspace:execution-workspace-1",
      },
    });
  });

  it("derives a durable writer key from a preallocated execution workspace id", () => {
    expect(resolveK8sRunIsolationIdentity({
      adapterType: "opencode_k8s",
      runId: "run-1",
      agentId: "agent-1",
      statelessPrReview: false,
      isWorkspaceIsolated: true,
      persistedExecutionWorkspaceId: "planned-workspace-1",
      effectiveMaxConcurrentRuns: 1,
    })).toEqual({
      isolationMode: "workspace",
      isolationKey: "workspace:planned-workspace-1",
      reservationKey: "workspace:planned-workspace-1",
    });
  });

  // BLO-16960: a concurrency-enabled agent with an explicit `reuse_existing`
  // persisted `shared_workspace` must keep using that reused checkout root --
  // not fall through to an ephemeral `/runtime-cache/paperclip-runs/<runId>`
  // root -- even though `shared_workspace` mode never sets `isWorkspaceIsolated`.
  it("uses the reused workspace root for an explicitly selected persisted shared_workspace under concurrency", () => {
    expect(
      buildK8sRunIsolationDescriptorFromWorkspace({
        adapterType: "claude_k8s",
        runId: "run-1",
        companyId: "company-1",
        agentId: "agent-1",
        taskKey: "issue-1",
        statelessPrReview: false,
        executionWorkspace: {
          cwd: "/paperclip/agent-home/agent-1/shared-checkout",
          source: "project_primary",
          strategy: "project_primary",
        },
        persistedExecutionWorkspaceId: "shared-workspace-1",
        persistedWorkspaceExplicitlySelected: true,
        effectiveMaxConcurrentRuns: 3,
        effectiveExecutionWorkspaceMode: "shared_workspace",
      }),
    ).toMatchObject({
      isolationMode: "workspace",
      isolationKey: "workspace:shared-workspace-1",
      workspaceRoot: "/paperclip/agent-home/agent-1/shared-checkout",
    });
  });

  it("keeps shared roots and legacy warm sessions for explicit shared_workspace reuse at concurrency one", () => {
    const sharedRoot = resolveDefaultAgentWorkspaceDir("agent-1");
    const sharedIsolation = buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "claude_k8s",
      runId: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "issue-1",
      statelessPrReview: false,
      executionWorkspace: {
        cwd: "/paperclip/agent-home/agent-1/shared-checkout",
        source: "project_primary",
        strategy: "project_primary",
      },
      persistedExecutionWorkspaceId: "shared-workspace-1",
      persistedWorkspaceExplicitlySelected: true,
      effectiveMaxConcurrentRuns: 1,
      effectiveExecutionWorkspaceMode: "shared_workspace",
    });

    expect(sharedIsolation).toMatchObject({
      isolationMode: "shared",
      isolationKey: "agent-shared:agent-1",
      workspaceRoot: "/paperclip/agent-home/agent-1/shared-checkout",
      homeRoot: sharedRoot,
      sessionRoot: sharedRoot,
    });
    expect(sessionParamsMatchIsolation({ sessionId: "legacy-session" }, sharedIsolation)).toBe(true);
  });

  it("uses per-run isolation for concurrent workspace intent without a durable id", () => {
    expect(resolveK8sRunIsolationIdentity({
      adapterType: "opencode_k8s",
      runId: "run-1",
      agentId: "agent-1",
      statelessPrReview: false,
      isWorkspaceIsolated: true,
      persistedExecutionWorkspaceId: null,
      effectiveMaxConcurrentRuns: 2,
    })).toEqual({
      isolationMode: "run",
      isolationKey: "run:run-1",
      reservationKey: "run:run-1",
    });
  });

  // BLO-31282: the `run:<runId>` isolation *key* is correct for a concurrent
  // agent with no persisted workspace id, but it must not also discard the
  // worktree that was actually cut for the run. Dropping the agent into an empty
  // ephemeral scratch dir is what pushed agents back into the project BASE
  // checkout, which accumulated 32 uncommitted files across three days.
  it("keeps the provisioned worktree as the workspace root under per-run isolation", () => {
    const isolation = buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "claude_k8s",
      runId: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "issue-1",
      statelessPrReview: false,
      executionWorkspace: {
        cwd: "/paperclip/projects/project-1/repo/.paperclip/worktrees/BLO-31282",
        source: "task_session",
        strategy: "git_worktree",
      },
      persistedExecutionWorkspaceId: null,
      effectiveMaxConcurrentRuns: 12,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    });

    // The isolation key stays per-run so concurrent siblings keep independent
    // writer reservations (BLO-16842) -- only the workspace path changes.
    expect(isolation).toMatchObject({
      isolationMode: "run",
      isolationKey: "run:run-1",
      workspaceRoot: "/paperclip/projects/project-1/repo/.paperclip/worktrees/BLO-31282",
      homeRoot: "/runtime-cache/paperclip-runs/run-1/home",
      sessionRoot: "/runtime-cache/paperclip-runs/run-1/session",
      cacheRoot: "/runtime-cache/paperclip-runs/run-1/cache",
    });
    // storage.workspace must track workspaceRoot, or the volume wiring backs a
    // persistent-disk path with ephemeral storage.
    expect(isolation?.storage).toEqual({
      workspace: "persistent",
      home: "ephemeral",
      session: "ephemeral",
      cache: "ephemeral",
    });
  });

  // BLO-31282 review follow-up: the tests above go through the
  // `...FromWorkspace` test fixture, which derives the identity from raw
  // workspace inputs using the broader `mode OR task_session OR git_worktree`
  // reading. Production never does that -- `dispatchHeartbeatRun` resolves the
  // identity itself, with the narrower `isWorkspaceIsolated:
  // workspaceIsolationRequested` (mode only), and hands it straight to
  // `buildK8sRunIsolationDescriptor`. Call the real function here so the
  // shipping path is pinned explicitly and a future change to either reading
  // cannot silently stop covering it. (BLO-31443 moved the broad reading out of
  // production and into the fixture for exactly this reason.)
  const buildPrecomputedIdentityDescriptor = () =>
    buildK8sRunIsolationDescriptor({
      runId: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "issue-1",
      statelessPrReview: false,
      executionWorkspace: {
        cwd: "/paperclip/projects/project-1/repo/.paperclip/worktrees/BLO-31282",
        strategy: "git_worktree",
      },
      persistedExecutionWorkspaceId: null,
      // Exactly what dispatch hands in when it planned no workspace id.
      isolationIdentity: { isolationMode: "run", isolationKey: "run:run-1" },
    });

  it("keeps the provisioned worktree when the isolation identity is precomputed by dispatch", () => {
    const isolation = buildPrecomputedIdentityDescriptor();
    expect(isolation).toMatchObject({
      isolationMode: "run",
      isolationKey: "run:run-1",
      workspaceRoot: "/paperclip/projects/project-1/repo/.paperclip/worktrees/BLO-31282",
    });
    expect(isolation?.storage.workspace).toBe("persistent");
    // BLO-31443: keeping the *workspace* persistent must not leak into the
    // sibling storage classes. `usesEphemeralWorkspace` has exactly two
    // readers in the descriptor — `workspaceRoot` and `storage.workspace`,
    // deliberately coupled so the mount tracks the path — and within
    // `storage` it is read by `workspace` alone. So widening that predicate
    // cannot move these three: `home` and `session` take the local
    // `persistent` const, `cache` keys off `isolationMode === "shared"`.
    // That is exactly why they are asserted here — they are the containment
    // check on the line above, pinning that the persistence stayed where it
    // was put rather than spreading. Moving any of them would take a
    // different edit, in a different expression.
    expect(isolation?.storage.home).toBe("ephemeral");
    expect(isolation?.storage.session).toBe("ephemeral");
    expect(isolation?.storage.cache).toBe("ephemeral");
  });

  // BLO-31443: a DIFFERENT invariant from the storage classes above, split out
  // so a failure here is not misread as the widening regression. The split is
  // NOT about which predicate is consulted — the two readers of
  // `usesEphemeralWorkspace` are `workspaceRoot` and `storage.workspace`, and
  // neither the storage trio above nor the two roots below is one of them, so
  // both groups are equally immune to that widening. It is about which
  // PROPERTY is pinned: above, the storage *class* attached to each root;
  // here, the ephemeral root LAYOUT. Both derive from `isolationMode`, and a
  // layout change is worth catching on its own rather than as a confusing
  // second failure in the storage test.
  it("keeps the sibling roots under the per-run ephemeral root when the worktree is pinned", () => {
    const isolation = buildPrecomputedIdentityDescriptor();
    expect(isolation?.homeRoot).toBe("/runtime-cache/paperclip-runs/run-1/home");
    expect(isolation?.sessionRoot).toBe("/runtime-cache/paperclip-runs/run-1/session");
  });

  // BLO-31282: workspace *intent* is not evidence a worktree exists. A project
  // configured `isolated_workspace` whose strategy realizes to `project_primary`
  // has `cwd` pointing at the BASE checkout, so keying the workspace path off
  // the mode would route every such run into the base deterministically.
  it("stays ephemeral when isolated_workspace intent realized as the base checkout", () => {
    const isolation = buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "claude_k8s",
      runId: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "issue-1",
      statelessPrReview: false,
      executionWorkspace: {
        cwd: "/paperclip/projects/project-1/repo",
        source: "task_session",
        strategy: "project_primary",
      },
      persistedExecutionWorkspaceId: null,
      effectiveMaxConcurrentRuns: 12,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    });

    expect(isolation).toMatchObject({
      isolationMode: "run",
      workspaceRoot: "/runtime-cache/paperclip-runs/run-1/workspace",
    });
    expect(isolation?.storage.workspace).toBe("ephemeral");
  });

  // BLO-31282: a stateless PR review is forced to `run` isolation ahead of any
  // persisted workspace and must stay fully ephemeral even though its realized
  // strategy is `git_worktree`.
  it("keeps a stateless PR review ephemeral despite a realized git worktree", () => {
    const isolation = buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "claude_k8s",
      runId: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "pr-review-42",
      statelessPrReview: true,
      executionWorkspace: {
        cwd: "/paperclip/worktrees/pr-42",
        source: "task_session",
        strategy: "git_worktree",
      },
      persistedExecutionWorkspaceId: "execution-workspace-1",
      effectiveMaxConcurrentRuns: 12,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    });

    expect(isolation).toMatchObject({
      isolationMode: "run",
      workspaceRoot: "/runtime-cache/paperclip-runs/run-1/workspace",
    });
    expect(isolation?.storage.workspace).toBe("ephemeral");
  });

  it("removes user-controlled mutable paths before K8s adapter dispatch", () => {
    expect(stripK8sIsolationOwnedEnv({
      env: {
        API_TOKEN: "preserved",
        HOME: "/paperclip/shared-home",
        XDG_CACHE_HOME: "/paperclip/shared-cache",
        GOCACHE: "/paperclip/shared-go-cache",
        TMPDIR: "/paperclip/shared-tmp",
        GIT_INDEX_FILE: "/paperclip/sibling/.git/index",
        GIT_WORK_TREE: "/paperclip/sibling",
      },
    }, isolation)).toEqual({
      env: { API_TOKEN: "preserved" },
    });
  });

  it("preserves fixed Cargo paths only on a Pod's ephemeral cache volume", () => {
    const env = {
      API_TOKEN: "preserved",
      CARGO_HOME: "/runtime-cache/cargo",
      CARGO_TARGET_DIR: "/runtime-cache/cargo-target",
      HOME: "/paperclip/shared-home",
    };
    const podIsolation = { ...isolation, cacheRoot: "/runtime-cache/paperclip-runs/run-1/cache" };
    expect(stripK8sIsolationOwnedEnv({ env }, podIsolation).env).toEqual({
      API_TOKEN: "preserved",
      CARGO_HOME: "/runtime-cache/cargo",
      CARGO_TARGET_DIR: "/runtime-cache/cargo-target",
    });
    for (const unsafeIsolation of [
      isolation,
      { ...podIsolation, storage: { ...podIsolation.storage, cache: "persistent" as const } },
    ]) {
      expect(stripK8sIsolationOwnedEnv({ env }, unsafeIsolation).env).toEqual({ API_TOKEN: "preserved" });
    }
    for (const value of ["/paperclip/shared", "/runtime-cache/cargo/../other", "/runtime-cache/cargo-other"]) {
      expect(stripK8sIsolationOwnedEnv({ env: { CARGO_HOME: value } }, podIsolation).env).toEqual({});
    }
    for (const value of ["/paperclip/project/target", "/runtime-cache/cargo-target/../other", "/runtime-cache/cargo-target-other"]) {
      expect(stripK8sIsolationOwnedEnv({ env: { CARGO_TARGET_DIR: value } }, podIsolation).env).toEqual({});
    }
  });

  it("builds fully ephemeral run isolation metadata for stateless PR reviews", () => {
    expect(
      buildK8sRunIsolationDescriptorFromWorkspace({
        adapterType: "opencode_k8s",
        runId: "run-1",
        companyId: "company-1",
        agentId: "agent-1",
        taskKey: "pr-review-42",
        statelessPrReview: true,
        executionWorkspace: {
          cwd: "/paperclip/worktrees/pr-42",
          source: "task_session",
          strategy: "git_worktree",
        },
        persistedExecutionWorkspaceId: "execution-workspace-1",
        effectiveExecutionWorkspaceMode: "isolated_workspace",
      }),
    ).toEqual({
      isolationMode: "run",
      isolationKey: "run:run-1",
      workspaceRoot: "/runtime-cache/paperclip-runs/run-1/workspace",
      homeRoot: "/runtime-cache/paperclip-runs/run-1/home",
      sessionRoot: "/runtime-cache/paperclip-runs/run-1/session",
      cacheRoot: "/runtime-cache/paperclip-runs/run-1/cache",
      tmpRoot: "/runtime-cache/t/cef38b0fc7db4161",
      storage: {
        workspace: "ephemeral",
        home: "ephemeral",
        session: "ephemeral",
        cache: "ephemeral",
      },
      sessionScope: {
        taskKey: "pr-review-42",
        isolationKey: "run:run-1",
      },
    });
  });

  it("does not reuse a stateless PR review session across heartbeat runs", () => {
    const buildRunIsolation = (runId: string) => buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "claude_k8s",
      runId,
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "pr-review-42",
      statelessPrReview: true,
      executionWorkspace: {
        cwd: "/paperclip/worktrees/pr-42",
        source: "task_session",
        strategy: "git_worktree",
      },
      persistedExecutionWorkspaceId: "execution-workspace-1",
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    });
    const firstRun = buildRunIsolation("run-1");
    const secondRun = buildRunIsolation("run-2");

    expect(firstRun?.isolationKey).toBe("run:run-1");
    expect(secondRun?.isolationKey).toBe("run:run-2");
    expect(
      sessionParamsMatchIsolation(
        scopeSessionParamsToIsolation({ sessionId: "session-1" }, firstRun),
        secondRun,
      ),
    ).toBe(false);
  });

  it("gives concurrent stateless runs disjoint mutable roots on shared RWX storage", () => {
    const buildRunIsolation = (runId: string) => buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "opencode_k8s",
      runId,
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "pr-review-42",
      statelessPrReview: true,
      executionWorkspace: {
        cwd: "/paperclip/worktrees/pr-42",
        source: "task_session",
        strategy: "git_worktree",
      },
      persistedExecutionWorkspaceId: "execution-workspace-1",
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    });
    const firstRun = buildRunIsolation("run-1");
    const secondRun = buildRunIsolation("run-2");

    expect(firstRun).not.toBeNull();
    expect(secondRun).not.toBeNull();
    expect(firstRun?.storage).toEqual({
      workspace: "ephemeral",
      home: "ephemeral",
      session: "ephemeral",
      cache: "ephemeral",
    });
    const firstRoots = new Set([
      firstRun!.workspaceRoot,
      firstRun!.homeRoot,
      firstRun!.sessionRoot,
      firstRun!.cacheRoot,
      firstRun!.tmpRoot,
    ]);
    const secondRoots = [
      secondRun!.workspaceRoot,
      secondRun!.homeRoot,
      secondRun!.sessionRoot,
      secondRun!.cacheRoot,
      secondRun!.tmpRoot,
    ];
    expect(secondRoots.every((root) => !firstRoots.has(root))).toBe(true);
  });

  it("reuses the durable workspace and session scope across heartbeat runs", () => {
    const buildWorkspaceIsolation = (runId: string) => buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "opencode_k8s",
      runId,
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "issue-1",
      statelessPrReview: false,
      executionWorkspace: {
        cwd: "/paperclip/worktrees/issue-1",
        source: "task_session",
        strategy: "git_worktree",
      },
      persistedExecutionWorkspaceId: "execution-workspace-1",
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    });

    const firstRun = buildWorkspaceIsolation("run-1");
    const resumedRun = buildWorkspaceIsolation("run-2");
    expect(resumedRun?.isolationKey).toBe(firstRun?.isolationKey);
    expect(resumedRun?.workspaceRoot).toBe(firstRun?.workspaceRoot);
    expect(resumedRun?.sessionRoot).toBe(firstRun?.sessionRoot);
    expect(
      sessionParamsMatchIsolation(
        scopeSessionParamsToIsolation({ sessionId: "session-1" }, firstRun),
        resumedRun,
      ),
    ).toBe(true);
  });

  it("falls back to serialized shared mode when an isolated workspace has no durable id", () => {
    expect(buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "opencode_k8s",
      runId: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "issue-1",
      statelessPrReview: false,
      executionWorkspace: {
        cwd: "/paperclip/worktrees/unknown",
        source: "task_session",
        strategy: "git_worktree",
      },
      persistedExecutionWorkspaceId: null,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    })).toMatchObject({
      isolationMode: "shared",
      isolationKey: "agent-shared:agent-1",
    });
  });

  it("builds shared isolation metadata for shared K8s adapters", () => {
    expect(
      buildK8sRunIsolationDescriptorFromWorkspace({
        adapterType: "claude_k8s",
        runId: "run-1",
        companyId: "company-1",
        agentId: "agent-1",
        taskKey: "issue-1",
        statelessPrReview: false,
        executionWorkspace: {
          cwd: "/tmp/shared-workspace",
          source: "project_primary",
          strategy: "project_primary",
        },
        effectiveExecutionWorkspaceMode: "shared_workspace",
      }),
    ).toMatchObject({
      isolationMode: "shared",
      isolationKey: "agent-shared:agent-1",
      workspaceRoot: "/tmp/shared-workspace",
      sessionScope: {
        taskKey: "issue-1",
        isolationKey: "agent-shared:agent-1",
      },
    });
  });

  it("stamps persisted session params with the isolation key", () => {
    expect(scopeSessionParamsToIsolation({ sessionId: "session-1" }, isolation)).toEqual({
      sessionId: "session-1",
      paperclipIsolationKey: isolation.isolationKey,
    });
  });

  it("rejects legacy session params without an isolation key for isolated workspaces", () => {
    expect(sessionParamsMatchIsolation({ sessionId: "session-1" }, isolation)).toBe(false);
  });

  it("allows legacy session params without an isolation key for shared workspaces", () => {
    expect(
      sessionParamsMatchIsolation(
        { sessionId: "session-1" },
        {
          ...isolation,
          isolationMode: "shared",
          isolationKey: "agent-shared:agent-1",
          sessionScope: {
            taskKey: "issue-1",
            isolationKey: "agent-shared:agent-1",
          },
        },
      ),
    ).toBe(true);
  });

  it("rejects saved session params from another isolation workspace", () => {
    expect(
      sessionParamsMatchIsolation(
        {
          sessionId: "session-1",
          paperclipIsolationKey: "workspace:workspace-2",
        },
        isolation,
      ),
    ).toBe(false);
  });

  it("logs scheduler-side K8s guard decisions with bounded isolation fields", () => {
    const spy = vi.spyOn(logger, "info").mockImplementation(() => {});
    const workspaceIsolation = buildK8sRunIsolationDescriptorFromWorkspace({
      adapterType: "opencode_k8s",
      runId: "run-1",
      companyId: "company-1",
      agentId: "agent-1",
      taskKey: "issue-1",
      statelessPrReview: false,
      executionWorkspace: {
        cwd: "/tmp/workspace-1",
        source: "task_session",
        strategy: "git_worktree",
      },
      persistedExecutionWorkspaceId: "execution-workspace-1",
      effectiveExecutionWorkspaceMode: "isolated_workspace",
    });
    expect(workspaceIsolation).not.toBeNull();

    logK8sGuardDecision({
      decision: "allowed",
      isolation: workspaceIsolation,
      sessionId: "session-1",
      agentId: "agent-1",
      runId: "run-1",
    });
    logK8sGuardDecision({
      decision: "reattached",
      isolation: workspaceIsolation,
      sessionId: "session-1",
      agentId: "agent-1",
      runId: "run-1",
    });
    logK8sGuardDecision({
      decision: "requeued",
      reason: "isolation_mismatch",
      isolation: workspaceIsolation,
      sessionId: "session-2",
      agentId: "agent-1",
      runId: "run-1",
    });
    logK8sGuardDecision({
      decision: "blocked",
      reason: "unknown_isolation_blocked",
      isolation: null,
      taskKey: "issue-1",
      sessionId: "session-3",
      agentId: "agent-1",
      runId: "run-1",
    });

    const payloads = spy.mock.calls.map(([fields]) => fields as Record<string, unknown>);
    expect(payloads).toEqual([
      expect.objectContaining({
        event: "k8s_guard_decision",
        decision: "allowed",
        isolation_mode: "workspace",
        isolation_key: "workspace:execution-workspace-1",
        task_key: "issue-1",
        session_id: "session-1",
        agent_id: "agent-1",
        run_id: "run-1",
      }),
      expect.objectContaining({
        event: "k8s_guard_decision",
        decision: "reattached",
        isolation_mode: "workspace",
        isolation_key: "workspace:execution-workspace-1",
        task_key: "issue-1",
        session_id: "session-1",
      }),
      expect.objectContaining({
        event: "k8s_guard_decision",
        decision: "requeued",
        reason: "isolation_mismatch",
        isolation_mode: "workspace",
        isolation_key: "workspace:execution-workspace-1",
        task_key: "issue-1",
        session_id: "session-2",
      }),
      expect.objectContaining({
        event: "k8s_guard_decision",
        decision: "blocked",
        reason: "unknown_isolation_blocked",
        isolation_mode: "unknown",
        isolation_key: null,
        task_key: "issue-1",
        session_id: "session-3",
      }),
    ]);
    expect(KNOWN_ISOLATION_MODES).toContain(payloads[0]?.isolation_mode);
  });

  it("normalizes malformed scheduler isolation modes before logging", () => {
    const spy = vi.spyOn(logger, "info").mockImplementation(() => {});
    const malformedIsolation = {
      ...isolation,
      isolationMode: "workspace:company-1:agent-1:bad-high-card-mode" as never,
    };

    logK8sGuardDecision({
      decision: "allowed",
      isolation: malformedIsolation,
      sessionId: "session-1",
      agentId: "agent-1",
      runId: "run-1",
    });

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "k8s_guard_decision",
        decision: "allowed",
        isolation_mode: "unknown",
        isolation_key: "workspace:workspace-1",
        task_key: "issue-1",
        session_id: "session-1",
      }),
      "k8s guard decision",
    );
  });

  it("normalizes missing scheduler isolation modes before logging", () => {
    const spy = vi.spyOn(logger, "info").mockImplementation(() => {});
    const missingModeIsolation = {
      ...isolation,
      // Bypass the descriptor's required-mode invariant to exercise runtime normalization.
      isolationMode: undefined as never,
    };

    logK8sGuardDecision({
      decision: "allowed",
      isolation: missingModeIsolation,
      sessionId: "session-1",
      agentId: "agent-1",
      runId: "run-1",
    });

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "k8s_guard_decision",
        decision: "allowed",
        isolation_mode: "unknown",
        isolation_key: "workspace:workspace-1",
        task_key: "issue-1",
        session_id: "session-1",
      }),
      "k8s guard decision",
    );
  });
});

describe("deriveTaskKeyWithHeartbeatFallback", () => {
  it("returns explicit taskKey when present", () => {
    expect(deriveTaskKeyWithHeartbeatFallback({ taskKey: "issue-123" }, null)).toBe("issue-123");
  });

  it("returns explicit issueId when no taskKey", () => {
    expect(deriveTaskKeyWithHeartbeatFallback({ issueId: "issue-456" }, null)).toBe("issue-456");
  });

  it("returns __heartbeat__ for timer wakes with no explicit key", () => {
    expect(deriveTaskKeyWithHeartbeatFallback({ wakeSource: "timer" }, null)).toBe("__heartbeat__");
  });

  it("prefers explicit key over heartbeat fallback even on timer wakes", () => {
    expect(
      deriveTaskKeyWithHeartbeatFallback({ wakeSource: "timer", taskKey: "issue-789" }, null),
    ).toBe("issue-789");
  });

  it("returns null for non-timer wakes with no explicit key", () => {
    expect(deriveTaskKeyWithHeartbeatFallback({ wakeSource: "on_demand" }, null)).toBeNull();
  });

  it("returns null for empty context", () => {
    expect(deriveTaskKeyWithHeartbeatFallback({}, null)).toBeNull();
  });
});

describe("comment wake batching", () => {
  it("preserves ordered wake comment ids when coalescing queued follow-up wakes", () => {
    const merged = mergeCoalescedContextSnapshot(
      {
        issueId: "issue-1",
        wakeReason: "issue_commented",
        wakeCommentId: "comment-1",
        wakeCommentIds: ["comment-1"],
        paperclipWake: {
          latestCommentId: "comment-1",
        },
      },
      {
        issueId: "issue-1",
        wakeReason: "issue_commented",
        wakeCommentId: "comment-2",
      },
    );

    expect(extractWakeCommentIds(merged)).toEqual(["comment-1", "comment-2"]);
    expect(merged.commentId).toBe("comment-2");
    expect(merged.wakeCommentId).toBe("comment-2");
    expect(merged.paperclipWake).toBeUndefined();
  });

  it("keeps forceFreshSession sticky once any coalesced wake requests it", () => {
    const merged = mergeCoalescedContextSnapshot(
      {
        issueId: "issue-1",
        forceFreshSession: true,
      },
      {
        issueId: "issue-1",
        forceFreshSession: false,
      },
    );

    expect(merged.forceFreshSession).toBe(true);
  });
});

describe("buildExplicitResumeSessionOverride", () => {
  it("reuses saved task session params when they belong to the selected failed run", () => {
    const result = buildExplicitResumeSessionOverride({
      resumeFromRunId: "run-1",
      resumeRunSessionIdBefore: "session-before",
      resumeRunSessionIdAfter: "session-after",
      taskSession: {
        sessionParamsJson: {
          sessionId: "session-after",
          cwd: "/tmp/project",
        },
        sessionDisplayId: "session-after",
        lastRunId: "run-1",
      },
      sessionCodec: codexSessionCodec,
    });

    expect(result).toEqual({
      sessionDisplayId: "session-after",
      sessionParams: {
        sessionId: "session-after",
        cwd: "/tmp/project",
      },
    });
  });

  it("falls back to the selected run session id when no matching task session params are available", () => {
    const result = buildExplicitResumeSessionOverride({
      resumeFromRunId: "run-1",
      resumeRunSessionIdBefore: "session-before",
      resumeRunSessionIdAfter: "session-after",
      taskSession: {
        sessionParamsJson: {
          sessionId: "other-session",
          cwd: "/tmp/project",
        },
        sessionDisplayId: "other-session",
        lastRunId: "run-2",
      },
      sessionCodec: codexSessionCodec,
    });

    expect(result).toEqual({
      sessionDisplayId: "session-after",
      sessionParams: {
        sessionId: "session-after",
      },
    });
  });

  it("does not synthesize Hermes resume params from a truncated display id", () => {
    const result = buildExplicitResumeSessionOverride({
      adapterType: "hermes_local",
      resumeFromRunId: "run-1",
      resumeRunSessionIdBefore: null,
      resumeRunSessionIdAfter: "20260601_141558_",
      taskSession: {
        sessionParamsJson: {
          sessionId: "20260601_141000_c861e4",
        },
        sessionDisplayId: "20260601_141000_",
        lastRunId: "run-2",
      },
      sessionCodec: truncatingHermesSessionCodec,
    });

    expect(result).toBeNull();
  });

  it("uses validated Hermes run result params before truncated display ids", () => {
    const result = buildExplicitResumeSessionOverride({
      adapterType: "hermes_local",
      resumeFromRunId: "run-1",
      resumeRunSessionIdBefore: null,
      resumeRunSessionIdAfter: "20260601_141558_",
      resumeRunSessionParams: {
        sessionId: "20260601_141558_c861e4",
      },
      taskSession: null,
      sessionCodec: truncatingHermesSessionCodec,
    });

    expect(result).toEqual({
      sessionDisplayId: "20260601_141558_c861e4",
      sessionParams: {
        sessionId: "20260601_141558_c861e4",
      },
    });
  });

  it("keeps Hermes run result params and display id together when falling back from a prior session", () => {
    const result = buildExplicitResumeSessionOverride({
      adapterType: "hermes_local",
      resumeFromRunId: "run-1",
      resumeRunSessionIdBefore: "20260601_140000_old123",
      resumeRunSessionIdAfter: "20260601_141558_",
      resumeRunSessionParams: {
        sessionId: "20260601_141558_c861e4",
      },
      taskSession: null,
      sessionCodec: truncatingHermesSessionCodec,
    });

    expect(result).toEqual({
      sessionDisplayId: "20260601_141558_c861e4",
      sessionParams: {
        sessionId: "20260601_141558_c861e4",
      },
    });
  });

  it("ignores invalid Hermes run result params", () => {
    const result = buildExplicitResumeSessionOverride({
      adapterType: "hermes_local",
      resumeFromRunId: "run-1",
      resumeRunSessionIdBefore: null,
      resumeRunSessionIdAfter: "20260601_141558_",
      resumeRunSessionParams: {
        sessionId: "from",
      },
      taskSession: null,
      sessionCodec: truncatingHermesSessionCodec,
    });

    expect(result).toBeNull();
  });

  it("keeps full Hermes task-session params even when the saved display id is truncated", () => {
    const result = buildExplicitResumeSessionOverride({
      adapterType: "hermes_local",
      resumeFromRunId: "run-1",
      resumeRunSessionIdBefore: null,
      resumeRunSessionIdAfter: "20260601_141558_",
      taskSession: {
        sessionParamsJson: {
          sessionId: "20260601_141558_c861e4",
        },
        sessionDisplayId: "20260601_141558_",
        lastRunId: "run-1",
      },
      sessionCodec: truncatingHermesSessionCodec,
    });

    expect(result).toEqual({
      sessionDisplayId: "20260601_141558_c861e4",
      sessionParams: {
        sessionId: "20260601_141558_c861e4",
      },
    });
  });

  it("falls back from a poisoned Hermes session-after value to a valid session-before value", () => {
    const result = buildExplicitResumeSessionOverride({
      adapterType: "hermes_local",
      resumeFromRunId: "run-1",
      resumeRunSessionIdBefore: "20260601_141558_c861e4",
      resumeRunSessionIdAfter: "from",
      taskSession: null,
      sessionCodec: hermesSessionCodec,
    });

    expect(result).toEqual({
      sessionDisplayId: "20260601_141558_c861e4",
      sessionParams: {
        sessionId: "20260601_141558_c861e4",
      },
    });
  });
});

describe("resolveNextSessionState", () => {
  it("preserves previous valid Hermes session state when failed adapter output reports prose tokens", () => {
    const result = resolveNextSessionState({
      adapterType: "hermes_local",
      codec: truncatingHermesSessionCodec,
      adapterResult: {
        exitCode: 1,
        signal: null,
        timedOut: false,
        sessionParams: {
          sessionId: "from",
        },
        sessionId: "from",
        sessionDisplayId: "from",
        errorMessage: "Session not found: 20260601_141558_",
      },
      outcome: "failed",
      previousParams: {
        sessionId: "20260601_141558_c861e4",
      },
      previousDisplayId: "20260601_141558_c861e4",
      previousLegacySessionId: "20260601_141558_c861e4",
    });

    expect(result).toEqual({
      params: {
        sessionId: "20260601_141558_c861e4",
      },
      displayId: "20260601_141558_c861e4",
      legacySessionId: "20260601_141558_c861e4",
    });
  });

  it("drops poisoned previous Hermes session state instead of passing it to the next run", () => {
    const result = resolveNextSessionState({
      adapterType: "hermes_local",
      codec: truncatingHermesSessionCodec,
      adapterResult: {
        exitCode: 1,
        signal: null,
        timedOut: false,
        sessionId: "from",
        sessionDisplayId: "from",
        errorMessage: "Session not found: from",
      },
      outcome: "failed",
      previousParams: {
        sessionId: "from",
      },
      previousDisplayId: "from",
      previousLegacySessionId: "from",
    });

    expect(result).toEqual({
      params: null,
      displayId: null,
      legacySessionId: null,
    });
  });

  it("derives Hermes display state from canonical params instead of adapter-truncated display ids", () => {
    const result = resolveNextSessionState({
      adapterType: "hermes_local",
      codec: truncatingHermesSessionCodec,
      adapterResult: {
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionParams: {
          sessionId: "20260601_141558_c861e4",
        },
        sessionDisplayId: "20260601_141558_",
      },
      outcome: "succeeded",
      previousParams: null,
      previousDisplayId: null,
      previousLegacySessionId: null,
    });

    expect(result).toEqual({
      params: {
        sessionId: "20260601_141558_c861e4",
      },
      displayId: "20260601_141558_c861e4",
      legacySessionId: "20260601_141558_c861e4",
    });
  });

  it("uses one canonical Hermes explicit session candidate instead of mixing valid and invalid fields", () => {
    const result = resolveNextSessionState({
      adapterType: "hermes_local",
      codec: truncatingHermesSessionCodec,
      adapterResult: {
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionParams: {
          sessionId: "from",
        },
        sessionId: "20260601_141558_c861e4",
        sessionDisplayId: "20260601_141558_",
      },
      outcome: "succeeded",
      previousParams: {
        sessionId: "20260601_140000_previous",
      },
      previousDisplayId: "20260601_140000_previous",
      previousLegacySessionId: "20260601_140000_previous",
    });

    expect(result).toEqual({
      params: {
        sessionId: "20260601_141558_c861e4",
      },
      displayId: "20260601_141558_c861e4",
      legacySessionId: "20260601_141558_c861e4",
    });
  });

  it("keeps non-Hermes arbitrary session ids unchanged", () => {
    const result = resolveNextSessionState({
      adapterType: "codex_local",
      codec: codexSessionCodec,
      adapterResult: {
        exitCode: 1,
        signal: null,
        timedOut: false,
        sessionId: "from",
      },
      outcome: "failed",
      previousParams: null,
      previousDisplayId: null,
      previousLegacySessionId: null,
    });

    expect(result.legacySessionId).toBe("from");
  });
});

describe("formatRuntimeWorkspaceWarningLog", () => {
  it("emits informational workspace warnings on stdout", () => {
    expect(formatRuntimeWorkspaceWarningLog("Using fallback workspace")).toEqual({
      stream: "stdout",
      chunk: "[paperclip] Using fallback workspace\n",
    });
  });
});

describe("prioritizeProjectWorkspaceCandidatesForRun", () => {
  it("moves the explicitly selected workspace to the front", () => {
    const rows = [
      { id: "workspace-1", cwd: "/tmp/one" },
      { id: "workspace-2", cwd: "/tmp/two" },
      { id: "workspace-3", cwd: "/tmp/three" },
    ];

    expect(
      prioritizeProjectWorkspaceCandidatesForRun(rows, "workspace-2").map((row) => row.id),
    ).toEqual(["workspace-2", "workspace-1", "workspace-3"]);
  });

  it("keeps the original order when no preferred workspace is selected", () => {
    const rows = [
      { id: "workspace-1" },
      { id: "workspace-2" },
    ];

    expect(
      prioritizeProjectWorkspaceCandidatesForRun(rows, null).map((row) => row.id),
    ).toEqual(["workspace-1", "workspace-2"]);
  });

  it("keeps the original order when the selected workspace is missing", () => {
    const rows = [
      { id: "workspace-1" },
      { id: "workspace-2" },
    ];

    expect(
      prioritizeProjectWorkspaceCandidatesForRun(rows, "workspace-9").map((row) => row.id),
    ).toEqual(["workspace-1", "workspace-2"]);
  });
});

describe("resolveProjectPrimaryWorkspaceId", () => {
  it("prefers the isPrimary-flagged row over creation order", () => {
    expect(
      resolveProjectPrimaryWorkspaceId([
        { id: "ws-old", isPrimary: false },
        { id: "ws-flagged", isPrimary: true },
      ]),
    ).toBe("ws-flagged");
  });

  it("falls back to the earliest-created row when no row is flagged (legacy)", () => {
    expect(
      resolveProjectPrimaryWorkspaceId([{ id: "ws-old" }, { id: "ws-new" }]),
    ).toBe("ws-old");
  });

  it("returns null when the project has no workspaces", () => {
    expect(resolveProjectPrimaryWorkspaceId([])).toBeNull();
  });
});

describe("isNonPrimaryWorkspaceTarget", () => {
  const flaggedRows = [
    { id: "paperclip-primary-ws", isPrimary: true },
    { id: "trafficcontrol-ws", isPrimary: false },
  ];

  it("is true when targeting a non-primary flagged row", () => {
    expect(
      isNonPrimaryWorkspaceTarget({
        preferredProjectWorkspaceId: "trafficcontrol-ws",
        rowsInCreationOrder: flaggedRows,
      }),
    ).toBe(true);
  });

  it("is false when targeting the flagged primary row", () => {
    expect(
      isNonPrimaryWorkspaceTarget({
        preferredProjectWorkspaceId: "paperclip-primary-ws",
        rowsInCreationOrder: flaggedRows,
      }),
    ).toBe(false);
  });

  it("is false when no explicit target is requested", () => {
    expect(
      isNonPrimaryWorkspaceTarget({
        preferredProjectWorkspaceId: null,
        rowsInCreationOrder: flaggedRows,
      }),
    ).toBe(false);
  });

  it("does not false-fail a second isPrimary row when a project has multiple primaries", () => {
    // Edge (a): defensive — a malformed project with two isPrimary rows must not
    // fail loud when an issue legitimately targets the second flagged row.
    expect(
      isNonPrimaryWorkspaceTarget({
        preferredProjectWorkspaceId: "ws-primary-b",
        rowsInCreationOrder: [
          { id: "ws-primary-a", isPrimary: true },
          { id: "ws-primary-b", isPrimary: true },
        ],
      }),
    ).toBe(false);
  });

  it("treats the earliest-created row as primary in a legacy project (no isPrimary flag)", () => {
    // Edge (b): legacy projects predate the flag; the earliest-created row is the
    // de-facto primary, so targeting it is NOT non-primary (AC#3 unchanged).
    expect(
      isNonPrimaryWorkspaceTarget({
        preferredProjectWorkspaceId: "ws-old",
        rowsInCreationOrder: [{ id: "ws-old" }, { id: "ws-new" }],
      }),
    ).toBe(false);
  });

  it("is true for a non-earliest legacy row that is explicitly targeted", () => {
    // The preferred row is present but is NOT row[0] in a legacy project.
    expect(
      isNonPrimaryWorkspaceTarget({
        preferredProjectWorkspaceId: "ws-new",
        rowsInCreationOrder: [{ id: "ws-old" }, { id: "ws-new" }],
      }),
    ).toBe(true);
  });

  it("is true when the targeted workspace is not among the project rows (zero-rows / ghost)", () => {
    // Closes the bypass: a target that resolves to no backing row cannot be the
    // project primary, so it is non-primary and must fail loud.
    expect(
      isNonPrimaryWorkspaceTarget({
        preferredProjectWorkspaceId: "ghost-ws",
        rowsInCreationOrder: [],
      }),
    ).toBe(true);
    expect(
      isNonPrimaryWorkspaceTarget({
        preferredProjectWorkspaceId: "ghost-ws",
        rowsInCreationOrder: [{ id: "paperclip-primary-ws", isPrimary: true }],
      }),
    ).toBe(true);
  });
});

describe("resolveContainedWorkspaceSubpath", () => {
  // BLO-25415: a git_repo workspace may declare a repo-relative cwd such as
  // "packages/iwa". Before the fix that raw string reached fs.stat() and was
  // resolved against the API process's cwd, so the run failed
  // `preferred_workspace_unrealizable` naming a path that looked correct while
  // the real checkout sat on disk untouched.
  it("joins a repo-relative subpath onto the realized checkout", async () => {
    await expect(
      resolveContainedWorkspaceSubpath("/managed/pim-multicast-gateway", "packages/iwa"),
    ).resolves.toBe("/managed/pim-multicast-gateway/packages/iwa");
  });

  it("normalizes redundant segments that stay inside the checkout", async () => {
    await expect(
      resolveContainedWorkspaceSubpath("/managed/repo", "./packages/../packages/iwa"),
    ).resolves.toBe("/managed/repo/packages/iwa");
  });

  it("allows the checkout root itself", async () => {
    await expect(resolveContainedWorkspaceSubpath("/managed/repo", ".")).resolves.toBe("/managed/repo");
  });

  it("refuses a subpath that escapes the checkout", async () => {
    // cwd is operator-supplied config, so traversal must not point a run at an
    // unrelated repo on the shared PVC.
    await expect(resolveContainedWorkspaceSubpath("/managed/repo", "../other-repo")).rejects.toThrow(
      /resolves outside its checkout/,
    );
    await expect(resolveContainedWorkspaceSubpath("/managed/repo", "../../../etc")).rejects.toThrow(
      /resolves outside its checkout/,
    );
  });

  it("refuses a sibling directory sharing the checkout name prefix", async () => {
    // Guards the startsWith() containment check against "/managed/repo-evil"
    // being treated as inside "/managed/repo".
    await expect(resolveContainedWorkspaceSubpath("/managed/repo", "../repo-evil")).rejects.toThrow(
      /resolves outside its checkout/,
    );
  });

  it("refuses a subpath that escapes via a symlink inside the checkout", async () => {
    // The lexical check alone is not enough: the checkout's *contents* are
    // repo-controlled, so a repo carrying `packages/iwa -> /etc` passes
    // path.resolve() and then fs.stat() follows the link, launching the run
    // outside the checkout on a PVC shared with every other repo.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "blo25415-symlink-"));
    try {
      const checkout = path.join(tmp, "repo");
      const outside = path.join(tmp, "outside");
      await fs.mkdir(path.join(checkout, "packages"), { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.symlink(outside, path.join(checkout, "packages", "iwa"));

      await expect(resolveContainedWorkspaceSubpath(checkout, "packages/iwa")).rejects.toThrow(
        /resolves outside its checkout/,
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("allows a symlink that stays inside the checkout", async () => {
    // Only escapes are refused — an in-repo symlink is legitimate.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "blo25415-symlink-ok-"));
    try {
      const checkout = path.join(tmp, "repo");
      await fs.mkdir(path.join(checkout, "packages", "real"), { recursive: true });
      await fs.symlink(path.join(checkout, "packages", "real"), path.join(checkout, "iwa"));

      await expect(resolveContainedWorkspaceSubpath(checkout, "iwa")).resolves.toBe(
        path.join(checkout, "iwa"),
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("allows a subpath when the checkout root itself sits behind a symlink", async () => {
    // The managed dir may be reached through a symlink (e.g. a PVC mount
    // indirection). Resolving root and target independently keeps that from
    // failing containment for a perfectly legitimate subpath.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "blo25415-symlink-root-"));
    try {
      const realCheckout = path.join(tmp, "real-repo");
      const linkedCheckout = path.join(tmp, "linked-repo");
      await fs.mkdir(path.join(realCheckout, "packages", "iwa"), { recursive: true });
      await fs.symlink(realCheckout, linkedCheckout);

      await expect(resolveContainedWorkspaceSubpath(linkedCheckout, "packages/iwa")).resolves.toBe(
        path.join(linkedCheckout, "packages", "iwa"),
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("resolveRepoRelativeWorkspaceCwd", () => {
  // BLO-25415: only a repo-backed workspace has a checkout for a relative cwd
  // to be relative to. Redirecting other source types into a managed checkout
  // dir would change their meaning — and, via ensureManagedProjectWorkspace's
  // repoUrl-less branch, mkdir an empty directory on the shared PVC that the
  // subsequent stat can never satisfy.
  const repoUrl = "https://github.com/Blockcast/pim-multicast-gateway.git";

  it("returns the subpath for a repo-backed workspace with a relative cwd", () => {
    expect(
      resolveRepoRelativeWorkspaceCwd({ cwd: "packages/iwa", sourceType: "git_repo", repoUrl }),
    ).toBe("packages/iwa");
  });

  it("accepts a repo-backed workspace whose source_type is not the canonical spelling", () => {
    // source_type is an unconstrained text column; production carries a "git"
    // row. An allowlist keyed on "git_repo" would silently skip it.
    expect(resolveRepoRelativeWorkspaceCwd({ cwd: "packages/iwa", sourceType: "git", repoUrl })).toBe(
      "packages/iwa",
    );
  });

  it("leaves an absolute cwd untouched", () => {
    expect(
      resolveRepoRelativeWorkspaceCwd({ cwd: "/managed/repo/packages/iwa", sourceType: "git_repo", repoUrl }),
    ).toBeNull();
  });

  it("leaves an empty cwd and the repo-only sentinel untouched", () => {
    expect(resolveRepoRelativeWorkspaceCwd({ cwd: null, sourceType: "git_repo", repoUrl })).toBeNull();
    expect(
      resolveRepoRelativeWorkspaceCwd({ cwd: "/__paperclip_repo_only__", sourceType: "git_repo", repoUrl }),
    ).toBeNull();
  });

  it("leaves a relative local_path / non_git_path / remote_managed cwd untouched", () => {
    // These own their cwd outright — they must keep the prior semantics rather
    // than being redirected into a managed checkout.
    for (const sourceType of ["local_path", "non_git_path", "remote_managed"]) {
      expect(resolveRepoRelativeWorkspaceCwd({ cwd: "packages/iwa", sourceType, repoUrl })).toBeNull();
    }
  });

  it("leaves a relative cwd untouched when the workspace has no repo", () => {
    // Nothing for the path to be relative to; taking the managed-checkout
    // branch would create an empty directory and still fail the stat.
    expect(
      resolveRepoRelativeWorkspaceCwd({ cwd: "packages/iwa", sourceType: "git_repo", repoUrl: null }),
    ).toBeNull();
  });
});

describe("evaluatePreferredProjectWorkspaceRealization", () => {
  it("fails loud when an unrealized non-primary workspace is explicitly targeted", () => {
    // Mirrors BLO-8154: issue targets the trafficcontrol workspace but only the
    // paperclip primary checkout exists on disk, so realization cannot satisfy it.
    const failure = evaluatePreferredProjectWorkspaceRealization({
      preferredProjectWorkspaceId: "trafficcontrol-ws",
      primaryProjectWorkspaceId: "paperclip-primary-ws",
      targetsNonPrimary: true,
      preferredWorkspaceRealized: false,
      reason: `Selected project workspace path "/managed/trafficcontrol" is not available yet.`,
    });

    expect(failure).toEqual({
      kind: "preferred_project_workspace_unrealizable",
      preferredProjectWorkspaceId: "trafficcontrol-ws",
      primaryProjectWorkspaceId: "paperclip-primary-ws",
      reason: `Selected project workspace path "/managed/trafficcontrol" is not available yet.`,
    });
  });

  it("supplies a default reason when none is provided", () => {
    const failure = evaluatePreferredProjectWorkspaceRealization({
      preferredProjectWorkspaceId: "trafficcontrol-ws",
      primaryProjectWorkspaceId: "paperclip-primary-ws",
      targetsNonPrimary: true,
      preferredWorkspaceRealized: false,
      reason: null,
    });

    expect(failure?.reason).toBe(
      `Selected project workspace "trafficcontrol-ws" could not be realized for this run.`,
    );
  });

  it("does not fail when the targeted non-primary workspace was realized", () => {
    expect(
      evaluatePreferredProjectWorkspaceRealization({
        preferredProjectWorkspaceId: "trafficcontrol-ws",
        primaryProjectWorkspaceId: "paperclip-primary-ws",
        targetsNonPrimary: true,
        preferredWorkspaceRealized: true,
        reason: null,
      }),
    ).toBeNull();
  });

  it("preserves legacy fallback behavior when the target is the project-primary workspace", () => {
    // AC#3: requests that do not target a non-primary source are unaffected,
    // even when realization falls back.
    expect(
      evaluatePreferredProjectWorkspaceRealization({
        preferredProjectWorkspaceId: "paperclip-primary-ws",
        primaryProjectWorkspaceId: "paperclip-primary-ws",
        targetsNonPrimary: false,
        preferredWorkspaceRealized: false,
        reason: "fallback path used",
      }),
    ).toBeNull();
  });

  it("preserves legacy fallback behavior when no workspace is explicitly targeted", () => {
    expect(
      evaluatePreferredProjectWorkspaceRealization({
        preferredProjectWorkspaceId: null,
        primaryProjectWorkspaceId: "paperclip-primary-ws",
        targetsNonPrimary: false,
        preferredWorkspaceRealized: false,
        reason: "fallback path used",
      }),
    ).toBeNull();
  });
});

describe("parseSessionCompactionPolicy", () => {
  it("disables Paperclip-managed rotation by default for codex and claude local", () => {
    expect(parseSessionCompactionPolicy(buildAgent("codex_local"))).toEqual({
      enabled: true,
      maxSessionRuns: 0,
      maxRawInputTokens: 0,
      maxSessionAgeHours: 0,
      maxConsecutiveFailedResumes: 0,
    });
    expect(parseSessionCompactionPolicy(buildAgent("claude_local"))).toEqual({
      enabled: true,
      maxSessionRuns: 0,
      maxRawInputTokens: 0,
      maxSessionAgeHours: 0,
      maxConsecutiveFailedResumes: 0,
    });
  });

  it("keeps conservative defaults for adapters without confirmed native compaction", () => {
    expect(parseSessionCompactionPolicy(buildAgent("cursor"))).toEqual({
      enabled: true,
      maxSessionRuns: 200,
      maxRawInputTokens: 2_000_000,
      maxSessionAgeHours: 72,
      maxConsecutiveFailedResumes: 3,
    });
    expect(parseSessionCompactionPolicy(buildAgent("opencode_local"))).toEqual({
      enabled: true,
      maxSessionRuns: 200,
      maxRawInputTokens: 2_000_000,
      maxSessionAgeHours: 72,
      maxConsecutiveFailedResumes: 3,
    });
  });

  it("lets explicit agent overrides win over adapter defaults", () => {
    expect(
      parseSessionCompactionPolicy(
        buildAgent("codex_local", {
          heartbeat: {
            sessionCompaction: {
              maxSessionRuns: 25,
              maxRawInputTokens: 500_000,
            },
          },
        }),
      ),
    ).toEqual({
      enabled: true,
      maxSessionRuns: 25,
      maxRawInputTokens: 500_000,
      maxSessionAgeHours: 0,
      maxConsecutiveFailedResumes: 0,
    });
  });

  it("lets an explicit maxConsecutiveFailedResumes override win over the adapter default", () => {
    expect(
      parseSessionCompactionPolicy(
        buildAgent("codex_local", {
          heartbeat: { sessionCompaction: { maxConsecutiveFailedResumes: 5 } },
        }),
      ),
    ).toEqual({
      enabled: true,
      maxSessionRuns: 0,
      maxRawInputTokens: 0,
      maxSessionAgeHours: 0,
      maxConsecutiveFailedResumes: 5,
    });
  });
});

// BLO-19063: the reuse path is the half of per-run isolation that PR #1143 did
// not close. #1143 derives a run-scoped branch inside realizeExecutionWorkspace;
// heartbeat then pins the issue to `reuse_existing`, and the restore path never
// calls realize again. So the run token got derived once and frozen, and every
// later run of that issue silently landed back in the first run's tree while the
// config still read as per-run isolation.
describe("BLO-19063 per_run scope refuses workspace restore", () => {
  const perRunStrategy = { type: "git_worktree" as const, runScope: "per_run" as const };
  const perIssueStrategy = { type: "git_worktree" as const, runScope: "per_issue" as const };
  const perRunSettings = { mode: "isolated_workspace" as const, workspaceStrategy: perRunStrategy };
  const perIssueSettings = { mode: "isolated_workspace" as const, workspaceStrategy: perIssueStrategy };

  // `runScope` can be set on any of three layers, so the guard is driven by the
  // resolved answer rather than by the issue row. This helper resolves it the
  // same way heartbeat does.
  const usesPerRunScope = (input: {
    issueSettings?: Parameters<typeof executionWorkspaceUsesPerRunScope>[0]["issueSettings"];
    projectPolicy?: Parameters<typeof executionWorkspaceUsesPerRunScope>[0]["projectPolicy"];
    agentConfig?: Record<string, unknown>;
    mode?: Parameters<typeof executionWorkspaceUsesPerRunScope>[0]["mode"];
    issueAdapterConfig?: Record<string, unknown> | null;
  }) =>
    executionWorkspaceUsesPerRunScope({
      agentConfig: input.agentConfig ?? {},
      projectPolicy: input.projectPolicy ?? null,
      issueSettings: input.issueSettings ?? null,
      mode: input.mode ?? "isolated_workspace",
      legacyUseProjectWorkspace: null,
      issueAdapterConfig: input.issueAdapterConfig ?? null,
    });

  it("refuses to restore a per_run workspace even when the issue is already pinned to reuse_existing", () => {
    const reuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: "workspace-run-1",
      issueExecutionWorkspacePreference: "reuse_existing",
      existingExecutionWorkspaceStatus: "active",
      usesPerRunScope: usesPerRunScope({ issueSettings: perRunSettings }),
    });

    // The whole point: a live, healthy, pinned workspace is still refused, so
    // provisioning falls through to realizeExecutionWorkspace and the next run
    // derives its own branch. Rescuing already-pinned issues matters because the
    // pin outlives the config change that introduced per_run.
    expect(reuseRequest.requestedShouldReuseExisting).toBe(false);
    expect(reuseRequest.existingExecutionWorkspaceAvailable).toBe(false);
  });

  // The guard originally read the issue row only. Project policy and the agent's
  // adapterConfig are the two most natural ways to turn per-run isolation on for
  // more than one issue, and nothing copies a strategy from either onto the issue
  // row — `defaultIssueExecutionWorkspaceSettingsForProject` emits `mode` alone.
  // So an issue-only guard would have restored in exactly the fleet-wide cases
  // per_run exists for.
  it.each([
    {
      name: "project policy",
      input: { projectPolicy: { enabled: true, defaultMode: "isolated_workspace", workspaceStrategy: perRunStrategy } },
    },
    {
      name: "agent adapterConfig",
      input: { agentConfig: { workspaceStrategy: perRunStrategy }, issueSettings: { mode: "isolated_workspace" } },
    },
  ] as const)("refuses to restore when per_run comes from $name rather than the issue row", ({ input }) => {
    expect(usesPerRunScope(input)).toBe(true);

    const reuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: "workspace-old",
      issueExecutionWorkspacePreference: "reuse_existing",
      existingExecutionWorkspaceStatus: "active",
      usesPerRunScope: usesPerRunScope(input),
    });

    expect(reuseRequest.requestedShouldReuseExisting).toBe(false);
    expect(reuseRequest.existingExecutionWorkspaceAvailable).toBe(false);
  });

  it("lets issue settings override an agent-level per_run default, matching realization's precedence", () => {
    // Precedence is issue -> project -> agent, whole-object, so an issue strategy
    // without runScope shadows an agent one that has it. The guard must agree
    // with what realizeExecutionWorkspace will actually do, not be more eager.
    expect(
      usesPerRunScope({
        agentConfig: { workspaceStrategy: perRunStrategy },
        issueSettings: perIssueSettings,
      }),
    ).toBe(false);
  });

  it.each([
    { name: "per_issue scope", settings: perIssueSettings },
    { name: "no workspace settings", settings: null },
    { name: "settings without a strategy", settings: { mode: "isolated_workspace" as const } },
  ])("still restores under $name, so shared_workspace stays default-safe", ({ settings }) => {
    // AC4: this must not become a forced fleet-wide migration. Anything that did
    // not explicitly opt into per_run keeps the pre-existing restore behaviour.
    const reuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: "workspace-old",
      issueExecutionWorkspacePreference: "reuse_existing",
      existingExecutionWorkspaceStatus: "active",
      usesPerRunScope: usesPerRunScope({ issueSettings: settings }),
    });

    expect(reuseRequest.requestedShouldReuseExisting).toBe(true);
    expect(reuseRequest.existingExecutionWorkspaceAvailable).toBe(true);
  });

  it("still restores a shared_workspace issue whose agent happens to carry a per_run strategy", () => {
    // AC4 again, and the regression the mode gate exists to prevent: per_run is
    // meaningless outside isolated_workspace, and buildExecutionWorkspaceAdapterConfig
    // drops workspaceStrategy there. A guard that ignored mode would strand every
    // shared_workspace issue under such an agent on a fresh workspace per run.
    const input = {
      agentConfig: { workspaceStrategy: perRunStrategy },
      issueSettings: { mode: "shared_workspace" as const },
      mode: "shared_workspace" as const,
    };
    expect(usesPerRunScope(input)).toBe(false);

    const reuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: "workspace-old",
      issueExecutionWorkspacePreference: "reuse_existing",
      existingExecutionWorkspaceStatus: "active",
      usesPerRunScope: usesPerRunScope(input),
    });

    expect(reuseRequest.requestedShouldReuseExisting).toBe(true);
  });

  it("gives two runs of the SAME issue distinct, non-nested branches once restore is refused", () => {
    // AC2, the vector #1143 alone did not close: same issue, two live runs.
    // Refusing restore is only useful if what follows actually differs, so
    // assert the realized branch names rather than just the boolean.
    const issueBranch = "blo-19063-per-run-execution-workspaces";
    const runA = applyRunScopeToBranchName(issueBranch, "per_run", "e60e672e-d7c6-48a9-bace-4e556ad9f106");
    const runB = applyRunScopeToBranchName(issueBranch, "per_run", "1b716005-cdb1-4b3a-9667-16c74ba8c1a5");

    expect(runA).not.toEqual(runB);
    // Neither is a prefix of the other: worktree paths are join(parent, branch),
    // so a prefix relationship would still be a nesting hazard.
    expect(runA.startsWith(runB)).toBe(false);
    expect(runB.startsWith(runA)).toBe(false);
    expect(runA.startsWith(issueBranch)).toBe(true);
  });
});

// BLO-19063 follow-up (PR #1154 review): the guard above is computed before
// workspace realization, from the three *policy* layers. But those are not the
// last word on `workspaceStrategy`: mergeModelProfileAdapterConfig shallow-spreads
// the model profile and then issue.assigneeAdapterOverrides.adapterConfig over
// the policy-resolved config, and the result — hostExecutionWorkspaceConfig — is
// what realizeExecutionWorkspace actually reads `runScope` from.
//
// So the predicate and realization could disagree. Both directions are bugs: a
// false negative restores a per_run workspace (the exact isolation failure this
// whole issue exists to fix), and a false positive provisions a fresh workspace
// for a run that did not need one. These assert they agree instead.
describe("BLO-19063 per_run predicate agrees with the config realization consumes", () => {
  const perRunStrategy = { type: "git_worktree" as const, runScope: "per_run" as const };
  const perIssueStrategy = { type: "git_worktree" as const, runScope: "per_issue" as const };
  const noProfile = {
    requested: null,
    requestedBy: null,
    applied: null,
    configSource: null,
    fallbackReason: null,
    adapterConfig: null,
  } as const;

  // The end-to-end shape the reviewer asked for: resolve the predicate from the
  // policy layers exactly as heartbeat does, build the merged config exactly as
  // heartbeat does, and assert the two see the same runScope. Returns both so a
  // failure names which side drifted.
  const resolveBothSides = (input: {
    agentConfig?: Record<string, unknown>;
    issueSettings?: Parameters<typeof executionWorkspaceUsesPerRunScope>[0]["issueSettings"];
    mode?: Parameters<typeof executionWorkspaceUsesPerRunScope>[0]["mode"];
    issueAdapterConfig?: Record<string, unknown> | null;
    modelProfileAdapterConfig?: Record<string, unknown> | null;
  }) => {
    const policyInput = {
      agentConfig: input.agentConfig ?? {},
      projectPolicy: null,
      issueSettings: input.issueSettings ?? null,
      mode: input.mode ?? ("isolated_workspace" as const),
      legacyUseProjectWorkspace: null,
    };
    const predicted = executionWorkspaceUsesPerRunScope({
      ...policyInput,
      issueAdapterConfig: input.issueAdapterConfig ?? null,
    });
    // This mirrors heartbeat.ts: buildExecutionWorkspaceAdapterConfig ->
    // mergeModelProfileAdapterConfig -> (host config) -> realizeExecutionWorkspace.
    const realizedConfig = mergeModelProfileAdapterConfig({
      baseConfig: buildExecutionWorkspaceAdapterConfig(policyInput),
      modelProfile: { ...noProfile, adapterConfig: input.modelProfileAdapterConfig ?? null },
      issueAdapterConfig: input.issueAdapterConfig ?? null,
    });
    // Read it the way workspace-runtime.ts resolveExecutionWorkspaceRunScope does.
    const realizedRunScope =
      (realizedConfig.workspaceStrategy as { runScope?: unknown } | undefined)?.runScope === "per_run";
    return { predicted, realizedRunScope };
  };

  it("sees per_run when an issue adapterConfig override introduces it", () => {
    // The reachable vector: assigneeAdapterOverrides.adapterConfig is free-form
    // (z.record(z.string(), z.unknown())) and overlaid last, so any actor able to
    // patch the issue can set workspaceStrategy there. Before this fix the
    // predicate read only the policy layers, stayed false, and the pinned
    // workspace was restored — per-run isolation that reads as configured and
    // delivers none.
    const { predicted, realizedRunScope } = resolveBothSides({
      issueSettings: { mode: "isolated_workspace", workspaceStrategy: perIssueStrategy },
      issueAdapterConfig: { workspaceStrategy: perRunStrategy },
    });

    expect(realizedRunScope).toBe(true);
    expect(predicted).toBe(realizedRunScope);
  });

  it("refuses to restore, and refuses to pin reuse_existing, on that override path", () => {
    const { predicted } = resolveBothSides({
      issueSettings: { mode: "isolated_workspace", workspaceStrategy: perIssueStrategy },
      issueAdapterConfig: { workspaceStrategy: perRunStrategy },
    });
    const reuseRequest = resolveExecutionWorkspaceReuseRequestForIssue({
      issueExecutionWorkspaceId: "workspace-run-1",
      issueExecutionWorkspacePreference: "reuse_existing",
      existingExecutionWorkspaceStatus: "active",
      usesPerRunScope: predicted,
    });

    expect(reuseRequest.requestedShouldReuseExisting).toBe(false);
    expect(reuseRequest.existingExecutionWorkspaceAvailable).toBe(false);
  });

  it("sees per_issue when an issue adapterConfig override downgrades a per_run policy", () => {
    // The reverse direction the reviewer flagged: predicting per_run here would
    // refuse a restore that realization is perfectly happy to reuse, costing a
    // fresh provision (and a dependency install) every run for no isolation gain.
    const { predicted, realizedRunScope } = resolveBothSides({
      issueSettings: { mode: "isolated_workspace", workspaceStrategy: perRunStrategy },
      issueAdapterConfig: { workspaceStrategy: perIssueStrategy },
    });

    expect(realizedRunScope).toBe(false);
    expect(predicted).toBe(realizedRunScope);
  });

  it("keeps the override's re-introduction of a strategy visible outside isolated_workspace", () => {
    // buildExecutionWorkspaceAdapterConfig deletes workspaceStrategy when the mode
    // is not isolated_workspace, but the overlay is applied *after* that delete and
    // realization reads the strategy type off the config rather than off the mode
    // (resolveEffectiveWorkspaceStrategyType). So the key really can come back —
    // and the predicate has to agree with that rather than assume the mode gate held.
    const { predicted, realizedRunScope } = resolveBothSides({
      issueSettings: { mode: "shared_workspace" },
      mode: "shared_workspace",
      issueAdapterConfig: { workspaceStrategy: perRunStrategy },
    });

    expect(predicted).toBe(realizedRunScope);
  });

  it("ignores a workspaceStrategy arriving via a model profile, on both sides", () => {
    // A model profile selects a model and an effort; it has no business moving the
    // run's tree. Excluding it is also what lets the predicate run before the
    // profile is resolved (that needs an async listAdapterModelProfiles) without
    // being able to drift from the merge.
    const { predicted, realizedRunScope } = resolveBothSides({
      issueSettings: { mode: "isolated_workspace", workspaceStrategy: perIssueStrategy },
      modelProfileAdapterConfig: { workspaceStrategy: perRunStrategy },
    });

    expect(realizedRunScope).toBe(false);
    expect(predicted).toBe(realizedRunScope);
  });

  it("drops a model-profile-only strategy rather than leaving the key set to undefined", () => {
    // No policy layer and no override supply one, so the merged config must not
    // carry the profile's. Presence is observable (Object.hasOwn), so the key is
    // deleted rather than assigned undefined.
    const merged = mergeModelProfileAdapterConfig({
      baseConfig: {},
      modelProfile: { ...noProfile, adapterConfig: { workspaceStrategy: perRunStrategy } },
      issueAdapterConfig: null,
    });

    expect(Object.hasOwn(merged, "workspaceStrategy")).toBe(false);
  });

  it("still lets an issue override set non-scope strategy fields", () => {
    // assigneeAdapterOverrides.adapterConfig.workspaceStrategy is a supported shape
    // — workspace-command-authz.ts guards provisionCommand/teardownCommand on
    // exactly that path. Pinning the strategy must not quietly disable it.
    const merged = mergeModelProfileAdapterConfig({
      baseConfig: { workspaceStrategy: { type: "git_worktree", baseRef: "main" } },
      modelProfile: { ...noProfile },
      issueAdapterConfig: { workspaceStrategy: { type: "git_worktree", baseRef: "release" } },
    });

    expect(merged.workspaceStrategy).toMatchObject({ baseRef: "release" });
  });
});

// BLO-23144 (1): the overlay above is applied field by field, not wholesale.
//
// The tests in the preceding describe all have the issue override *mention*
// runScope, so they pass under either merge semantics. These cover the case the
// fleet actually hits: an override that means to change one unrelated field and
// never mentions runScope at all. Under the old wholesale replace that override
// silently deleted an agent-level `per_run`, which is the same silent-downgrade
// shape as the bug PR #1154 fixed one level up — isolation that reads as
// configured and delivers none.
describe("BLO-23144 issue workspaceStrategy overlay merges field-wise", () => {
  const noProfile = {
    requested: null,
    requestedBy: null,
    applied: null,
    configSource: null,
    fallbackReason: null,
    adapterConfig: null,
  } as const;

  const mergeStrategy = (
    baseStrategy: unknown,
    overlayStrategy: unknown,
  ): Record<string, unknown> | undefined =>
    mergeModelProfileAdapterConfig({
      baseConfig: { workspaceStrategy: baseStrategy },
      modelProfile: { ...noProfile },
      issueAdapterConfig: { workspaceStrategy: overlayStrategy },
    }).workspaceStrategy as Record<string, unknown> | undefined;

  it("inherits runScope when the issue override omits it", () => {
    // The fleet-wide default is set once on the agent; an issue that only wanted
    // a different baseRef must not silently opt itself out of per-run isolation.
    const strategy = mergeStrategy(
      { type: "git_worktree", runScope: "per_run" },
      { type: "git_worktree", baseRef: "release" },
    );

    expect(strategy).toMatchObject({
      type: "git_worktree",
      runScope: "per_run",
      baseRef: "release",
    });
  });

  it("agrees with the per_run predicate on that same override", () => {
    // The predicate and the merge share resolveOverlaidWorkspaceStrategy exactly
    // so they cannot drift. A disagreement here restores a pinned workspace for a
    // run that realization then treats as per_run — two runs, one tree.
    const policyInput = {
      agentConfig: {
        workspaceStrategy: { type: "git_worktree", runScope: "per_run" },
      },
      projectPolicy: null,
      issueSettings: null,
      mode: "isolated_workspace" as const,
      legacyUseProjectWorkspace: null,
    };
    const issueAdapterConfig = { workspaceStrategy: { type: "git_worktree", baseRef: "release" } };

    const predicted = executionWorkspaceUsesPerRunScope({ ...policyInput, issueAdapterConfig });
    const realized = mergeModelProfileAdapterConfig({
      baseConfig: buildExecutionWorkspaceAdapterConfig(policyInput),
      modelProfile: { ...noProfile },
      issueAdapterConfig,
    });

    expect((realized.workspaceStrategy as { runScope?: unknown }).runScope).toBe("per_run");
    expect(predicted).toBe(true);
  });

  it("lets an explicit per_issue in the override still win", () => {
    // Only *omission* inherits. Naming the field is an explicit downgrade and
    // must keep working, or this fix would trade one silent override for another.
    const strategy = mergeStrategy(
      { type: "git_worktree", runScope: "per_run" },
      { type: "git_worktree", runScope: "per_issue" },
    );

    expect(strategy).toMatchObject({ runScope: "per_issue" });
  });

  it("treats a non-object override as a wholesale clear, not a merge", () => {
    // `null` is an explicit reset; merging into it is not meaningful, and
    // inheriting through it would make the strategy impossible to clear.
    expect(mergeStrategy({ type: "git_worktree", runScope: "per_run" }, null)).toBeNull();
  });

  it("gives an override that switches type a clean slate, not the old type's fields", () => {
    // Field-wise inheritance is only meaningful between two descriptions of the
    // same strategy type. Without the type guard the merge is type-blind, so a
    // switch to project_primary would still carry git_worktree's
    // worktreeParentDir and runScope; parseExecutionWorkspaceStrategy whitelists
    // fields without cross-checking them against `type`, so nothing downstream
    // would reject the nonsense. Raised by review on PR #1693.
    const strategy = mergeStrategy(
      { type: "git_worktree", runScope: "per_run", worktreeParentDir: "/x" },
      { type: "project_primary" },
    );

    expect(strategy).toEqual({ type: "project_primary" });
  });

  it("still inherits by omission when the override keeps the same type", () => {
    // The type guard must not swallow the BLO-23144 fix itself: an overlay that
    // names the same type, or omits `type` entirely, still inherits runScope.
    expect(
      mergeStrategy(
        { type: "git_worktree", runScope: "per_run" },
        { type: "git_worktree", baseRef: "release" },
      ),
    ).toMatchObject({ runScope: "per_run", baseRef: "release" });

    expect(
      mergeStrategy({ type: "git_worktree", runScope: "per_run" }, { baseRef: "release" }),
    ).toMatchObject({ type: "git_worktree", runScope: "per_run", baseRef: "release" });
  });

  it("does not resurrect a base strategy the mode gate deleted", () => {
    // buildExecutionWorkspaceAdapterConfig removes workspaceStrategy outside
    // isolated_workspace. With no own key on the base there is nothing to
    // inherit, so the override stands alone — shared_workspace stays default-safe
    // (BLO-19063 AC4).
    const base = buildExecutionWorkspaceAdapterConfig({
      agentConfig: { workspaceStrategy: { type: "git_worktree", runScope: "per_run" } },
      projectPolicy: null,
      issueSettings: { mode: "shared_workspace" },
      mode: "shared_workspace",
      legacyUseProjectWorkspace: null,
    });
    expect(Object.hasOwn(base, "workspaceStrategy")).toBe(false);

    const merged = mergeModelProfileAdapterConfig({
      baseConfig: base,
      modelProfile: { ...noProfile },
      issueAdapterConfig: { workspaceStrategy: { type: "git_worktree", baseRef: "release" } },
    });

    expect((merged.workspaceStrategy as { runScope?: unknown }).runScope).toBeUndefined();
  });

  it("still ignores a model profile's strategy rather than merging it in", () => {
    // The profile slot remains excluded entirely: field-wise merging is between
    // the two *authoritative* slots, and widening it to the profile would let a
    // model choice move the run's tree.
    const merged = mergeModelProfileAdapterConfig({
      baseConfig: { workspaceStrategy: { type: "git_worktree", baseRef: "main" } },
      modelProfile: { ...noProfile, adapterConfig: { workspaceStrategy: { runScope: "per_run" } } },
      issueAdapterConfig: null,
    });

    expect(merged.workspaceStrategy).toMatchObject({ baseRef: "main" });
    expect((merged.workspaceStrategy as { runScope?: unknown }).runScope).toBeUndefined();
  });
});

describe("PEN-4063: row mtimes are not session-invalidating, real config edits still are", () => {
  // The half that matters is the second one. Without it this change would be
  // indistinguishable from deleting the gate, so every "no longer invalidates"
  // assertion below is paired with a "still invalidates" assertion on the
  // structured field that the removed mtime used to proxy for.

  async function decisionBetween(
    baseOverrides: Partial<Parameters<typeof buildEffectiveRunSessionConfigMetadata>[0]>,
    nextOverrides: Partial<Parameters<typeof buildEffectiveRunSessionConfigMetadata>[0]>,
  ) {
    const base = await buildSessionConfigMetadata(baseOverrides);
    const next = await buildSessionConfigMetadata(nextOverrides);
    return {
      base,
      next,
      decision: resolveTaskSessionConfigFreshness({
        hasTaskSession: true,
        configuredModel: "gpt-5.4-mini",
        taskSessionParams: sessionParamsWithConfigMetadata(base),
        configMetadata: next,
      }),
    };
  }

  const workspaceConfig = (extra: Record<string, unknown> = {}) => ({
    requestedMode: "agent_default",
    effectiveMode: "agent_default",
    projectPolicy: { mode: "shared_workspace" },
    issueSettings: { mode: "shared_workspace" },
    ...extra,
  });

  const environment = (extra: Record<string, unknown> = {}) => ({
    selectionSource: "default",
    selectedEnvironmentId: "environment-1",
    selectedEnvironment: {
      id: "environment-1",
      driver: "local",
      config: { image: "agent:v1" },
      ...extra,
    },
  });

  it("an issue-row touch (a comment moving issues.updatedAt) no longer invalidates the task session", async () => {
    // issues.updatedAt tracks lastActivityAt, so this is exactly what an agent
    // commenting on its own issue used to do to its own session.
    const { base, next, decision } = await decisionBetween(
      { workspaceConfig: workspaceConfig({ issueConfigRevisionAt: "2026-10-15T00:00:00.000Z" }) },
      { workspaceConfig: workspaceConfig({ issueConfigRevisionAt: "2026-10-17T09:47:59.884Z" }) },
    );

    expect(next.fingerprint).toBe(base.fingerprint);
    expect(decision.reset).toBe(false);
    expect(decision.changedCategories).toEqual([]);
  });

  it("a project-row touch (projects.updatedAt) no longer invalidates the task session", async () => {
    const { base, next, decision } = await decisionBetween(
      { workspaceConfig: workspaceConfig({ projectConfigRevisionAt: "2026-10-15T00:00:00.000Z" }) },
      { workspaceConfig: workspaceConfig({ projectConfigRevisionAt: "2026-10-17T09:47:59.884Z" }) },
    );

    expect(next.fingerprint).toBe(base.fingerprint);
    expect(decision.reset).toBe(false);
  });

  it("an environment-row touch (environments.updatedAt) no longer invalidates the task session", async () => {
    const { base, next, decision } = await decisionBetween(
      { environment: environment({ configRevisionAt: "2026-10-15T00:00:00.000Z" }) },
      { environment: environment({ configRevisionAt: "2026-10-17T09:47:59.884Z" }) },
    );

    expect(next.fingerprint).toBe(base.fingerprint);
    expect(decision.reset).toBe(false);
  });

  it("STILL resets on a real issueSettings edit", async () => {
    const { decision } = await decisionBetween(
      { workspaceConfig: workspaceConfig() },
      {
        workspaceConfig: {
          ...workspaceConfig(),
          issueSettings: { mode: "isolated_workspace" },
        },
      },
    );

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toEqual(["workspaceConfig"]);
    expect(decision.reasons.join("\n")).toContain("workspace config");
  });

  it("STILL resets on a real projectPolicy edit", async () => {
    const { decision } = await decisionBetween(
      { workspaceConfig: workspaceConfig() },
      {
        workspaceConfig: {
          ...workspaceConfig(),
          projectPolicy: { mode: "isolated_workspace" },
        },
      },
    );

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toEqual(["workspaceConfig"]);
  });

  it("STILL resets on a real environment.config edit", async () => {
    const { decision } = await decisionBetween(
      { environment: environment() },
      { environment: environment({ config: { image: "agent:v2" } }) },
    );

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toEqual(["environment"]);
  });

  it("STILL resets on a real reusableExecutionWorkspaceConfig edit", async () => {
    const { decision } = await decisionBetween(
      { workspaceConfig: workspaceConfig({ reusableExecutionWorkspaceConfig: { baseRef: "main" } }) },
      { workspaceConfig: workspaceConfig({ reusableExecutionWorkspaceConfig: { baseRef: "release" } }) },
    );

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toEqual(["workspaceConfig"]);
  });

  it("STILL resets when the existing execution workspace branch is renamed", async () => {
    const existing = (branchName: string) => ({
      id: "workspace-1",
      mode: "shared_workspace",
      strategyType: "project_primary",
      projectWorkspaceId: "project-workspace-1",
      repoUrl: "https://example.invalid/repo.git",
      baseRef: "main",
      branchName,
      config: null,
    });
    const { decision } = await decisionBetween(
      { workspaceConfig: workspaceConfig({ existingExecutionWorkspace: existing("feat/a") }) },
      { workspaceConfig: workspaceConfig({ existingExecutionWorkspace: existing("feat/b") }) },
    );

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toEqual(["workspaceConfig"]);
  });

  it("strips the mtimes by path, not by name: an unrelated configRevisionAt still invalidates", async () => {
    // The strip must not degrade into a recursive key match — a field that merely
    // shares the name elsewhere in the object is a real signal and must survive.
    const { decision } = await decisionBetween(
      { workspaceConfig: workspaceConfig({ issueSettings: { configRevisionAt: "2026-10-15T00:00:00.000Z" } }) },
      { workspaceConfig: workspaceConfig({ issueSettings: { configRevisionAt: "2026-10-17T00:00:00.000Z" } }) },
    );

    expect(decision.reset).toBe(true);
    expect(decision.changedCategories).toEqual(["workspaceConfig"]);
  });

  it("keeps the deliberate wake resets firing (PF-4 heartbeat_timer and issue_assigned)", async () => {
    // These were 249 of the 474 resets measured and are correct. A regression here
    // is silent and expensive, so pin both the wake predicate and the reason text
    // that the freshness decision folds in.
    expect(shouldResetTaskSessionForWake({ wakeReason: "heartbeat_timer" })).toBe(true);
    expect(shouldResetTaskSessionForWake({ wakeReason: "issue_assigned" })).toBe(true);

    const base = await buildSessionConfigMetadata({ workspaceConfig: workspaceConfig() });
    for (const wakeReason of ["heartbeat_timer", "issue_assigned"] as const) {
      const decision = resolveTaskSessionConfigFreshness({
        hasTaskSession: true,
        configuredModel: "gpt-5.4-mini",
        taskSessionParams: sessionParamsWithConfigMetadata(base),
        // identical config: the ONLY thing that may reset here is the wake reason
        configMetadata: await buildSessionConfigMetadata({ workspaceConfig: workspaceConfig() }),
        wakeResetReason: describeSessionResetReason({ wakeReason }),
      });
      expect(decision.reset).toBe(true);
      expect(decision.reasons.join("\n")).toContain(`wake reason is ${wakeReason}`);
    }
  });

  it("keeps forceFreshSession resetting (poisoned/zero-token session path is untouched)", async () => {
    const base = await buildSessionConfigMetadata({ workspaceConfig: workspaceConfig() });
    const decision = resolveTaskSessionConfigFreshness({
      hasTaskSession: true,
      configuredModel: "gpt-5.4-mini",
      taskSessionParams: sessionParamsWithConfigMetadata(base),
      configMetadata: await buildSessionConfigMetadata({ workspaceConfig: workspaceConfig() }),
      wakeResetReason: describeSessionResetReason({ forceFreshSession: true }),
    });
    expect(decision.reset).toBe(true);
    expect(decision.reasons.join("\n")).toContain("forceFreshSession");
  });
});
