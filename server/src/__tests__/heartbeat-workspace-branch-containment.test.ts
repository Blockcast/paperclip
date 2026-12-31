import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, desc, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companySkills,
  createDb,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issuePlanDecompositions,
  issueRecoveryActions,
  issueRelations,
  issues,
  projects,
  projectWorkspaces,
  workspaceOperations,
} from "@paperclipai/db";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupHeartbeatTestState } from "./helpers/cleanup-heartbeat-test-state.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";
import { subscribeCompanyLiveEvents } from "../services/live-events.ts";
import {
  WORKSPACE_PREFLIGHT_BLOCKED_ACTIVITY_ACTION,
  WORKSPACE_PREFLIGHT_CLEARED_ACTIVITY_ACTION,
  WORKSPACE_PREFLIGHT_STATE_ACTIVITY_ACTIONS,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
  WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
} from "../services/execution-workspace-policy.ts";
import { waitForRunToFinish } from "./helpers/wait-for-run-to-finish.js";

const execFileAsync = promisify(execFile);

function stableStringifyForTest(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringifyForTest(entry)).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringifyForTest(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function fingerprintWorkspaceBranchIncoherenceForTest(input: {
  sourceIssueId: string | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string | null;
  cleanliness: "clean" | "dirty" | "unknown";
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}) {
  const digest = createHash("sha256")
    .update(stableStringifyForTest({
      version: 1,
      reason: "git_worktree_branch_incoherence",
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
      actualBranch: input.actualBranch,
      cleanliness: input.cleanliness,
      expectedHeadSha: input.expectedHeadSha,
      actualHeadSha: input.actualHeadSha,
    }))
    .digest("hex");
  return `workspace_incoherence:v1:sha256:${digest}`;
}

const adapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    resultJson: { subtype: "success" },
    summary: "Branch-containment test run.",
    provider: "test",
    model: "test-model",
  })),
);

// Lets a test act between the heartbeat reading a workspace row and writing it back.
const duringRestore = vi.hoisted(() => ({ run: null as null | (() => Promise<unknown>) }));
vi.mock("../services/workspace-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/workspace-runtime.js")>();
  return {
    ...actual,
    ensurePersistedExecutionWorkspaceAvailable: async (
      ...args: Parameters<typeof actual.ensurePersistedExecutionWorkspaceAvailable>
    ) => {
      const restored = await actual.ensurePersistedExecutionWorkspaceAvailable(...args);
      await duringRestore.run?.();
      return restored;
    },
  };
});

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  listAdapterModelProfiles: async () => [],
  runningProcesses: new Map(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat workspace branch containment tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Db = ReturnType<typeof createDb>;
type Heartbeat = ReturnType<typeof heartbeatService>;
type BranchContainmentCallSite = "fresh_realize" | "persisted_restore" | "finalize";

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd });
}

async function readGit(cwd: string, args: string[]) {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

async function createGitRepo() {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-branch-containment-repo-"));
  await runGit(repoRoot, ["init"]);
  await runGit(repoRoot, ["config", "user.email", "paperclip-test@example.com"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await writeFile(path.join(repoRoot, "README.md"), "branch containment\n", "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "initial"]);
  return repoRoot;
}

async function createForwardBranchMismatch(input: {
  repoRoot: string;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string;
  divergeRecordedBranch?: boolean;
}) {
  await mkdir(path.dirname(input.worktreePath), { recursive: true });
  await runGit(input.repoRoot, ["branch", input.expectedBranch]);
  await runGit(input.repoRoot, ["worktree", "add", "-b", input.actualBranch, input.worktreePath, input.expectedBranch]);
  if (input.divergeRecordedBranch) {
    await runGit(input.repoRoot, ["checkout", input.expectedBranch]);
    await writeFile(path.join(input.repoRoot, "recorded-branch.txt"), "recorded branch work\n", "utf8");
    await runGit(input.repoRoot, ["add", "recorded-branch.txt"]);
    await runGit(input.repoRoot, ["commit", "-m", "Add recorded branch work"]);
  }
  await writeFile(path.join(input.worktreePath, "actual-branch.txt"), "actual branch work\n", "utf8");
  await runGit(input.worktreePath, ["add", "actual-branch.txt"]);
  await runGit(input.worktreePath, ["commit", "-m", "Add actual branch work"]);
}

async function waitForHeartbeatIdle(db: Db, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let idleSince: number | null = null;
  while (Date.now() < deadline) {
    const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
    if (!runs.some((run) => run.status === "queued" || run.status === "running")) {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= 250) return;
    } else {
      idleSince = null;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function deleteHeartbeatRunsForCleanup(db: Db) {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    try {
      await db.delete(heartbeatRuns);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

async function waitForContainmentSideEffects(input: {
  db: Db;
  companyId: string;
  sourceIssueId: string;
  sameWorkspaceSiblingId: string;
  otherWorkspaceSiblingId: string;
  timeoutMs?: number;
}) {
  const issueIds = [
    input.sourceIssueId,
    input.sameWorkspaceSiblingId,
    input.otherWorkspaceSiblingId,
  ];
  const deadline = Date.now() + (input.timeoutMs ?? 10_000);
  let latest: {
    issueRows: Awaited<ReturnType<typeof readContainmentIssueRows>>;
    actionRows: Awaited<ReturnType<typeof readContainmentActionRows>>;
    comments: Awaited<ReturnType<typeof readContainmentComments>>;
  } | null = null;
  while (Date.now() < deadline) {
    const [issueRows, actionRows, comments] = await Promise.all([
      readContainmentIssueRows(input.db, issueIds),
      readContainmentActionRows(input.db, input.companyId, issueIds),
      readContainmentComments(input.db, issueIds),
    ]);
    latest = { issueRows, actionRows, comments };
    const issueById = new Map(issueRows.map((issue) => [issue.id, issue]));
    const source = issueById.get(input.sourceIssueId);
    const sameWorkspaceSibling = issueById.get(input.sameWorkspaceSiblingId);
    const otherWorkspaceSibling = issueById.get(input.otherWorkspaceSiblingId);
    const recoveryActionId = actionRows.length === 1 ? actionRows[0]?.id : null;
    const hasRecoveryActionComment = recoveryActionId
      ? comments.some((comment) =>
          comment.issueId === input.sourceIssueId &&
          comment.body.includes(`Recovery action: \`${recoveryActionId}\``))
      : false;
    if (
      source?.status === "blocked" &&
      source.executionRunId === null &&
      source.checkoutRunId === null &&
      sameWorkspaceSibling?.status === "in_progress" &&
      sameWorkspaceSibling.executionRunId === null &&
      sameWorkspaceSibling.checkoutRunId === null &&
      otherWorkspaceSibling?.status === "in_progress" &&
      otherWorkspaceSibling.executionRunId === null &&
      otherWorkspaceSibling.checkoutRunId === null &&
      actionRows.length === 1 &&
      hasRecoveryActionComment
    ) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return latest ?? {
    issueRows: await readContainmentIssueRows(input.db, issueIds),
    actionRows: await readContainmentActionRows(input.db, input.companyId, issueIds),
    comments: await readContainmentComments(input.db, issueIds),
  };
}

function readContainmentIssueRows(db: Db, issueIds: string[]) {
  return db
    .select({
      id: issues.id,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
      executionRunId: issues.executionRunId,
      checkoutRunId: issues.checkoutRunId,
      executionWorkspaceId: issues.executionWorkspaceId,
    })
    .from(issues)
    .where(inArray(issues.id, issueIds));
}

function readContainmentActionRows(db: Db, companyId: string, issueIds: string[]) {
  return db
    .select()
    .from(issueRecoveryActions)
    .where(and(
      eq(issueRecoveryActions.companyId, companyId),
      inArray(issueRecoveryActions.sourceIssueId, issueIds),
    ));
}

function readContainmentComments(db: Db, issueIds: string[]) {
  return db
    .select()
    .from(issueComments)
    .where(inArray(issueComments.issueId, issueIds));
}

function readAdapterWorkspace(input: unknown) {
  const context = (input as { context?: Record<string, unknown> }).context ?? {};
  const workspace = context.paperclipWorkspace as Record<string, unknown> | undefined;
  const cwd = typeof workspace?.cwd === "string" ? workspace.cwd : null;
  const branchName = typeof workspace?.branchName === "string" ? workspace.branchName : null;
  const executionWorkspaceId =
    typeof context.executionWorkspaceId === "string" ? context.executionWorkspaceId : null;
  if (!cwd || !branchName || !executionWorkspaceId) {
    throw new Error("Adapter input is missing execution workspace context");
  }
  const wake = context.paperclipWake as
    | { executionWorkspace?: { branchName?: string; warnings?: unknown } }
    | undefined;
  if (wake?.executionWorkspace?.branchName !== branchName) {
    throw new Error("Adapter wake payload is missing the execution workspace branch pin");
  }
  // PEN-5336. This is the ONLY test that drives the real dispatch -> adapter
  // -> input path; every other test covering workspace warnings either builds
  // a `paperclipWake` by hand or exercises server-side composition. So if the
  // heartbeat call site stopped attaching the patch, all of those would stay
  // green and nothing would notice -- which is the shape of the original bug.
  // Asserting only the branch pin left exactly that hole, and `warnings` rides
  // the SAME patch object.
  //
  // The property asserted is IDENTITY with the server-side array, not mere
  // presence: `context.paperclipWorkspace.warnings` is what the run-log drain
  // reads, and the whole defect was these two silently disagreeing about what
  // the agent had been told.
  const serverWarnings = Array.isArray(workspace?.warnings) ? workspace.warnings : null;
  const deliveredWarnings = Array.isArray(wake.executionWorkspace.warnings)
    ? wake.executionWorkspace.warnings
    : null;
  if (!serverWarnings || !deliveredWarnings) {
    throw new Error("Adapter wake payload is missing execution workspace warnings");
  }
  if (JSON.stringify(deliveredWarnings) !== JSON.stringify(serverWarnings)) {
    throw new Error(
      `Adapter wake payload warnings diverged from the server-side array: delivered ${JSON.stringify(deliveredWarnings)} vs ${JSON.stringify(serverWarnings)}`,
    );
  }
  return { cwd, branchName, executionWorkspaceId, warnings: deliveredWarnings };
}

async function seedBranchContainmentRun(
  db: Db,
  repoRoot: string,
  callSite: BranchContainmentCallSite,
  opts: { enableWorkspaceBranchReconcileForward?: boolean } = {},
) {
  const companyId = randomUUID();
  const projectId = randomUUID();
  const projectWorkspaceId = randomUUID();
  const agentId = randomUUID();
  const runId = randomUUID();
  const wakeupRequestId = randomUUID();
  const sourceIssueId = randomUUID();
  const sameWorkspaceSiblingId = randomUUID();
  const otherWorkspaceSiblingId = randomUUID();
  const sourceExecutionWorkspaceId = randomUUID();
  const otherExecutionWorkspaceId = randomUUID();
  const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  const sourceIdentifier = `${issuePrefix}-1`;
  const sameSiblingIdentifier = `${issuePrefix}-2`;
  const otherSiblingIdentifier = `${issuePrefix}-3`;
  const expectedBranch = `${sourceIdentifier}-recorded`;
  const actualBranch = `${sourceIdentifier}-actual`;
  const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", expectedBranch);
  const now = new Date("2026-07-07T00:00:00.000Z");

  await instanceSettingsService(db).updateExperimental({
    enableIsolatedWorkspaces: true,
    enableWorkspaceBranchReconcileForward: opts.enableWorkspaceBranchReconcileForward === true,
  });
  await db.insert(companies).values({
    id: companyId,
    name: "Acme",
    issuePrefix,
    status: "active",
    defaultResponsibleUserId: "responsible-user",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(projects).values({
    id: projectId,
    companyId,
    name: "Branch containment",
    status: "active",
    executionWorkspacePolicy: {
      enabled: true,
      defaultMode: "isolated_workspace",
      workspaceStrategy: {
        type: "git_worktree",
        baseRef: "HEAD",
        branchTemplate: "{{issue.identifier}}-recorded",
      },
    },
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(projectWorkspaces).values({
    id: projectWorkspaceId,
    companyId,
    projectId,
    name: "Primary",
    cwd: repoRoot,
    isPrimary: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "CodexCoder",
    role: "engineer",
    status: "idle",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {
      heartbeat: {
        wakeOnDemand: true,
        maxConcurrentRuns: 1,
      },
    },
    permissions: {},
    createdAt: now,
    updatedAt: now,
  });

  if (callSite === "fresh_realize" || callSite === "persisted_restore") {
    await createForwardBranchMismatch({
      repoRoot,
      worktreePath,
      expectedBranch,
      actualBranch,
      divergeRecordedBranch: opts.enableWorkspaceBranchReconcileForward !== true,
    });
  }

  await db.insert(executionWorkspaces).values([
    {
      id: sourceExecutionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: null,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: expectedBranch,
      status: "active",
      cwd: worktreePath,
      repoUrl: null,
      baseRef: "HEAD",
      branchName: expectedBranch,
      providerType: "git_worktree",
      providerRef: worktreePath,
      lastUsedAt: now,
      openedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: otherExecutionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: null,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "other-workspace",
      status: "active",
      cwd: path.join(repoRoot, ".paperclip", "worktrees", "other-workspace"),
      repoUrl: null,
      baseRef: "HEAD",
      branchName: "other-workspace",
      providerType: "git_worktree",
      providerRef: path.join(repoRoot, ".paperclip", "worktrees", "other-workspace"),
      lastUsedAt: now,
      openedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await db.insert(agentWakeupRequests).values({
    id: wakeupRequestId,
    companyId,
    agentId,
    source: "assignment",
    triggerDetail: "system",
    reason: "issue_assigned",
    payload: { issueId: sourceIssueId },
    status: "queued",
    runId,
    requestedAt: now,
    updatedAt: now,
  });
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId,
    agentId,
    invocationSource: "assignment",
    triggerDetail: "system",
    status: "queued",
    wakeupRequestId,
    contextSnapshot: {
      issueId: sourceIssueId,
      taskId: sourceIssueId,
      wakeReason: "issue_assigned",
    },
    responsibleUserId: "responsible-user",
    createdAt: now,
    updatedAt: now,
  });

  await db.insert(issues).values([
    {
      id: sourceIssueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: `Source ${callSite}`,
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: sourceIdentifier,
      executionWorkspaceId: callSite === "fresh_realize" ? sourceExecutionWorkspaceId : callSite === "persisted_restore" ? sourceExecutionWorkspaceId : null,
      executionWorkspacePreference: callSite === "persisted_restore" ? "reuse_existing" : null,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: sameWorkspaceSiblingId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Same-workspace sibling",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 2,
      identifier: sameSiblingIdentifier,
      executionWorkspaceId: callSite === "finalize" ? null : sourceExecutionWorkspaceId,
      executionWorkspacePreference: callSite === "finalize" ? null : "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: otherWorkspaceSiblingId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Other-workspace sibling",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 3,
      identifier: otherSiblingIdentifier,
      executionWorkspaceId: otherExecutionWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await db
    .update(executionWorkspaces)
    .set({
      sourceIssueId,
      updatedAt: now,
    })
    .where(eq(executionWorkspaces.id, sourceExecutionWorkspaceId));

  return {
    companyId,
    agentId,
    runId,
    sourceIssueId,
    sameWorkspaceSiblingId,
    otherWorkspaceSiblingId,
    sourceExecutionWorkspaceId,
    otherExecutionWorkspaceId,
    expectedBranch,
    actualBranch,
    worktreePath,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

// CI-load margin (BLO-22985) for the `timeoutMs` handed to the shared
// `waitForRunToFinish` here and in `expectForwardBranchReconciled`. Measured overruns
// on run 34673003753 (General tests server 3/4, 2026-09-12): fresh worktree reuse
// 10_052ms and persisted restore 10_689ms against a 10_000ms budget (+0.5% / +6.9%);
// forward reconcile 30_322ms against 30_000ms (+1.1%). These are a loaded runner losing
// a scheduling slice, not a hung run, so the budgets move to 20_000/45_000 — ~2x the
// observed elapsed. The invariant is unchanged: a run that never terminates still
// fails (the helper throws on expiry, BLO-33449), just later.
async function expectContainedWorkspaceBranchFailure(input: {
  db: Db;
  heartbeat: Heartbeat;
  runId: string;
  companyId: string;
  sourceIssueId: string;
  sameWorkspaceSiblingId: string;
  otherWorkspaceSiblingId: string;
  sourceExecutionWorkspaceId?: string | null;
  expectedBranch: string;
  actualBranch: string;
}) {
  const finishedRun = await waitForRunToFinish(input.heartbeat, input.runId, 20_000);
  expect(finishedRun).toMatchObject({
    status: "failed",
    errorCode: "workspace_validation_failed",
  });

  const workspaceValidation = asRecord(asRecord(finishedRun?.resultJson).workspaceValidation);
  const provenance = asRecord(workspaceValidation.provenance);
  expect(workspaceValidation).toMatchObject({
    reason: "git_worktree_branch_incoherence",
    sourceIssueId: input.sourceIssueId,
    expectedBranch: input.expectedBranch,
    actualBranch: input.actualBranch,
    cleanliness: "clean",
    safeRepair: expect.objectContaining({
      eligible: false,
      attempted: false,
      succeeded: false,
      // BLO-32628: a single-claimant worktree in this same git state now
      // self-heals, so containment here rests on another refusal that is real
      // at both call sites — the git-level fact that the fixture's main
      // checkout still holds the recorded branch.
      //
      // PEN-5493: contention used to be the refusal at the persisted-restore
      // call site, because that site passes the execution workspace id and the
      // old predicate counted claimants (`claimed by 2 non-terminal issues`).
      // It no longer fires here, and that is correct rather than a regression:
      // contention is now "does ANOTHER claimant hold a LIVE run", and this
      // fixture's same-workspace sibling is locked by `runId` — the very run
      // performing the repair — which `findExecutionWorkspaceLiveClaimants`
      // excludes by id. A sibling whose only holder is the repairing run is not
      // a peer, so there is no live holder and the refusal falls through to the
      // same git-level guard the fresh-worktree site already relied on.
      //
      // ⇒ Containment is still proven at both call sites; it just rests on one
      // refusal instead of two. The contention arm itself is covered directly
      // in `workspace-runtime.test.ts`, including the real-Postgres pair that
      // flips a sibling run's status and the lock-free context-issue wake.
      reason: expect.stringContaining("recorded branch is already checked out in another worktree"),
    }),
  });
  if (input.sourceExecutionWorkspaceId !== undefined) {
    expect(workspaceValidation.executionWorkspaceId).toBe(input.sourceExecutionWorkspaceId);
  }
  expect(workspaceValidation.fingerprint).toEqual(expect.stringMatching(/^workspace_incoherence:v1:sha256:[a-f0-9]{64}$/));
  expect(provenance).toMatchObject({
    expectedBranchRef: `refs/heads/${input.expectedBranch}`,
    actualBranchRef: `refs/heads/${input.actualBranch}`,
    expectedBranchExists: true,
    actualBranchExists: true,
    sameHead: false,
    ancestryVerdict: "diverged",
  });
  expect(provenance.expectedHeadSha).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/));
  expect(provenance.actualHeadSha).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/));
  expect(provenance.expectedHeadSha).not.toBe(provenance.actualHeadSha);
  expect(provenance.plainLanguageReason).toEqual(expect.stringContaining("cannot prove a forward-only reconciliation"));

  const { issueRows, actionRows, comments } = await waitForContainmentSideEffects({
    db: input.db,
    companyId: input.companyId,
    sourceIssueId: input.sourceIssueId,
    sameWorkspaceSiblingId: input.sameWorkspaceSiblingId,
    otherWorkspaceSiblingId: input.otherWorkspaceSiblingId,
  });
  const issueById = new Map(issueRows.map((issue) => [issue.id, issue]));
  expect(issueById.get(input.sourceIssueId)).toMatchObject({
    status: "blocked",
    executionRunId: null,
    checkoutRunId: null,
  });
  expect(issueById.get(input.sameWorkspaceSiblingId)).toMatchObject({
    status: "in_progress",
    executionRunId: null,
    checkoutRunId: null,
  });
  expect(issueById.get(input.otherWorkspaceSiblingId)).toMatchObject({
    status: "in_progress",
    executionRunId: null,
    checkoutRunId: null,
  });

  expect(actionRows).toHaveLength(1);
  const action = actionRows[0]!;
  expect(action).toMatchObject({
    sourceIssueId: input.sourceIssueId,
    kind: "workspace_validation",
    cause: "workspace_validation_failed",
    status: "active",
    fingerprint: expect.stringContaining(String(workspaceValidation.fingerprint)),
    attemptCount: 1,
    evidence: expect.objectContaining({
      sourceIssueId: input.sourceIssueId,
      latestRunId: input.runId,
      latestRunErrorCode: "workspace_validation_failed",
      recoveryCause: "workspace_validation_failed",
      workspaceValidation: expect.objectContaining({
        fingerprint: workspaceValidation.fingerprint,
        expectedBranch: input.expectedBranch,
        actualBranch: input.actualBranch,
        cleanliness: "clean",
        provenance: expect.objectContaining({
          expectedHeadSha: provenance.expectedHeadSha,
          actualHeadSha: provenance.actualHeadSha,
          ancestryVerdict: "diverged",
          plainLanguageReason: provenance.plainLanguageReason,
        }),
      }),
    }),
    nextAction: expect.stringContaining("choose a new execution workspace"),
    wakePolicy: expect.objectContaining({
      type: "manual_repair_required",
      reason: "workspace_validation_failed",
      ownerAgentId: expect.any(String),
    }),
  });

  expect(comments.filter((comment) => comment.issueId === input.sourceIssueId && comment.body.includes(`Recovery action: \`${action.id}\``))).toHaveLength(1);
  expect(comments.filter((comment) => comment.issueId === input.sameWorkspaceSiblingId)).toHaveLength(0);
  expect(comments.filter((comment) => comment.issueId === input.otherWorkspaceSiblingId)).toHaveLength(0);
}

async function expectForwardBranchReconciled(input: {
  db: Db;
  heartbeat: Heartbeat;
  runId: string;
  sourceIssueId: string;
  sourceExecutionWorkspaceId: string;
  expectedBranch: string;
  actualBranch: string;
  expectedWorktreeStateAfterReconcile: {
    head: string;
    status: string;
  };
  worktreePath: string;
  expectsExistingRecordUpdate: boolean;
  expectedResolvedRecoveryActionFingerprint?: string | null;
}) {
  const finishedRun = await waitForRunToFinish(input.heartbeat, input.runId, 45_000);
  expect(finishedRun).toMatchObject({
    status: "succeeded",
    errorCode: null,
  });

  expect(input.expectedWorktreeStateAfterReconcile.head).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/));
  await expect(readGit(input.worktreePath, ["rev-parse", "HEAD"])).resolves.toBe(input.expectedWorktreeStateAfterReconcile.head);
  await expect(readGit(input.worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBe(input.expectedWorktreeStateAfterReconcile.status);

  const [sourceIssue] = await input.db
    .select({
      status: issues.status,
      executionWorkspaceId: issues.executionWorkspaceId,
    })
    .from(issues)
    .where(eq(issues.id, input.sourceIssueId));
  expect(sourceIssue?.status).toBe("done");
  expect(sourceIssue?.executionWorkspaceId).toEqual(expect.any(String));

  const activeWorkspaceId = sourceIssue?.executionWorkspaceId!;
  const [activeWorkspace] = await input.db
    .select({
      id: executionWorkspaces.id,
      name: executionWorkspaces.name,
      branchName: executionWorkspaces.branchName,
      providerRef: executionWorkspaces.providerRef,
    })
    .from(executionWorkspaces)
    .where(eq(executionWorkspaces.id, activeWorkspaceId));
  const expectedDurableBranch = input.expectsExistingRecordUpdate ? input.actualBranch : input.expectedBranch;
  expect(activeWorkspace).toMatchObject({
    name: expectedDurableBranch,
    branchName: expectedDurableBranch,
    providerRef: input.worktreePath,
  });

  const recoveryRows = await input.db
    .select()
    .from(issueRecoveryActions)
    .where(eq(issueRecoveryActions.sourceIssueId, input.sourceIssueId));
  if (input.expectedResolvedRecoveryActionFingerprint) {
    expect(recoveryRows).toEqual([
      expect.objectContaining({
        status: "resolved",
        outcome: "restored",
        fingerprint: input.expectedResolvedRecoveryActionFingerprint,
        resolutionNote: expect.stringContaining("Execution workspace branch record reconciled"),
        resolvedAt: expect.any(Date),
      }),
    ]);
  } else {
    expect(recoveryRows).toHaveLength(0);
  }

  const operations = await input.db
    .select()
    .from(workspaceOperations)
    .where(eq(workspaceOperations.heartbeatRunId, input.runId));
  if (input.expectsExistingRecordUpdate) {
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "succeeded",
          metadata: expect.objectContaining({
            branchIncoherenceReconcileForward: true,
            expectedBranchName: input.expectedBranch,
            actualBranchName: input.actualBranch,
            fingerprint: expect.stringMatching(/^workspace_incoherence:v1:sha256:/),
          }),
        }),
      ]),
    );
  }

  if (input.expectsExistingRecordUpdate) {
    const [updatedWorkspace] = await input.db
      .select({
        name: executionWorkspaces.name,
        branchName: executionWorkspaces.branchName,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, activeWorkspaceId));
    expect(updatedWorkspace).toMatchObject({
      name: input.actualBranch,
      branchName: input.actualBranch,
    });
    if (activeWorkspaceId !== input.sourceExecutionWorkspaceId) {
      const [sourceWorkspace] = await input.db
        .select({ branchName: executionWorkspaces.branchName })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, input.sourceExecutionWorkspaceId));
      expect(sourceWorkspace?.branchName).toBe(input.expectedBranch);
    }

    const comments = await readContainmentComments(input.db, [input.sourceIssueId]);
    const resolvedRecoveryActionId = recoveryRows.length === 1 ? recoveryRows[0]?.id : null;
    expect(comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          authorType: "system",
          body: expect.stringContaining("Execution workspace branch reconciled."),
        }),
      ]),
    );
    if (resolvedRecoveryActionId) {
      expect(comments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            authorType: "system",
            body: expect.stringContaining(`Recovery action: \`${resolvedRecoveryActionId}\``),
          }),
        ]),
      );
    }

    const activities = await input.db
      .select()
      .from(activityLog)
      .where(eq(activityLog.entityId, activeWorkspaceId));
    expect(activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorType: "system",
          actorId: "workspace_runtime",
          action: "execution_workspace.branch_reconciled",
          details: expect.objectContaining({
            mode: "forward",
            fromBranch: input.expectedBranch,
            toBranch: input.actualBranch,
            ancestryVerdict: "ancestor",
          }),
        }),
      ]),
    );
  } else {
    const [sourceWorkspace] = await input.db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, input.sourceExecutionWorkspaceId));
    expect(sourceWorkspace?.branchName).toBe(input.expectedBranch);
  }
}

describeEmbeddedPostgres("heartbeat workspace branch containment", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempRoots: string[] = [];
  const heartbeatServices = new Set<Heartbeat>();
  const createHeartbeat = () => {
    const service = heartbeatService(db);
    heartbeatServices.add(service);
    return service;
  };

  async function seedProjectlessIsolatedIssue() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const issueIdentifier = `${issuePrefix}-1`;

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Projectless isolated worktree",
      status: "todo",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: issueIdentifier,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree" },
      },
    });
    return { companyId, agentId, issueId };
  }

  // Subscribes to `activity.logged` for the given action and, at the moment
  // each event fires, kicks off a `snapshot()` read on a connection outside
  // the transaction that logged it. Whether that read observes the committed
  // effect is what distinguishes "published after commit" from "published
  // from inside the transaction".
  function captureActivityEvents<T>(companyId: string, action: string, snapshot: () => Promise<T>) {
    const seen: { valueAtPublish: Promise<T> }[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      if (event.type !== "activity.logged") return;
      const payload = event.payload as Record<string, unknown>;
      if (payload.action !== action) return;
      seen.push({ valueAtPublish: snapshot() });
    });
    return { seen, stop: unsubscribe };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-branch-containment-");
    db = createDb(tempDb.connectionString);
  });

  afterEach(async () => {
    const servicesToDrain = [...heartbeatServices];
    await cleanupHeartbeatTestState(db, {
      async drainInFlightExecutions(timeoutMs) {
        await Promise.all(servicesToDrain.map((service) => service.drainInFlightExecutions(timeoutMs)));
      },
    }, {
      extraTruncateTables: ["environments", "instance_settings"],
    });
    heartbeatServices.clear();
    adapterExecute.mockReset();
    adapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      resultJson: { subtype: "success" },
      summary: "Branch-containment test run.",
      provider: "test",
      model: "test-model",
    }));
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  }, 60_000);

  it("blocks projectless isolated git-worktree issues before dispatch", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const issueIdentifier = `${issuePrefix}-1`;

    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Projectless isolated worktree",
      status: "todo",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: issueIdentifier,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree" },
      },
    });

    const heartbeat = createHeartbeat();
    const run = await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });

    expect(run).toBeNull();
    expect(adapterExecute).not.toHaveBeenCalled();

    const runRows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);
    expect(runRows).toEqual([]);

    const blockedIssue = await db
      .select({
        status: issues.status,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionAgentNameKey: issues.executionAgentNameKey,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(blockedIssue).toEqual({
      status: "blocked",
      checkoutRunId: null,
      executionRunId: null,
      executionAgentNameKey: null,
    });

    const wakeup = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId))
      .then((rows) => rows[0] ?? null);
    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
    });
    expect(asRecord(asRecord(wakeup?.payload).heartbeatSkip)).toEqual({
      code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
      reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
    });

    const comment = await db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId))
      .then((rows) => rows[0] ?? null);
    expect(comment?.body).toContain(WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE);

    const activity = await db
      .select({
        action: activityLog.action,
        details: activityLog.details,
      })
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId))
      .then((rows) => rows[0] ?? null);
    expect(activity?.action).toBe(WORKSPACE_PREFLIGHT_BLOCKED_ACTIVITY_ACTION);
    expect(activity?.details).toMatchObject({
      code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
      reason: WORKSPACE_WORKTREE_REQUIRES_PROJECT_MESSAGE,
      remediation: WORKSPACE_WORKTREE_REQUIRES_PROJECT_REMEDIATION,
      resolvedMode: "isolated_workspace",
      resolvedStrategy: "git_worktree",
      hasResolvablePriorSessionWorkspace: false,
    });

    await db
      .update(issues)
      .set({ executionWorkspaceSettings: { mode: "agent_default" }, updatedAt: new Date() })
      .where(eq(issues.id, issueId));
    const retriedRun = await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "workspace_repaired",
      reason: "workspace_preflight_repaired",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "workspace_preflight_repaired" },
    });

    expect(retriedRun).not.toBeNull();
    const latestPreflightActivity = await db
      .select({ action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(and(
        eq(activityLog.entityId, issueId),
        inArray(activityLog.action, WORKSPACE_PREFLIGHT_STATE_ACTIVITY_ACTIONS),
      ))
      .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    expect(latestPreflightActivity?.action).toBe(WORKSPACE_PREFLIGHT_CLEARED_ACTIVITY_ACTION);
    expect(latestPreflightActivity?.details).toMatchObject({
      code: WORKSPACE_WORKTREE_REQUIRES_PROJECT_CODE,
      requestedReason: "workspace_preflight_repaired",
    });
  });

  // BLO-21605: the preflight-block branch of `enqueueWakeup` used to fire
  // `logActivity` from inside its `db.transaction` callback, so a consumer
  // could receive `activity.logged` before the issue's `blocked` status
  // committed, and a rolled-back transaction still emitted an event for a
  // block that never took effect.
  it("emits no activity.logged event when the workspace-preflight-block transaction fails to commit", async () => {
    const { companyId, agentId, issueId } = await seedProjectlessIsolatedIssue();

    // Runs the real transaction -- issue update, comment insert, wakeup
    // request insert, and the activity_log insert all succeed -- then aborts
    // it, standing in for a commit-time failure.
    const rollbackDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return (callback: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
            (target.transaction as unknown as (
              cb: (tx: unknown) => Promise<unknown>,
              ...args: unknown[]
            ) => Promise<unknown>)(async (tx) => {
              await callback(tx);
              throw new Error("simulated commit failure after insert");
            }, ...rest);
        }
        return Reflect.get(target, property, receiver);
      },
    }) as Db;
    const rollbackHeartbeat = heartbeatService(rollbackDb);
    heartbeatServices.add(rollbackHeartbeat);

    const events = captureActivityEvents(
      companyId,
      "issue.workspace_preflight_blocked",
      () => db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]?.status ?? null),
    );
    try {
      await expect(rollbackHeartbeat.wakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      })).rejects.toBeDefined();
    } finally {
      events.stop();
    }

    expect(
      events.seen,
      "a rolled-back preflight block must not publish a phantom activity event",
    ).toHaveLength(0);
    const issue = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("todo");
    const activity = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    expect(activity).toHaveLength(0);
  }, 15_000);

  it("publishes issue.workspace_preflight_blocked only once the blocked status is visible", async () => {
    const { companyId, agentId, issueId } = await seedProjectlessIsolatedIssue();

    const events = captureActivityEvents(
      companyId,
      "issue.workspace_preflight_blocked",
      () => db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]?.status ?? null),
    );
    try {
      const run = await createHeartbeat().wakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      });
      expect(run).toBeNull();
    } finally {
      events.stop();
    }

    expect(events.seen).toHaveLength(1);
    // Read taken from inside the event listener, on a connection outside the
    // blocking transaction: the "blocked" status is only visible there after
    // commit, so a pre-commit publication would observe the stale "todo"
    // status instead.
    await expect(
      events.seen[0]!.valueAtPublish,
      "the blocked status must already be visible to other connections when the event fires",
    ).resolves.toBe("blocked");
  });

  it("repeats the recovered-from-remote warning until a run with it in the prompt succeeds (BLO-68690)", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    // "finalize" is the call site with no pre-made local branch or worktree.
    const seeded = await seedBranchContainmentRun(db, repoRoot, "finalize");
    await runGit(repoRoot, ["remote", "add", "fork", repoRoot]);
    await runGit(repoRoot, ["update-ref", `refs/remotes/fork/${seeded.expectedBranch}`, "HEAD"]);
    const delivered: boolean[] = [];
    let attempt = 0;
    adapterExecute.mockImplementation((async (input: unknown) => {
      const { context, onMeta } = input as AdapterExecutionContext;
      const prompt = renderPaperclipWakePrompt(context.paperclipWake);
      delivered.push(prompt.includes("had no local copy"));
      attempt += 1;
      // Run 1 fails with the warning in its prompt; run 2 succeeds, but its adapter reports no prompt.
      await onMeta?.({ adapterType: "test", command: "test", ...(attempt === 2 ? {} : { prompt }) });
      if (attempt === 1) throw new Error("adapter launch failed");
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        resultJson: { subtype: "success" },
        summary: "ok",
        provider: "test",
        model: "test-model",
      };
    }) as typeof adapterExecute);

    await createHeartbeat().resumeQueuedRuns();

    // The server queues the retry itself, then a handoff run after the first success.
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThanOrEqual(3), { timeout: 45_000 });
    expect(delivered.slice(0, 3)).toEqual([true, true, true]);
    await vi.waitFor(
      () => expect(runGit(repoRoot, ["config", "--get", `branch.${seeded.expectedBranch}.paperclipRecoveredFrom`])).rejects.toThrow(),
      { timeout: 45_000 },
    );
  }, 90_000);

  it("keeps the recovered-from-remote warning when a succeeded run is overridden to failed (BLO-68690)", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const seeded = await seedBranchContainmentRun(db, repoRoot, "finalize");
    await runGit(repoRoot, ["remote", "add", "fork", repoRoot]);
    await runGit(repoRoot, ["update-ref", `refs/remotes/fork/${seeded.expectedBranch}`, "HEAD"]);
    const delivered: boolean[] = [];
    let emptyResult = true;
    adapterExecute.mockImplementation((async (input: unknown) => {
      const { context, onMeta } = input as AdapterExecutionContext;
      const prompt = renderPaperclipWakePrompt(context.paperclipWake);
      delivered.push(prompt.includes("had no local copy"));
      await onMeta?.({ adapterType: "test", command: "test", prompt });
      const resultJson = emptyResult ? {} : { subtype: "success" };
      emptyResult = false;
      return { exitCode: 0, signal: null, timedOut: false, resultJson, summary: "ok", provider: "test", model: "test-model" };
    }) as typeof adapterExecute);

    await createHeartbeat().resumeQueuedRuns();

    // Run 1 exits 0 but its empty result is overridden to failed; the retry must still warn.
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThanOrEqual(2), { timeout: 45_000 });
    expect(delivered.slice(0, 2)).toEqual([true, true]);
  }, 90_000);

  it.each([
    ["workspace-runtime fresh worktree reuse", "fresh_realize" as const, null],
    ["workspace-runtime persisted restore", "persisted_restore" as const, "source-workspace"],
  ])("contains mid-change branch divergence at %s", async (_name, callSite, expectedWorkspaceId) => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const seeded = await seedBranchContainmentRun(db, repoRoot, callSite);

    if (callSite === "finalize") {
      adapterExecute.mockImplementationOnce(async (adapterInput) => {
        const workspace = readAdapterWorkspace(adapterInput);
        const actualBranch = `${workspace.branchName.replace(/-recorded$/, "")}-actual`;
        await db
          .update(issues)
          .set({
            executionWorkspaceId: workspace.executionWorkspaceId,
            executionWorkspacePreference: "reuse_existing",
            executionWorkspaceSettings: { mode: "isolated_workspace" },
            updatedAt: new Date(),
          })
          .where(eq(issues.id, seeded.sameWorkspaceSiblingId));
        await runGit(workspace.cwd, ["checkout", "-b", actualBranch]);
        await writeFile(path.join(workspace.cwd, "actual-branch.txt"), "actual branch work\n", "utf8");
        await runGit(workspace.cwd, ["add", "actual-branch.txt"]);
        await runGit(workspace.cwd, ["commit", "-m", "Add actual branch work"]);
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          resultJson: { subtype: "success" },
          summary: "Adapter completed after switching to an unrecorded branch.",
          provider: "test",
          model: "test-model",
        };
      });
    }

    const heartbeat = createHeartbeat();
    await heartbeat.resumeQueuedRuns();

    await expectContainedWorkspaceBranchFailure({
      db,
      heartbeat,
      runId: seeded.runId,
      companyId: seeded.companyId,
      sourceIssueId: seeded.sourceIssueId,
      sameWorkspaceSiblingId: seeded.sameWorkspaceSiblingId,
      otherWorkspaceSiblingId: seeded.otherWorkspaceSiblingId,
      sourceExecutionWorkspaceId:
        expectedWorkspaceId === "source-workspace"
          ? seeded.sourceExecutionWorkspaceId
          : expectedWorkspaceId === "runtime-workspace"
            ? undefined
            : null,
      expectedBranch: seeded.expectedBranch,
      actualBranch: seeded.actualBranch,
    });
    expect(adapterExecute).toHaveBeenCalledTimes(callSite === "finalize" ? 1 : 0);
  }, 60_000);

  it.each([
    ["workspace-runtime fresh worktree reuse", "fresh_realize" as const, false],
    ["workspace-runtime persisted restore", "persisted_restore" as const, false],
    ["heartbeat finalization", "finalize" as const, false],
  ])("auto-reconciles forward branch divergence at %s when the flag is enabled", async (_name, callSite, expectsExistingRecordUpdate) => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const seeded = await seedBranchContainmentRun(db, repoRoot, callSite, {
      enableWorkspaceBranchReconcileForward: true,
    });

    const expectedWorktreeStateAfterReconcile = {
      head: callSite === "finalize" ? "" : await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]),
      status: callSite === "finalize" ? "" : await readGit(seeded.worktreePath, ["status", "--porcelain", "--untracked-files=all"]),
    };
    let expectedResolvedRecoveryActionFingerprint: string | null = null;
    if (callSite === "fresh_realize" && expectsExistingRecordUpdate) {
      const expectedHeadSha = await readGit(seeded.worktreePath, ["rev-parse", seeded.expectedBranch]);
      const actualHeadSha = await readGit(seeded.worktreePath, ["rev-parse", seeded.actualBranch]);
      expectedResolvedRecoveryActionFingerprint = fingerprintWorkspaceBranchIncoherenceForTest({
        sourceIssueId: seeded.sourceIssueId,
        executionWorkspaceId: null,
        worktreePath: seeded.worktreePath,
        expectedBranch: seeded.expectedBranch,
        actualBranch: seeded.actualBranch,
        cleanliness: "clean",
        expectedHeadSha,
        actualHeadSha,
      });
      const now = new Date("2026-07-07T00:00:01.000Z");
      await db.insert(issueRecoveryActions).values({
        id: randomUUID(),
        companyId: seeded.companyId,
        sourceIssueId: seeded.sourceIssueId,
        kind: "workspace_validation",
        status: "active",
        ownerType: "agent",
        ownerAgentId: seeded.agentId,
        cause: "workspace_validation_failed",
        fingerprint: expectedResolvedRecoveryActionFingerprint,
        evidence: {},
        nextAction: "Retry after fresh worktree branch adoption can be audited.",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      });
    }

    adapterExecute.mockImplementationOnce(async (adapterInput) => {
      if (callSite === "finalize") {
        const workspace = readAdapterWorkspace(adapterInput);
        const actualBranch = `${workspace.branchName.replace(/-recorded$/, "")}-actual`;
        await db
          .update(issues)
          .set({
            executionWorkspaceId: workspace.executionWorkspaceId,
            executionWorkspacePreference: "reuse_existing",
            executionWorkspaceSettings: { mode: "isolated_workspace" },
            updatedAt: new Date(),
          })
          .where(eq(issues.id, seeded.sameWorkspaceSiblingId));
        await runGit(workspace.cwd, ["checkout", "-b", actualBranch]);
        await writeFile(path.join(workspace.cwd, "actual-branch.txt"), "actual branch work\n", "utf8");
        await runGit(workspace.cwd, ["add", "actual-branch.txt"]);
        await runGit(workspace.cwd, ["commit", "-m", "Add actual branch work"]);
        expectedWorktreeStateAfterReconcile.head = await readGit(workspace.cwd, ["rev-parse", "HEAD"]);
        expectedWorktreeStateAfterReconcile.status = await readGit(workspace.cwd, ["status", "--porcelain", "--untracked-files=all"]);
      }
      await db
        .update(issues)
        .set({
          status: "done",
          completedAt: new Date(),
          checkoutRunId: null,
          executionRunId: null,
          updatedAt: new Date(),
        })
        .where(eq(issues.id, seeded.sourceIssueId));
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        resultJson: { subtype: "success" },
        summary: callSite === "finalize"
          ? "Adapter completed after switching to an unrecorded branch."
          : "Adapter completed after branch reconciliation.",
        provider: "test",
        model: "test-model",
      };
    });

    const heartbeat = createHeartbeat();
    await heartbeat.resumeQueuedRuns();

    await expectForwardBranchReconciled({
      db,
      heartbeat,
      runId: seeded.runId,
      sourceIssueId: seeded.sourceIssueId,
      sourceExecutionWorkspaceId: seeded.sourceExecutionWorkspaceId,
      expectedBranch: seeded.expectedBranch,
      actualBranch: seeded.actualBranch,
      expectedWorktreeStateAfterReconcile,
      worktreePath: seeded.worktreePath,
      expectsExistingRecordUpdate,
      expectedResolvedRecoveryActionFingerprint,
    });
    expect(adapterExecute).toHaveBeenCalledTimes(1);
  }, 90_000);

  it("keeps a baseRef set while the heartbeat restores the workspace (BLO-64470)", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const seeded = await seedBranchContainmentRun(db, repoRoot, "persisted_restore", {
      enableWorkspaceBranchReconcileForward: true,
    });
    const row = eq(executionWorkspaces.id, seeded.sourceExecutionWorkspaceId);
    duringRestore.run = () => db.update(executionWorkspaces).set({ baseRef: "release-x" }).where(row);

    const heartbeat = createHeartbeat();
    await heartbeat.resumeQueuedRuns();
    const run = await waitForRunToFinish(heartbeat, seeded.runId, 45_000);
    duringRestore.run = null;

    expect(run?.status).toBe("succeeded");
    const [workspace] = await db.select({ baseRef: executionWorkspaces.baseRef }).from(executionWorkspaces).where(row);
    expect(workspace?.baseRef).toBe("release-x");
  }, 90_000);

  it("records a recreated worktree's base when the run fails before saving the workspace (BLO-64822)", async () => {
    const repoRoot = await createGitRepo();
    tempRoots.push(repoRoot);
    const seeded = await seedBranchContainmentRun(db, repoRoot, "persisted_restore", {
      enableWorkspaceBranchReconcileForward: true,
    });
    await runGit(repoRoot, ["worktree", "remove", "--force", seeded.worktreePath]);
    await runGit(repoRoot, ["branch", "-D", seeded.expectedBranch]);
    const row = eq(executionWorkspaces.id, seeded.sourceExecutionWorkspaceId);
    await db.update(executionWorkspaces)
      .set({ metadata: { baseRefSnapshot: { resolvedSha: "0".repeat(40) } } })
      .where(row);
    duringRestore.run = async () => {
      throw new Error("failed before saving the workspace");
    };

    const heartbeat = createHeartbeat();
    await heartbeat.resumeQueuedRuns();
    const run = await waitForRunToFinish(heartbeat, seeded.runId, 45_000);
    duringRestore.run = null;

    expect(run?.status).toBe("failed");
    const [workspace] = await db.select({ metadata: executionWorkspaces.metadata }).from(executionWorkspaces).where(row);
    expect(asRecord(workspace?.metadata).baseRefSnapshot).toMatchObject({
      resolvedSha: await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]),
    });
  }, 90_000);
});
