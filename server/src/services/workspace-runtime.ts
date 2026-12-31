import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { GitExecGuardError, guardGitArgs, repositoryOnlyFilters } from "@paperclipai/adapter-utils/git-exec-guard";
import type { AdapterRuntimeServiceReport } from "@paperclipai/adapter-utils";
import {
  gitGlobalOptions,
  isKnownPublishingGitVerb,
} from "@paperclipai/adapter-utils/github-git-egress-shim";
import type { Db } from "@paperclipai/db";
import {
  executionWorkspaces,
  externalRuntimeReservations,
  heartbeatRuns,
  issueComments,
  issues,
  projectWorkspaces,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  collectBranchTemplateProblems,
  listWorkspaceServiceCommandDefinitions,
  type ExecutionWorkspaceRunScope,
  type GitWorktreeBranchAncestryVerdict,
  type GitWorktreeBranchIncoherenceEvidence as SharedGitWorktreeBranchIncoherenceEvidence,
  type GitWorktreeInProgressOperation,
  type WorkspaceOperationPhase,
  type WorkspaceRuntimeDesiredState,
  type WorkspaceRuntimeServiceStateMap,
} from "@paperclipai/shared";
import { and, desc, eq, exists, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { asNumber, asString, parseObject, renderTemplate } from "../adapters/utils.js";
import {
  resolveHomeAwarePath,
  resolveManagedProjectWorkspaceDir,
  resolvePaperclipInstanceRoot,
  resolvePlannedRealPath,
} from "../home-paths.js";
import { logger } from "../middleware/logger.js";
import { conflict } from "../errors.js";
import { REPO_MANAGED_WORKTREES_SUBPATH } from "../worktree-config.js";
import { pickServerEnv } from "./agent-host-execution.js";
import { formatGitProbeRefusal } from "./workspace-reuse-refusal-class.js";
import { compareProjectCheckoutOrigin, normalizeRepoIdentity } from "./project-checkout-origin.js";
import {
  createLocalServiceKey,
  findLocalServiceRegistryRecordByRuntimeServiceId,
  findAdoptableLocalService,
  isLocalServiceProcessInWorkspace,
  readLocalServiceProcessCwd,
  readLocalServicePortOwner,
  removeLocalServiceRegistryRecord,
  terminateLocalService,
  touchLocalServiceRegistryRecord,
  writeLocalServiceRegistryRecord,
} from "./local-service-supervisor.js";
import type { WorkspaceOperationRecorder } from "./workspace-operations.js";
import {
  authorizeOwnedGitWorktreeCleanup,
  lockGitWorktreeForOwner,
  pruneOwnStaleGitWorktree,
} from "./git-worktree-ownership.js";
import { executionWorkspaceService, readExecutionWorkspaceConfig } from "./execution-workspaces.js";
import { TERMINAL_HEARTBEAT_RUN_STATUS_VALUES } from "./issue-execution-lock.js";
import {
  buildAgentGitIdentityEnv,
  ensureCheckoutGitIdentity,
} from "./git-checkout-identity.js";
import { parseGitConfigValue, readLocalGitConfigValue } from "./git-local-config-file.js";
import { logActivity } from "./activity-log.js";
import { tailChars } from "./surrogate-caps.js";
import { readProjectWorkspaceRuntimeConfig } from "./project-workspace-runtime-config.js";
import {
  recordBaseRefRefreshFailure,
  recordExecutionWorkspaceTeardown,
  recordExecutionWorkspaceReclaimInspection,
  type ExecutionWorkspaceCleanupReason,
  type ExecutionWorkspaceTeardownTrigger,
} from "./metrics.js";

export function resolveShell(): string {
  const fallback = process.platform === "win32" ? "sh" : "/bin/sh";
  const shell = process.env.SHELL?.trim();
  if (!shell) return fallback;
  if (path.isAbsolute(shell) && !existsSync(shell)) return fallback;
  return shell;
}

export interface ExecutionWorkspaceInput {
  baseCwd: string;
  source: "project_primary" | "task_session" | "agent_home";
  projectId: string | null;
  workspaceId: string | null;
  repoUrl: string | null;
  repoRef: string | null;
}

export interface ExecutionWorkspaceIssueRef {
  id: string;
  identifier: string | null;
  title: string | null;
  workMode?: string | null;
}

export interface ExecutionWorkspaceAgentRef {
  id: string | null;
  name: string;
  companyId: string;
}

export interface RealizedExecutionWorkspace extends ExecutionWorkspaceInput {
  strategy: "project_primary" | "git_worktree";
  cwd: string;
  branchName: string | null;
  worktreePath: string | null;
  warnings: string[];
  created: boolean;
  baseRefSha?: string | null;
  pendingForwardBranchReconcile?: PendingForwardBranchReconcile | null;
}

export class WorkspaceRuntimeValidationFailure extends Error {
  code = "workspace_validation_failed" as const;
  resultJson: Record<string, unknown>;

  constructor(message: string, resultJson: Record<string, unknown>) {
    super(message);
    this.name = "WorkspaceRuntimeValidationFailure";
    this.resultJson = resultJson;
  }
}

export interface RuntimeServiceRef {
  id: string;
  companyId: string;
  projectId: string | null;
  projectWorkspaceId: string | null;
  executionWorkspaceId: string | null;
  issueId: string | null;
  serviceName: string;
  status: "starting" | "running" | "stopped" | "failed";
  lifecycle: "shared" | "ephemeral";
  scopeType: "project_workspace" | "execution_workspace" | "run" | "agent";
  scopeId: string | null;
  reuseKey: string | null;
  command: string | null;
  cwd: string | null;
  port: number | null;
  url: string | null;
  provider: "local_process" | "adapter_managed";
  providerRef: string | null;
  ownerAgentId: string | null;
  startedByRunId: string | null;
  lastUsedAt: string;
  startedAt: string;
  stoppedAt: string | null;
  stopPolicy: Record<string, unknown> | null;
  healthStatus: "unknown" | "healthy" | "unhealthy";
  reused: boolean;
}

export class WorkspaceRepoMismatchError extends Error {
  code = "workspace_repo_mismatch";

  constructor(message: string) {
    super(message);
    this.name = "WorkspaceRepoMismatchError";
  }
}

// BLO-48207: deterministic — re-dispatching cannot make a missing branch appear.
export class WorkspaceBaseRefUnresolvableError extends Error {
  code = "workspace_base_ref_unresolvable";

  constructor(message: string) {
    super(message);
    this.name = "WorkspaceBaseRefUnresolvableError";
  }
}

export class WorkspaceGitSubmoduleError extends Error {
  code = "workspace_git_submodule_unavailable";

  constructor(message: string) {
    super(message);
    this.name = "WorkspaceGitSubmoduleError";
  }
}

interface RuntimeServiceRecord extends RuntimeServiceRef {
  db?: Db;
  child: ChildProcess | null;
  leaseRunIds: Set<string>;
  idleTimer: ReturnType<typeof globalThis.setTimeout> | null;
  envFingerprint: string;
  serviceKey: string;
  profileKind: string;
  processGroupId: number | null;
}

type LocalRuntimeServiceStart = {
  record: RuntimeServiceRecord;
  readiness: Promise<void>;
};

type StoppedRuntimeServiceReuseCandidate = {
  id: string;
  port: number | null;
};

const runtimeServicesById = new Map<string, RuntimeServiceRecord>();
const runtimeServicesByReuseKey = new Map<string, string>();
const runtimeServiceLeasesByRun = new Map<string, string[]>();

// Looks the list up on every push: a cancel can release the run while its acquire is still
// starting services, and the run's next release must find the later ones.
function leaseRuntimeServiceForRun(runId: string, serviceId: string) {
  const leases = runtimeServiceLeasesByRun.get(runId);
  if (leases) leases.push(serviceId);
  else runtimeServiceLeasesByRun.set(runId, [serviceId]);
}

const DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES = 256 * 1024;
/**
 * How long to keep draining stdio after the spawned command has already exited.
 *
 * `close` waits for every writer on the inherited pipes, so a descendant that
 * outlives the command can hold it open long after the command's own status is
 * known. Settling on a bound rather than on `close` keeps that from turning into
 * an unbounded wait. Healthy commands emit `close` within a tick of `exit`, so
 * this only elapses in the pathological case.
 */
const PROCESS_STDIO_DRAIN_GRACE_MS = 2_000;
const PROCESS_TIMEOUT_GROUP_LIVENESS_GRACE_MS = 750;
const PROCESS_TIMEOUT_GROUP_LIVENESS_POLL_MS = 25;
const WORKSPACE_SUBMODULE_REPAIR_TIMEOUT_MS = 5 * 60 * 1000;
let submoduleRepairTimeoutOverrideForTests: number | null = null;

// `git submodule status --recursive` is ~96% filesystem latency, not CPU: on the
// shared pim-multicast-gateway checkout only ~50ms of a 1160ms run is git work,
// the rest is metadata round-trips across 9 sequential submodule--helper walks on
// CephFS. Measured on that workspace (BLO-18784): warm p50 1163ms / p99 1356ms
// (n=20), cold worst case 5903ms (5.1x), and 2.3x further amplification under
// induced metadata load. 60s = 44x warm p99 = 10.2x cold worst case, and clears
// the composed cold-x-load amplification (~13.6s) by 4.4x.
//
// The budget is deliberately a backstop, NOT the safety mechanism. Because the
// cost tracks an unbounded-variance quantity, no constant makes a single attempt
// safe -- that is what the retry + non-fatal degrade below are for.
const WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS = 60_000;
const WORKSPACE_SUBMODULE_INSPECT_ATTEMPTS = 3;
const WORKSPACE_SUBMODULE_INSPECT_RETRY_DELAY_MS = 1_000;

// Upper bounds for the env overrides below. Deliberately *operational* limits
// rather than Node's `2^31 - 1` timer ceiling: clamping an oversized timeout to
// the ceiling would mean ~24.8 days, which does not bound the preflight at all
// -- it just trades fail-open for hang-forever. These keep the worst case an
// operator can configure bounded at 5 x 300s + backoff ~= 30 minutes, while
// staying far enough below the timer ceiling that no product of them can
// overflow it.
//
// 300s is 50x the measured cold worst case (5903ms) and matches
// `WORKSPACE_SUBMODULE_REPAIR_TIMEOUT_MS`. Past 5 attempts a checkout is broken,
// not slow -- that is the deterministic-failure path, which throws.
const WORKSPACE_SUBMODULE_INSPECT_MAX_TIMEOUT_MS = 300_000;
const WORKSPACE_SUBMODULE_INSPECT_MAX_ATTEMPTS = 5;
const WORKSPACE_SUBMODULE_INSPECT_MAX_RETRY_DELAY_MS = 30_000;

// Lower bound on the *timeout* override specifically. An oversized value and an
// undersized one fail open identically -- every probe times out, so every
// workspace takes the degrade path and the check stops running fleet-wide -- but
// only the oversized end was guarded. A seconds-vs-milliseconds slip
// (`...TIMEOUT_MS=60`, meaning the documented 60s) is the likeliest way to reach
// that state, and it is indistinguishable from a deliberate tightening without a
// floor.
//
// 15s is the smallest floor that keeps the floor itself outside the hazard it
// exists to exclude. The bound has to be a budget under which a *healthy*
// checkout still completes, and the slowest healthy inspection measured on the
// shared CephFS tree is the composed cold-x-load case, ~13.6s (5.1x cold cache
// x 2.3x induced metadata load, see above) -- so anything at or below that lets
// an operator sit exactly at the minimum and still degrade every cold first
// touch, which is the fail-open this floor is for. 15s clears it, and is 2.5x
// the cold worst case (5903ms) and 11x warm p99 (1356ms).
//
// It is deliberately not tighter. A floor between warm p99 and the cold worst
// case would look like it permits tightening during an incident, but the values
// it permits are exactly the ones that stop the check from running.
//
// No floor on `attempts` or `retryDelayMs`: the minimum each can reach is 1, and
// neither disables the check. `attempts=1` is a coherent "do not retry" choice
// (the pre-BLO-18784 behaviour), and a 1ms backoff only retries sooner.
const WORKSPACE_SUBMODULE_INSPECT_MIN_TIMEOUT_MS = 15_000;

/**
 * Env overrides for the submodule-inspection budget. Read at call time so they
 * can be tuned on a running server without a deploy.
 *
 * Out-of-range values fall back to the default rather than clamping to the
 * nearest bound: a value outside the operational range is a typo, and silently
 * honouring "some other number than the one you typed" is the same class of
 * surprise as the two truncation bugs called out below.
 */
function readBoundedIntEnv(
  name: string,
  fallback: number,
  bounds: { min?: number; max: number },
): number {
  const { min = 1, max } = bounds;
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  // Require an exact positive integer rather than truncating. A fractional value
  // like "0.5" satisfies a bare `> 0` check and then truncates to 0, which does
  // not fall back -- it disables `executeProcess`'s timeout (0 is not `> 0`
  // there) or skips the retry loop entirely. Both fail open silently, which is
  // the opposite of what an operator tuning this value would expect.
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  // Reject undersized values: a budget too small to ever complete makes every
  // probe time out and takes the degrade path on a healthy checkout, which is
  // the same fail-open as the oversized case below reached from the other end.
  if (parsed < min) return fallback;
  // Reject oversized values for the same reason. Every one of these settings
  // feeds a `setTimeout`, and Node clamps any delay above `2^31 - 1` ms to *1ms*
  // with a `TimeoutOverflowWarning`. So a plausible-looking large override (an
  // extra digit, or seconds/ms confusion) would make every probe time out
  // immediately and take the fail-open degradation path on a healthy checkout.
  if (parsed > max) return fallback;
  return parsed;
}

type SubmoduleInspectSettings = { timeoutMs: number; attempts: number; retryDelayMs: number };

let submoduleInspectSettingsOverrideForTests: Partial<SubmoduleInspectSettings> | null = null;
let processGroupLivenessProbeForTests: ((processGroupId: number) => boolean) | null = null;

/**
 * Test-only seam for the inspection budget. Tests need a timeout small enough to
 * guarantee a stall, which is deliberately below what the env override accepts
 * (see `WORKSPACE_SUBMODULE_INSPECT_MIN_TIMEOUT_MS`) -- so forcing a timeout must
 * not go through the operator-facing path. Same convention as
 * `resetRuntimeServicesForTests`: not reachable from configuration, which is the
 * whole point of keeping it separate from the env overrides. Pass `null` to clear.
 */
export function setSubmoduleInspectSettingsForTests(override: Partial<SubmoduleInspectSettings> | null) {
  submoduleInspectSettingsOverrideForTests = override;
}

export function setSubmoduleRepairTimeoutForTests(override: number | null) {
  submoduleRepairTimeoutOverrideForTests = override;
}

export function setProcessGroupLivenessProbeForTests(override: ((processGroupId: number) => boolean) | null) {
  processGroupLivenessProbeForTests = override;
}

function readSubmoduleInspectSettings(): SubmoduleInspectSettings {
  return {
    timeoutMs: readBoundedIntEnv(
      "PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS",
      WORKSPACE_SUBMODULE_INSPECT_TIMEOUT_MS,
      {
        min: WORKSPACE_SUBMODULE_INSPECT_MIN_TIMEOUT_MS,
        max: WORKSPACE_SUBMODULE_INSPECT_MAX_TIMEOUT_MS,
      },
    ),
    attempts: readBoundedIntEnv(
      "PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_ATTEMPTS",
      WORKSPACE_SUBMODULE_INSPECT_ATTEMPTS,
      { max: WORKSPACE_SUBMODULE_INSPECT_MAX_ATTEMPTS },
    ),
    retryDelayMs: readBoundedIntEnv(
      "PAPERCLIP_WORKSPACE_SUBMODULE_INSPECT_RETRY_DELAY_MS",
      WORKSPACE_SUBMODULE_INSPECT_RETRY_DELAY_MS,
      { max: WORKSPACE_SUBMODULE_INSPECT_MAX_RETRY_DELAY_MS },
    ),
    ...(submoduleInspectSettingsOverrideForTests ?? {}),
  };
}

type ProcessOutputCapture = {
  text: string;
  truncated: boolean;
  totalBytes: number;
};

type ProcessOutputAccumulator = {
  append(chunk: string): void;
  finish(): ProcessOutputCapture;
};

export async function resetRuntimeServicesForTests() {
  for (const record of runtimeServicesById.values()) {
    clearIdleTimer(record);
  }
  runtimeServicesById.clear();
  runtimeServicesByReuseKey.clear();
  runtimeServiceLeasesByRun.clear();
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

type WorkspaceLinkMismatch = {
  packageName: string;
  expectedPath: string;
  actualPath: string | null;
};

function readJsonFile(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

function findWorkspaceRoot(startCwd: string) {
  let current = path.resolve(startCwd);
  while (true) {
    if (existsSync(path.join(current, "pnpm-workspace.yaml"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isLinkedGitWorktreeCheckout(rootDir: string) {
  const gitMetadataPath = path.join(rootDir, ".git");
  if (!existsSync(gitMetadataPath)) return false;

  const stat = lstatSync(gitMetadataPath);
  if (!stat.isFile()) return false;

  return readFileSync(gitMetadataPath, "utf8").trimStart().startsWith("gitdir:");
}

function discoverWorkspacePackagePaths(rootDir: string): Map<string, string> {
  const packagePaths = new Map<string, string>();
  const ignoredDirNames = new Set([".git", ".paperclip", "dist", "node_modules"]);

  function visit(dirPath: string) {
    if (!existsSync(dirPath)) return;

    const packageJsonPath = path.join(dirPath, "package.json");
    if (existsSync(packageJsonPath)) {
      const packageJson = readJsonFile(packageJsonPath);
      if (typeof packageJson.name === "string" && packageJson.name.length > 0) {
        packagePaths.set(packageJson.name, dirPath);
      }
    }

    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (ignoredDirNames.has(entry.name)) continue;
      visit(path.join(dirPath, entry.name));
    }
  }

  visit(path.join(rootDir, "packages"));
  visit(path.join(rootDir, "server"));
  visit(path.join(rootDir, "ui"));
  visit(path.join(rootDir, "cli"));

  return packagePaths;
}

function findServerWorkspaceLinkMismatches(rootDir: string): WorkspaceLinkMismatch[] {
  const serverPackageJsonPath = path.join(rootDir, "server", "package.json");
  if (!existsSync(serverPackageJsonPath)) return [];

  const serverPackageJson = readJsonFile(serverPackageJsonPath);
  const dependencies = {
    ...(serverPackageJson.dependencies as Record<string, unknown> | undefined),
    ...(serverPackageJson.devDependencies as Record<string, unknown> | undefined),
  };
  const workspacePackagePaths = discoverWorkspacePackagePaths(rootDir);
  const mismatches: WorkspaceLinkMismatch[] = [];

  for (const [packageName, version] of Object.entries(dependencies)) {
    if (typeof version !== "string" || !version.startsWith("workspace:")) continue;

    const expectedPath = workspacePackagePaths.get(packageName);
    if (!expectedPath) continue;
    const normalizedExpectedPath = existsSync(expectedPath) ? path.resolve(realpathSync(expectedPath)) : path.resolve(expectedPath);

    const linkPath = path.join(rootDir, "server", "node_modules", ...packageName.split("/"));
    const actualPath = existsSync(linkPath) ? path.resolve(realpathSync(linkPath)) : null;
    if (actualPath === normalizedExpectedPath) continue;

    mismatches.push({
      packageName,
      expectedPath: normalizedExpectedPath,
      actualPath,
    });
  }

  return mismatches;
}

export async function ensureServerWorkspaceLinksCurrent(
  startCwd: string,
  opts?: {
    onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  },
) {
  const workspaceRoot = findWorkspaceRoot(startCwd);
  if (!workspaceRoot) return;
  if (!isLinkedGitWorktreeCheckout(workspaceRoot)) return;

  const mismatches = findServerWorkspaceLinkMismatches(workspaceRoot);
  if (mismatches.length === 0) return;

  if (opts?.onLog) {
    await opts.onLog("stdout", "[runtime] detected stale workspace package links for server; relinking dependencies...\n");
    for (const mismatch of mismatches) {
      await opts.onLog(
        "stdout",
        `[runtime]   ${mismatch.packageName}: ${mismatch.actualPath ?? "missing"} -> ${mismatch.expectedPath}\n`,
      );
    }
  }

  for (const mismatch of mismatches) {
    const linkPath = path.join(workspaceRoot, "server", "node_modules", ...mismatch.packageName.split("/"));
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.rm(linkPath, { recursive: true, force: true });
    await fs.symlink(mismatch.expectedPath, linkPath);
  }

  const remainingMismatches = findServerWorkspaceLinkMismatches(workspaceRoot);
  if (remainingMismatches.length === 0) return;

  throw new Error(
    `Workspace relink did not repair all server package links: ${remainingMismatches.map((item) => item.packageName).join(", ")}`,
  );
}

export function sanitizeRuntimeServiceBaseEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith("PAPERCLIP_")) {
      delete env[key];
    }
  }
  delete env.DATABASE_URL;
  delete env.npm_config_tailscale_auth;
  delete env.npm_config_authenticated_private;
  return env;
}

function stableRuntimeServiceId(input: {
  adapterType: string;
  runId: string;
  scopeType: RuntimeServiceRef["scopeType"];
  scopeId: string | null;
  serviceName: string;
  reportId: string | null;
  providerRef: string | null;
  reuseKey: string | null;
}) {
  if (input.reportId) return input.reportId;
  const digest = createHash("sha256")
    .update(
      stableStringify({
        adapterType: input.adapterType,
        runId: input.runId,
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        serviceName: input.serviceName,
        providerRef: input.providerRef,
        reuseKey: input.reuseKey,
      }),
    )
    .digest("hex")
    .slice(0, 32);
  return `${input.adapterType}-${digest}`;
}

function toRuntimeServiceRef(record: RuntimeServiceRecord, overrides?: Partial<RuntimeServiceRef>): RuntimeServiceRef {
  return {
    id: record.id,
    companyId: record.companyId,
    projectId: record.projectId,
    projectWorkspaceId: record.projectWorkspaceId,
    executionWorkspaceId: record.executionWorkspaceId,
    issueId: record.issueId,
    serviceName: record.serviceName,
    status: record.status,
    lifecycle: record.lifecycle,
    scopeType: record.scopeType,
    scopeId: record.scopeId,
    reuseKey: record.reuseKey,
    command: record.command,
    cwd: record.cwd,
    port: record.port,
    url: record.url,
    provider: record.provider,
    providerRef: record.providerRef,
    ownerAgentId: record.ownerAgentId,
    startedByRunId: record.startedByRunId,
    lastUsedAt: record.lastUsedAt,
    startedAt: record.startedAt,
    stoppedAt: record.stoppedAt,
    stopPolicy: record.stopPolicy,
    healthStatus: record.healthStatus,
    reused: record.reused,
    ...overrides,
  };
}

function sanitizeSlugPart(value: string | null | undefined, fallback: string): string {
  const raw = (value ?? "").trim().toLowerCase();
  const normalized = raw
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return normalized.length > 0 ? normalized : fallback;
}

/**
 * The data a `workspaceStrategy.branchTemplate` renders against.
 *
 * Exported solely so a test can assert its leaf key set is exactly
 * `EXECUTION_WORKSPACE_BRANCH_TEMPLATE_KEYS` — the list write-time validation
 * accepts. Keeping the two in lockstep is what stops BLO-31281 recurring in the
 * other direction: a key added here but not declared there would be rejected at
 * write time despite rendering fine.
 */
export function buildWorkspaceTemplateData(input: {
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  projectId: string | null;
  repoRef: string | null;
}) {
  const issueIdentifier = input.issue?.identifier ?? input.issue?.id ?? "issue";
  const slug = sanitizeSlugPart(input.issue?.title, sanitizeSlugPart(issueIdentifier, "issue"));
  return {
    issue: {
      id: input.issue?.id ?? "",
      identifier: input.issue?.identifier ?? "",
      title: input.issue?.title ?? "",
    },
    agent: {
      id: input.agent.id ?? "",
      name: input.agent.name,
    },
    project: {
      id: input.projectId ?? "",
    },
    workspace: {
      repoRef: input.repoRef ?? "",
    },
    slug,
  };
}

function renderWorkspaceTemplate(template: string, input: {
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  projectId: string | null;
  repoRef: string | null;
}) {
  return renderTemplate(template, buildWorkspaceTemplateData(input));
}

function sanitizeBranchName(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-/.]+|[-/.]+$/g, "")
    .slice(0, 120) || "paperclip-work";
}

/**
 * Option (A) (BLO-9117): ensure the issue identifier is present in the branch
 * name so a merged PR ref-links at merge time (the github-webhook forward-capture
 * keys on the `BLO-` ref in the branch). The default branchTemplate already
 * carries `{{issue.identifier}}`; this guarantees it even when a custom template
 * omits it, by prepending the identifier when it's absent.
 *
 * sanitizeBranchName preserves case, so the uppercase `BLO-####` form the
 * (uppercase-only) webhook extractor requires survives. A unit test asserts the
 * result is extractor-matchable, locking this guarantee against a future
 * sanitizer that lowercases.
 */
export function applyIssueIdentifierToBranchName(
  renderedBranch: string,
  issueIdentifier: string | null | undefined,
): string {
  const base = sanitizeBranchName(renderedBranch);
  if (!issueIdentifier) return base;
  const sanitizedIdentifier = sanitizeBranchName(issueIdentifier);
  if (!sanitizedIdentifier || base.includes(sanitizedIdentifier)) return base;
  return sanitizeBranchName(`${sanitizedIdentifier}-${renderedBranch}`);
}

function isAbsolutePath(value: string) {
  return path.isAbsolute(value) || value.startsWith("~");
}

/** Width of the hex run token appended to per-run branch names. */
const RUN_SCOPE_TOKEN_LENGTH = 8;
/** Keep the composed name inside sanitizeBranchName's 120-char ceiling. */
const BRANCH_NAME_MAX_LENGTH = 120;

/**
 * BLO-23144 (2): clamp `branchName` into `budget` characters without losing the
 * issue identifier.
 *
 * The clamp truncates from the END, so it only preserves the identifier when the
 * identifier happens to sit at the FRONT of the rendered name. That is true for
 * the default branchTemplate and for anything `applyIssueIdentifierToBranchName`
 * had to prepend, which is why the original code could assert "applied after the
 * identifier step so the identifier survives" and be right in practice. It is
 * not true in general: a custom `branchTemplate` that renders the identifier
 * last (`{{agent.slug}}-{{issue.identifier}}`) puts it exactly where the cut
 * lands, and losing it breaks the BLO-9117 guarantee that a merged PR ref-links
 * at merge time — silently, because the branch still looks well-formed.
 *
 * When the cut would eat the identifier, re-anchor it at the front, where
 * end-truncation can never reach it, and spend whatever budget is left on the
 * original name.
 */
function clampBranchBasePreservingIdentifier(
  branchName: string,
  issueIdentifier: string | null | undefined,
  budget: number,
): string {
  if (branchName.length <= budget) return branchName;
  const clamped = branchName.slice(0, budget);
  const identifier = issueIdentifier ? sanitizeBranchName(issueIdentifier) : "";
  // Nothing to protect, it already survived the cut, or it was never in the name
  // to begin with (applyIssueIdentifierToBranchName's job, not this one's).
  if (!identifier || clamped.includes(identifier) || !branchName.includes(identifier)) {
    return clamped;
  }
  const prefix = `${identifier}-`;
  // Degenerate budget: an identifier that cannot fit alongside the run token has
  // nothing to re-anchor into. Prefer the plain clamp over emitting a branch that
  // is nothing but an identifier.
  if (prefix.length >= budget) return clamped;
  return `${prefix}${branchName.slice(0, budget - prefix.length)}`;
}

/**
 * BLO-19063: derive a run-scoped branch name so that two concurrent runs never
 * share a working tree.
 *
 * Worktrees are keyed by branch name (`worktreePath = join(parentDir, branch)`),
 * so making the branch run-unique makes the *path* run-unique for free. It also
 * keeps `git worktree add` legal: git refuses to check the same branch out
 * twice, so a per-run tree genuinely requires a per-run branch, not just a
 * per-run directory.
 *
 * The issue identifier is preserved in the result, so the BLO-9117 ref-linking
 * guarantee (see applyIssueIdentifierToBranchName) still holds — the token is
 * appended, never substituted, and the clamp re-anchors the identifier rather
 * than cutting it (see clampBranchBasePreservingIdentifier). Returns
 * `branchName` unchanged for `per_issue` scope or when no run id is available,
 * which is what keeps this opt-in rather than a fleet-wide migration.
 */
export function applyRunScopeToBranchName(
  branchName: string,
  runScope: ExecutionWorkspaceRunScope | null | undefined,
  heartbeatRunId: string | null | undefined,
  issueIdentifier?: string | null,
): string {
  if (runScope !== "per_run") return branchName;
  // Decide "is there a usable run id?" on the RAW id, before hashing. A hash maps
  // every input to a plausible-looking token, including "" and "-----", so
  // deciding on the digest would resurrect the exact failure the original code
  // avoided: runs without an id silently colliding on one token while still
  // looking per-run. A missing id must degrade to the issue-scoped name loudly.
  if (!/[A-Za-z0-9]/.test(heartbeatRunId ?? "")) return branchName;
  // BLO-23144 (3): hash the WHOLE run id rather than slicing its first 8
  // alphanumerics. For a UUID those 8 are just `time_low` — one field, ~32 bits —
  // so uniqueness rested on a fraction of the id and on the id happening to be a
  // UUID at all. A digest depends on every character and is stable across calls,
  // which is what the worktree lookup needs.
  const token = createHash("sha256")
    .update(heartbeatRunId ?? "")
    .digest("hex")
    .slice(0, RUN_SCOPE_TOKEN_LENGTH);
  const suffix = `-r${token}`;
  const base = clampBranchBasePreservingIdentifier(
    branchName,
    issueIdentifier,
    BRANCH_NAME_MAX_LENGTH - suffix.length,
  );
  return sanitizeBranchName(`${base}${suffix}`);
}

function resolveExecutionWorkspaceRunScope(raw: unknown): ExecutionWorkspaceRunScope {
  return asString(raw, "") === "per_run" ? "per_run" : "per_issue";
}

function resolveConfiguredPath(value: string, baseDir: string): string {
  if (isAbsolutePath(value)) {
    return resolveHomeAwarePath(value);
  }
  return path.resolve(baseDir, value);
}

/**
 * The real path of a worktree the server is about to create: below `<repo>/.paperclip/worktrees` or
 * `<instance>/worktrees`, links resolved. Call it again with its own result just before
 * `git worktree add`, because the checkout may have changed since.
 */
async function resolveContainedWorktreePath(repoRoot: string, worktreePath: string): Promise<string> {
  const target = await resolvePlannedRealPath(worktreePath).catch(() => null);
  const roots = [[repoRoot, REPO_MANAGED_WORKTREES_SUBPATH], [resolvePaperclipInstanceRoot(), "worktrees"]] as const;
  for (const [base, subpath] of roots) {
    const root = path.join(await resolvePlannedRealPath(base), subpath);
    if (target?.startsWith(`${root}${path.sep}`)) return target;
  }
  throw new Error(
    `Worktree path "${worktreePath}" is outside the worktree directories `
      + `(${roots.map(([base, subpath]) => path.join(base, subpath)).join(", ")}). `
      + "Correct workspaceStrategy.worktreeParentDir or branchTemplate, or the link in the path.",
  );
}

async function assertWorktreePathUnchanged(repoRoot: string, realPath: string): Promise<void> {
  if (await resolveContainedWorktreePath(repoRoot, realPath) !== realPath) {
    throw new Error(`Worktree path "${realPath}" changed while the worktree was being created.`);
  }
}

function formatCommandForDisplay(command: string, args: string[]) {
  return [command, ...args]
    .map((part) => (/^[A-Za-z0-9_./:-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

function trimToLastBytes(value: string, limit: number) {
  const byteLength = Buffer.byteLength(value, "utf8");
  if (byteLength <= limit) return value;
  const bytes = Buffer.from(value, "utf8");
  let start = byteLength - limit;
  // Do not start inside a multibyte character: skip its continuation bytes.
  while ((bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
}

function createProcessOutputCapture(maxBytes: number): ProcessOutputAccumulator {
  const limit = Math.max(1, Math.trunc(maxBytes));
  let text = "";
  let truncated = false;
  let totalBytes = 0;

  return {
    append(chunk: string) {
      if (!chunk) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");

      const combined = text + chunk;
      if (Buffer.byteLength(combined, "utf8") <= limit) {
        text = combined;
        return;
      }

      text = trimToLastBytes(combined, limit);
      truncated = true;
    },
    finish(): ProcessOutputCapture {
      if (!truncated) {
        return {
          text,
          truncated: false,
          totalBytes,
        };
      }
      return {
        text: `[output truncated to last ${limit} bytes; total ${totalBytes} bytes]\n${text}`,
        truncated: true,
        totalBytes,
      };
    },
  };
}

/**
 * `process.kill(-pgid, 0)` cannot distinguish a running process group from a
 * group leader that has exited but not yet been reaped by its parent: the
 * kernel keeps a zombie's PID reserved until `wait()` is called, so signal 0
 * still succeeds against it. That makes an unreaped-zombie leader read as
 * "alive". Accepted as a documented false *degrade* (a live tree misreported
 * as gone would be the dangerous direction; this is the safe one) rather than
 * corrected -- the alternative is parsing `/proc/<pid>/stat` for state `Z`,
 * which is Linux-only and buys a nuisance fix on the safe side of the
 * failure. See the `isProcessGroupAlive` test coverage for the documented
 * behaviour.
 */
function isProcessGroupAlive(processGroupId: number): boolean {
  if (process.platform === "win32") return false;
  if (processGroupLivenessProbeForTests) return processGroupLivenessProbeForTests(processGroupId);
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessGroupExitAfterKill(child: ChildProcess): Promise<boolean> {
  if (!child.pid || process.platform === "win32") return false;
  const processGroupId = child.pid;
  const deadline = Date.now() + PROCESS_TIMEOUT_GROUP_LIVENESS_GRACE_MS;

  while (isProcessGroupAlive(processGroupId)) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return true;
    await delay(Math.min(PROCESS_TIMEOUT_GROUP_LIVENESS_POLL_MS, remainingMs));
  }

  return false;
}

async function executeProcess(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
}): Promise<{
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  processGroupAliveAfterTimeout: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutBytes: number;
  stderrBytes: number;
}> {
  const proc = await new Promise<{
    stdout: ProcessOutputAccumulator;
    stderr: ProcessOutputAccumulator;
    code: number | null;
    timedOut: boolean;
    processGroupAliveAfterTimeout: boolean;
  }>((resolve, reject) => {
    let timedOut = false;
    let settled = false;
    let timeoutTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let killTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let drainTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
    const stdout = createProcessOutputCapture(input.maxStdoutBytes ?? DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES);
    const stderr = createProcessOutputCapture(input.maxStderrBytes ?? DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES);
    const onStdoutData = (chunk: Buffer | string) => {
      stdout.append(String(chunk));
    };
    const onStderrData = (chunk: Buffer | string) => {
      stderr.append(String(chunk));
    };
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      stdio: [input.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: input.env ?? process.env,
      // Lead a process group so a timeout can reap the whole tree. `git
      // submodule status --recursive` forks per submodule; signalling only the
      // command we spawned leaves those children running against the same
      // checkout -- still doing IO we have given up waiting for, and still
      // holding the stdio pipes that `close` waits on. Platform-guarded to match
      // the runtime-service spawn: on Windows `detached` means a new console,
      // not a process group, and `terminateChildProcess` falls back there anyway.
      detached: process.platform !== "win32",
    });

    // Decode across chunk boundaries so a split multibyte character stays whole.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    const clearTimers = () => {
      if (timeoutTimer) globalThis.clearTimeout(timeoutTimer);
      if (killTimer) globalThis.clearTimeout(killTimer);
      if (drainTimer) globalThis.clearTimeout(drainTimer);
      timeoutTimer = null;
      killTimer = null;
      drainTimer = null;
    };
    /**
     * Finish the SIGTERM -> SIGKILL escalation now instead of leaving it on the
     * clock.
     *
     * A timed-out call must not hand control back while the group-wide SIGKILL is
     * still only *scheduled*: the caller retries after a backoff shorter than the
     * remaining kill grace, so a descendant that ignored SIGTERM would still be
     * walking the same checkout when attempt N+1 spawns against it -- overlapping
     * git trees and extra metadata load during exactly the stall this is meant to
     * contain. Escalating here keeps "settled as timed out" coupled to "the tree
     * has been killed".
     *
     * SIGKILL is followed by a bounded liveness check rather than an unbounded
     * wait. A process wedged in uninterruptible IO on a stalled mount dies only
     * once that IO returns; if the group is still alive after the bound, callers
     * must treat the timeout as unresolved and avoid starting another tree
     * against the same checkout.
     */
    const escalateTermination = async () => {
      if (killTimer) {
        globalThis.clearTimeout(killTimer);
        killTimer = null;
      }
      terminateChildProcess(child, "SIGKILL");
      return await waitForProcessGroupExitAfterKill(child);
    };
    const cleanupCapturedStreams = (destroy: boolean) => {
      child.stdout?.off("data", onStdoutData);
      child.stderr?.off("data", onStderrData);
      if (destroy) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    };
    const settle = (code: number | null, options?: { destroyStreams?: boolean }) => {
      if (settled) return;
      settled = true;
      cleanupCapturedStreams(options?.destroyStreams ?? false);
      void (async () => {
        const processGroupAliveAfterTimeout = timedOut ? await escalateTermination() : false;
        clearTimers();
        resolve({ stdout, stderr, code, timedOut, processGroupAliveAfterTimeout });
      })();
    };

    const timeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.trunc(input.timeoutMs)
        : null;
    if (timeoutMs) {
      timeoutTimer = globalThis.setTimeout(() => {
        timedOut = true;
        terminateChildProcess(child, "SIGTERM");
        // Settle from *this* timer, not from the SIGTERM callback above: a
        // child wedged in uninterruptible I/O (D state) never delivers
        // SIGKILL, so it emits neither `exit` nor `close`, and without this
        // the wall-clock budget stops being enforced the moment SIGKILL is
        // merely scheduled -- the exact stranding BLO-18784 removed, reached
        // by a different route (BLO-20047). Settling here instead of inline
        // on SIGTERM preserves the 5s grace for a child that honours it.
        // `settle` already escalates to SIGKILL + a bounded liveness wait
        // when `timedOut`, so the redundant kill below is harmless.
        // Must hold the event loop open to fire even with nothing else
        // pending -- do not `.unref()` it.
        killTimer = globalThis.setTimeout(() => {
          killTimer = null;
          terminateChildProcess(child, "SIGKILL");
          settle(null, { destroyStreams: true });
        }, 5_000);
      }, timeoutMs);
    }
    // Without this, a character split between two chunks is lost.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", onStdoutData);
    child.stderr?.on("data", onStderrData);
    // A command that stops reading early says why in its exit code.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input.stdin);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanupCapturedStreams(true);
      void (async () => {
        await (timedOut ? escalateTermination() : Promise.resolve(false));
        clearTimers();
        reject(error);
      })();
    });
    // `exit` fires when the command itself terminates; `close` additionally
    // waits for every writer on the inherited pipes, which can include
    // descendants that outlive it. Stopping the budget here is what keeps the
    // two apart: once the command has exited, its status is definitive, so a
    // descendant holding a pipe open must not be allowed to let the timer fire
    // and relabel a deterministic failure (e.g. git's exit 128) as a timeout.
    child.on("exit", (code) => {
      // `error` can settle (and reject) without an `exit`, but the reverse
      // ordering is possible too; arming the drain after we have settled would
      // leave a timer nothing clears, holding the event loop open for its full
      // grace period to call a no-op.
      if (settled) return;
      if (timeoutTimer) globalThis.clearTimeout(timeoutTimer);
      timeoutTimer = null;
      // No kill-timer bookkeeping here: `killTimer` only exists once `timedOut`
      // is set, and `settle` owns finishing that escalation.
      // Bound the wait for the remaining stdio. Without this a lingering
      // descendant means `close` never arrives and the promise never settles --
      // the timeout budget stops being enforced at all, which is a worse
      // failure than the one it was meant to catch.
      drainTimer ??= globalThis.setTimeout(
        () => settle(code, { destroyStreams: true }),
        PROCESS_STDIO_DRAIN_GRACE_MS,
      );
    });
    child.on("close", (code) => {
      settle(code);
    });
  });
  const stdout = proc.stdout.finish();
  const stderr = proc.stderr.finish();
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    code: proc.code,
    timedOut: proc.timedOut,
    processGroupAliveAfterTimeout: proc.processGroupAliveAfterTimeout,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    stdoutBytes: stdout.totalBytes,
    stderrBytes: stderr.totalBytes,
  };
}

/**
 * Test seam for `executeProcess`.
 *
 * The exit-vs-close distinction it now draws is only observable here: proving it
 * needs a command that returns a definitive status while a descendant still
 * holds the inherited pipes, which no real `git` invocation can be made to do on
 * demand. Not reachable from configuration, same rationale as
 * `setSubmoduleInspectSettingsForTests`.
 */
export const executeProcessForTests = executeProcess;

/**
 * Test seam for `isProcessGroupAlive`. Every other test drives the
 * `setProcessGroupLivenessProbeForTests` override, which proves the policy
 * built on top of this function but never exercises the primitive itself --
 * see its doc comment for the accepted zombie-leader false positive this is
 * meant to cover.
 */
export const isProcessGroupAliveForTests = isProcessGroupAlive;

/**
 * The credential helper the egress `git` wrapper configures, in the image.
 *
 * PEN-3840: this was `/paperclip/.local/bin/github-token-credential-helper`, a copy the Helm
 * seed wrote onto the shared PVC. That seed is gone, and the stale PVC copy is deleted as this
 * card's post-merge step, so the old constant had two failure modes and no loud one between
 * them: until the file is deleted the server executes a **uid-1000-writable** helper while
 * holding the App installation token, and the moment it is deleted `existsSync` below goes
 * false and the credential arguments are silently dropped, so server-side fetches of private
 * repos lose auth with nothing failing.
 *
 * The image copy is root-owned (`Dockerfile`, `COPY --chmod=0755 docker/github-wrappers/`), and
 * it is the same script — the two generations were byte-identical but for which directory they
 * chain `paperclip-github-token-env` from.
 */
const SERVER_GIT_CREDENTIAL_HELPER_PATH =
  "/usr/local/libexec/paperclip/bin/github-token-credential-helper";

/** Where the real git binary lives in the runtime image. */
const SERVER_GIT_REAL_BINARY_PATH = "/usr/bin/git";

/**
 * Refuse to build an invocation that publishes, so the pin above cannot become
 * an unguarded egress path (PEN-4979).
 *
 * The pin's whole justification is that server code does not publish. Every
 * caller funnels through {@link resolveServerGitInvocation}, so this is the one
 * chokepoint where that can be enforced rather than asserted, and it covers the
 * two generic pass-throughs (`runGit`, `recordGitOperation`) a future call site
 * would most likely arrive through.
 *
 * **Classification is reused, not re-derived.** `isKnownPublishingGitVerb` is
 * the egress shim's own set. A second notion of "publishing" living in server
 * code is exactly the divergence `github-egress-door-parity.test.ts` exists to
 * prevent: both doors keep passing their own tests while one quietly stops
 * covering a verb.
 *
 * **This door is deliberately weaker than the agent door, and that asymmetry is
 * not an oversight.** The agent wrapper decides with the ALLOWLIST
 * (`isNonPublishingGitVerb`), refusing anything unrecognised. This one uses the
 * DENYLIST. It has to: `submodule` is deliberately absent from the allowlist —
 * `foreach` and `update` run configured commands with git's exec-path ahead of
 * PATH — and `submodule sync` / `submodule update --init` is precisely the
 * repair this pin was created to perform (BLO-41987). Deciding here with the
 * allowlist would refuse the one operation the pin exists for. So the honest
 * statement of what this buys is narrow: a verb the shim KNOWS publishes is
 * refused; an unrecognised verb still passes. Do not restate it as "server git
 * cannot publish".
 *
 * Scope, equally narrow: this guards a first-party call site in this module
 * written against this function. It is not an argv sanitiser for untrusted
 * input, and it resolves no aliases — `recordGitOperation`'s `args` are built
 * in-module and never from request data, so there is no caller for whom that
 * would be the relevant threat. Were one ever added, the right tool is the
 * shim's `classifyGitInvocation`, not a wider list here.
 *
 * The verb is located with the shim's `gitGlobalOptions` rather than read off
 * `args[0]`, so `["-c", "x=y", "push"]` is caught too. Over-skipping is safe
 * for the same reason it is safe in the shim (see `VALUE_TAKING_GLOBAL_OPTIONS`):
 * an over-skipped invocation publishes nothing, and under-skipping is the only
 * direction that opens a hole.
 */
function assertServerGitDoesNotPublish(args: readonly string[]): void {
  const verb = args[gitGlobalOptions(args).length];
  if (verb === undefined || !isKnownPublishingGitVerb(verb)) return;
  throw new Error(
    `resolveServerGitInvocation: refusing to build \`git ${verb}\` — this helper pins ` +
      `${SERVER_GIT_REAL_BINARY_PATH} past the agent egress wrapper and the pre-push hook, and its ` +
      `safety rests on server code not publishing (BLO-42838, PEN-4979). The system credential ` +
      `helper would authenticate such a push unprompted, so it would be both unguarded and ` +
      `unscanned. If the server must publish, route it through the reviewed publish path rather ` +
      `than widening this one.`,
  );
}

/**
 * Resolve the git the *server* runs, pinned past the agent egress wrapper
 * (BLO-42838).
 *
 * `deploy/helm/.../statefulset.yaml` publishes a wrapper `git` at
 * `${PAPERCLIP_HOME}/bin/git`, and the chart-managed container PATH puts that
 * directory ahead of `/usr/bin` for *every* process in the pod -- the server
 * included. So a bare `spawn("git")` here resolves to the agent publish guard,
 * which refuses every `submodule` form except `status`
 * (`isReadOnlySubmoduleInvocation`). That made `ensureGitSubmodulesReady`'s
 * repair step -- `submodule sync` then `submodule update --init` -- fail with
 * `workspace_git_submodule_unavailable` on any checkout whose submodules were
 * not already initialised, which is every freshly created worktree of a repo
 * that has them (BLO-41987).
 *
 * Widening the guard is the wrong repair and is refused on purpose: `submodule
 * foreach` runs an arbitrary command and `submodule update` runs a configured
 * `submodule.<name>.update = !<cmd>`, both with git's exec-path ahead of PATH,
 * so a `push` inside either reaches the real binary and neither this wrapper
 * nor the pre-push hook. The guard's subject is the *agent*; this module is
 * server code that does not publish, so pinning the real binary here removes
 * nothing the guard is there to enforce.
 *
 * That last clause used to be asserted here in prose — "it runs no `push`" —
 * and was true only by convention, because two of the three call sites are
 * generic pass-throughs (`runGit`, `recordGitOperation`). A future caller
 * passing `push` would have got an unguarded, unscanned publish path with
 * nothing failing, and `/etc/gitconfig`'s system credential helper would have
 * authenticated it unprompted (PEN-3183 §4). {@link
 * assertServerGitDoesNotPublish} now enforces it instead, so the comment and
 * the code agree and deleting the check fails CI (PEN-4979).
 *
 * The two `-c credential...` arguments are carried over verbatim from the
 * wrapper, and are load-bearing rather than cosmetic: the server does fetch
 * over https (`refreshRemoteTrackingBaseRef`), so without the helper that fetch
 * loses authentication. The empty assignment **must** come first, and that is
 * measured rather than assumed: git consults every helper configured for the
 * host in config order, and a worktree's `.git/config` is agent-writable, so an
 * agent can add its own. Against a repo-config helper, with system and global
 * config neutralised, the agent's helper was invoked when ours was merely
 * appended and was not invoked once the empty assignment preceded it. This
 * matches the wrapper's coverage exactly, including its limit: it resets the
 * `https://github.com`-scoped list only, not an unscoped `credential.helper`.
 * It defeats a helper added through *repo config*. Since PEN-3840 it is also a
 * trust boundary against a replaced helper *file*: the pinned helper is the
 * root-owned image copy under `/usr/local/libexec/paperclip/bin`, which uid 1000
 * cannot rewrite. It was previously the agent-writable `/paperclip` copy, and
 * that was the weaker half of this guarantee.
 *
 * Resolved per call rather than cached: two `existsSync` checks are free next to
 * spawning a process, and it keeps `PAPERCLIP_SERVER_GIT` overridable in tests
 * with no reset seam. The override is taken verbatim, with no credential
 * arguments, so a test's git shim sees the same argv on every host whether or
 * not the chart's helper happens to exist there. Off-image (dev, CI) the helper is absent, so the
 * credential arguments are dropped; `/usr/bin/git` is usually still present and
 * is used directly, so a test that stubs git must pin `PAPERCLIP_SERVER_GIT`
 * rather than prepend a shim to PATH. Bare `git` on PATH is the rare fallback
 * for a host with neither. `paths` exists
 * only so tests can drive both branches against real files; production passes
 * nothing.
 *
 * `cwd` is where the command runs. {@link guardGitArgs} makes git use the
 * host's programs, not the repository's. The override skips this too.
 */
export async function resolveServerGitInvocation(
  args: readonly string[],
  cwd: string,
  paths: { gitBinary?: string; credentialHelper?: string; timeoutMs?: number } = {},
): Promise<{ command: string; args: string[] }> {
  // First, so the PAPERCLIP_SERVER_GIT test seam below is covered as well: the
  // invariant is about what this module asks git to do, not which binary runs it.
  assertServerGitDoesNotPublish(args);
  const gitBinary = paths.gitBinary ?? SERVER_GIT_REAL_BINARY_PATH;
  const credentialHelper = paths.credentialHelper ?? SERVER_GIT_CREDENTIAL_HELPER_PATH;
  const override = process.env.PAPERCLIP_SERVER_GIT?.trim();
  if (override) return { command: override, args: [...args] };
  const command = existsSync(gitBinary) ? gitBinary : "git";
  const guard = (guarded: readonly string[]) =>
    guardGitArgs(guarded, cwd, paths.timeoutMs || undefined).catch((error: unknown) => {
      // The same stall as in the command itself, so callers retry or degrade as they do for that.
      if (!(error instanceof GitExecGuardError) || !error.timedOut) throw error;
      throw Object.assign(new GitCommandTimeoutError(`git ${args.join(" ")} timed out: ${error.message}`), { cause: error });
    });
  if (command === "git" || !existsSync(credentialHelper)) {
    return { command, args: await guard(args) };
  }
  return {
    command,
    // The guard's own settings go first, so the helper list it may clear is rebuilt after it.
    args: await guard([
      "-c",
      "credential.https://github.com.helper=",
      "-c",
      `credential.https://github.com.helper=${credentialHelper}`,
      // BLO-48535: the server holds no SSH key, so a GitHub SSH URL can only
      // fail with `Permission denied (publickey)`. Repos whose `.gitmodules`
      // pin `ssh://git@github.com/...` (Blockcast/multicast) therefore made
      // `submodule update --init` fail with `workspace_git_submodule_unavailable`.
      // Rewrite both SSH spellings to https, which the helper above authenticates.
      // `-c` reaches the child clones `submodule update` spawns (measured on git 2.47).
      "-c",
      "url.https://github.com/.insteadOf=ssh://git@github.com/",
      "-c",
      "url.https://github.com/.insteadOf=git@github.com:",
      ...args,
    ]),
  };
}

/**
 * Raised when a git subprocess exceeded its wall-clock budget. Distinguished from
 * a non-zero exit so callers can retry a transient stall without also retrying a
 * deterministic failure (e.g. "not a git repository"). The message is unchanged
 * from the historical string so existing `gitErrorIncludes` matching still works.
 */
export class GitCommandTimeoutError extends Error {
  /**
   * Whatever the command had already written to stdout before it was killed,
   * raw and untrimmed.
   *
   * Kept because a stalled command can still have emitted *conclusive* output:
   * `git submodule status --recursive` flushes each entry as it walks, so it can
   * print a definitive `U`/`-` record for one submodule and then stall on a
   * later one. Discarding this would throw away evidence the probe already
   * produced and let a known-broken checkout through the degrade path.
   *
   * Two properties callers must respect (both measured against a real
   * multi-submodule checkout, see BLO-18784):
   * - The captured text can be unreliable at *both* ends: a stream killed
   *   mid-write ends in a partial line, and a byte-capped stream keeps only the
   *   last N bytes (so it is chopped at its head and carries a truncation
   *   banner). `salvageGitSubmoduleFaults` handles both.
   * - Absence of a fault record here is NOT evidence of health: an early kill
   *   or buffering can yield zero bytes for a checkout that is in fact broken.
   *   Presence may be acted on; absence must still degrade.
   */
  readonly stdout: string;
  readonly stdoutEndsWithNewline: boolean;
  readonly processGroupAliveAfterTimeout: boolean;

  constructor(message: string, partial?: { stdout: string; processGroupAliveAfterTimeout?: boolean }) {
    super(message);
    this.name = "GitCommandTimeoutError";
    this.stdout = partial?.stdout ?? "";
    this.stdoutEndsWithNewline = this.stdout.endsWith("\n");
    this.processGroupAliveAfterTimeout = partial?.processGroupAliveAfterTimeout ?? false;
  }
}

/**
 * Raised when a git subprocess ran to completion and exited non-zero.
 *
 * This is the one `runGit` failure that is *evidence about the repository*: git
 * was asked, and it answered. `isInconclusiveGitFailure` keys on this class to
 * say so **positively**.
 *
 * That positive marker is the whole point of the class (PEN-4900). The
 * classification used to rest on this throw being a bare `Error` carrying no
 * `code` -- an invariant held 2,800 lines away from the predicate that depended
 * on it, and silently breakable from here. Attaching a `code: "ERR_GIT_EXIT"`
 * for diagnostics reads as purely additive at this call site; what it would
 * actually have done is match the predicate's `ERR_` arm, reclassify *every*
 * real verdict as inconclusive, and so disable the `fs.rm(dotGit)` cleanup in
 * `relinkHuskGitWorktree` -- with nothing louder than a `warn` to show for it.
 * Carrying the verdict in the type makes decorating this error additive again.
 *
 * The message is unchanged from the historical string so existing
 * `gitErrorIncludes` matching still works.
 */
export class GitCommandFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitCommandFailedError";
  }
}

/**
 * git answered, but the capture kept only the tail of what it printed. Parsing
 * that tail as the whole answer is wrong, so this is not a verdict (BLO-51647).
 */
export class GitCommandOutputTruncatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitCommandOutputTruncatedError";
  }
}

/**
 * `git submodule status` line shape: a status character, the full object id,
 * then the path. Anchored deliberately -- it is the guard that makes salvaging a
 * *partial* stream safe, because neither a head-chopped fragment (which has lost
 * its status character and part of its object id) nor the capture layer's
 * `[output truncated ...]` banner can match it. Only `-` (uninitialized) and `U`
 * (conflicted) are of interest; ` ` and `+` are healthy states.
 */
const GIT_SUBMODULE_FAULT_LINE = /^[-U][0-9a-f]{40,64} \S/;

/**
 * Recover submodule faults a stalled probe had already reported.
 *
 * Safe in one direction only: a fault found here is real (git printed it), so it
 * may be acted on, but finding none is NOT evidence of health -- see
 * `GitCommandTimeoutError.stdout`.
 */
function salvageGitSubmoduleFaults(error: GitCommandTimeoutError): GitSubmoduleReadinessEntry[] {
  if (!error.stdout) return [];
  const lines = error.stdout.split("\n");
  // A stream killed mid-write ends in a partial line. That fragment can still
  // match the shape above while carrying a *truncated path*, which would name
  // the wrong submodule, so drop it outright rather than filtering it.
  if (!error.stdoutEndsWithNewline) lines.pop();
  return parseGitSubmoduleReadiness(lines.filter((line) => GIT_SUBMODULE_FAULT_LINE.test(line)).join("\n"));
}

/** Runs git for the server. The check before it and the command share one time limit. */
async function executeServerGit(
  args: readonly string[],
  cwd: string,
  options: Omit<Parameters<typeof executeProcess>[0], "command" | "args" | "cwd"> = {},
) {
  const started = Date.now();
  const { timeoutMs } = options;
  const invocation = await resolveServerGitInvocation(args, cwd, { timeoutMs });
  return executeProcess({
    ...invocation,
    ...options,
    cwd,
    timeoutMs: timeoutMs ? Math.max(1, timeoutMs - (Date.now() - started)) : undefined,
  });
}

async function runGit(
  args: string[],
  cwd: string,
  options: {
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs?: number;
    maxStdoutBytes?: number;
    maxStderrBytes?: number;
    /** Throw instead of returning a tail-truncated stdout (BLO-51647). */
    rejectTruncatedStdout?: boolean;
  } = {},
): Promise<string> {
  const proc = await executeServerGit(args, cwd, {
    env: options.env,
    stdin: options.stdin,
    timeoutMs: options.timeoutMs,
    maxStdoutBytes: options.maxStdoutBytes,
    maxStderrBytes: options.maxStderrBytes,
  });
  // Timeout first, and only sound because `executeProcess` stops the budget the
  // moment git itself exits: `timedOut` therefore means the timer fired while
  // git was still running, never that a descendant held the pipes open past a
  // status git had already returned. Without that invariant this ordering would
  // relabel a deterministic exit 128 as a retryable stall and let a broken
  // checkout through the degrade path.
  if (proc.timedOut) {
    throw new GitCommandTimeoutError(`git ${args.join(" ")} timed out after ${options.timeoutMs}ms`, {
      stdout: proc.stdout,
      processGroupAliveAfterTimeout: proc.processGroupAliveAfterTimeout,
    });
  }
  if (proc.code !== 0) {
    // git ran and answered: this is a VERDICT about the checkout, and the class
    // is what says so. `isInconclusiveGitFailure` keys on it (see its docblock),
    // so any field added here for diagnostics -- including a `code` -- stays
    // purely additive.
    //
    // ⛔ Do NOT downgrade this back to a bare `new Error(...)`. The predicate
    // would fall through to its deliberately broad `ERR_` arm, so a `code` such
    // as `"ERR_GIT_EXIT"` would reclassify every real verdict as inconclusive,
    // `relinkHuskGitWorktree` would stop running its `fs.rm(dotGit)` cleanup,
    // and the only trace would be a `warn` (PEN-4900).
    throw new GitCommandFailedError(proc.stderr.trim() || proc.stdout.trim() || `git ${args.join(" ")} failed`);
  }
  if (proc.stdoutTruncated && options.rejectTruncatedStdout) {
    throw new GitCommandOutputTruncatedError(
      `git ${args.join(" ")} printed ${proc.stdoutBytes} bytes, more than the ${options.maxStdoutBytes ?? DEFAULT_EXECUTE_PROCESS_OUTPUT_BYTES}-byte capture`,
    );
  }
  return proc.stdout.trim();
}

// `symbolic-ref --short` prints `heads/<name>` when a tag shares the branch name.
async function readHeadBranch(cwd: string, onError: (error: unknown) => null = () => null): Promise<string | null> {
  const ref = await runGit(["symbolic-ref", "--quiet", "HEAD"], cwd).catch(onError);
  return ref?.replace(/^refs\/heads\//, "") ?? null;
}

// Where a fetch refspec such as `+refs/heads/*:refs/remotes/mirror/*` puts `ref`.
function applyFetchRefspec(spec: string, ref: string): string[] {
  const [source, destination] = spec.replace(/^\+/, "").split(":");
  if (!destination) return [];
  const [prefix, suffix] = source.split("*");
  if (suffix === undefined) return source === ref ? [destination] : [];
  if (!ref.startsWith(prefix) || !ref.slice(prefix.length).endsWith(suffix)) return [];
  return [destination.replace("*", () => ref.slice(prefix.length, ref.length - suffix.length))];
}

// At most one ref per remote. Exact names, as a remote name can contain "/", which a `refs/remotes/*/` pattern misses.
async function listRemoteBranchRefs(repoRoot: string, branchName: string, timeoutMs?: number): Promise<string[]> {
  const [remotes, config] = await Promise.all([
    runGit(["remote"], repoRoot, { timeoutMs }),
    // `core.` is always set, so this does not exit 1 in a repository with no remote.
    runGit(["config", "-z", "--get-regexp", "^(core|remote)\\."], repoRoot, { timeoutMs }),
  ]);
  const entries = config.split("\0");
  const found = await Promise.all(remotes.split("\n").filter(Boolean).map(async (remote) => {
    const key = `remote.${remote}.fetch\n`;
    const mapped = entries
      .filter((entry) => entry.startsWith(key))
      .flatMap((entry) => applyFetchRefspec(entry.slice(key.length), `refs/heads/${branchName}`));
    // The name-based ref covers a single-branch clone, whose refspec maps only one branch.
    for (const ref of [...mapped, `refs/remotes/${remote}/${branchName}`]) {
      // A pattern also matches refs nested under it. The exact ref sorts first, so `--count=1` leaves nothing to truncate.
      if (await runGit(["for-each-ref", "--count=1", "--format=%(refname)", ref], repoRoot, { timeoutMs }) === ref) return ref;
    }
    return null;
  }));
  return [...new Set(found.filter((ref): ref is string => ref !== null))];
}

// Records saved before BLO-67259 can hold the `heads/<name>` that `--short` printed; a real `heads/x` branch is kept.
export async function resolveRecordedBranchName(repoRoot: string, recorded: string, timeoutMs?: number): Promise<string> {
  if (!recorded.startsWith("heads/")) return recorded;
  const stripped = recorded.slice("heads/".length);
  const recordedRef = `refs/heads/${recorded}`;
  const strippedRef = `refs/heads/${stripped}`;
  // A failed lookup throws: read as "no refs" it would rename a real `heads/x` branch.
  const refs = (await runGit(
    ["for-each-ref", "--format=%(refname)", recordedRef, strippedRef],
    repoRoot,
    { timeoutMs },
  )).split("\n");
  if (refs.includes(recordedRef)) return recorded;
  // Local `x` wins: git would read `heads/x` as `x` and attach the worktree detached.
  if (refs.includes(strippedRef)) return stripped;
  // A real `heads/x` may survive only on a remote; keeping the name lets a restore check out its pushed history.
  const copies = await listRemoteBranchRefs(repoRoot, recorded, timeoutMs);
  if (copies.length === 0) return stripped;
  // A remote `x` wins only if a restore checks it out (one remote has it) and it already contains every `heads/x`.
  const [holder, ...others] = await listRemoteBranchRefs(repoRoot, stripped, timeoutMs);
  if (!holder || others.length > 0) return recorded;
  const missing = await runGit(["rev-list", "--count", ...copies, `^${holder}`], repoRoot, { timeoutMs });
  return missing === "0" ? stripped : recorded;
}

function formatShortSha(value: string | null | undefined) {
  return value ? value.slice(0, 12) : "unknown";
}

function gitErrorIncludes(error: unknown, needle: string) {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes(needle.toLowerCase());
}

// git < 2.42 says "already checked out", newer git says "is already used by worktree at".
export function isBranchAlreadyRegisteredError(error: unknown) {
  return gitErrorIncludes(error, "already checked out") || gitErrorIncludes(error, "is already used by worktree at");
}

function parseRemoteTrackingRef(ref: string): { remote: string; branch: string } | null {
  const trimmed = ref.trim();
  const refsRemotesPrefix = "refs/remotes/";
  const normalized = trimmed.startsWith(refsRemotesPrefix)
    ? trimmed.slice(refsRemotesPrefix.length)
    : trimmed;
  const slashIndex = normalized.indexOf("/");
  if (slashIndex <= 0 || slashIndex === normalized.length - 1) return null;
  const remote = normalized.slice(0, slashIndex);
  const branch = normalized.slice(slashIndex + 1);
  if (!/^[A-Za-z0-9._-]+$/.test(remote)) return null;
  return { remote, branch };
}

async function countBaseRefRefreshFailure(repoRoot: string): Promise<void> {
  // Label by the owner clone's real path: a linked worktree or a symlink would split the count.
  const ownerRoot = await resolveGitOwnerRepoRoot(repoRoot).catch(() => repoRoot);
  recordBaseRefRefreshFailure(await fs.realpath(ownerRoot).catch(() => ownerRoot));
}

// `countFailure` is false for default-branch probes: the chosen ref is fetched again, so one outage counts once.
async function refreshRemoteTrackingBaseRef(repoRoot: string, baseRef: string, countFailure = true): Promise<string[]> {
  const remoteTracking = parseRemoteTrackingRef(baseRef);
  if (!remoteTracking) return [];

  try {
    if (!await remoteExists(repoRoot, remoteTracking.remote)) return [];

    const args = [
      "fetch",
      "--prune",
      remoteTracking.remote,
      `+refs/heads/${remoteTracking.branch}:refs/remotes/${remoteTracking.remote}/${remoteTracking.branch}`,
    ];
    // Concurrent preparations share this clone, and the loser of a ref update is told "cannot lock ref".
    // Only a lock that outlasts the retries (a leftover `.lock`) leaves the base stale.
    for (let attempt = 1; ; attempt++) {
      try {
        await runGit(args, repoRoot);
        return [];
      } catch (error) {
        if (attempt >= 3 || !gitErrorIncludes(error, "cannot lock ref")) throw error;
        await delay(attempt * 1_000);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A branch the remote does not have and we never tracked is a config fallback (BLO-48207).
    // A tracked one was deleted or renamed upstream, so the local ref is frozen.
    if (
      countFailure
      && (
        !gitErrorIncludes(error, "couldn't find remote ref")
        || await wasRemoteBranchTracked(repoRoot, remoteTracking.remote, remoteTracking.branch)
      )
    ) {
      await countBaseRefRefreshFailure(repoRoot);
    }
    return [`Could not refresh base ref ${baseRef} before preparing the execution workspace: ${message}`];
  }
}

async function wasRemoteBranchTracked(repoRoot: string, remote: string, branch: string): Promise<boolean> {
  if (await resolveBaseRefSha(repoRoot, `refs/remotes/${remote}/${branch}`).catch(() => null)) return true;
  // The upstream config of a local branch survives `git fetch --prune`.
  // shortcut: a stale local branch with no upstream config is not counted; only the run warning shows it.
  const read = (key: string) => runGit(["config", "--get", `branch.${branch}.${key}`], repoRoot).catch(() => null);
  return await read("remote") === remote && await read("merge") === `refs/heads/${branch}`;
}

/**
 * For a git question whose failure is the answer "no". When the check before the command failed or
 * refused, git was never asked, so that is thrown instead, a refusal with the setting it names.
 */
function nullIfGitAnswered(error: unknown): null {
  // Already converted by a call further in.
  if (error instanceof WorkspaceRuntimeValidationFailure) throw error;
  if (error instanceof GitExecGuardError) {
    throw new WorkspaceRuntimeValidationFailure(error.message, {
      workspaceValidation: { reason: "git_repository_check_failed" },
    });
  }
  if (error instanceof GitCommandTimeoutError && error.cause instanceof GitExecGuardError) throw error;
  return null;
}

async function resolveBaseRefSha(repoRoot: string, baseRef: string): Promise<string | null> {
  return await runGit(["rev-parse", "--verify", `${baseRef}^{commit}`], repoRoot).catch(nullIfGitAnswered);
}

const recoveredFromKey = (branchName: string) => `branch.${branchName}.paperclipRecoveredFrom`;
const recoveryWarningStart = (branchName: string) => `Execution workspace branch "${branchName}" had no local copy`;

export function promptHasRecoveryWarning(prompt: string | undefined, branchName: string) {
  return prompt?.includes(recoveryWarningStart(branchName)) === true;
}

// Read-only: an agent has not seen the warning yet, so only `clearRecoveryRecord` drops the record.
async function readRecoveryWarnings(repoRoot: string, branchName: string, baseRef: string | null): Promise<string[]> {
  const key = recoveredFromKey(branchName);
  const recoveredFrom = await runGit(["config", "--get", key], repoRoot).catch(() => null);
  if (!recoveredFrom) return [];
  // The tracking ref can outlive a branch already merged and deleted on the remote.
  return [
    `${recoveryWarningStart(branchName)}, so it was created from ${recoveredFrom}, ${baseRef ? `not from ${baseRef}` : "and no base ref is known for it"}. Check that the branch was not already merged or deleted on the remote before building on it.`,
  ];
}

// Called once a run whose prompt had the warning has succeeded; any other run leaves it for the next.
export async function clearRecoveryRecord(cwd: string, branchName: string) {
  await runGit(["config", "--unset", recoveredFromKey(branchName)], cwd).catch((err) => {
    logger.warn({ err, cwd, branchName }, "failed to clear the recovery record of an execution workspace branch");
  });
}

function readRecordedBaseRefSha(metadata: Record<string, unknown> | null | undefined): string | null {
  const snapshot = parseObject(metadata?.baseRefSnapshot);
  const resolvedSha = snapshot.resolvedSha;
  return typeof resolvedSha === "string" && resolvedSha.trim().length > 0 ? resolvedSha.trim() : null;
}

export async function inspectExecutionWorkspaceBaseDrift(input: {
  repoRoot: string;
  worktreePath: string;
  branchName: string | null;
  baseRef: string | null;
  recordedBaseRefSha?: string | null;
  skipRefresh?: boolean;
}): Promise<{
  warnings: string[];
  currentBaseRefSha: string | null;
  branchBaseRefSha: string | null;
}> {
  const baseRef = input.baseRef?.trim();
  if (!baseRef) {
    return { warnings: [], currentBaseRefSha: null, branchBaseRefSha: null };
  }

  const warnings = input.skipRefresh ? [] : await refreshRemoteTrackingBaseRef(input.repoRoot, baseRef);
  const currentBaseRefSha = await resolveBaseRefSha(input.repoRoot, baseRef).catch(() => null);
  if (!currentBaseRefSha) {
    warnings.push(`Could not resolve base ref ${baseRef} while checking execution workspace freshness.`);
    return { warnings, currentBaseRefSha: null, branchBaseRefSha: null };
  }

  const branchBaseRefSha = await runGit(["merge-base", "HEAD", baseRef], input.worktreePath).catch(() => null);
  if (!branchBaseRefSha) {
    warnings.push(`Could not compare execution workspace ${input.branchName ?? "branch"} against base ref ${baseRef}.`);
    return { warnings, currentBaseRefSha, branchBaseRefSha: null };
  }

  if (branchBaseRefSha !== currentBaseRefSha) {
    const behindCountRaw = await runGit(["rev-list", "--count", `HEAD..${baseRef}`], input.worktreePath).catch(() => "");
    const behindCount = Number.parseInt(behindCountRaw, 10);
    const behindText = Number.isFinite(behindCount) && behindCount > 0
      ? `${behindCount} commit${behindCount === 1 ? "" : "s"}`
      : "newer commits";
    const recordedText = input.recordedBaseRefSha
      ? `recorded base ${formatShortSha(input.recordedBaseRefSha)}`
      : `merge-base ${formatShortSha(branchBaseRefSha)}`;
    warnings.push(
      `Execution workspace branch ${input.branchName ? `"${input.branchName}"` : "HEAD"} is behind ${baseRef} by ${behindText}: ${recordedText}, current base ${formatShortSha(currentBaseRefSha)}. Refresh or rebase the workspace before relying on recent base-branch fixes.`,
    );
  }

  return { warnings, currentBaseRefSha, branchBaseRefSha };
}

async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  return (await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot).catch(nullIfGitAnswered)) !== null;
}

async function remoteExists(repoRoot: string, remote: string): Promise<boolean> {
  return (await runGit(["remote", "get-url", remote], repoRoot).catch(nullIfGitAnswered)) !== null;
}

const GIT_WORKTREE_BRANCH_INCOHERENCE_REASON = "git_worktree_branch_incoherence";

type GitWorktreeCleanliness = SharedGitWorktreeBranchIncoherenceEvidence["cleanliness"];

type GitWorktreeBranchIncoherenceEvidence = SharedGitWorktreeBranchIncoherenceEvidence;

type GitWorktreeBranchContention = NonNullable<GitWorktreeBranchIncoherenceEvidence["contention"]>;

type GitWorktreeBranchCoherenceResult = {
  branchName: string | null;
  reconciledForward: boolean;
  pendingForwardBranchReconcile?: PendingForwardBranchReconcile | null;
  dirtyQuarantineRepair?: DirtyQuarantineRepairResult | null;
  warnings: string[];
};

type DirtyQuarantineRepairResult = {
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  clearedInProgressOperation: GitWorktreeInProgressOperation | null;
  quarantinedIndexLockPath: string | null;
  sourceAuditCommentId: string | null;
  claimantAuditCommentId: string | null;
};

export type PendingForwardBranchReconcile = {
  recordedBranchName: string;
  adoptedBranchName: string;
  prePersistenceFingerprint: string;
  reason: string;
};

function formatBranchForMessage(branch: string | null | undefined) {
  return branch && branch.length > 0 ? branch : "<detached>";
}

const GIT_IN_PROGRESS_OPERATION_MARKERS: ReadonlyArray<{
  operation: GitWorktreeInProgressOperation;
  marker: string;
}> = [
  { operation: "rebase", marker: "rebase-merge" },
  { operation: "rebase", marker: "rebase-apply" },
  { operation: "merge", marker: "MERGE_HEAD" },
  { operation: "cherry_pick", marker: "CHERRY_PICK_HEAD" },
  { operation: "revert", marker: "REVERT_HEAD" },
  { operation: "bisect", marker: "BISECT_LOG" },
];

const GIT_IN_PROGRESS_OPERATION_LABELS: Record<GitWorktreeInProgressOperation, string> = {
  rebase: "rebase",
  merge: "merge",
  cherry_pick: "cherry-pick",
  revert: "revert",
  bisect: "bisect",
};

// `--quit` clears the interrupted operation's state directory without touching
// the working tree or moving HEAD, unlike `--abort` which resets both.
const GIT_IN_PROGRESS_OPERATION_QUIT_ARGS: Record<Exclude<GitWorktreeInProgressOperation, "bisect">, string[]> = {
  rebase: ["rebase", "--quit"],
  merge: ["merge", "--quit"],
  cherry_pick: ["cherry-pick", "--quit"],
  revert: ["revert", "--quit"],
};

/** What git removes when a bisect ends. `BISECT_START` comes last there too. */
const GIT_BISECT_STATE_FILES = [
  "BISECT_EXPECTED_REV", "BISECT_ANCESTORS_OK", "BISECT_LOG", "BISECT_RUN", "BISECT_TERMS",
  "BISECT_NAMES", "BISECT_FIRST_PARENT", "BISECT_HEAD", "BISECT_START",
];

/** `git bisect reset` runs the repository's hooks in some versions of git (2.47), so end it here. */
async function clearGitBisectState(
  worktreePath: string,
  deleteRef: (ref: string) => Promise<unknown>,
  recordFileRemoval: (files: string[]) => Promise<unknown>,
) {
  const refs = await runGit(["for-each-ref", "--format=%(refname)", "refs/bisect/"], worktreePath);
  for (const ref of refs.split("\n").filter(Boolean)) await deleteRef(ref);
  const paths = await runGit(["rev-parse", ...GIT_BISECT_STATE_FILES.flatMap((file) => ["--git-path", file])], worktreePath);
  const removed: string[] = [];
  for (const [index, file] of paths.split("\n").entries()) {
    const target = path.resolve(worktreePath, file);
    if (!await pathExists(target)) continue;
    await fs.rm(target, { force: true });
    removed.push(GIT_BISECT_STATE_FILES[index]!);
  }
  await recordFileRemoval(removed);
}

async function detectGitWorktreeInProgressOperation(
  worktreePath: string,
): Promise<GitWorktreeInProgressOperation | null> {
  // BLO-57549: one rev-parse for every marker. Each git spawn forks the ~1.6 GB
  // worker and costs it event-loop time; this used to be six spawns per call.
  // Relative paths git prints are relative to its cwd, i.e. `worktreePath`.
  const markerPaths = await runGit(
    ["rev-parse", ...GIT_IN_PROGRESS_OPERATION_MARKERS.flatMap(({ marker }) => ["--git-path", marker])],
    worktreePath,
  ).then((stdout) => stdout.split("\n")).catch(nullIfGitAnswered);
  if (!markerPaths || markerPaths.length !== GIT_IN_PROGRESS_OPERATION_MARKERS.length) return null;
  for (const [index, { operation }] of GIT_IN_PROGRESS_OPERATION_MARKERS.entries()) {
    if (await pathExists(path.resolve(worktreePath, markerPaths[index]))) return operation;
  }
  return null;
}

const DIRTY_PATH_SAMPLE_LIMIT = 5;

function parseGitPorcelainPath(line: string) {
  const raw = line.trimEnd();
  if (raw.trim().length <= 3) return raw.trim();
  if (raw[1] === " " && raw[2] !== " ") return raw.slice(2).trim();
  return raw.slice(3).trim();
}

function sampleDirtyStatusPaths(statusLines: string[] | null) {
  return (statusLines ?? [])
    .map(parseGitPorcelainPath)
    .filter((value) => value.length > 0)
    .slice(0, DIRTY_PATH_SAMPLE_LIMIT);
}

function formatUtcBranchTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function buildDirtyQuarantineRescueBranch(sourceIssue: ExecutionWorkspaceIssueRef | null) {
  const issueComponent = sanitizeBranchName(sourceIssue?.identifier ?? sourceIssue?.id ?? "issue");
  return sanitizeBranchName(`paperclip/rescue/${issueComponent}/${formatUtcBranchTimestamp()}`);
}

function formatIssueReference(issueId: string | null | undefined, identifier: string | null | undefined) {
  if (!identifier) return issueId ? `\`${issueId}\`` : "`unknown`";
  const match = identifier.match(/^([A-Z]+)-\d+$/);
  if (!match) return `\`${identifier}\``;
  return `[${identifier}](/${match[1]}/issues/${identifier})`;
}

async function readIssueCompanyId(db: Db, issueId: string | null | undefined): Promise<string | null> {
  if (!issueId) return null;
  return db
    .select({ companyId: issues.companyId })
    .from(issues)
    .where(eq(issues.id, issueId))
    .then((rows) => rows[0]?.companyId ?? null);
}

async function findGitWorktreeBranchContention(input: {
  db: Db | null | undefined;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  actualBranchName: string | null;
}): Promise<GitWorktreeBranchContention | null> {
  if (!input.db) return null;
  const companyId = await readIssueCompanyId(input.db, input.sourceIssue?.id);
  if (!companyId) return null;
  return executionWorkspaceService(input.db).findGitWorktreeContention({
    companyId,
    worktreePath: input.worktreePath,
    liveBranchName: input.actualBranchName,
    excludingExecutionWorkspaceId: input.executionWorkspaceId,
    excludingSourceIssueId: input.sourceIssue?.id ?? null,
  });
}

const EXECUTION_WORKSPACE_CLAIMANT_SAMPLE_LIMIT = 10;

// Outcome of the claimant lookup. `null` used to mean both "nothing to query"
// and "the query failed", and collapsing those made the failure case read as
// "not contended" — a refusal that disables itself under exactly the database
// stress that co-occurs with workspace thrash. Keeping the three states
// distinct lets eligibility fail closed on `failed` while the fresh-worktree
// reuse path, which has no execution workspace id yet, keeps passing.
type ExecutionWorkspaceClaimantLookup =
  | {
      status: "ok";
      claimants: NonNullable<GitWorktreeBranchIncoherenceEvidence["workspaceClaimants"]>;
      truncated: boolean;
    }
  | { status: "not-computable" }
  | { status: "failed" };

// Non-terminal issues pointing at one execution workspace. Collected for the
// evidence payload only. This list is NOT the eligibility test: it counts rows
// that *reference* the workspace, and a reference is not use (PEN-5493 — see
// `findExecutionWorkspaceLiveClaimants`). Originally BLO-32628.
async function findExecutionWorkspaceIssueClaimants(input: {
  db: Db | null | undefined;
  executionWorkspaceId: string | null;
}): Promise<ExecutionWorkspaceClaimantLookup> {
  if (!input.db || !input.executionWorkspaceId) return { status: "not-computable" };
  let rows: { id: string; identifier: string | null; status: string }[];
  try {
    // One row past the sample limit, so a saturated result can be reported as
    // "at least N" rather than rendering the cap as an exact count.
    rows = await input.db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        status: issues.status,
      })
      .from(issues)
      .where(and(
        eq(issues.executionWorkspaceId, input.executionWorkspaceId),
        notInArray(issues.status, ["done", "cancelled"]),
        isNull(issues.hiddenAt),
      ))
      .orderBy(issues.issueNumber)
      .limit(EXECUTION_WORKSPACE_CLAIMANT_SAMPLE_LIMIT + 1);
  } catch {
    return { status: "failed" };
  }
  return {
    status: "ok",
    truncated: rows.length > EXECUTION_WORKSPACE_CLAIMANT_SAMPLE_LIMIT,
    claimants: rows.slice(0, EXECUTION_WORKSPACE_CLAIMANT_SAMPLE_LIMIT).map((row) => ({
      issueId: row.id,
      issueIdentifier: row.identifier ?? null,
      status: row.status,
    })),
  };
}

function formatWorkspaceClaimantRefusal(
  claimants: NonNullable<GitWorktreeBranchIncoherenceEvidence["workspaceClaimants"]>,
  truncated: boolean,
) {
  const names = claimants
    .map((claimant) => claimant.issueIdentifier ?? claimant.issueId)
    .join(", ");
  const count = truncated ? `at least ${claimants.length}` : `${claimants.length}`;
  const sample = truncated ? `${names}, …` : names;
  return `execution workspace is claimed by ${count} non-terminal issues (${sample}); restoring the recorded branch would move the worktree off another issue's branch`;
}

type ExecutionWorkspaceLiveClaimantLookup =
  | {
      status: "ok";
      liveClaimants: NonNullable<GitWorktreeBranchIncoherenceEvidence["workspaceLiveClaimants"]>;
      truncated: boolean;
    }
  | { status: "not-computable" }
  | { status: "failed" };

// Claimants OTHER than the issue being repaired that are using this worktree
// right now (PEN-5493).
//
// The hazard a shared worktree creates is not that several rows name it — it is
// that restoring the recorded branch could move the worktree out from under a
// peer that is mid-run in it. That is a liveness question about the WORKTREE,
// and the issue execution lock does not answer it. The lock answers "who owns
// this issue": `claimQueuedRun` only requires it when
// `!allowsIssueInteractionWake(ctx) && !isNonOwnershipRetryLineage(ctx)`
// (`heartbeat.ts`), and even then writes it only for an `in_progress`/`in_review`
// row claimed by its assignee or current participant. So an interaction wake
// carrying a comment id — deliberately allowed to run on a `blocked` row so a
// human can still talk to the assignee (`dispatch-readiness.ts`) — a
// non-assignee mention run, and a non-ownership retry lineage all execute
// without ever taking the lock, and every one of them still resolves the
// issue's `executionWorkspaceId` and realizes that worktree. Reading locks
// alone would therefore find zero holders while a peer was committing in the
// worktree, and the restore would move the branch under it (raised in review on
// #3380; the master predicate `claimants > 1` happened to refuse this).
//
// So liveness is a property of RUNS here, not of locks: a claimant is live if a
// non-terminal run either holds its lock (`checkoutRunId`/`executionRunId` — the
// same predicate `POST /issues/:id/checkout` 409s on and `activeRun` reports) or
// merely names it as its context issue. The second arm is the one that catches
// the lock-free wakes above, and it is the platform's own way of tying a run to
// an issue: `issues.ts` builds its "live issues" set from exactly this union,
// and `context_issue_id` is a generated stored column indexed for it
// (migration 0079), so this stays off the per-row JSONB detoast path.
//
// Expressed as the complement of terminal, not as an enumeration of live
// statuses, for the reason `activeRunMapForIssues` gives: `heartbeat_runs.status`
// is a plain text column with no enum constraint, `error` and `adapter_failed`
// already occur in it outside the canonical union, and a future non-terminal
// status added to the column must read as HOLDING here rather than silently
// dropping out of the guard.
//
// The sample cap bounds NAMING only; existence is decided by a non-empty
// result. Reading one row past the cap is what lets the caller tell "exactly N"
// from "at least N", and because any matching claimant yields at least one row,
// a live peer sitting past the cut still forces a non-empty result and still
// refuses. `DISTINCT ON` the issue keeps that cap counting distinct claimants:
// without it a row whose `checkoutRunId` and `executionRunId` name two
// different non-terminal runs — or that simply has several — would appear once
// per run, inflating the count and consuming slots that should name other
// claimants.
async function findExecutionWorkspaceLiveClaimants(input: {
  db: Db | null | undefined;
  executionWorkspaceId: string | null;
  excludingIssueId: string | null;
  /**
   * The run performing the repair. Excluded from the run-level arm so this run
   * cannot read itself as a live peer. Excluding the source ISSUE already
   * covers the ordinary case, but only while the repairing run's context issue
   * is that issue; naming the run is the direct statement and costs nothing.
   */
  excludingRunId?: string | null;
}): Promise<ExecutionWorkspaceLiveClaimantLookup> {
  // No source issue means we cannot tell our own lock from a peer's, and our own
  // is always held in this path. Report that rather than guessing; the caller
  // falls back to the claimant count.
  if (!input.db || !input.executionWorkspaceId || !input.excludingIssueId) {
    return { status: "not-computable" };
  }
  const excludingRunId = input.excludingRunId ?? null;
  let rows: { id: string; identifier: string | null; status: string; runId: string; runStatus: string }[];
  try {
    rows = await input.db
      .selectDistinctOn([issues.issueNumber, issues.id], {
        id: issues.id,
        identifier: issues.identifier,
        status: issues.status,
        runId: heartbeatRuns.id,
        runStatus: heartbeatRuns.status,
      })
      .from(issues)
      .innerJoin(
        heartbeatRuns,
        and(
          or(
            eq(heartbeatRuns.id, issues.executionRunId),
            eq(heartbeatRuns.id, issues.checkoutRunId),
            // The lock-free wakes: a run that names this issue as its context
            // issue is working in this worktree whether or not it ever took the
            // lock. `context_issue_id` is the generated stored mirror of
            // `context_snapshot ->> 'issueId'`; `issues.id` is a uuid and the
            // mirror is text, so the cast is load-bearing.
            eq(heartbeatRuns.contextIssueId, sql`${issues.id}::text`),
          ),
          notInArray(heartbeatRuns.status, TERMINAL_HEARTBEAT_RUN_STATUS_VALUES),
          ...(excludingRunId ? [ne(heartbeatRuns.id, excludingRunId)] : []),
        ),
      )
      .where(and(
        eq(issues.executionWorkspaceId, input.executionWorkspaceId),
        ne(issues.id, input.excludingIssueId),
        notInArray(issues.status, ["done", "cancelled"]),
        isNull(issues.hiddenAt),
      ))
      // Leads with the `DISTINCT ON` tuple because Postgres requires it; the
      // run id is a tiebreaker so which run names a claimant is deterministic
      // rather than whichever the plan happened to emit first.
      .orderBy(issues.issueNumber, issues.id, heartbeatRuns.id)
      .limit(EXECUTION_WORKSPACE_CLAIMANT_SAMPLE_LIMIT + 1);
  } catch {
    return { status: "failed" };
  }
  return {
    status: "ok",
    truncated: rows.length > EXECUTION_WORKSPACE_CLAIMANT_SAMPLE_LIMIT,
    liveClaimants: rows.slice(0, EXECUTION_WORKSPACE_CLAIMANT_SAMPLE_LIMIT).map((row) => ({
      issueId: row.id,
      issueIdentifier: row.identifier ?? null,
      status: row.status,
      runId: row.runId,
      runStatus: row.runStatus,
    })),
  };
}

function formatWorkspaceLiveClaimantRefusal(
  liveClaimants: NonNullable<GitWorktreeBranchIncoherenceEvidence["workspaceLiveClaimants"]>,
  truncated: boolean,
) {
  const names = liveClaimants
    .map((claimant) => `${claimant.issueIdentifier ?? claimant.issueId} (run ${claimant.runId}, ${claimant.runStatus})`)
    .join(", ");
  const count = truncated ? `at least ${liveClaimants.length}` : `${liveClaimants.length}`;
  const sample = truncated ? `${names}, …` : names;
  const singular = liveClaimants.length === 1 && !truncated;
  const subject = singular ? "issue holding a live execution lock" : "issues holding live execution locks";
  return `execution workspace is in use by ${count} other non-terminal ${subject} (${sample}); restoring the recorded branch would move the worktree off a branch another run is working on`;
}

function executionWorkspaceUsesInheritedProjectRuntimeServices(
  row: typeof executionWorkspaces.$inferSelect,
) {
  if (row.mode !== "shared_workspace" || !row.projectWorkspaceId) return false;
  return !readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null)?.workspaceRuntime;
}

async function findActiveRuntimeServiceBlockingDirtyQuarantine(input: {
  db: Db;
  workspace: typeof executionWorkspaces.$inferSelect;
}) {
  const inheritedProjectWorkspaceId = executionWorkspaceUsesInheritedProjectRuntimeServices(input.workspace)
    ? input.workspace.projectWorkspaceId
    : null;
  const serviceScopeCondition = inheritedProjectWorkspaceId
    ? and(
        eq(workspaceRuntimeServices.companyId, input.workspace.companyId),
        eq(workspaceRuntimeServices.projectWorkspaceId, inheritedProjectWorkspaceId),
        eq(workspaceRuntimeServices.scopeType, "project_workspace"),
      )
    : and(
        eq(workspaceRuntimeServices.companyId, input.workspace.companyId),
        eq(workspaceRuntimeServices.executionWorkspaceId, input.workspace.id),
      );

  const [service] = await input.db
    .select({
      id: workspaceRuntimeServices.id,
      serviceName: workspaceRuntimeServices.serviceName,
      status: workspaceRuntimeServices.status,
      scopeType: workspaceRuntimeServices.scopeType,
    })
    .from(workspaceRuntimeServices)
    .where(and(serviceScopeCondition, ne(workspaceRuntimeServices.status, "stopped")))
    .orderBy(desc(workspaceRuntimeServices.updatedAt), desc(workspaceRuntimeServices.createdAt))
    .limit(1);
  return service ?? null;
}

// BLO-55723: an issue whose executionWorkspaceId was unbound (the standard
// recovery recipe) used to refuse here forever. Without an id, scope the check
// by the worktree PATH instead: every persisted workspace rooted at it, plus any
// service whose cwd is at or under it. Still fail-closed on any live service.
async function findActiveRuntimeServiceOnWorktreePath(input: {
  db: Db;
  companyId: string;
  worktreePath: string;
}) {
  // A missed match lets the quarantine proceed, so match every spelling of the root:
  // as given, resolved (no trailing slash), and through symlinks.
  const resolved = path.resolve(input.worktreePath);
  let real = resolved;
  try { real = realpathSync(resolved); } catch { /* missing path: resolved spelling only */ }
  const roots = [...new Set([input.worktreePath.replace(/\/+$/, "") || "/", resolved, real])];
  const workspaces = await input.db
    .select()
    .from(executionWorkspaces)
    .where(and(
      eq(executionWorkspaces.companyId, input.companyId),
      inArray(executionWorkspaces.cwd, roots.flatMap((root) => [root, `${root}/`])),
    ));
  for (const workspace of workspaces) {
    const service = await findActiveRuntimeServiceBlockingDirtyQuarantine({ db: input.db, workspace });
    if (service) return service;
  }
  const [service] = await input.db
    .select({
      id: workspaceRuntimeServices.id,
      serviceName: workspaceRuntimeServices.serviceName,
      status: workspaceRuntimeServices.status,
      scopeType: workspaceRuntimeServices.scopeType,
    })
    .from(workspaceRuntimeServices)
    .where(and(
      eq(workspaceRuntimeServices.companyId, input.companyId),
      ne(workspaceRuntimeServices.status, "stopped"),
      or(
        inArray(workspaceRuntimeServices.cwd, roots),
        ...roots.map((root) => sql`starts_with(${workspaceRuntimeServices.cwd}, ${`${root}/`})`),
      ),
    ))
    .limit(1);
  return service ?? null;
}

async function assertDirtyQuarantineRuntimeServicesStopped(input: {
  db: Db;
  executionWorkspaceId: string | null;
  worktreePath: string;
  evidence: GitWorktreeBranchIncoherenceEvidence;
}) {
  if (!input.executionWorkspaceId) {
    const companyId = await readIssueCompanyId(input.db, input.evidence.sourceIssueId);
    if (!companyId) {
      input.evidence.safeRepair.eligible = false;
      input.evidence.safeRepair.reason = "dirty quarantine repair requires an execution workspace id or a source issue company for runtime-service checks";
      throw branchIncoherenceValidationFailure(input.evidence);
    }
    const pathService = await findActiveRuntimeServiceOnWorktreePath({
      db: input.db,
      companyId,
      worktreePath: input.worktreePath,
    });
    if (!pathService) return;
    input.evidence.safeRepair.eligible = false;
    input.evidence.safeRepair.reason =
      `dirty quarantine repair requires runtime service "${pathService.serviceName}" (${pathService.id}) to be stopped; current status is ${pathService.status}`;
    throw branchIncoherenceValidationFailure(input.evidence);
  }

  const [workspace] = await input.db
    .select()
    .from(executionWorkspaces)
    .where(eq(executionWorkspaces.id, input.executionWorkspaceId));
  if (!workspace) {
    input.evidence.safeRepair.eligible = false;
    input.evidence.safeRepair.reason = "dirty quarantine repair requires a persisted execution workspace for runtime-service checks";
    throw branchIncoherenceValidationFailure(input.evidence);
  }

  const activeService = await findActiveRuntimeServiceBlockingDirtyQuarantine({
    db: input.db,
    workspace,
  });
  if (!activeService) return;

  input.evidence.safeRepair.eligible = false;
  input.evidence.safeRepair.reason =
    `dirty quarantine repair requires runtime service "${activeService.serviceName}" (${activeService.id}) to be stopped; current status is ${activeService.status}`;
  throw branchIncoherenceValidationFailure(input.evidence);
}

// A run killed mid-`git` leaves a 0-byte `index.lock` behind and git will not
// reap it, because it cannot tell a dead owner from a live one. Neither can the
// lock file: git creates it `O_CREAT|O_EXCL` at 0 bytes, does every expensive
// step holding it (blob hashing, tree walk, object writes), and serialises the
// index into it only in the last moment before the rename. Measured against a
// live `git add` stalled in a clean filter, size stayed 0 and mtime stayed
// frozen at creation for the whole run -- so "empty and old" is what a *slow
// live writer* looks like, not what a dead one leaves behind. Neither size nor
// mtime is evidence of abandonment, and this guard does not treat them as such.
//
// An open descriptor is evidence: git holds the lock open from creation to
// rename, so `lockHolderPids` below is a positive liveness signal rather than
// an absence of one. Measured on both commands that plausibly run long here --
// `git add` (clean filter) and `git checkout` (smudge filter, a separate
// unpack_trees path) -- each showed a live holding fd while size stayed 0 and
// mtime stayed frozen.
//
// What the scan can see is bounded by the PID namespace it runs in: holders
// under another uid, on another pod sharing the volume, or in a sandbox Job pod
// that does not share this namespace are all invisible to it, and nothing here
// can see them. Which of those applies is a property of the isolation mode in
// play, and this code does not know the mode -- so the scan is treated as
// authoritative only for the namespace it can actually read, never as proof
// that no holder exists anywhere. The age floor is a mitigation for that
// residue, deliberately not the safety argument. The break is a rename, not a
// delete, so the residue stays recoverable.
export const GIT_INDEX_LOCK_STALE_MS = 15 * 60 * 1000;

// Git holds `index.lock` open from creation to rename, so a descriptor naming
// it is a live owner. `holders: null` is "holder unknown", which must never
// read as "no holder" -- the caller refuses on it either way. The two ways of
// not knowing are reported apart because they are not the same fact:
//
//   "unsupported" -- this platform has no `/proc` to walk, so the scan cannot
//     run here and never will. Static; re-running changes nothing. The break is
//     therefore Linux-only, and on any other host a stale lock still parks the
//     row exactly as it did before this change (BLO-35981).
//   "unreadable"  -- `/proc` exists and refused (masked in a hardened
//     container, or a sandbox policy). Environmental; it can change.
//
// Collapsing them loses the one thing an operator reading a parked row needs:
// whether re-running could ever produce a different answer. Neither falls back
// to the age floor, because the invariant this guard rests on is that a lock is
// broken only on a *positive* determination that nothing holds it -- and
// "I could not look" is not that determination on either branch.
// `unsupported` carries the platform rather than leaving the caller to read
// `process.platform`: that is what lets a test state the verdict directly
// instead of mutating the global, which is only safe while nothing in the file
// runs concurrently.
export type LockHolderScan =
  | { holders: string[] }
  | { holders: null; failure: "unsupported"; platform: string }
  | { holders: null; failure: "unreadable" };

let lockHolderScanForTests: ((lockPath: string) => Promise<LockHolderScan>) | null = null;

/**
 * Test-only seam for the liveness scan, same convention as
 * `setProcessGroupLivenessProbeForTests`. Without it the scan's verdict is a
 * property of the host -- the `/proc` walk exists only on Linux -- so every
 * test of the *gates around* it would assert the platform refusal instead of
 * what it means to assert, and fail on a developer's macOS on a path they did
 * not touch. Overriding it makes that verdict a fixture; the real walk is still
 * exercised by the Linux-only live-holder test. Pass `null` to clear.
 */
export function setLockHolderScanForTests(
  override: ((lockPath: string) => Promise<LockHolderScan>) | null,
) {
  lockHolderScanForTests = override;
}

// ponytail: O(processes x fds) scan, fine on a repair path that runs once per
// incoherent workspace; switch to a targeted inode match if it ever gets hot.
async function lockHolderPids(lockPath: string): Promise<LockHolderScan> {
  if (process.platform !== "linux") {
    return { holders: null, failure: "unsupported", platform: process.platform };
  }
  // `/proc/*/fd` readlinks are fully canonical, but `indexLockPath` is built
  // with `path.resolve`, which does not resolve symlinks. Comparing the two
  // directly would silently match nothing whenever any component of the
  // worktree path is a symlink -- a miss that reads as "no holder", which is
  // the one direction this scan must never fail in.
  //
  // The fallback to the uncanonicalised path looks like exactly that miss, and
  // is safe only because of where this runs: the caller already `stat`ed this
  // same path successfully two statements earlier, so the one way `realpath`
  // fails here is the lock being unlinked in between -- i.e. its owner finished
  // and there is no holder to miss. Such a lock resolves as success at the
  // pre-rename re-stat below, which returns for a lock already gone -- not at
  // the rename's `ENOENT` catch, which only backstops the two-syscall gap
  // after that re-stat.
  const canonicalLockPath = await fs.realpath(lockPath).catch(() => lockPath);
  const entries = await fs.readdir("/proc").catch(() => null);
  if (!entries) return { holders: null, failure: "unreadable" };
  const holders: string[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    // Unreadable (another uid, or exited mid-scan) -- skip rather than fail the
    // whole scan; the age floor is what covers the holders we cannot read.
    const fds = await fs.readdir(`/proc/${entry}/fd`).catch(() => null);
    if (!fds) continue;
    for (const fd of fds) {
      const target = await fs.readlink(`/proc/${entry}/fd/${fd}`).catch(() => null);
      if (target === canonicalLockPath) {
        holders.push(entry);
        break;
      }
    }
  }
  return { holders };
}

// Returns the path of the lock it broke, or null when there was nothing to
// break. Every refusal below keeps "index lock" in the message so
// `formatDirtyQuarantineFailure` still reports it as index contention.
async function ensureGitIndexIsUnlocked(worktreePath: string): Promise<string | null> {
  const rawLockPath = await runGit(["rev-parse", "--git-path", "index.lock"], worktreePath)
    .catch(() => null);
  if (!rawLockPath) return null;
  // `--git-path` answers relative to the worktree for a normal repo and absolute
  // for a linked one. Resolving against `worktreePath` rather than the process
  // cwd is what makes every `stat` below, and the rename, name the lock that
  // belongs to *this* worktree -- against the server process cwd a relative
  // answer would silently address some other repo's lock, or nothing at all.
  const indexLockPath = path.isAbsolute(rawLockPath) ? rawLockPath : path.resolve(worktreePath, rawLockPath);
  const lockStat = await fs.stat(indexLockPath).catch((error: unknown) => {
    // Only "not there" is an unlocked index. EACCES/EIO is a lock we cannot
    // vet, and an unvettable lock has to refuse rather than read as absent.
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw new Error(
      `git index lock at ${indexLockPath} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  if (!lockStat) return null;

  // Serialised index state, written just before the rename. Never remove it: a
  // partially-written index is genuinely indistinguishable from a complete one,
  // so there is no verdict to reach here. This bounds the fix -- a run killed
  // inside that final serialise window still parks the row permanently, exactly
  // as before. The window is short relative to the rest of a git write, so this
  // is the rarer half of the original defect, not the common one, but "stale
  // index locks self-heal" is not what this guard delivers (BLO-35981).
  if (lockStat.size > 0) {
    throw new Error(
      `git index lock exists at ${indexLockPath} and holds ${lockStat.size} bytes of serialised index state`,
    );
  }

  const scan = await (lockHolderScanForTests ?? lockHolderPids)(indexLockPath);
  if (!scan.holders) {
    throw new Error(
      `git index lock exists at ${indexLockPath} and its holder could not be determined because ${
        scan.failure === "unsupported"
          ? `the /proc liveness scan is unavailable on ${scan.platform}`
          : "/proc is unreadable"
      }`,
    );
  }
  if (scan.holders.length > 0) {
    throw new Error(
      `git index lock exists at ${indexLockPath} and is held open by live pid ${scan.holders.join(", ")}`,
    );
  }

  // A future mtime yields a negative age and refuses here. That is deliberate,
  // not incidental: a lock stamped by a clock we do not share is not one to
  // break on an age argument.
  const ageMs = Date.now() - lockStat.mtimeMs;
  if (ageMs < GIT_INDEX_LOCK_STALE_MS) {
    throw new Error(
      `git index lock exists at ${indexLockPath} and was created ${Math.round(ageMs / 1000)}s ago, under the ${Math.round(GIT_INDEX_LOCK_STALE_MS / 60000)}m staleness floor`,
    );
  }

  // Move it aside rather than delete it. The verdict above is evidential, not
  // certain -- a holder under another uid or on another pod sharing the volume
  // is invisible to the scan -- and this is the only irreversible act on the
  // repair path. A rename releases the mutex exactly as an unlink does, and
  // costs one inode to keep the evidence if the verdict was wrong.
  //
  // Re-stat first, because everything above vetted an *inode* and the rename
  // names a *path*. The `/proc` walk between them is O(processes x fds), so the
  // window is measured in the scan's duration, not in syscalls: if the holder
  // released the lock inside it, a live `git` can take the path afresh with
  // O_CREAT|O_EXCL and the rename would move that live mutex aside, losing the
  // victim's index write. The ENOENT branch below does not cover it -- that
  // handles the lock being *gone*, not *replaced*. Two adjacent syscalls is
  // still not atomic and nothing portable will be, but it shrinks the window
  // from the scan's duration to a stat/rename pair and turns the failure from
  // "break a live lock" into "refuse and retry next dispatch", which is the
  // direction every other gate here already fails in.
  const preRenameStat = await fs.stat(indexLockPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw new Error(
      `git index lock at ${indexLockPath} could not be re-read before being moved aside: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });
  // Released during the scan: its owner finished and the index is unlocked, so
  // this, not the rename's ENOENT catch below, is the usual way the lock
  // vanishing mid-repair resolves as success.
  if (!preRenameStat) return null;
  if (
    preRenameStat.ino !== lockStat.ino ||
    preRenameStat.size !== lockStat.size ||
    preRenameStat.mtimeMs !== lockStat.mtimeMs
  ) {
    throw new Error(
      `git index lock at ${indexLockPath} was replaced while its holder was being determined, so the scan's verdict does not describe the lock now at that path`,
    );
  }

  const quarantinedPath = `${indexLockPath}.paperclip-broken-${formatUtcBranchTimestamp()}`;
  let broken = true;
  await fs.rename(indexLockPath, quarantinedPath).catch((error: unknown) => {
    // Gone between the stat and here: its owner finished normally, or a sibling
    // repair won the race. Either way the index is unlocked, which is the whole
    // post-condition -- turning that into a failure would reinstate the
    // permanent park this guard exists to remove.
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      broken = false;
      return;
    }
    throw new Error(
      `git index lock exists at ${indexLockPath} and could not be moved aside: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  return broken ? quarantinedPath : null;
}

function fingerprintWorkspaceBranchIncoherence(input: {
  sourceIssueId: string | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string | null;
  cleanliness: GitWorktreeCleanliness;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}) {
  const digest = createHash("sha256")
    .update(stableStringify({
      version: 1,
      reason: GIT_WORKTREE_BRANCH_INCOHERENCE_REASON,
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

async function getGitWorktreeBranchAncestryVerdict(input: {
  repoRoot: string;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}): Promise<GitWorktreeBranchAncestryVerdict> {
  if (!input.expectedHeadSha || !input.actualHeadSha) return "unknown";

  const proc = await resolveServerGitInvocation(
    ["merge-base", "--is-ancestor", input.expectedHeadSha, input.actualHeadSha],
    input.repoRoot,
  )
    .then((invocation) => executeProcess({ ...invocation, cwd: input.repoRoot }))
    .catch(nullIfGitAnswered);
  if (!proc) return "unknown";
  if (proc.code === 0) return "ancestor";
  if (proc.code === 1) return "diverged";
  return "unknown";
}

function explainGitWorktreeBranchIncoherence(input: {
  expectedBranchName: string;
  actualBranchName: string | null;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
  sameHead: boolean;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
}) {
  const actualBranch = formatBranchForMessage(input.actualBranchName);
  if (!input.expectedHeadSha || !input.actualHeadSha) {
    return `Paperclip could not determine branch ancestry because the recorded branch "${input.expectedBranchName}" or checked-out branch "${actualBranch}" is missing a resolvable HEAD commit.`;
  }
  if (input.sameHead) {
    return `The recorded branch "${input.expectedBranchName}" and checked-out branch "${actualBranch}" resolve to the same commit, so the mismatch is branch metadata rather than commit divergence.`;
  }
  if (input.ancestryVerdict === "ancestor") {
    return `The recorded branch "${input.expectedBranchName}" is an ancestor of the checked-out branch "${actualBranch}", so the checked-out branch is forward of the recorded branch.`;
  }
  if (input.ancestryVerdict === "diverged") {
    return `The recorded branch "${input.expectedBranchName}" is not an ancestor of the checked-out branch "${actualBranch}", so Paperclip cannot prove a forward-only reconciliation.`;
  }
  return `Paperclip could not determine whether the checked-out branch "${actualBranch}" is forward of the recorded branch "${input.expectedBranchName}".`;
}

async function inspectGitWorktreeBranchIncoherence(input: {
  db?: Db | null;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string;
  actualBranchName: string | null;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId?: string | null;
  /** PEN-5493: excluded from the liveness lookup so this run is not its own peer. */
  heartbeatRunId?: string | null;
}): Promise<GitWorktreeBranchIncoherenceEvidence> {
  const status = await runGit(
    ["status", "--porcelain", "--untracked-files=all"],
    input.worktreePath,
  ).catch(() => null);
  const statusLines = status === null
    ? null
    : status.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
  const dirtyPathSample = sampleDirtyStatusPaths(statusLines);
  const cleanliness: GitWorktreeCleanliness =
    status === null ? "unknown" : status.trim().length > 0 ? "dirty" : "clean";
  const inProgressOperation = await detectGitWorktreeInProgressOperation(input.worktreePath);
  const expectedHeadSha = await runGit(
    ["rev-parse", "--verify", `refs/heads/${input.expectedBranchName}^{commit}`],
    input.repoRoot,
  ).catch(nullIfGitAnswered);
  const actualHeadSha = await runGit(["rev-parse", "HEAD"], input.worktreePath).catch(nullIfGitAnswered);
  const actualBranchExists = input.actualBranchName
    ? await localBranchExists(input.repoRoot, input.actualBranchName)
    : null;
  // One `git worktree list` and one realpath walk of the worktree path, shared
  // by the path lookup here and the recorded-branch lookup below. This runs on
  // every dispatch, so resolving both out of a single listing keeps the common
  // `sameHead` repair from paying for a lookup it never reads.
  const registeredWorktrees = await listRegisteredGitWorktrees(input.repoRoot);
  const resolvedWorktreePath = await resolvePathForWorktreeComparison(input.worktreePath);
  const actualBranchRef = input.actualBranchName ? `refs/heads/${input.actualBranchName}` : null;
  // BLO-48176: a failed or timed-out list is not absence (same defect as
  // BLO-42089). On multicast the list took 49.7s for 302 worktrees against a 30s
  // bound, so every safe repair there read "not registered". Read this one
  // registration directly instead. The list's `branch` line is read from the
  // worktree's own HEAD, which is what `actualBranchName` already is.
  const directRegistration = registeredWorktrees
    ? null
    : await hasLinkedGitWorktreeRegistration(input.repoRoot, input.worktreePath);
  const registered = registeredWorktrees
    ? await findGitWorktreeEntryByResolvedPath(registeredWorktrees, resolvedWorktreePath)
    : directRegistration
      ? { worktree: resolvedWorktreePath, branch: actualBranchRef }
      : null;
  const registeredBranchRef = registered?.branch ?? null;
  const registeredBranchMatchesHead = Boolean(registered && registeredBranchRef === actualBranchRef);
  const sameHead = Boolean(expectedHeadSha && actualHeadSha && expectedHeadSha === actualHeadSha);
  const expectedBranchExists = Boolean(expectedHeadSha);
  const ancestryVerdict = await getGitWorktreeBranchAncestryVerdict({
    repoRoot: input.repoRoot,
    expectedHeadSha,
    actualHeadSha,
  });
  const basePlainLanguageReason = explainGitWorktreeBranchIncoherence({
    expectedBranchName: input.expectedBranchName,
    actualBranchName: input.actualBranchName,
    expectedHeadSha,
    actualHeadSha,
    sameHead,
    ancestryVerdict,
  });
  const plainLanguageReason = inProgressOperation
    ? `${basePlainLanguageReason} An interrupted git ${GIT_IN_PROGRESS_OPERATION_LABELS[inProgressOperation]} is still in progress in this worktree.`
    : basePlainLanguageReason;
  const canCheckoutRecordedBranch =
    cleanliness === "clean" && expectedBranchExists && sameHead && registeredBranchMatchesHead;
  const canAdoptForwardActualBranch =
    cleanliness === "clean" &&
    expectedBranchExists &&
    actualBranchExists === true &&
    ancestryVerdict === "ancestor" &&
    !sameHead &&
    registeredBranchMatchesHead;
  const canAttachRecordedBranchToDetachedHead =
    cleanliness === "clean" &&
    expectedBranchExists &&
    input.actualBranchName === null &&
    ancestryVerdict === "ancestor" &&
    !sameHead &&
    registeredBranchMatchesHead;
  const workspaceClaimantLookup = await findExecutionWorkspaceIssueClaimants({
    db: input.db ?? null,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
  });
  const workspaceClaimants =
    workspaceClaimantLookup.status === "ok" ? workspaceClaimantLookup.claimants : null;
  const workspaceLiveClaimantLookup = await findExecutionWorkspaceLiveClaimants({
    db: input.db ?? null,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    excludingIssueId: input.sourceIssue?.id ?? null,
    excludingRunId: input.heartbeatRunId ?? null,
  });
  const workspaceLiveClaimants =
    workspaceLiveClaimantLookup.status === "ok" ? workspaceLiveClaimantLookup.liveClaimants : null;
  // PEN-5493. The question is whether another run is working in this worktree
  // now, not how many rows point at it. The old test — `claimants > 1` — answered
  // the second, and because a claimant count never falls on its own, a worktree
  // that reached two claimants was ineligible permanently: no quiescence, and no
  // passage of time, could make it repairable again. Measured on this company,
  // 353 of 581 non-terminal rows sat on such a worktree across 74 shared
  // worktrees — and exactly 1 of those 74 carried two or more live claimants at
  // the same instant, which is the only shape that still refuses here (the row
  // being repaired always holds a lock itself, so a refusal needs a second one).
  //
  // Both lookups fail closed, and for the same reason `cleanliness` does when
  // `git status` fails: database stress and workspace thrash share causes, so a
  // refusal that evaporates under the load that produces contention is not a
  // refusal.
  //
  // `not-computable` on the liveness lookup is not a pass. It means we could not
  // tell our own execution lock from a peer's — no database handle, no workspace
  // id, or no source issue to exclude — so eligibility falls back to the
  // pre-PEN-5493 claimant count rather than reading "nothing live" out of "could
  // not look". On the claimant lookup it stays a pass, which is the
  // fresh-worktree reuse path with no execution workspace id yet.
  const workspaceIsContended =
    workspaceClaimantLookup.status === "failed" ||
    workspaceLiveClaimantLookup.status === "failed" ||
    (workspaceLiveClaimantLookup.status === "ok"
      ? (workspaceLiveClaimants?.length ?? 0) > 0
      : (workspaceClaimants?.length ?? 0) > 1);
  // `git checkout` refuses a branch that is already checked out in another
  // linked worktree, so eligibility has to know about that before it promises a
  // repair. Without this the run would report `eligible: true`, attempt the
  // checkout, and fail with a bare "safe checkout failed" — strictly less
  // diagnosable than the refusal it replaced.
  const expectedBranchWorktreePath = expectedBranchExists && registeredWorktrees
    ? findGitWorktreeEntryByBranch(registeredWorktrees, input.expectedBranchName)
    : null;
  const expectedBranchHeldByOtherWorktree = expectedBranchWorktreePath
    ? await resolvePathForWorktreeComparison(expectedBranchWorktreePath) !== resolvedWorktreePath
    : false;
  // Ordinary stacked work — a sibling feature branch cut from the same base —
  // leaves both branches as named local refs with neither an ancestor of the
  // other. Ancestry is not load-bearing here: `refs/heads/<actualBranch>` keeps
  // the checked-out commits reachable by construction, so restoring the recorded
  // branch cannot orphan work whatever the verdict says. Ancestry stays
  // load-bearing for the two branches above — the detached-HEAD case, where no
  // ref preserves those commits, and the forward-adopt case, which rewrites the
  // recorded branch rather than restoring it. A contended workspace is excluded:
  // there the checked-out branch belongs to a peer that is running in this
  // worktree now (PEN-5493 — not merely one that names it), so the mismatch is
  // a workspace-binding defect for the recovery path, not a branch to restore.
  const canCheckoutRecordedBranchOverDivergedBranch =
    cleanliness === "clean" &&
    expectedBranchExists &&
    actualBranchExists === true &&
    ancestryVerdict !== "ancestor" &&
    !sameHead &&
    registeredBranchMatchesHead &&
    // `git bisect start` is the one shape that reads clean and still sits on a
    // branch, so cleanliness does not screen it out; the other operations either
    // detach (rebase) or stage content (merge, cherry-pick, revert). The checkout
    // would succeed and lose nothing, but it would leave live bisect state
    // pointing at a branch the worktree is no longer on, for the next run to
    // inherit silently. A worktree mid-bisect is an interrupted operation rather
    // than the ordinary stacked work this branch is for, so excluding it costs no
    // reach over either observed shape.
    !inProgressOperation &&
    !workspaceIsContended &&
    // Without a listing, whether another worktree holds the recorded branch is
    // unknown; fail closed rather than let `git checkout` refuse it later.
    registeredWorktrees !== null &&
    !expectedBranchHeldByOtherWorktree;
  const eligible =
    canCheckoutRecordedBranch ||
    canAdoptForwardActualBranch ||
    canAttachRecordedBranchToDetachedHead ||
    canCheckoutRecordedBranchOverDivergedBranch;
  const safeRepairReason = eligible
    ? canCheckoutRecordedBranch
      ? "clean worktree and expected branch points at the current HEAD"
      : canAdoptForwardActualBranch
        ? "clean worktree and checked-out branch is forward of the recorded branch"
        : canAttachRecordedBranchToDetachedHead
          ? "clean detached worktree HEAD is forward of the recorded branch"
          : "clean worktree can restore the recorded branch because the checked-out branch keeps its commits reachable"
    : cleanliness !== "clean"
      ? inProgressOperation
        ? `worktree is not clean and a git ${GIT_IN_PROGRESS_OPERATION_LABELS[inProgressOperation]} is in progress`
        : "worktree is not clean"
      : !registered
        ? !registeredWorktrees && directRegistration === null
          ? `could not enumerate worktrees (list failed or exceeded ${WORKTREE_RECLAIM_GIT_TIMEOUT_MS / 1000}s) and the direct registration read stalled, so registration is unknown`
          : "worktree path is not registered"
      : !registeredBranchMatchesHead
        ? "registered worktree branch does not match HEAD"
      : !expectedBranchExists
        ? "expected branch does not exist"
        : input.actualBranchName === null
          ? "detached worktree HEAD is not provably forward of the recorded branch"
          : inProgressOperation
            ? `a git ${GIT_IN_PROGRESS_OPERATION_LABELS[inProgressOperation]} is in progress in this worktree`
          : workspaceClaimantLookup.status === "failed"
            ? "execution workspace claimant lookup failed, so contention could not be ruled out"
          : workspaceLiveClaimantLookup.status === "failed"
            ? "execution workspace live-claimant lookup failed, so contention could not be ruled out"
          : workspaceIsContended && workspaceLiveClaimants?.length
            ? formatWorkspaceLiveClaimantRefusal(
              workspaceLiveClaimants,
              workspaceLiveClaimantLookup.status === "ok" && workspaceLiveClaimantLookup.truncated,
            )
          : workspaceIsContended && workspaceClaimants
            ? formatWorkspaceClaimantRefusal(
              workspaceClaimants,
              workspaceClaimantLookup.status === "ok" && workspaceClaimantLookup.truncated,
            )
            // Only the diverged arm needs the listing; label it only when that
            // arm's other preconditions hold.
            : !registeredWorktrees && actualBranchExists === true && ancestryVerdict !== "ancestor" && !sameHead
              ? `could not enumerate worktrees (list failed or exceeded ${WORKTREE_RECLAIM_GIT_TIMEOUT_MS / 1000}s), so whether another worktree holds the recorded branch is unknown`
            : expectedBranchHeldByOtherWorktree
              ? `recorded branch is already checked out in another worktree at ${expectedBranchWorktreePath}`
              : !sameHead
                ? "expected branch and current HEAD differ"
                : "safe repair could not be proven";
  const fingerprint = fingerprintWorkspaceBranchIncoherence({
    sourceIssueId: input.sourceIssue?.id ?? null,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    worktreePath: input.worktreePath,
    expectedBranch: input.expectedBranchName,
    actualBranch: input.actualBranchName,
    cleanliness,
    expectedHeadSha,
    actualHeadSha,
  });
  const contention = await findGitWorktreeBranchContention({
    db: input.db ?? null,
    sourceIssue: input.sourceIssue,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    worktreePath: input.worktreePath,
    actualBranchName: input.actualBranchName,
  });

  return {
    reason: GIT_WORKTREE_BRANCH_INCOHERENCE_REASON,
    fingerprint,
    sourceIssueId: input.sourceIssue?.id ?? null,
    sourceIdentifier: input.sourceIssue?.identifier ?? null,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    worktreePath: path.resolve(input.worktreePath),
    repoRoot: path.resolve(input.repoRoot),
    expectedBranch: input.expectedBranchName,
    actualBranch: input.actualBranchName,
    cleanliness,
    inProgressOperation,
    statusEntryCount: statusLines?.length ?? null,
    dirtyPathSample,
    contention,
    workspaceClaimants,
    workspaceClaimantLookup: workspaceClaimantLookup.status,
    workspaceLiveClaimants,
    workspaceLiveClaimantLookup: workspaceLiveClaimantLookup.status,
    expectedBranchWorktreePath,
    provenance: {
      expectedBranchRef: `refs/heads/${input.expectedBranchName}`,
      actualBranchRef,
      registeredBranchRef,
      registeredPathFound: Boolean(registered),
      registeredBranchMatchesHead,
      expectedBranchExists,
      actualBranchExists,
      expectedHeadSha,
      actualHeadSha,
      sameHead,
      ancestryVerdict,
      plainLanguageReason,
    },
    safeRepair: {
      eligible,
      attempted: false,
      succeeded: false,
      reason: safeRepairReason,
    },
  };
}

function branchIncoherenceValidationFailure(evidence: GitWorktreeBranchIncoherenceEvidence) {
  return new WorkspaceRuntimeValidationFailure(
    `Execution workspace git worktree expected branch "${evidence.expectedBranch}" but found "${formatBranchForMessage(evidence.actualBranch)}" at "${evidence.worktreePath}". Safe repair ${evidence.safeRepair.succeeded ? "succeeded" : "was not completed"}: ${evidence.safeRepair.reason}.`,
    {
      workspaceValidation: evidence,
    },
  );
}

/**
 * PEN-5342: an execution-run id is printed with the agent that owns it, or not
 * printed. A bare id leaves the reader to supply the missing half, and the only
 * sibling relationship the framing suggests is "another run of mine" — wrong
 * whenever the holder belongs to a different seat (measured on PEN-5082 cmt
 * `e87c9e8b`). Returns "" when there is no run at all, so callers keep their
 * own "no active run" wording.
 */
function formatContendingRunAgent(activeRun: NonNullable<GitWorktreeBranchContention>["activeRun"]): string {
  if (!activeRun) return "";
  if (activeRun.agentName) return ` of agent ${activeRun.agentName}`;
  if (activeRun.agentId) return ` of agent id ${activeRun.agentId}`;
  return " (holding agent unknown — do not assume it is another run of your own agent)";
}

function formatDirtyQuarantineContentionRefusal(contention: GitWorktreeBranchContention) {
  const activeRunText = contention.activeRun
    ? ` with active run ${contention.activeRun.id}${formatContendingRunAgent(contention.activeRun)}`
    : " with no active run";
  return `dirty quarantine repair refused because workspace ${contention.claimedByWorkspaceId} already claims the live branch${activeRunText}`;
}

function formatDirtyQuarantineFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (
    gitErrorIncludes(error, "index.lock") ||
    gitErrorIncludes(error, "index lock") ||
    gitErrorIncludes(error, "another git process") ||
    gitErrorIncludes(error, "Unable to create")
  ) {
    return `dirty quarantine repair aborted because git reported index contention: ${message}`;
  }
  return `dirty quarantine repair failed: ${message}`;
}

function formatDirtyQuarantineAuditComment(input: {
  evidence: GitWorktreeBranchIncoherenceEvidence;
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  claimant: GitWorktreeBranchContention | null;
}) {
  const dirtySample = input.evidence.dirtyPathSample.length > 0
    ? input.evidence.dirtyPathSample.map((entry) => `\`${entry}\``).join(", ")
    : "`none captured`";
  return [
    "Execution workspace dirty worktree quarantined before restore.",
    "",
    `- Source issue: ${formatIssueReference(input.evidence.sourceIssueId, input.evidence.sourceIdentifier ?? input.sourceIssue?.identifier ?? null)}`,
    `- Workspace: \`${input.evidence.executionWorkspaceId ?? "unpersisted"}\``,
    `- Worktree: \`${input.evidence.worktreePath}\``,
    `- Recorded branch: \`${input.evidence.expectedBranch}\``,
    `- Live branch: \`${formatBranchForMessage(input.evidence.actualBranch)}\``,
    `- Rescue branch: \`${input.rescueBranch}\``,
    `- Rescue commit: \`${input.rescueCommitSha}\``,
    `- Dirty file count: \`${input.fileCount}\``,
    `- Dirty path sample: ${dirtySample}`,
    ...(input.evidence.inProgressOperation
      ? [`- Interrupted operation: \`git ${GIT_IN_PROGRESS_OPERATION_LABELS[input.evidence.inProgressOperation]}\` (state cleared after rescue; resolution preserved on the rescue branch)`]
      : []),
    `- Fingerprint: \`${input.evidence.fingerprint}\``,
    input.claimant
      ? `- Claimant: workspace \`${input.claimant.claimedByWorkspaceId}\` on issue ${formatIssueReference(input.claimant.claimedByIssueId, input.claimant.claimedByIssueIdentifier)}${input.claimant.activeRun ? ` with active run \`${input.claimant.activeRun.id}\`${formatContendingRunAgent(input.claimant.activeRun)}` : " with no active run"}`
      : "- Claimant: none",
  ].join("\n");
}

async function writeDirtyQuarantineAuditComments(input: {
  db: Db;
  companyId: string;
  evidence: GitWorktreeBranchIncoherenceEvidence;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  heartbeatRunId: string | null;
}): Promise<{ sourceAuditCommentId: string | null; claimantAuditCommentId: string | null }> {
  const body = formatDirtyQuarantineAuditComment({
    evidence: input.evidence,
    rescueBranch: input.rescueBranch,
    rescueCommitSha: input.rescueCommitSha,
    fileCount: input.fileCount,
    sourceIssue: input.sourceIssue,
    claimant: input.evidence.contention,
  });
  let sourceAuditCommentId: string | null = null;
  let claimantAuditCommentId: string | null = null;
  const now = new Date();
  if (input.evidence.sourceIssueId) {
    const [sourceComment] = await input.db
      .insert(issueComments)
      .values({
        companyId: input.companyId,
        issueId: input.evidence.sourceIssueId,
        authorAgentId: null,
        authorUserId: null,
        authorType: "system",
        createdByRunId: input.heartbeatRunId,
        body,
      })
      .returning({ id: issueComments.id });
    sourceAuditCommentId = sourceComment?.id ?? null;
    await input.db
      .update(issues)
      .set({ updatedAt: now })
      .where(eq(issues.id, input.evidence.sourceIssueId));
  }

  const claimantIssueId = input.evidence.contention?.claimedByIssueId ?? null;
  if (claimantIssueId && claimantIssueId !== input.evidence.sourceIssueId) {
    const [claimantComment] = await input.db
      .insert(issueComments)
      .values({
        companyId: input.companyId,
        issueId: claimantIssueId,
        authorAgentId: null,
        authorUserId: null,
        authorType: "system",
        createdByRunId: input.heartbeatRunId,
        body,
      })
      .returning({ id: issueComments.id });
    claimantAuditCommentId = claimantComment?.id ?? null;
    await input.db
      .update(issues)
      .set({ updatedAt: now })
      .where(eq(issues.id, claimantIssueId));
  }

  return { sourceAuditCommentId, claimantAuditCommentId };
}

async function logDirtyQuarantineActivity(input: {
  db: Db;
  companyId: string;
  evidence: GitWorktreeBranchIncoherenceEvidence;
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  heartbeatRunId: string | null;
  sourceAuditCommentId: string | null;
  claimantAuditCommentId: string | null;
}) {
  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "workspace_runtime",
    runId: input.heartbeatRunId,
    action: "execution_workspace.dirty_worktree_quarantined",
    entityType: input.evidence.executionWorkspaceId ? "execution_workspace" : "issue",
    entityId: input.evidence.executionWorkspaceId ?? input.evidence.sourceIssueId ?? input.companyId,
    details: {
      reason: GIT_WORKTREE_BRANCH_INCOHERENCE_REASON,
      sourceIssueId: input.evidence.sourceIssueId,
      executionWorkspaceId: input.evidence.executionWorkspaceId,
      worktreePath: input.evidence.worktreePath,
      expectedBranch: input.evidence.expectedBranch,
      actualBranch: input.evidence.actualBranch,
      rescueBranch: input.rescueBranch,
      rescueCommitSha: input.rescueCommitSha,
      fileCount: input.fileCount,
      dirtyPathSample: input.evidence.dirtyPathSample,
      fingerprint: input.evidence.fingerprint,
      contention: input.evidence.contention,
      sourceAuditCommentId: input.sourceAuditCommentId,
      claimantAuditCommentId: input.claimantAuditCommentId,
      actor: {
        type: "system",
        id: "workspace_runtime",
        source: "workspace_runtime",
      },
    },
  });
}

async function recordDirtyQuarantineOperation(input: {
  recorder?: WorkspaceOperationRecorder | null;
  phase?: "worktree_prepare" | "workspace_finalize";
  cwd: string;
  evidence: GitWorktreeBranchIncoherenceEvidence;
  rescueBranch: string;
  rescueCommitSha: string;
  fileCount: number;
  sourceAuditCommentId: string | null;
  claimantAuditCommentId: string | null;
}) {
  if (!input.recorder) return;
  await input.recorder.recordOperation({
    phase: input.phase ?? "worktree_prepare",
    cwd: input.cwd,
    metadata: {
      repoRoot: input.evidence.repoRoot,
      worktreePath: input.evidence.worktreePath,
      expectedBranchName: input.evidence.expectedBranch,
      actualBranchName: input.evidence.actualBranch,
      branchIncoherenceDirtyQuarantineRepair: true,
      rescueBranch: input.rescueBranch,
      rescueCommitSha: input.rescueCommitSha,
      fileCount: input.fileCount,
      dirtyPathSample: input.evidence.dirtyPathSample,
      fingerprint: input.evidence.fingerprint,
      sourceIssueId: input.evidence.sourceIssueId,
      executionWorkspaceId: input.evidence.executionWorkspaceId,
      sourceAuditCommentId: input.sourceAuditCommentId,
      claimantAuditCommentId: input.claimantAuditCommentId,
    },
    run: async () => ({
      status: "succeeded",
      system:
        `Quarantined dirty git worktree state on ${input.rescueBranch} (${formatShortSha(input.rescueCommitSha)}) and restored recorded branch ${input.evidence.expectedBranch}.\n`,
    }),
  });
}

/**
 * The filters among the files that `git add -A` reads here which only the repository defines. The
 * server's git does not run those, so it would commit such a file as it is on disk.
 */
async function repositoryOnlyFiltersInUse(worktreePath: string): Promise<string[]> {
  const notOnHost = await repositoryOnlyFilters(worktreePath);
  if (notOnHost.size === 0) return [];
  const bounds = { timeoutMs: 60_000, maxStdoutBytes: 32 * 1024 * 1024, rejectTruncatedStdout: true };
  // Each path has a tag before it: `C` and `?` are changed and untracked, and `R` is one that is gone.
  const listed = await runGit(
    ["ls-files", "-z", "-t", "--deleted", "--modified", "--others", "--exclude-standard"], worktreePath, bounds,
  );
  if (listed.includes("\ufffd")) throw new Error("a changed file has a name that is not valid UTF-8, so its filter cannot be checked");
  const entries = listed.split("\0").filter(Boolean);
  const gone = new Set(entries.filter((entry) => entry.startsWith("R ")).map((entry) => entry.slice(2)));
  const paths = entries.map((entry) => entry.slice(2)).filter((file) => !gone.has(file));
  if (paths.length === 0) return [];
  // It prints more than it is given, so it gets the paths in parts whose output cannot pass the limit.
  // Three fields for each path: the path, `filter`, and its value, which is at most a line of 2048 bytes.
  const used = new Set<string>();
  for (let next = 0; next < paths.length;) {
    let stdin = "";
    for (let size = 0; next < paths.length; next += 1) {
      size += Buffer.byteLength(paths[next]!) + "\0filter\0\0".length + 2048;
      if (size > bounds.maxStdoutBytes) break;
      stdin += `${paths[next]}\0`;
    }
    const fields = (await runGit(["check-attr", "-z", "--stdin", "filter"], worktreePath, { ...bounds, stdin })).split("\0");
    fields.forEach((value, index) => { if (index % 3 === 2 && notOnHost.has(value)) used.add(value); });
  }
  return [...used];
}

async function isWorktreeRepairedTo(worktreePath: string, expectedBranchName: string) {
  const branch = await readHeadBranch(worktreePath);
  if (branch !== expectedBranchName) return false;
  const status = await runGit(["status", "--porcelain", "--untracked-files=all"], worktreePath).catch(() => null);
  if (status === null || status.trim().length > 0) return false;
  return (await detectGitWorktreeInProgressOperation(worktreePath).catch(() => undefined)) === null;
}

// Thrown only when our own rescue `checkout -b` collided with a peer's identically named rescue
// branch AND the tree already reads repaired, i.e. this attempt changed nothing and the peer did.
class DirtyQuarantineRepairedByConcurrentAttempt extends Error {
  constructor(readonly rescueBranch: string) {
    super(`dirty quarantine rescue branch ${rescueBranch} was created by a concurrent attempt`);
  }
}

async function quarantineDirtyWorktreeBranchIncoherence(input: {
  db: Db;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId: string | null;
  heartbeatRunId: string | null;
  evidence: GitWorktreeBranchIncoherenceEvidence;
  phase?: "worktree_prepare" | "workspace_finalize";
  recorder?: WorkspaceOperationRecorder | null;
  recreateExpectedBranch?: { baseRef: string; sha: string } | null;
}): Promise<DirtyQuarantineRepairResult> {
  const companyId = await readIssueCompanyId(input.db, input.evidence.sourceIssueId);
  if (!companyId) {
    input.evidence.safeRepair.eligible = false;
    input.evidence.safeRepair.reason = "dirty quarantine repair requires a source issue company for audit";
    throw branchIncoherenceValidationFailure(input.evidence);
  }

  const freshContention = await findGitWorktreeBranchContention({
    db: input.db,
    sourceIssue: input.sourceIssue,
    executionWorkspaceId: input.executionWorkspaceId,
    worktreePath: input.worktreePath,
    actualBranchName: input.evidence.actualBranch,
  });
  input.evidence.contention = freshContention;
  if (freshContention) {
    input.evidence.safeRepair.eligible = false;
    input.evidence.safeRepair.reason = formatDirtyQuarantineContentionRefusal(freshContention);
    throw branchIncoherenceValidationFailure(input.evidence);
  }

  const rescueBranch = buildDirtyQuarantineRescueBranch(input.sourceIssue);
  const fileCount = input.evidence.statusEntryCount ?? input.evidence.dirtyPathSample.length;
  const baseMetadata = {
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    expectedBranchName: input.expectedBranchName,
    actualBranchName: input.evidence.actualBranch,
    branchIncoherenceDirtyQuarantineRepair: true,
    rescueBranch,
    fingerprint: input.evidence.fingerprint,
    sourceIssueId: input.evidence.sourceIssueId,
    executionWorkspaceId: input.evidence.executionWorkspaceId,
    fileCount,
    dirtyPathSample: input.evidence.dirtyPathSample,
    contention: input.evidence.contention,
  };

  let rescueBranchCreated = false;
  let expectedBranchRestored = false;
  let creatingRescueBranch = false;
  try {
    const filters = await repositoryOnlyFiltersInUse(input.worktreePath);
    if (filters.length > 0) {
      input.evidence.safeRepair.succeeded = false;
      input.evidence.safeRepair.reason =
        `dirty quarantine repair would commit files without their git filter: only this repository's own config defines ${filters.map((name) => `"${name}"`).join(", ")}, which the server does not run. Commit the changes in the worktree, or define the filter in the server's git config`;
      throw branchIncoherenceValidationFailure(input.evidence);
    }
    const quarantinedIndexLockPath = await ensureGitIndexIsUnlocked(input.worktreePath);
    creatingRescueBranch = true;
    await recordGitOperation(input.recorder, {
      phase: input.phase ?? "worktree_prepare",
      args: ["checkout", "-b", rescueBranch],
      cwd: input.worktreePath,
      metadata: baseMetadata,
      successMessage: `Created rescue branch ${rescueBranch} for dirty git worktree state at ${input.worktreePath}\n`,
      failureLabel: `git checkout -b ${rescueBranch}`,
    });
    rescueBranchCreated = true;
    await recordGitOperation(input.recorder, {
      phase: input.phase ?? "worktree_prepare",
      args: ["add", "-A"],
      cwd: input.worktreePath,
      metadata: baseMetadata,
      successMessage: `Staged dirty git worktree state for rescue branch ${rescueBranch}\n`,
      failureLabel: "git add -A",
    });
    await recordGitOperation(input.recorder, {
      phase: input.phase ?? "worktree_prepare",
      args: [
        "commit",
        "-m",
        "Paperclip dirty workspace rescue",
        "-m",
        [
          `Source-Issue: ${input.evidence.sourceIdentifier ?? input.evidence.sourceIssueId ?? "unknown"}`,
          `Run-Id: ${input.heartbeatRunId ?? "unknown"}`,
          `Recorded-Branch: ${input.expectedBranchName}`,
          `Live-Branch: ${formatBranchForMessage(input.evidence.actualBranch)}`,
          `Fingerprint: ${input.evidence.fingerprint}`,
        ].join("\n"),
      ],
      cwd: input.worktreePath,
      metadata: baseMetadata,
      successMessage: `Committed dirty git worktree state to rescue branch ${rescueBranch}\n`,
      failureLabel: "git commit dirty workspace rescue",
    });
    const rescueCommitSha = await runGit(["rev-parse", "HEAD"], input.worktreePath);
    await recordGitOperation(input.recorder, {
      phase: input.phase ?? "worktree_prepare",
      // `-b` (not `-B`) so a branch that appeared since inspection is never overwritten.
      args: input.recreateExpectedBranch
        ? ["checkout", "-b", input.expectedBranchName, input.recreateExpectedBranch.sha]
        : ["checkout", input.expectedBranchName],
      cwd: input.worktreePath,
      metadata: {
        ...baseMetadata,
        rescueCommitSha,
        recreatedExpectedBranchFrom: input.recreateExpectedBranch ?? null,
      },
      successMessage: input.recreateExpectedBranch
        ? `Recreated missing recorded branch ${input.expectedBranchName} from ${input.recreateExpectedBranch.baseRef} after dirty workspace rescue ${rescueBranch}\n`
        : `Restored recorded branch ${input.expectedBranchName} after dirty workspace rescue ${rescueBranch}\n`,
      failureLabel: `git checkout ${input.expectedBranchName}`,
    });
    expectedBranchRestored = true;

    // A run that died mid-rebase (or mid-merge/cherry-pick/revert/bisect)
    // leaves the operation's state directory behind even after the recorded
    // branch is checked out, which wedges the next git command in the
    // worktree. The rescue commit above already preserved the in-flight
    // resolution, so clearing the state metadata here loses nothing.
    let clearedInProgressOperation: GitWorktreeInProgressOperation | null = null;
    const lingeringOperation = await detectGitWorktreeInProgressOperation(input.worktreePath);
    if (lingeringOperation) {
      const operationLabel = GIT_IN_PROGRESS_OPERATION_LABELS[lingeringOperation];
      const runQuit = (quitArgs: string[]) => recordGitOperation(input.recorder, {
        phase: input.phase ?? "worktree_prepare",
        args: quitArgs,
        cwd: input.worktreePath,
        metadata: {
          ...baseMetadata,
          clearedInProgressOperation: lingeringOperation,
        },
        successMessage: `Cleared interrupted git ${operationLabel} state after dirty workspace rescue ${rescueBranch}\n`,
        failureLabel: `git ${quitArgs.join(" ")}`,
      });
      if (lingeringOperation === "bisect") {
        await clearGitBisectState(
          input.worktreePath,
          (ref) => runQuit(["update-ref", "--no-deref", "-d", ref]),
          async (files) => input.recorder?.recordOperation({
            phase: input.phase ?? "worktree_prepare",
            cwd: input.worktreePath,
            metadata: { ...baseMetadata, clearedInProgressOperation: lingeringOperation },
            run: async () => ({
              status: "succeeded",
              system: `Removed the state files of the interrupted git bisect after dirty workspace rescue ${rescueBranch}: ${files.join(", ")}\n`,
            }),
          }),
        );
      } else {
        await runQuit(GIT_IN_PROGRESS_OPERATION_QUIT_ARGS[lingeringOperation]);
      }
      const stillInProgress = await detectGitWorktreeInProgressOperation(input.worktreePath);
      if (stillInProgress) {
        input.evidence.safeRepair.succeeded = false;
        input.evidence.safeRepair.reason =
          `dirty quarantine repair could not clear the interrupted git ${GIT_IN_PROGRESS_OPERATION_LABELS[stillInProgress]} state`;
        throw branchIncoherenceValidationFailure(input.evidence);
      }
      clearedInProgressOperation = lingeringOperation;
    }

    const repairedBranch = await readHeadBranch(input.worktreePath, nullIfGitAnswered);
    if (repairedBranch !== input.expectedBranchName) {
      input.evidence.safeRepair.succeeded = false;
      input.evidence.safeRepair.reason =
        `dirty quarantine repair checked out ${formatBranchForMessage(repairedBranch)} instead of ${input.expectedBranchName}`;
      throw branchIncoherenceValidationFailure(input.evidence);
    }
    const repairedStatus = await runGit(["status", "--porcelain", "--untracked-files=all"], input.worktreePath);
    if (repairedStatus.trim().length > 0) {
      input.evidence.safeRepair.succeeded = false;
      input.evidence.safeRepair.reason = "dirty quarantine repair completed but the worktree is still dirty";
      throw branchIncoherenceValidationFailure(input.evidence);
    }

    const comments = await writeDirtyQuarantineAuditComments({
      db: input.db,
      companyId,
      evidence: input.evidence,
      sourceIssue: input.sourceIssue,
      rescueBranch,
      rescueCommitSha,
      fileCount,
      heartbeatRunId: input.heartbeatRunId,
    });
    await logDirtyQuarantineActivity({
      db: input.db,
      companyId,
      evidence: input.evidence,
      rescueBranch,
      rescueCommitSha,
      fileCount,
      heartbeatRunId: input.heartbeatRunId,
      sourceAuditCommentId: comments.sourceAuditCommentId,
      claimantAuditCommentId: comments.claimantAuditCommentId,
    });
    await recordDirtyQuarantineOperation({
      recorder: input.recorder,
      phase: input.phase,
      cwd: input.worktreePath,
      evidence: input.evidence,
      rescueBranch,
      rescueCommitSha,
      fileCount,
      sourceAuditCommentId: comments.sourceAuditCommentId,
      claimantAuditCommentId: comments.claimantAuditCommentId,
    });
    return {
      rescueBranch,
      rescueCommitSha,
      fileCount,
      clearedInProgressOperation,
      quarantinedIndexLockPath,
      ...comments,
    };
  } catch (error) {
    // BLO-55723 / BLO-54736: a same-second peer prepare already created this rescue branch.
    // Accept only if our failure was that very `checkout -b` (nothing of ours ran yet), the
    // peer's rescue ref exists, and the tree reads repaired; any later failure stays fatal.
    if (
      creatingRescueBranch
      && !rescueBranchCreated
      && await runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${rescueBranch}`], input.worktreePath)
        .then(() => true, () => false)
      && await isWorktreeRepairedTo(input.worktreePath, input.expectedBranchName)
    ) {
      throw new DirtyQuarantineRepairedByConcurrentAttempt(rescueBranch);
    }
    if (rescueBranchCreated && !expectedBranchRestored) {
      await runGit(["checkout", input.expectedBranchName], input.worktreePath).catch(() => null);
    }
    if (error instanceof WorkspaceRuntimeValidationFailure) throw error;
    input.evidence.safeRepair.succeeded = false;
    input.evidence.safeRepair.reason = formatDirtyQuarantineFailure(error);
    throw branchIncoherenceValidationFailure(input.evidence);
  }
}

async function recordForwardBranchReconcileOperation(input: {
  recorder?: WorkspaceOperationRecorder | null;
  phase?: "worktree_prepare" | "workspace_finalize";
  cwd: string;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string;
  actualBranchName: string;
  executionWorkspaceId: string | null;
  sourceIssueId: string | null;
  fingerprint: string;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
  mode: "record_updated" | "adopt_for_realize";
  auditCommentId?: string | null;
  recoveryActionId?: string | null;
}) {
  if (!input.recorder) return;

  await input.recorder.recordOperation({
    phase: input.phase ?? "worktree_prepare",
    cwd: input.cwd,
    metadata: {
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      expectedBranchName: input.expectedBranchName,
      actualBranchName: input.actualBranchName,
      branchIncoherenceReconcileForward: true,
      reconcileMode: input.mode,
      fingerprint: input.fingerprint,
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      expectedHeadSha: input.expectedHeadSha,
      actualHeadSha: input.actualHeadSha,
      ancestryVerdict: input.ancestryVerdict,
      auditCommentId: input.auditCommentId ?? null,
      recoveryActionId: input.recoveryActionId ?? null,
    },
    run: async () => ({
      status: "succeeded",
      system:
        input.mode === "record_updated"
          ? `Reconciled execution workspace branch record from ${input.expectedBranchName} to ${input.actualBranchName}; worktree left unchanged.\n`
          : `Adopted live git worktree branch ${input.actualBranchName} for this execution workspace realization; worktree left unchanged.\n`,
    }),
  });
}

async function logForwardBranchReconcileActivity(input: {
  db: Db;
  companyId: string;
  executionWorkspaceId: string;
  sourceIssueId: string | null;
  runId: string | null;
  mode: "forward";
  reason: string | null;
  fromBranch: string;
  toBranch: string;
  fromSha: string | null;
  toSha: string | null;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
  fingerprint: string;
  auditCommentId: string | null;
  recoveryActionId: string | null;
}) {
  await logActivity(input.db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "workspace_runtime",
    runId: input.runId,
    action: "execution_workspace.branch_reconciled",
    entityType: "execution_workspace",
    entityId: input.executionWorkspaceId,
    details: {
      mode: input.mode,
      reason: input.reason,
      fromBranch: input.fromBranch,
      toBranch: input.toBranch,
      fromSha: input.fromSha,
      toSha: input.toSha,
      ancestryVerdict: input.ancestryVerdict,
      fingerprint: input.fingerprint,
      sourceIssueId: input.sourceIssueId,
      auditCommentId: input.auditCommentId,
      recoveryActionId: input.recoveryActionId,
      actor: {
        type: "system",
        id: "workspace_runtime",
        source: "workspace_runtime",
      },
    },
  });
}

export async function reconcilePendingForwardBranchAfterPersistence(input: {
  db: Db;
  executionWorkspaceId: string;
  pending: PendingForwardBranchReconcile;
  heartbeatRunId?: string | null;
  reconcileOperationPhase?: "worktree_prepare" | "workspace_finalize";
  recorder?: WorkspaceOperationRecorder | null;
}) {
  const result = await executionWorkspaceService(input.db).reconcileExecutionWorkspaceBranch(
    input.executionWorkspaceId,
    {
      mode: "forward",
      reason: input.pending.reason,
      alternateRecoveryFingerprints: [input.pending.prePersistenceFingerprint],
      actor: {
        actorType: "system",
        actorId: "workspace_runtime",
        agentId: null,
        runId: input.heartbeatRunId ?? null,
      },
    },
  );
  await logForwardBranchReconcileActivity({
    db: input.db,
    companyId: result.workspace.companyId,
    executionWorkspaceId: result.workspace.id,
    sourceIssueId: result.workspace.sourceIssueId,
    runId: input.heartbeatRunId ?? null,
    mode: "forward",
    reason: input.pending.reason,
    fromBranch: result.inspection.fromBranch,
    toBranch: result.inspection.toBranch,
    fromSha: result.inspection.fromSha,
    toSha: result.inspection.toSha,
    ancestryVerdict: result.inspection.ancestryVerdict,
    fingerprint: result.inspection.fingerprint,
    auditCommentId: result.auditCommentId,
    recoveryActionId: result.recoveryAction?.id ?? null,
  });
  await recordForwardBranchReconcileOperation({
    recorder: input.recorder,
    phase: input.reconcileOperationPhase,
    cwd: result.inspection.worktreePath,
    repoRoot: result.inspection.repoRoot,
    worktreePath: result.inspection.worktreePath,
    expectedBranchName: result.inspection.fromBranch,
    actualBranchName: result.inspection.toBranch,
    executionWorkspaceId: result.workspace.id,
    sourceIssueId: result.workspace.sourceIssueId,
    fingerprint: result.inspection.fingerprint,
    expectedHeadSha: result.inspection.fromSha,
    actualHeadSha: result.inspection.toSha,
    ancestryVerdict: result.inspection.ancestryVerdict,
    mode: "adopt_for_realize",
    auditCommentId: result.auditCommentId,
    recoveryActionId: result.recoveryAction?.id ?? null,
  });
  return result;
}

export async function ensureGitWorktreeBranchCoherent(input: {
  db?: Db | null;
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string | null;
  sourceIssue: ExecutionWorkspaceIssueRef | null;
  executionWorkspaceId?: string | null;
  actualBranchName?: string | null;
  heartbeatRunId?: string | null;
  enableWorkspaceBranchReconcileForward?: boolean;
  enableWorkspaceDirtyQuarantineRepair?: boolean;
  persistForwardReconcile?: boolean;
  reconcileOperationPhase?: "worktree_prepare" | "workspace_finalize";
  recorder?: WorkspaceOperationRecorder | null;
  /** Base to recreate a missing recorded branch from during dirty quarantine; defaults to the repo's default branch. */
  baseRef?: string | null;
}): Promise<GitWorktreeBranchCoherenceResult> {
  const recordedBranchName = input.expectedBranchName?.trim();
  if (!recordedBranchName) return { branchName: null, reconciledForward: false, warnings: [] };
  const expectedBranchName = await resolveRecordedBranchName(input.repoRoot, recordedBranchName);

  // BLO-47493: a worktree dir whose `.git` file is gone is still nested inside the
  // main checkout, so every git call below would walk up and read (and the repair
  // would commit and check out) the MAIN checkout. Refuse before any git runs there.
  const worktreeTopLevel = await runGit(["rev-parse", "--show-toplevel"], input.worktreePath).catch(nullIfGitAnswered);
  const resolvedWorktreePath = await resolvePathForWorktreeComparison(input.worktreePath);
  if (worktreeTopLevel && path.resolve(worktreeTopLevel) !== resolvedWorktreePath) {
    // BLO-49622: a husk whose registration survives is re-linked and re-checked
    // rather than failing every wake until someone unbinds the workspace.
    if (await relinkHuskGitWorktree(input.repoRoot, input.worktreePath)) {
      const relinked = await ensureGitWorktreeBranchCoherent(input);
      return {
        ...relinked,
        warnings: [
          `Execution workspace git worktree at "${input.worktreePath}" had lost its .git link; it was re-linked to its surviving registration.`,
          ...relinked.warnings,
        ],
      };
    }
    throw new WorkspaceRuntimeValidationFailure(
      `Execution workspace git worktree at "${input.worktreePath}" resolves to repository root "${worktreeTopLevel}" (its .git link is missing), so branch repair was refused and no git writes were made.`,
      {
        workspaceValidation: {
          reason: "wrong_repository_root",
          worktreePath: input.worktreePath,
          resolvedRepositoryRoot: worktreeTopLevel,
          repoRoot: input.repoRoot,
          expectedBranch: expectedBranchName,
        },
      },
    );
  }

  const currentBranch = input.actualBranchName !== undefined
    ? input.actualBranchName
    : await readHeadBranch(input.worktreePath, nullIfGitAnswered);
  if (currentBranch === expectedBranchName) {
    return { branchName: expectedBranchName, reconciledForward: false, warnings: [] };
  }

  const evidence = await inspectGitWorktreeBranchIncoherence({
    db: input.db ?? null,
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    expectedBranchName,
    actualBranchName: currentBranch,
    sourceIssue: input.sourceIssue,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    heartbeatRunId: input.heartbeatRunId ?? null,
  });

  if (evidence.cleanliness === "dirty" && input.enableWorkspaceDirtyQuarantineRepair === true) {
    if (!input.db) {
      evidence.safeRepair.reason = "dirty quarantine repair requires database access for claimant checks and audit";
      throw branchIncoherenceValidationFailure(evidence);
    }
    if (!evidence.provenance.registeredPathFound) {
      evidence.safeRepair.reason = "dirty quarantine repair requires a registered git worktree path";
      throw branchIncoherenceValidationFailure(evidence);
    }
    if (evidence.contention) {
      evidence.safeRepair.eligible = false;
      evidence.safeRepair.reason = formatDirtyQuarantineContentionRefusal(evidence.contention);
      throw branchIncoherenceValidationFailure(evidence);
    }
    await assertDirtyQuarantineRuntimeServicesStopped({
      db: input.db,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      worktreePath: input.worktreePath,
      evidence,
    });
    // BLO-55723: a recorded branch that no longer exists (deleted, or never
    // pushed) used to refuse forever. The rescue commit does not need it, so
    // quarantine anyway and recreate the recorded branch. Prefer
    // origin/<recorded> so a branch pruned only locally keeps its pushed
    // history; fall back to the base ref only when neither ref exists.
    let recreateExpectedBranch: { baseRef: string; sha: string } | null = null;
    if (!evidence.provenance.expectedBranchExists) {
      const remoteExpected = `origin/${expectedBranchName}`;
      const remoteSha = await resolveBaseRefSha(input.repoRoot, remoteExpected);
      // Callers pass an already-resolved base; only the default-branch fallback is detected here.
      const configuredBaseRef = input.baseRef?.trim();
      const baseRef = remoteSha
        ? remoteExpected
        : configuredBaseRef && configuredBaseRef !== "HEAD"
          ? configuredBaseRef
          : (await resolveAuthoritativeBaseRef(input.repoRoot, null)).baseRef;
      const sha = remoteSha ?? await resolveBaseRefSha(input.repoRoot, baseRef);
      if (!sha) {
        evidence.safeRepair.reason =
          `dirty quarantine repair requires the recorded branch to exist, or base ref "${baseRef}" to resolve so it can be recreated`;
        throw branchIncoherenceValidationFailure(evidence);
      }
      recreateExpectedBranch = { baseRef, sha };
    }
    evidence.safeRepair.eligible = true;
    evidence.safeRepair.attempted = true;
    evidence.safeRepair.reason = "dirty worktree can be quarantined on a rescue branch before restoring the recorded branch";
    let result: Awaited<ReturnType<typeof quarantineDirtyWorktreeBranchIncoherence>>;
    try {
      result = await quarantineDirtyWorktreeBranchIncoherence({
        db: input.db,
        repoRoot: input.repoRoot,
        worktreePath: input.worktreePath,
        expectedBranchName,
        sourceIssue: input.sourceIssue,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        heartbeatRunId: input.heartbeatRunId ?? null,
        evidence,
        phase: input.reconcileOperationPhase,
        recorder: input.recorder ?? null,
        recreateExpectedBranch,
      });
    } catch (error) {
      // BLO-55723 / BLO-54736: a same-issue peer prepare won the repair race; see the throw site.
      if (!(error instanceof DirtyQuarantineRepairedByConcurrentAttempt)) throw error;
      evidence.safeRepair.succeeded = true;
      evidence.safeRepair.reason = `dirty worktree was repaired by a concurrent attempt on ${error.rescueBranch}`;
      return {
        branchName: expectedBranchName,
        reconciledForward: false,
        warnings: [
          `Execution workspace dirty quarantine repair lost a race to a concurrent attempt, which had already restored recorded branch "${expectedBranchName}" on a clean worktree; continuing on it.`,
        ],
      };
    }
    evidence.safeRepair.succeeded = true;
    evidence.safeRepair.reason = result.clearedInProgressOperation
      ? `dirty worktree quarantined on ${result.rescueBranch} at ${formatShortSha(result.rescueCommitSha)}; interrupted git ${GIT_IN_PROGRESS_OPERATION_LABELS[result.clearedInProgressOperation]} state cleared`
      : `dirty worktree quarantined on ${result.rescueBranch} at ${formatShortSha(result.rescueCommitSha)}`;
    return {
      branchName: expectedBranchName,
      reconciledForward: false,
      dirtyQuarantineRepair: result,
      warnings: [
        `Execution workspace dirty worktree state was quarantined on rescue branch "${result.rescueBranch}" (${formatShortSha(result.rescueCommitSha)}; ${result.fileCount} ${result.fileCount === 1 ? "file" : "files"}) before restoring recorded branch "${expectedBranchName}".${recreateExpectedBranch ? ` The recorded branch did not exist, so it was recreated from ${recreateExpectedBranch.baseRef} (${formatShortSha(recreateExpectedBranch.sha)}).` : ""}${result.clearedInProgressOperation ? ` An interrupted git ${GIT_IN_PROGRESS_OPERATION_LABELS[result.clearedInProgressOperation]} was also cleared; its in-flight state is preserved on the rescue branch.` : ""}${result.quarantinedIndexLockPath ? ` An abandoned 0-byte git index lock was broken first; no process visible to this pod held it open, and it was preserved at "${result.quarantinedIndexLockPath}".` : ""}`,
      ],
    };
  }

  if (
    input.enableWorkspaceBranchReconcileForward === true &&
    evidence.provenance.ancestryVerdict === "ancestor" &&
    !evidence.provenance.sameHead &&
    evidence.cleanliness === "clean" &&
    currentBranch
  ) {
    const reason = "Automatic forward reconciliation: recorded branch is an ancestor of the checked-out branch.";
    if (input.executionWorkspaceId && input.persistForwardReconcile !== false) {
      if (!input.db) {
        evidence.safeRepair.reason = "forward reconciliation requires database access to update the execution workspace record";
        throw branchIncoherenceValidationFailure(evidence);
      }
      try {
        const result = await executionWorkspaceService(input.db).reconcileExecutionWorkspaceBranch(
          input.executionWorkspaceId,
          {
            mode: "forward",
            reason,
            actor: {
              actorType: "system",
              actorId: "workspace_runtime",
              agentId: null,
              runId: input.heartbeatRunId ?? null,
            },
          },
        );
        await logForwardBranchReconcileActivity({
          db: input.db,
          companyId: result.workspace.companyId,
          executionWorkspaceId: result.workspace.id,
          sourceIssueId: result.workspace.sourceIssueId ?? evidence.sourceIssueId ?? null,
          runId: input.heartbeatRunId ?? null,
          mode: "forward",
          reason,
          fromBranch: result.inspection.fromBranch,
          toBranch: result.inspection.toBranch,
          fromSha: result.inspection.fromSha,
          toSha: result.inspection.toSha,
          ancestryVerdict: result.inspection.ancestryVerdict,
          fingerprint: result.inspection.fingerprint,
          auditCommentId: result.auditCommentId,
          recoveryActionId: result.recoveryAction?.id ?? null,
        });
        await recordForwardBranchReconcileOperation({
          recorder: input.recorder,
          phase: input.reconcileOperationPhase,
          cwd: input.worktreePath,
          repoRoot: result.inspection.repoRoot,
          worktreePath: result.inspection.worktreePath,
          expectedBranchName: result.inspection.fromBranch,
          actualBranchName: result.inspection.toBranch,
          executionWorkspaceId: result.workspace.id,
          sourceIssueId: result.workspace.sourceIssueId ?? evidence.sourceIssueId ?? null,
          fingerprint: result.inspection.fingerprint,
          expectedHeadSha: result.inspection.fromSha,
          actualHeadSha: result.inspection.toSha,
          ancestryVerdict: result.inspection.ancestryVerdict,
          mode: "record_updated",
          auditCommentId: result.auditCommentId,
          recoveryActionId: result.recoveryAction?.id ?? null,
        });
        return { branchName: result.inspection.toBranch, reconciledForward: true, warnings: [] };
      } catch (error) {
        evidence.safeRepair.reason =
          `forward reconciliation failed: ${error instanceof Error ? error.message : String(error)}`;
        throw branchIncoherenceValidationFailure(evidence);
      }
    }

    if (!input.db) {
      evidence.safeRepair.reason = "forward reconciliation adoption requires database access to audit after workspace realization";
      throw branchIncoherenceValidationFailure(evidence);
    }
    return {
      branchName: currentBranch,
      reconciledForward: true,
      warnings: [],
      pendingForwardBranchReconcile: {
        recordedBranchName: expectedBranchName,
        adoptedBranchName: currentBranch,
        prePersistenceFingerprint: evidence.fingerprint,
        reason,
      },
    };
  }

  if (!evidence.safeRepair.eligible) {
    throw branchIncoherenceValidationFailure(evidence);
  }

  evidence.safeRepair.attempted = true;
  const warningPrefix =
    `Execution workspace branch metadata was self-healed from "${expectedBranchName}" to "${formatBranchForMessage(currentBranch)}" at ${input.worktreePath}.`;
  if (
    currentBranch &&
    evidence.provenance.actualBranchExists === true &&
    evidence.provenance.ancestryVerdict === "ancestor" &&
    !evidence.provenance.sameHead
  ) {
    evidence.safeRepair.succeeded = true;
    evidence.safeRepair.reason = "clean worktree adopted the checked-out branch because it is forward of the recorded branch";
    return {
      branchName: currentBranch,
      reconciledForward: false,
      warnings: [
        `${warningPrefix} The checked-out branch contains the recorded branch plus newer commits, so Paperclip adopted it for subsequent runs.`,
      ],
    };
  }

  if (
    currentBranch === null &&
    evidence.provenance.ancestryVerdict === "ancestor" &&
    !evidence.provenance.sameHead &&
    evidence.provenance.actualHeadSha
  ) {
    try {
      await recordGitOperation(input.recorder, {
        phase: "worktree_prepare",
        args: ["checkout", "-B", expectedBranchName, evidence.provenance.actualHeadSha],
        cwd: input.worktreePath,
        metadata: {
          repoRoot: input.repoRoot,
          worktreePath: input.worktreePath,
          expectedBranchName,
          actualBranchName: currentBranch,
          branchIncoherenceRepair: true,
          detachedHeadRepair: true,
          fingerprint: evidence.fingerprint,
          sourceIssueId: evidence.sourceIssueId,
          executionWorkspaceId: evidence.executionWorkspaceId,
        },
        successMessage: `Reattached detached git worktree HEAD at ${input.worktreePath} to ${expectedBranchName}\n`,
        failureLabel: `git checkout -B ${expectedBranchName} ${formatShortSha(evidence.provenance.actualHeadSha)}`,
      });
    } catch (error) {
      evidence.safeRepair.succeeded = false;
      evidence.safeRepair.reason = `safe detached HEAD reattachment failed: ${error instanceof Error ? error.message : String(error)}`;
      throw branchIncoherenceValidationFailure(evidence);
    }

    const repairedBranch = await readHeadBranch(input.worktreePath, nullIfGitAnswered);
    if (repairedBranch !== expectedBranchName) {
      evidence.safeRepair.succeeded = false;
      evidence.safeRepair.reason = `reattach completed but HEAD is ${formatBranchForMessage(repairedBranch)}`;
      throw branchIncoherenceValidationFailure(evidence);
    }

    evidence.safeRepair.succeeded = true;
    evidence.safeRepair.reason = "clean detached worktree HEAD was reattached to the recorded branch";
    return {
      branchName: expectedBranchName,
      reconciledForward: false,
      warnings: [
        `${warningPrefix} The detached HEAD contained the recorded branch plus newer commits, so Paperclip moved the recorded branch to that HEAD.`,
      ],
    };
  }

  // PEN-5493, raised in review on #3380. Everything above was sampled before the
  // repair arms ran, and on master this arm was unreachable for a shared
  // worktree at all — `claimants > 1` refused first — so a peer claiming between
  // the sample and the checkout could not happen. Making the test a liveness one
  // opens that window for every shared worktree that was quiescent at sample
  // time, which is the 73-of-74 case this change targets. `git checkout` is also
  // not a safe loser here: it carries non-conflicting uncommitted edits across
  // branches rather than refusing, so a peer that started work in the window
  // would have it silently moved onto our branch.
  //
  // So re-read liveness immediately before the mutation and refuse on a fresh
  // holder. This narrows the window to the width of one query rather than the
  // whole evaluation; it does not close it, and deliberately so — the
  // alternative, a `pg_advisory_xact_lock` on the workspace held across the
  // checkout, means holding a database transaction open across a shell command,
  // which trades this small window for lock-held-across-IO stalls on the
  // dispatch path. The same shape already guards the dirty-quarantine repair
  // (`freshContention` in `quarantineDirtyWorktreeBranchIncoherence`).
  //
  // Scoped to the diverged-branch arm, which is the only arm PEN-5493 changed.
  // The same-head and forward-adopt arms were never contention-gated, and this
  // fall-through serves the same-head repair too, so gating unconditionally here
  // would newly refuse a repair that master performs.
  const repairingDivergedBranch =
    currentBranch !== null &&
    evidence.provenance.actualBranchExists === true &&
    evidence.provenance.ancestryVerdict !== "ancestor" &&
    !evidence.provenance.sameHead;
  if (repairingDivergedBranch) {
    const freshLiveClaimantLookup = await findExecutionWorkspaceLiveClaimants({
      db: input.db ?? null,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      excludingIssueId: input.sourceIssue?.id ?? null,
      excludingRunId: input.heartbeatRunId ?? null,
    });
    // `not-computable` is not a fresh pass: it means the same inputs that made
    // the first lookup fall back to the claimant count are still missing, and
    // that fallback already decided eligibility above. Only a positive reading
    // — or a failure, which is fail-closed everywhere in this path — changes the
    // answer here.
    if (freshLiveClaimantLookup.status === "failed") {
      evidence.safeRepair.succeeded = false;
      evidence.safeRepair.reason =
        "re-checking execution workspace liveness before the restore failed, so the worktree could not be shown free of a live peer";
      throw branchIncoherenceValidationFailure(evidence);
    }
    if (freshLiveClaimantLookup.status === "ok" && freshLiveClaimantLookup.liveClaimants.length > 0) {
      evidence.workspaceLiveClaimants = freshLiveClaimantLookup.liveClaimants;
      evidence.safeRepair.succeeded = false;
      evidence.safeRepair.reason = formatWorkspaceLiveClaimantRefusal(
        freshLiveClaimantLookup.liveClaimants,
        freshLiveClaimantLookup.truncated,
      );
      throw branchIncoherenceValidationFailure(evidence);
    }
  }

  try {
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: ["checkout", expectedBranchName],
      cwd: input.worktreePath,
      metadata: {
        repoRoot: input.repoRoot,
        worktreePath: input.worktreePath,
        expectedBranchName,
        actualBranchName: currentBranch,
        branchIncoherenceRepair: true,
        fingerprint: evidence.fingerprint,
        sourceIssueId: evidence.sourceIssueId,
        executionWorkspaceId: evidence.executionWorkspaceId,
      },
      successMessage: `Repaired clean git worktree branch mismatch at ${input.worktreePath}: checked out ${expectedBranchName}\n`,
      failureLabel: `git checkout ${expectedBranchName}`,
    });
  } catch (error) {
    evidence.safeRepair.succeeded = false;
    evidence.safeRepair.reason = `safe checkout failed: ${error instanceof Error ? error.message : String(error)}`;
    throw branchIncoherenceValidationFailure(evidence);
  }

  const repairedBranch = await readHeadBranch(input.worktreePath, nullIfGitAnswered);
  if (repairedBranch !== expectedBranchName) {
    evidence.safeRepair.succeeded = false;
    evidence.safeRepair.reason = `checkout completed but HEAD is ${formatBranchForMessage(repairedBranch)}`;
    throw branchIncoherenceValidationFailure(evidence);
  }

  evidence.safeRepair.succeeded = true;
  evidence.safeRepair.reason = "clean worktree checked out the recorded branch";
  // A diverged sibling branch is the ordinary stacked-work shape. The checkout
  // above moved HEAD off it, so name the ref and the commit it still points at:
  // that is what makes the no-loss guarantee checkable by whoever reads this.
  const divergedBranchPreserved =
    currentBranch !== null &&
    evidence.provenance.actualBranchExists === true &&
    !evidence.provenance.sameHead;
  return {
    branchName: expectedBranchName,
    reconciledForward: false,
    warnings: [
      divergedBranchPreserved
        ? `${warningPrefix} The checked-out branch had diverged from the recorded branch, so Paperclip restored "${expectedBranchName}"; the diverged work is unchanged on "${currentBranch}"${evidence.provenance.actualHeadSha ? ` at ${formatShortSha(evidence.provenance.actualHeadSha)}` : ""} and can be checked out again.`
        : `Execution workspace branch metadata was self-healed by checking out recorded branch "${expectedBranchName}" at ${input.worktreePath}.`,
    ],
  };
}

// Detection returns a local branch only when origin's copy is missing; fetching the namesake counts a deleted one.
function originRefOfDetected(detected: string): string {
  return detected === "HEAD" || parseRemoteTrackingRef(detected) ? detected : `origin/${detected}`;
}

// `HEAD` here means detection found no default branch of origin, and nothing fetches it (BLO-64339).
async function refreshDetectedBaseRef(repoRoot: string, detected: string): Promise<string[]> {
  if (detected !== "HEAD") return refreshRemoteTrackingBaseRef(repoRoot, originRefOfDetected(detected));
  if (!await remoteExists(repoRoot, "origin")) return [];
  await countBaseRefRefreshFailure(repoRoot);
  return ["Could not refresh base ref HEAD before preparing the execution workspace: no default branch of origin was found, so the base is this clone's HEAD, which is never fetched."];
}

// Resolve the authoritative base ref for a fresh worktree. A configured local
// branch is mapped to its `origin/<branch>` counterpart so unpushed local
// divergence never leaks into the task branch; remote-tracking refs, SHAs, and
// tags are used verbatim, and an unset/`HEAD` base falls back to the detected
// default branch (which already prefers `origin/master`).
async function resolveAuthoritativeBaseRef(
  repoRoot: string,
  configuredBaseRef: string | null,
): Promise<{ baseRef: string; warnings: string[]; refreshed: boolean }> {
  const warnings: string[] = [];
  const configured = configuredBaseRef?.trim();
  if (!configured || configured === "HEAD") {
    const detected = (await detectDefaultBranch(repoRoot)) ?? "HEAD";
    // Detection does not count its own fetches, so this is the one that counts (BLO-64231).
    warnings.push(...await refreshDetectedBaseRef(repoRoot, detected));
    return { baseRef: detected, warnings, refreshed: true };
  }

  if (parseRemoteTrackingRef(configured)) {
    return { baseRef: configured, warnings, refreshed: false };
  }

  if (await localBranchExists(repoRoot, configured)) {
    const remoteCandidate = `origin/${configured}`;
    // Refresh here and keep the warnings; the caller skips its own refresh of
    // the returned ref (see `refreshed`) so we never fetch the same ref twice.
    warnings.push(...await refreshRemoteTrackingBaseRef(repoRoot, remoteCandidate));
    if (await resolveBaseRefSha(repoRoot, remoteCandidate)) {
      return { baseRef: remoteCandidate, warnings, refreshed: true };
    }
    if (await remoteExists(repoRoot, "origin").catch(() => false)) {
      warnings.push(
        `Configured base ref "${configured}" is a local branch with no matching origin/${configured}; basing the execution workspace on the local ref, which may include unpushed commits.`,
      );
    }
    return { baseRef: configured, warnings, refreshed: false };
  }

  return { baseRef: configured, warnings, refreshed: false };
}

// The project-wide ref first, then the workspace's own: one project can hold several repos with
// different default branches (hindsight is `main`, paperclip is `master`), so a project ref that
// does not exist in this repo must not fail every run (BLO-48207).
async function resolveConfiguredBaseRef(
  repoRoot: string,
  configuredBaseRef: string | null,
  workspaceRepoRef: string | null,
  alreadyRefreshed: string | null = null,
): Promise<{ baseRef: string; warnings: string[]; sha: string | null }> {
  const resolveBase = async (ref: string | null) => {
    if (ref?.startsWith("-")) {
      throw new WorkspaceBaseRefUnresolvableError(`Base ref "${ref}" is not a ref name: git would read it as an option.`);
    }
    const resolved = await resolveAuthoritativeBaseRef(repoRoot, ref);
    const warnings = [
      ...resolved.warnings,
      ...(resolved.refreshed || resolved.baseRef === alreadyRefreshed
        ? []
        : await refreshRemoteTrackingBaseRef(repoRoot, resolved.baseRef)),
    ];
    return { baseRef: resolved.baseRef, warnings, sha: await resolveBaseRefSha(repoRoot, resolved.baseRef) };
  };
  const primary = await resolveBase(configuredBaseRef);
  if (primary.sha || !workspaceRepoRef || workspaceRepoRef === configuredBaseRef) return primary;
  const fallback = await resolveBase(workspaceRepoRef);
  if (!fallback.sha) return primary;
  return {
    ...fallback,
    warnings: [
      ...primary.warnings,
      ...fallback.warnings,
      `Configured base ref "${primary.baseRef}" does not resolve in ${repoRoot}; using the workspace ref "${fallback.baseRef}" instead.`,
    ],
  };
}

// Auto-refresh a reused worktree to the latest base only when it is provably
// unstarted: no task commits past the base and a clean tree (including untracked
// files). This pulls an idle worktree forward to the freshest `origin/master`
// after a long planning phase without ever destroying in-progress work. Only
// remote-tracking bases are eligible; local-only bases keep warn-only drift.
async function refreshUnstartedWorktreeToBase(input: {
  repoRoot: string;
  worktreePath: string;
  branchName: string | null;
  baseRef: string;
  currentBaseRefSha: string;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<{ refreshed: boolean; baseRefSha: string | null }> {
  if (!parseRemoteTrackingRef(input.baseRef)) {
    return { refreshed: false, baseRefSha: null };
  }

  const headSha = await runGit(["rev-parse", "HEAD"], input.worktreePath).catch(() => null);
  if (!headSha) {
    return { refreshed: false, baseRefSha: null };
  }
  if (headSha === input.currentBaseRefSha) {
    return { refreshed: false, baseRefSha: input.currentBaseRefSha };
  }

  const commitsPastBaseRaw = await runGit(
    ["rev-list", "--count", `${input.currentBaseRefSha}..HEAD`],
    input.worktreePath,
  ).catch(() => null);
  const commitsPastBase = commitsPastBaseRaw === null ? null : Number.parseInt(commitsPastBaseRaw, 10);
  if (commitsPastBase === null || !Number.isFinite(commitsPastBase) || commitsPastBase > 0) {
    return { refreshed: false, baseRefSha: null };
  }

  // Force `--untracked-files=all` so untracked files are counted regardless of a
  // local `status.showUntrackedFiles=no`; otherwise the clean-tree guard could
  // pass and the `reset --hard` below would destroy untracked work.
  const status = await runGit(
    ["status", "--porcelain", "--untracked-files=all"],
    input.worktreePath,
  ).catch(() => null);
  if (status === null || status.trim().length > 0) {
    return { refreshed: false, baseRefSha: null };
  }

  await recordGitOperation(input.recorder, {
    phase: "worktree_prepare",
    args: ["reset", "--hard", input.currentBaseRefSha],
    cwd: input.worktreePath,
    metadata: {
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      branchName: input.branchName,
      baseRef: input.baseRef,
      previousHeadSha: headSha,
      baseRefSha: input.currentBaseRefSha,
      refreshedUnstartedWorktree: true,
    },
    successMessage: `Refreshed unstarted git worktree at ${input.worktreePath} to ${input.baseRef} (${formatShortSha(input.currentBaseRefSha)})\n`,
    failureLabel: `git reset --hard ${input.currentBaseRefSha}`,
  });

  return { refreshed: true, baseRefSha: input.currentBaseRefSha };
}


type GitWorktreeListEntry = {
  worktree: string;
  branch: string | null;
};

export type ManagedGitWorktreeBranchInspection = {
  valid: boolean;
  reason: string | null;
  reasonCode:
    | "missing_worktree"
    | "not_a_git_checkout"
    | "not_registered"
    | "wrong_repository_root"
    | "branch_mismatch"
    | "branch_lookup_failed"
    | null;
  repoRoot: string | null;
  worktreePath: string;
  expectedBranchName: string | null;
  actualBranchName: string | null;
};

function parseGitWorktreeListPorcelain(raw: string): GitWorktreeListEntry[] {
  const entries: GitWorktreeListEntry[] = [];
  let current: Partial<GitWorktreeListEntry> = {};

  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { worktree: line.slice("worktree ".length) };
      continue;
    }
    if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
      continue;
    }
    if (line === "" && current.worktree) {
      entries.push({
        worktree: current.worktree,
        branch: current.branch ?? null,
      });
      current = {};
    }
  }

  if (current.worktree) {
    entries.push({
      worktree: current.worktree,
      branch: current.branch ?? null,
    });
  }

  return entries;
}

async function resolveGitOwnerRepoRoot(cwd: string): Promise<string> {
  // BLO-57549: one spawn, not two. A relative `--git-common-dir` is relative to
  // git's cwd, so it resolves against `cwd`, not the toplevel.
  const [toplevel, commonDir] = (await runGit(["rev-parse", "--show-toplevel", "--git-common-dir"], cwd)).split("\n");
  const checkoutRoot = path.resolve(toplevel);
  if (!commonDir) return checkoutRoot;
  return path.dirname(path.resolve(cwd, commonDir));
}

// One `git worktree list` for callers that need to resolve more than one thing
// out of it. The branch-incoherence inspection runs on every dispatch, so paying
// the subprocess twice — once by path, once by branch — is pure overhead on the
// common `sameHead` path that repairs without ever reading the branch lookup.
async function listRegisteredGitWorktrees(repoRoot: string): Promise<GitWorktreeListEntry[] | null> {
  const raw = await runGit(["worktree", "list", "--porcelain"], repoRoot, WORKTREE_LIST_GIT_OPTIONS)
    .catch(() => null);
  if (!raw) return null;
  return parseGitWorktreeListPorcelain(raw);
}

function findGitWorktreeEntryByBranch(
  entries: GitWorktreeListEntry[],
  branchName: string,
): string | null {
  const expectedBranchRef = `refs/heads/${branchName}`;
  for (const entry of entries) {
    if (entry.branch !== expectedBranchRef) continue;
    return path.resolve(entry.worktree);
  }
  return null;
}

async function findGitWorktreeEntryByResolvedPath(
  entries: GitWorktreeListEntry[],
  resolvedWorktreePath: string,
): Promise<GitWorktreeListEntry | null> {
  for (const entry of entries) {
    if (await resolvePathForWorktreeComparison(entry.worktree) === resolvedWorktreePath) {
      return entry;
    }
  }
  return null;
}

async function findRegisteredGitWorktreeByBranch(repoRoot: string, branchName: string): Promise<string | null> {
  const entries = await listRegisteredGitWorktrees(repoRoot);
  if (!entries) return null;
  return findGitWorktreeEntryByBranch(entries, branchName);
}

export type GitCheckoutProbe =
  | { state: "checkout"; reason: null }
  | { state: "not_a_checkout"; reason: string }
  | { state: "indeterminate"; reason: string };

// PEN-3633: git's own stderr and exit status are already in hand when the
// probe fails, and `.catch(() => null)` used to discard them one line later.
// That collapsed every distinct failure — a directory that genuinely holds no
// repository, dubious ownership, lock contention, a stale handle, a spawn
// failure inside the API pod — into one indistinguishable `false`, and the
// refusal downstream then described a repo-identity mismatch it had never
// tested. A measured 8.6-hour episode (33 runs, 19 issues) was unattributable
// for exactly this reason: the record was not missing, it was dropped here.
//
// Only git's own "not a git repository" fatal is positively attributable to
// the directory; every other failure means the probe did not reach a verdict,
// which is reported as `indeterminate` rather than asserted as absence. This
// mirrors the tri-state of `probeGitCheckoutStateStrict` in heartbeat.ts,
// which cannot be reused directly because heartbeat.ts imports from this
// module. Its matching rule is now the same anchored test as below (PEN-3889
// closed that gap; the two had disagreed on the same stderr while this one was
// anchored and that one was not). Keep them in step: `not_a_checkout` is the
// sole *allow* value on heartbeat's fail-closed dispatch guard, so loosening
// either copy re-opens a hole there that is invisible from this side.
export function classifyGitCheckoutProbeFailure(
  error: unknown,
): Extract<GitCheckoutProbe, { reason: string }> {
  const reason = (error instanceof Error ? error.message : String(error ?? "")).trim();
  // Anchored to the start of a line: git's own fatal in both forms it emits
  // ("...(or any of the parent directories): .git" and "...: '<path>'"), never
  // the phrase appearing inside a path carried by some other failure.
  if (/^fatal: not a git repository/im.test(reason)) return { state: "not_a_checkout", reason };
  return {
    state: "indeterminate",
    reason: reason || "git rev-parse --git-dir failed without emitting a diagnostic",
  };
}

export async function probeGitCheckout(cwd: string): Promise<GitCheckoutProbe> {
  try {
    // Preserves the original `Boolean(stdout)` semantic: an exit-0 probe that
    // prints no git directory is not evidence of a checkout, so it stays
    // falsey — but it is now reported as unverified rather than as absence.
    const gitDir = await runGit(["rev-parse", "--git-dir"], cwd);
    if (!gitDir) {
      return {
        state: "indeterminate",
        reason: "git rev-parse --git-dir exited 0 but printed no git directory",
      };
    }
    return { state: "checkout", reason: null };
  } catch (error: unknown) {
    const classified = classifyGitCheckoutProbeFailure(error);
    // A cwd that is not a directory at all is positively attributable the same
    // way git's own fatal is — and `runGit` cannot say so itself, because an
    // ENOENT on the spawn carries no stderr for it to surface. Mirrors the
    // `pathIsAbsent` arm of `probeGitCheckoutStateStrict`.
    if (classified.state === "indeterminate" && !await directoryExists(cwd)) {
      return { state: "not_a_checkout", reason: `no directory exists at "${cwd}" (path is absent or not a directory)` };
    }
    return classified;
  }
}

async function isGitCheckout(cwd: string): Promise<boolean> {
  return Boolean(await runGit(["rev-parse", "--git-dir"], cwd).catch(nullIfGitAnswered));
}

/**
 * Read a checkout's stored origin URL, or `null` when it cannot be read.
 *
 * `git config --get remote.origin.url`, never `git remote -v`: the shared
 * `/paperclip/.gitconfig` carries an `insteadOf` rewrite, so `remote -v` prints
 * the SSH form on every healthy Blockcast checkout while the config holds
 * HTTPS. See the header of `project-checkout-origin.ts`.
 *
 * Exported for PEN-4188 so the periodic reconciler performs the SAME read as
 * the dispatch gate. `timeoutMs` is the only difference between the two
 * callers: the gate passes none (behaviour unchanged from before this split),
 * the reconciler bounds it, because a reconciler walks hundreds of checkouts on
 * a shared network filesystem where one wedged mount must not stall the pass.
 *
 * Every failure collapses to `null` -- a missing directory, a directory that is
 * not a checkout, a remote with no origin, a timeout. That is the correct
 * fail-open for the gate (a transient git failure must not strand every run)
 * and the reconciler accounts for it explicitly rather than reading it as
 * health; see `ProjectCheckoutOriginVerdict`.
 */
export async function readGitOriginUrl(
  cwd: string,
  options: { timeoutMs?: number } = {},
): Promise<string | null> {
  // BLO-56438: each `git` spawn costs the parent seconds of event-loop time on
  // the worker (fork of a ~1.6 GB process), and the reconciler probes every
  // checkout every 5 min. Read the config file instead; spawn only when the
  // file is in a shape this reader declines to interpret.
  const fromFile = await readOriginUrlFromGitConfig(cwd).catch(() => undefined);
  if (fromFile !== undefined) return fromFile;
  return runGit(["config", "--get", "remote.origin.url"], cwd, options).catch(() => null);
}

export function readOriginUrlFromGitConfig(cwd: string): Promise<string | null | undefined> {
  return readLocalGitConfigValue(cwd, "remote.origin.url");
}

export function parseOriginUrlFromGitConfig(text: string): string | null | undefined {
  return parseGitConfigValue(text, "remote.origin.url");
}

async function validateProjectPrimaryRepoOrigin(input: {
  cwd: string;
  expectedRepoUrl: string | null | undefined;
  /** Why the managed checkout was not used instead, if it was there. */
  managedUnusable: string | null;
}) {
  // PEN-4188: the comparison and the normaliser both live in
  // `project-checkout-origin.ts` so the periodic reconciler cannot drift from
  // this gate. `unknown` (no expected URL, or an unreadable origin) stays a
  // silent pass here, exactly as the two early returns this replaced did.
  //
  // The expected side is checked BEFORE the read, not only inside the
  // comparison, so a workspace with no repo_url still costs zero `git` spawns
  // on the dispatch path -- which is what the early return this replaced did.
  // Same shared normaliser, so the two cannot disagree about what "no expected
  // repository" means.
  if (!normalizeRepoIdentity(input.expectedRepoUrl)) return;

  const verdict = compareProjectCheckoutOrigin({
    cwd: input.cwd,
    expectedRepoUrl: input.expectedRepoUrl,
    actualUrl: await readGitOriginUrl(input.cwd),
  });
  if (verdict.state !== "mismatch") return;

  // PEN-3633 item 3: the sentence is built from the shared marker module (via
  // `compareProjectCheckoutOrigin`) so the body-bucketed refusal metric cannot
  // drift from it.
  throw new WorkspaceRepoMismatchError([verdict.message, input.managedUnusable].filter(Boolean).join(" "));
}

async function findVerifiedManagedProjectPrimaryCheckout(input: {
  companyId: string;
  projectId: string;
  expectedRepoUrl: string;
  currentCwd: string;
  /** Gets the reason when the checkout is there but the server's git does not use it. */
  warnings: string[];
}): Promise<string | null> {
  const managedCwd = resolveManagedProjectWorkspaceDir({
    companyId: input.companyId,
    projectId: input.projectId,
    repoName: deriveRepoNameFromRepoUrlForRuntime(input.expectedRepoUrl),
  });
  if (managedCwd === path.resolve(input.currentCwd)) return null;
  try {
    if (!await isGitCheckout(managedCwd)) return null;
  } catch (error) {
    // Only a candidate: the run can still use the checkout it has.
    input.warnings.push(`Managed checkout "${managedCwd}" was not used: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  const actualUrl = await readGitOriginUrl(managedCwd);
  if (normalizeRepoIdentity(actualUrl) !== normalizeRepoIdentity(input.expectedRepoUrl)) return null;
  return managedCwd;
}

type GitSubmoduleReadinessEntry = {
  path: string;
  state: "uninitialized" | "conflicted";
};

function parseGitSubmoduleReadiness(output: string): GitSubmoduleReadinessEntry[] {
  const entries: GitSubmoduleReadinessEntry[] = [];
  const seen = new Set<string>();

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;

    const state = line[0];
    if (state !== "-" && state !== "U") continue;

    const body = line.slice(1).trim();
    const firstWhitespace = body.search(/\s/);
    if (firstWhitespace < 0) continue;

    let submodulePath = body.slice(firstWhitespace).trim();
    if (submodulePath.endsWith(")")) {
      const detailStart = submodulePath.lastIndexOf(" (");
      if (detailStart > 0) {
        submodulePath = submodulePath.slice(0, detailStart);
      }
    }
    if (!submodulePath || seen.has(submodulePath)) continue;
    seen.add(submodulePath);
    entries.push({
      path: submodulePath,
      state: state === "-" ? "uninitialized" : "conflicted",
    });
  }

  return entries;
}

function buildNonInteractiveGitEnv(): NodeJS.ProcessEnv {
  const env = sanitizeRuntimeServiceBaseEnv(process.env);
  env.GIT_TERMINAL_PROMPT = "0";
  if (!env.GIT_SSH_COMMAND) {
    env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  return env;
}

/**
 * Result of probing submodule readiness.
 *
 * `ok: false` means the probe *stalled* -- we could not determine the state,
 * which is NOT evidence that submodules are broken. Callers must not strand a
 * live issue on an inconclusive probe -- see `ensureGitSubmodulesReady`.
 *
 * `partial: true` accompanies `ok: true` when the entries were recovered from a
 * *timed-out* probe's partial output. The list is a subset -- the walk did not
 * finish -- but each entry in it is a fault git actually reported, so callers
 * treat it exactly like a completed probe: fail closed on conflicted, repair
 * uninitialized. Only the absence of faults is unknowable from partial output,
 * and that case degrades instead (`ok: false`).
 *
 * Deterministic failures never reach this type: they throw. See
 * `inspectGitSubmoduleReadiness`.
 */
type GitSubmoduleInspection =
  | {
      ok: true;
      entries: GitSubmoduleReadinessEntry[];
      partial?: boolean;
      attempts?: number;
      timeoutReason?: string;
      processGroupAliveAfterTimeout?: boolean;
    }
  | { ok: false; reason: string; attempts: number };

/**
 * Probe submodule readiness, retrying stalls.
 *
 * Two failure modes, deliberately handled differently:
 *
 * - **Stall** (`GitCommandTimeoutError`): inconclusive *unless* the partial output
 *   already names a broken submodule. `git submodule status --recursive` flushes
 *   entries as it walks, so a stall can arrive with a definitive `U`/`-` record
 *   for an earlier submodule in hand. When it does, that evidence is returned
 *   (`partial: true`) and the caller fails closed / repairs as usual -- retrying
 *   would spend another full budget to reach a conclusion we already have.
 *   Otherwise the stall is retried only after the timed-out process group has
 *   disappeared. If the bounded post-kill liveness check says the group is still
 *   alive, the probe degrades immediately instead of overlapping the next Git
 *   tree with the previous one. Exhausted retries are then reported as
 *   `ok: false` so the caller can degrade to a warning. This is the BLO-18784
 *   fix.
 * - **Any other failure** (non-zero exit, missing git binary, malformed
 *   `.gitmodules`, corrupt checkout, permission error): deterministic evidence
 *   that the checkout is unusable. Throws `WorkspaceGitSubmoduleError`, as it did
 *   before BLO-18784. Retrying would burn every budget to reach the same answer,
 *   and degrading past it would start an agent in a workspace we already know is
 *   broken -- the timeout fix must not widen into a general fail-open.
 */
async function inspectGitSubmoduleReadiness(
  cwd: string,
  env: NodeJS.ProcessEnv,
  stage: "initial" | "post_repair",
): Promise<GitSubmoduleInspection> {
  const settings = readSubmoduleInspectSettings();
  let lastTimeoutReason: string | null = null;

  for (let attempt = 1; attempt <= settings.attempts; attempt += 1) {
    try {
      const output = await runGit(["submodule", "status", "--recursive"], cwd, {
        env,
        timeoutMs: settings.timeoutMs,
        maxStdoutBytes: 256 * 1024,
        maxStderrBytes: 64 * 1024,
      });
      return { ok: true, entries: parseGitSubmoduleReadiness(output) };
    } catch (error) {
      if (!(error instanceof GitCommandTimeoutError)) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new WorkspaceGitSubmoduleError(
          `Could not inspect git submodules for execution workspace "${cwd}" ` +
            `(${stage === "post_repair" ? "verification after repair" : "initial check"}): ${reason}`,
        );
      }
      lastTimeoutReason = error.message;

      // The stall may still have produced conclusive evidence before it hung.
      const salvaged = salvageGitSubmoduleFaults(error);
      if (salvaged.length > 0) {
        // Faults git actually reported. Return them as conclusive so the caller
        // fails closed / repairs. Note the converse does NOT hold: an empty
        // `salvaged` is not evidence of health (buffering or an early kill can
        // yield no output at all), so that case falls through to retry/degrade.
        return {
          ok: true,
          entries: salvaged,
          partial: true,
          attempts: attempt,
          timeoutReason: error.message,
          processGroupAliveAfterTimeout: error.processGroupAliveAfterTimeout,
        };
      }

      if (error.processGroupAliveAfterTimeout) {
        return {
          ok: false,
          reason:
            `${error.message}; previous timed-out git process group remained alive after SIGKILL, ` +
            "so retry was skipped to avoid overlapping probes against the same checkout",
          attempts: attempt,
        };
      }

      if (attempt < settings.attempts) {
        // Cap the linear backoff as well: the delay is a *product*, so bounding
        // only the configured value would leave the effective delay unbounded
        // if the caps above are ever raised.
        await delay(Math.min(settings.retryDelayMs * attempt, WORKSPACE_SUBMODULE_INSPECT_MAX_RETRY_DELAY_MS));
      }
    }
  }

  return {
    ok: false,
    reason: lastTimeoutReason ?? "git submodule status --recursive did not complete",
    attempts: settings.attempts,
  };
}

function describeSubmoduleInspectionDegradation(cwd: string, inspection: { reason: string; attempts: number }): string {
  return (
    `Could not inspect git submodules for execution workspace "${cwd}" after ${inspection.attempts} attempt(s): ` +
    `${inspection.reason}. Continuing without the submodule readiness check -- the probe stalled, so the ` +
    `inspection is inconclusive rather than a detected fault. If a submodule really is missing, the agent's own ` +
    `build/test step will fail with a specific error.`
  );
}

/**
 * Record a degraded (skipped) submodule readiness check as a structured
 * workspace operation.
 *
 * Without this the degradation is only a line in the run log. That matters
 * because this change converts a loud failure (`workspace_git_submodule_
 * unavailable`, which raised a recovery action) into a soft warning: absence of
 * recovery actions would then be indistinguishable between "the stalls stopped"
 * and "we stopped reporting the stalls". A `skipped` operation row keeps the
 * occurrence countable, so a chronically slow checkout is still visible.
 *
 * Best-effort: bookkeeping must not defeat the point of degrading. If the
 * recorder itself fails we swallow it and still let the run proceed -- the
 * human-readable warning is returned to the caller either way.
 *
 * `cause` separates operationally distinct degrades that share this one action
 * name with no other structured distinction: `inconclusive_probe` means the
 * probe never reached a conclusion (retries exhausted with no evidence either
 * way); `repair_withheld` means it found missing submodules, in salvaged partial
 * output, but repair was skipped because the previous timed-out process group
 * was still alive; `marker_unreadable` means the repair marker could not be
 * checked. Evidence queries need this to be a stable field, not
 * a prose match on `reason`.
 */
async function recordSubmoduleInspectionDegradation(
  recorder: WorkspaceOperationRecorder | null | undefined,
  input: {
    cwd: string;
    reason: string;
    attempts: number;
    stage: "initial" | "post_repair";
    cause: "inconclusive_probe" | "repair_withheld" | "marker_unreadable";
    /** Text to record instead of the stalled-probe description. */
    warning?: string;
  },
): Promise<void> {
  if (!recorder) return;
  const settings = readSubmoduleInspectSettings();
  try {
    await recorder.recordOperation({
      phase: "worktree_prepare",
      command: input.cause === "marker_unreadable" ? null : formatCommandForDisplay("git", ["submodule", "status", "--recursive"]),
      cwd: input.cwd,
      metadata: {
        cwd: input.cwd,
        action: "submodule_inspection_degraded",
        stage: input.stage,
        cause: input.cause,
        attempts: input.attempts,
        timeoutMs: input.cause === "marker_unreadable" ? undefined : settings.timeoutMs,
        reason: input.reason,
      },
      run: async () => ({
        status: "skipped",
        exitCode: null,
        system: `${input.warning ?? describeSubmoduleInspectionDegradation(input.cwd, input)}\n`,
      }),
    });
  } catch {
    // Intentionally ignored -- see doc comment.
  }
}

// `[name, path]` of each submodule that `.gitmodules` declares at one of `paths`.
async function listSubmoduleNames(cwd: string, paths: string[], env: NodeJS.ProcessEnv) {
  const args = ["config", "-f", ".gitmodules", "--get-regexp", "\\.path$"];
  return (await runGit(args, cwd, { env, timeoutMs: 60_000 })).split("\n").flatMap((line) => {
    const match = /^submodule\.(.+)\.path (.+)$/.exec(line);
    // git ignores a name with a `..` component; using it would leave `modules/`.
    if (!match || !paths.includes(match[2]) || match[1].split(/[\\/]/).includes("..")) return [];
    return [[match[1], match[2]]];
  });
}

// `submodule sync` rewrites the remote of a checked-out submodule only. A de-initialised
// one keeps its old gitdir, and `update` fetches from that gitdir's stale URL (BLO-65444).
async function repointSubmoduleGitDirs(cwd: string, paths: string[], env: NodeJS.ProcessEnv) {
  const git = (args: string[]) => runGit(args, cwd, { env, timeoutMs: 60_000 });
  for (const [name] of await listSubmoduleNames(cwd, paths, env)) {
    const gitDir = await git(["rev-parse", "--git-path", `modules/${name}`]);
    const config = path.resolve(cwd, gitDir, "config");
    if (!(await fs.stat(config).then(() => true, () => false))) continue;
    const url = await git(["config", "--get", `submodule.${name}.url`]);
    await git(["config", "--file", config, "remote.origin.url", url]);
  }
}

// A scan only reads, so a stalled one runs once more, unless the stalled git may still be running (BLO-66914).
async function runSubmoduleScan(args: string[], cwd: string, options: Parameters<typeof runGit>[2] = {}) {
  const scan = () =>
    runGit(args, cwd, { ...options, timeoutMs: submoduleRepairTimeoutOverrideForTests ?? 60_000 });
  return scan().catch((error) => {
    if (!(error instanceof GitCommandTimeoutError) || error.processGroupAliveAfterTimeout) throw error;
    return scan();
  });
}

async function listSubmodulePaths(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (!(await fs.stat(path.join(cwd, ".gitmodules")).then(() => true, () => false))) return [];
  const git = (args: string[]) => runSubmoduleScan(args, cwd, { env });
  // `--list`, not `--get-regexp`, which exits 1 on a file that declares no paths.
  const declared = (await git(["config", "-f", ".gitmodules", "--list"]))
    .split("\n")
    .map((line) => /^submodule\..+\.path=(.+)$/.exec(line)?.[1] ?? "")
    .filter((candidate) => candidate && !path.isAbsolute(candidate) && !candidate.split(/[\\/]/).includes(".."));
  if (declared.length === 0) return [];
  // Keep only real gitlinks: `.gitmodules` is repository content and may name anything.
  return (await git(["ls-files", "--stage", "-z", "--", ...declared]))
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

// For `.catch`: these codes only mean there is nothing there. Any other failure must stop the repair.
const absentOn = (...codes: string[]) => (error: NodeJS.ErrnoException) => {
  if (codes.includes(error.code ?? "")) return "";
  throw error;
};

// A repair moves HEAD to the pin, which would leave commits only a detached HEAD held to the reflog.
// Only the gitdirs of `paths` can be moved, so damage in any other one does not stop the repair.
async function keepDetachedSubmoduleHeads(cwd: string, paths: string[], env: NodeJS.ProcessEnv) {
  // A submodule that carries its own `.git` directory is moved by the repair like any other. It is
  // written only when it really sits inside this checkout, which a symlinked path would not.
  const checkoutsRoot = await fs.realpath(cwd);
  for (const submodule of paths) {
    const own = await fs.realpath(path.join(cwd, submodule, ".git")).catch(absentOn("ENOENT", "ENOTDIR"));
    if (own && own.startsWith(checkoutsRoot + path.sep) && (await fs.stat(own)).isDirectory()) {
      await keepDetachedHeadsIn(own, env);
    }
  }
  const modules = path.resolve(cwd, await runGit(["rev-parse", "--git-path", "modules"], cwd, { env, timeoutMs: 60_000 }));
  const root = await fs.realpath(modules).catch(absentOn("ENOENT", "ENOTDIR"));
  if (!root) return;
  const candidates = (await listSubmoduleNames(cwd, paths, env)).map(([name]) => path.join(modules, name));
  // A checkout keeps using the gitdir its `.git` file names, e.g. after a rename in `.gitmodules`.
  for (const submodule of paths) {
    const checkout = path.join(cwd, submodule);
    const pointer = await fs.readFile(path.join(checkout, ".git"), "utf8")
      .catch(absentOn("ENOENT", "ENOTDIR", "EISDIR"));
    const target = /^gitdir: (.+)$/m.exec(pointer)?.[1];
    if (target) candidates.push(path.resolve(checkout, target));
  }
  for (const candidate of candidates) {
    // A `.git` file can point anywhere, so a ref is only written under `modules/`.
    const dir = await fs.realpath(candidate).catch(absentOn("ENOENT", "ENOTDIR"));
    if (dir.startsWith(root + path.sep)) await keepDetachedHeadsIn(dir, env);
  }
}

// Walks the gitdirs, not the checkouts: a de-initialised submodule keeps its HEAD there too.
async function keepDetachedHeadsIn(dir: string, env: NodeJS.ProcessEnv) {
  // `--work-tree`: the recorded one may be gone, and git would fail trying to enter it.
  // The ref lock waits (one per ref format) cover another repair of this workspace writing the same ref.
  const git = (args: string[]) => runGit(
    ["-c", "core.filesRefLockTimeout=5000", "-c", "reftable.lockTimeout=5000", `--git-dir=${dir}`, "--work-tree=.", ...args],
    dir,
    { env, timeoutMs: 60_000 },
  );
  let head = (await fs.readFile(path.join(dir, "HEAD"), "utf8").catch(absentOn("ENOENT", "ENOTDIR", "EISDIR"))).trim();
  const isGitDir = head !== "";
  // A reftable gitdir keeps this stub in the file, so only git knows what HEAD holds.
  if (head === "ref: refs/heads/.invalid") {
    // Success means a branch, born or unborn. An unreadable table fails differently from a detached HEAD.
    head = await git(["symbolic-ref", "HEAD"]).then(
      () => "",
      (error) => {
        if (gitErrorIncludes(error, "is not a symbolic ref")) return git(["rev-parse", "HEAD"]);
        throw error;
      },
    );
  }
  if (/^[0-9a-f]{40,64}$/.test(head)) {
    await git(["update-ref", `refs/paperclip/repair-saved/${head}`, head]).catch((error) => {
      // A HEAD whose commit is gone holds nothing to keep.
      if (!gitErrorIncludes(error, "nonexistent object")) throw error;
    });
  }
  // In a gitdir only `modules/` holds more of them; above one, a submodule name may contain `/`.
  const parent = isGitDir ? path.join(dir, "modules") : dir;
  const entries = await fs.readdir(parent, { withFileTypes: true }).catch((error) => {
    absentOn("ENOENT", "ENOTDIR")(error);
    return [];
  });
  for (const entry of entries) {
    if (entry.isDirectory()) await keepDetachedHeadsIn(path.join(parent, entry.name), env);
  }
}

// A failed update leaves submodules it cloned but never reached with no files, and git skips them
// next time when HEAD already is the pin. A directory with nothing but a `.git` file and nothing
// staged is checked out again, so at most unstaged deletions of every file are undone (BLO-65659).
// A checkout that fails part way leaves some files. A file git never wrote has no mtime in the index,
// while one deleted later keeps its own, so only the former is written. A reset drops the mtime too,
// so a deletion that was staged and then unstaged comes back (BLO-66441).
async function checkOutEmptySubmodules(input: {
  cwd: string;
  paths: string[];
  env: NodeJS.ProcessEnv;
  recorder?: WorkspaceOperationRecorder | null;
  /** Set by the recursion: where this level sits, and the partly written reports so far. */
  prefix?: string;
  partly?: string[];
}) {
  const prefix = input.prefix ?? "";
  const partly = input.partly ?? [];
  for (const submodulePath of input.paths) {
    const name = prefix + submodulePath;
    const cwd = path.join(input.cwd, submodulePath);
    const git = (args: string[], at = cwd) => runSubmoduleScan(args, at, { env: input.env });
    const names = await fs.readdir(cwd).catch((): string[] => []);
    // Only a `.git` file: with a broken `.git` directory git walks up and would reset the superproject.
    const gitFile = await fs.lstat(path.join(cwd, ".git")).then((entry) => entry.isFile(), () => false);
    if (gitFile) {
      // A `.git` file can point anywhere, so writes must land here, from a gitdir under `modules/`.
      const assertLandsHere = async () => {
        const [top, gitDir] = (await git(["rev-parse", "--show-toplevel", "--absolute-git-dir"])).split("\n");
        const modules = path.resolve(input.cwd, await git(["rev-parse", "--git-path", "modules"], input.cwd));
        if (
          top !== (await fs.realpath(cwd)) ||
          !(await fs.realpath(gitDir!)).startsWith((await fs.realpath(modules)) + path.sep)
        ) {
          throw new Error(`Submodule ${submodulePath} has a .git file pointing outside its checkout`);
        }
      };
      const checkOut = async (args: string[]) => {
        await assertLandsHere();
        await recordGitOperation(input.recorder, {
          phase: "worktree_prepare",
          args,
          cwd,
          env: input.env,
          timeoutMs: submoduleRepairTimeoutOverrideForTests ?? WORKSPACE_SUBMODULE_REPAIR_TIMEOUT_MS,
          metadata: { cwd, action: "check_out_empty_submodule" },
          failureLabel: `git checkout of empty submodule ${submodulePath}`,
        });
      };
      const index = path.resolve(cwd, await git(["rev-parse", "--git-path", "index"]));
      const hasIndex = () => fs.stat(index).then(() => true, () => false);
      const indexed = await hasIndex();
      // `--ignore-submodules=none`: config or `.gitmodules` can otherwise hide a staged pointer.
      const staged = ["diff", "--cached", "--name-only", "--no-renames", "--ignore-submodules=none"];
      // A checkout that cannot write its files still writes the index, so an index proves nothing.
      if (names.length === 1) {
        if (!indexed || !(await git(staged))) await checkOut(["checkout", "-f"]);
      } else if (!indexed) {
        // No index: git died part way, or someone removed it. The files may be leftovers or edits, so
        // index the pin without touching them (HEAD can still be the clone's branch tip).
        const pin = await git(["rev-parse", `:${submodulePath}`], input.cwd);
        // HEAD first: dying between these leaves no index, so the next pass runs this again.
        await checkOut(["update-ref", "--no-deref", "HEAD", pin]);
        await checkOut(["read-tree", pin]);
      }
      // Every pass: one that fails here leaves an index, so the next does not rebuild it. The refresh
      // records present files' mtime, and `read-tree` sets no skip-worktree bits.
      let refreshError: unknown;
      try {
        await checkOut(["update-index", "-q", "--unmerged", "--refresh"]);
        if ((await git(["config", "--type=bool", "--default=false", "core.sparseCheckout"])) === "true") {
          await checkOut(["sparse-checkout", "reapply"]);
        }
      } catch (error) {
        if (error instanceof GitCommandTimeoutError) throw error;
        refreshError = error;
      }
      const list = (args: string[]) =>
        runSubmoduleScan(args, cwd, {
          env: input.env,
          maxStdoutBytes: 32 * 1024 * 1024,
          rejectTruncatedStdout: true,
        });
      // A staged, unmerged or intent-to-add entry has no mtime because someone put it there.
      const touched = new Set((await list([...staged, "-z", "--ita-visible-in-index"])).split("\0"));
      // `--modified` includes deleted files. Entries git recorded writing have an mtime and are skipped.
      const neverRecorded = async (which: "--deleted" | "--modified") => {
        const listing = await list(["ls-files", "-z", which, "--debug"]);
        return [...listing.matchAll(/([^\0]+)\0  ctime: .*\n  mtime: (.*)(?:\n  .*){3}\n?/g)]
          .filter((entry) => entry[2] === "0:0" && !touched.has(entry[1]!))
          .map((entry) => entry[1]!);
      };
      const unwritten = await neverRecorded("--deleted");
      const unfinished = await neverRecorded("--modified");
      // A failed refresh (a stale `index.lock`, say) must not fail a submodule with nothing to repair.
      if (refreshError && (unwritten.length || unfinished.length)) throw refreshError;
      // `-u` records their mtime; without `-f` a file that appeared meanwhile is left alone.
      for (let i = 0; i < unwritten.length; i += 500) {
        await checkOut(["checkout-index", "-u", "--", ...unwritten.slice(i, i + 500)]);
      }
      // A write that failed part way leaves a short file. It may also be someone's edit, so keep it.
      const short: string[] = [];
      for (const file of unfinished) {
        if (await fs.lstat(path.join(cwd, file)).then((entry) => !entry.isDirectory(), () => false)) short.push(file);
      }
      // Reported after the loop, so the other submodules are still restored.
      if (short.length) partly.push(`Submodule ${name} may hold partly written files: ${short.join(", ")}`);
    }
    const paths = await listSubmodulePaths(cwd, input.env);
    await checkOutEmptySubmodules({ ...input, cwd, paths, prefix: `${name}/`, partly });
  }
  if (!input.partly && partly.length) {
    throw new Error(`${partly.join(". ")}. \`git add\` any that are edits; delete the others and they will be restored`);
  }
}

// The last entry of a marker names the run that wrote it, so a run removes only its own marker.
const REPAIR_OWNER_PREFIX = "\u0001owner=";

// Paths of a repair that never finished: git can read them as healthy with files missing (BLO-66441).
async function readSubmoduleRepairMarker(cwd: string, env: NodeJS.ProcessEnv) {
  const marker = path.resolve(
    cwd,
    await runGit(["rev-parse", "--git-path", "paperclip-submodule-repair"], cwd, { env, timeoutMs: 60_000 }),
  );
  const listed = await fs.readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const unfinished = listed.split("\0").filter((entry) => entry && !entry.startsWith(REPAIR_OWNER_PREFIX));
  return { marker, unfinished };
}

async function ensureGitSubmodulesReady(input: {
  cwd: string;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<string[]> {
  const gitmodulesExists = await fs.stat(path.join(input.cwd, ".gitmodules"))
    .then((entry) => entry.isFile())
    .catch(() => false);
  if (!gitmodulesExists) return [];

  const env = buildNonInteractiveGitEnv();
  const inspection = await inspectGitSubmoduleReadiness(input.cwd, env, "initial");
  if (!inspection.ok) {
    // The probe stalled (deterministic failures threw above). Degrade to a
    // warning rather than throwing: stranding an in-progress issue because a
    // read-only probe on a network filesystem was slow is strictly worse than
    // letting the run proceed. See BLO-18784.
    const markerNote = await readSubmoduleRepairMarker(input.cwd, env).then(
      ({ unfinished }) =>
        unfinished.length
          ? `; an earlier submodule repair of ${unfinished.join(", ")} never finished, so files may be missing there`
          : "",
      (error) =>
        "; could not check for an unfinished submodule repair, so files may be missing: " +
        (error instanceof Error ? error.message : String(error)),
    );
    const reason = `${inspection.reason}${markerNote}`;
    const warning = describeSubmoduleInspectionDegradation(input.cwd, { ...inspection, reason });
    await recordSubmoduleInspectionDegradation(input.recorder, {
      cwd: input.cwd,
      reason,
      attempts: inspection.attempts,
      stage: "initial",
      cause: "inconclusive_probe",
    });
    return [warning];
  }

  const entries = inspection.entries;
  // When the evidence came from a stalled probe, say so: the fault is real but
  // the list is a subset, so an operator reading the error should not treat it
  // as the complete set of broken submodules.
  const partialSuffix = inspection.partial
    ? " (detected in the partial output of a probe that then stalled, so there may be more)"
    : "";

  const conflicted = entries.filter((entry) => entry.state === "conflicted");
  if (conflicted.length > 0) {
    throw new WorkspaceGitSubmoduleError(
      `Execution workspace "${input.cwd}" has conflicted git submodules that need manual resolution before an agent can run: ${conflicted.map((entry) => entry.path).join(", ")}${partialSuffix}`,
    );
  }

  let repairMarker: Awaited<ReturnType<typeof readSubmoduleRepairMarker>> | undefined;
  let declared: string[] = [];
  try {
    repairMarker = await readSubmoduleRepairMarker(input.cwd, env);
    if (repairMarker.unfinished.length) declared = await listSubmodulePaths(input.cwd, env);
  } catch (error) {
    const reason =
      "could not check for an unfinished submodule repair, so files may be missing: " +
      (error instanceof Error ? error.message : String(error));
    if (repairMarker?.unfinished.length || entries.some((entry) => entry.state === "uninitialized")) {
      throw new WorkspaceGitSubmoduleError(
        `Execution workspace "${input.cwd}" has uninitialized or partly restored git submodules, and Paperclip ${reason}`,
      );
    }
    // Nothing to repair as far as the probe can see, so warn rather than strand the run (BLO-18784).
    const warning = `Git submodules in execution workspace "${input.cwd}": ${reason}. Continuing without that check.`;
    await recordSubmoduleInspectionDegradation(input.recorder, {
      cwd: input.cwd,
      reason,
      attempts: 1,
      stage: "initial",
      cause: "marker_unreadable",
      warning,
    });
    return [warning];
  }
  const { marker, unfinished } = repairMarker;
  const missingPaths = [
    ...new Set([
      ...entries.filter((entry) => entry.state === "uninitialized").map((entry) => entry.path),
      ...unfinished.filter((candidate) => declared.includes(candidate)),
    ]),
  ];
  if (missingPaths.length === 0) return [];

  if (inspection.partial && inspection.processGroupAliveAfterTimeout) {
    const reason =
      `${inspection.timeoutReason ?? "git submodule status --recursive timed out"}; ` +
      "previous timed-out git process group remained alive after SIGKILL, " +
      "so automatic submodule repair was skipped to avoid overlapping repair commands against the same checkout";
    const warning =
      `Could not safely initialize git submodules for execution workspace "${input.cwd}" (${missingPaths.join(", ")}): ` +
      `${reason}. Continuing without automatic submodule repair -- the partial probe found uninitialized ` +
      "submodules, but starting a recursive repair over a still-live git process group could amplify the checkout stall.";
    await recordSubmoduleInspectionDegradation(input.recorder, {
      cwd: input.cwd,
      reason,
      attempts: inspection.attempts ?? 1,
      stage: "initial",
      cause: "repair_withheld",
      warning,
    });
    return [warning];
  }

  const metadata = {
    cwd: input.cwd,
    submodulePaths: missingPaths,
  };

  try {
    const claim = [...missingPaths, `${REPAIR_OWNER_PREFIX}${randomUUID()}`].join("\0");
    await fs.writeFile(marker, claim, "utf8");
    await keepDetachedSubmoduleHeads(input.cwd, missingPaths, env);
    // `sync` skips submodules that were never initialised, so register them first.
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: ["submodule", "init", "--", ...missingPaths],
      cwd: input.cwd,
      env,
      timeoutMs: 60_000,
      metadata: {
        ...metadata,
        action: "init_submodules",
      },
      failureLabel: "git submodule init",
    });
    // `sync` cannot see below a parent that is not checked out. A failed update
    // leaves the parents it reached checked out, so go again while the failure moves (BLO-65659).
    let previousFailure = "";
    for (let attempt = 1; ; attempt++) {
      let level = input.cwd;
      await recordGitOperation(input.recorder, {
        phase: "worktree_prepare",
        args: ["submodule", "sync", "--recursive", "--", ...missingPaths],
        cwd: input.cwd,
        env,
        timeoutMs: 60_000,
        metadata: {
          ...metadata,
          action: "sync_submodules",
        },
        successMessage: `Synchronized git submodule URLs for ${missingPaths.join(", ")}\n`,
        failureLabel: "git submodule sync",
      });
      await repointSubmoduleGitDirs(input.cwd, missingPaths, env);
      try {
        const restore = () =>
          checkOutEmptySubmodules({ cwd: input.cwd, paths: missingPaths, env, recorder: input.recorder });
        // Before the update: it only recurses below a parent that has its files. A failure here must
        // not stop the update, which may be what moves a stale parent past it.
        await restore().catch((error) => {
          if (error instanceof GitCommandTimeoutError) throw error;
        });
        // One level at a time, not `--recursive`: `guardGitArgs` reads each submodule's config, which it
        // can do only once the parent is checked out.
        const levels = [{ cwd: input.cwd, paths: missingPaths }];
        for (const { cwd, paths } of levels) {
          level = cwd;
          await recordGitOperation(input.recorder, {
            phase: "worktree_prepare",
            args: [
              "-c",
              "protocol.version=2",
              "submodule",
              "update",
              "--init",
              "--recommend-shallow",
              "--depth",
              "1",
              "--filter=blob:none",
              "--jobs",
              "4",
              "--",
              ...paths,
            ],
            cwd,
            env,
            timeoutMs: submoduleRepairTimeoutOverrideForTests ?? WORKSPACE_SUBMODULE_REPAIR_TIMEOUT_MS,
            metadata: {
              ...metadata,
              action: "repair_uninitialized_submodules",
              depth: 1,
              filter: "blob:none",
            },
            successMessage: `Initialized git submodules for ${paths.join(", ")}\n`,
            failureLabel: "git submodule update",
          });
          for (const nested of paths.map((submodule) => path.join(cwd, submodule))) {
            const next = await listSubmodulePaths(nested, env);
            if (next.length > 0) levels.push({ cwd: nested, paths: next });
          }
        }
        await restore();
        break;
      } catch (error) {
        if (attempt === 5 || error instanceof GitCommandTimeoutError) throw error;
        // Progress lines, curl's elapsed time and `--jobs` ordering vary between identical faults.
        const message = error instanceof Error ? error.message : String(error);
        // Git names a path as seen from the level it failed in.
        const failure = [level, ...(message.match(/(?:fatal|error): .*/g) ?? [message])
          .map((line) => line.replace(/after \d+ (ms|milliseconds)/g, "after N $1"))
          .sort()].join("\n");
        if (failure === previousFailure) throw error;
        previousFailure = failure;
      }
    }
    // A run sharing this workspace may have recorded a different list since; that one is its to remove.
    if ((await fs.readFile(marker, "utf8").catch(() => null)) === claim) await fs.rm(marker, { force: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new WorkspaceGitSubmoduleError(
      `Execution workspace "${input.cwd}" has uninitialized or partly restored git submodules (${missingPaths.join(", ")}), and Paperclip could not restore them before starting the agent: ${reason}`,
    );
  }

  const verification = await inspectGitSubmoduleReadiness(input.cwd, env, "post_repair");
  if (!verification.ok) {
    // The repair commands themselves succeeded and only the re-check stalled (a
    // definitive verification failure threw above, so success is never claimed
    // over one). Report both rather than discarding the successful repair.
    await recordSubmoduleInspectionDegradation(input.recorder, {
      cwd: input.cwd,
      reason: verification.reason,
      attempts: verification.attempts,
      stage: "post_repair",
      cause: "inconclusive_probe",
    });
    return [
      `Initialized git submodules before starting: ${missingPaths.join(", ")}`,
      describeSubmoduleInspectionDegradation(input.cwd, verification),
    ];
  }
  if (verification.entries.length > 0) {
    const stillMissing = verification.entries.map((entry) => entry.path);
    // Only the paths we actually attempted can be described as unfixed by the
    // repair. A partial initial probe returns a subset, so anything outside
    // `missingPaths` was never attempted -- calling that "still unavailable
    // after repair" would send an operator looking for a repair failure that
    // never happened. The workspace is still unusable either way, so this stays
    // fatal; only the attribution changes.
    const unattempted = stillMissing.filter((candidate) => !missingPaths.includes(candidate));
    throw new WorkspaceGitSubmoduleError(
      `Execution workspace "${input.cwd}" still has unavailable git submodules after repair: ${stillMissing.join(", ")}` +
        (unattempted.length > 0
          ? `. Not attempted by this repair (the initial probe stalled before reporting them): ${unattempted.join(", ")}`
          : "") +
        (verification.partial
          ? " (verification itself stalled, so this list may be incomplete)"
          : ""),
    );
  }

  return [`Initialized git submodules before starting: ${missingPaths.join(", ")}`];
}

async function detectDefaultBranch(repoRoot: string): Promise<string | null> {
  const originMasterRef = "origin/master";
  await refreshRemoteTrackingBaseRef(repoRoot, originMasterRef, false);
  if (await resolveBaseRefSha(repoRoot, originMasterRef)) {
    return originMasterRef;
  }

  // Try the explicit remote HEAD first (set by git clone or git remote set-head)
  try {
    const remoteHead = await runGit(
      ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
      repoRoot,
    );
    if (remoteHead) {
      await refreshRemoteTrackingBaseRef(repoRoot, remoteHead, false);
      if (await resolveBaseRefSha(repoRoot, remoteHead)) return remoteHead;
    }
  } catch (error) {
    // Not set — fall through to heuristic
    nullIfGitAnswered(error);
  }

  // Fallback: check for common default branch names on the remote
  for (const candidate of ["origin/master", "origin/main", "main", "master"]) {
    try {
      await refreshRemoteTrackingBaseRef(repoRoot, candidate, false);
      await runGit(["rev-parse", "--verify", `${candidate}^{commit}`], repoRoot);
      return candidate;
    } catch (error) {
      // Not found — try next
      nullIfGitAnswered(error);
    }
  }

  return null;
}

async function directoryExists(value: string) {
  return fs.stat(value).then((stats) => stats.isDirectory()).catch(() => false);
}

/**
 * Exported for PEN-4188: the periodic origin reconciler must resolve a
 * managed checkout to the SAME directory the dispatcher would bind, or it
 * would reconcile a path nothing runs in.
 */
export function deriveRepoNameFromRepoUrlForRuntime(repoUrl: string | null | undefined): string | null {
  const trimmed = (repoUrl ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const cleanedPath = parsed.pathname.replace(/\/+$/, "");
    const repoName = cleanedPath.split("/").filter(Boolean).pop()?.replace(/\.git$/i, "") ?? "";
    return repoName || null;
  } catch {
    return null;
  }
}

/** The real path of the nearest ancestor `realpath` can read, with the rest appended. */
async function walkToRealPath(resolved: string, climbsPast: (code: string) => boolean): Promise<string> {
  const missingSegments: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const realPath = await fs.realpath(current);
      return path.resolve(realPath, ...missingSegments);
    } catch (error) {
      if (!climbsPast((error as NodeJS.ErrnoException).code ?? "")) throw error;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** Errors that answer the same way every time, so two callers still get the same path. */
const SETTLED_REALPATH_ERRORS = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);

/** The error code of a claim path that was not read at all, which says nothing against it. */
export const WORKTREE_CLAIM_PATH_NOT_READ = "EPAPERCLIP_PATH_NOT_READ";

/** Claim-path reads in flight beside a stall: each may hold a thread before it times out. */
let reclaimFsReadsBesideStall = 0;

/**
 * For a worktree claim key: throws where `resolvePathForWorktreeComparison`
 * falls back to the lexical path, because two spellings must not get two keys.
 */
export async function resolveWorktreeClaimPath(value: string): Promise<string> {
  const resolved = path.resolve(value);
  if (reclaimFsStalledTargets.has(resolved)) {
    throw Object.assign(new Error(`filesystem stalled at ${resolved}`), { code: "ETIMEDOUT" });
  }
  // A stalled neighbour says nothing about this path, so read it, unless that could hold too many threads.
  const besideStall = isReclaimFsWedgedDir(path.dirname(resolved));
  if (besideStall && reclaimFsOutstandingCount() + reclaimFsReadsBesideStall >= RECLAIM_FS_OUTSTANDING_LIMIT) {
    throw Object.assign(new Error(`filesystem stalled beside ${resolved}`), { code: WORKTREE_CLAIM_PATH_NOT_READ });
  }
  const read = () =>
    withReclaimFsDeadline(walkToRealPath(resolved, (code) => SETTLED_REALPATH_ERRORS.has(code)), resolved);
  if (!besideStall) return read();
  reclaimFsReadsBesideStall += 1;
  try {
    return await read();
  } finally {
    reclaimFsReadsBesideStall -= 1;
  }
}

/** Exported for the registry-walk ceiling test; the runtime injects it as `normalizePath`. */
export async function resolvePathForWorktreeComparison(value: string): Promise<string> {
  const resolved = path.resolve(value);
  // One deadline for the whole walk, not one per segment. The loop's `catch`
  // reads any failure as "this segment is missing" and climbs to the parent, so
  // a per-segment bound on a wedged mount would abandon a thread per segment.
  //
  // Skip the walk entirely once this directory already holds a thread. This is
  // the only fs consumer on the ownership path: `findGitWorktreeRegistration`
  // calls it once per registration, so without the pre-check a single
  // collector candidate would abandon one thread per colocated registration —
  // 128 of them on the population this collector exists to drain. Guarding
  // here rather than threading a stop signal through the ownership module
  // covers `listLinkedGitWorktreePaths` and every future caller too.
  //
  // Both the pre-check and the expiry fall back to the lexical path, which is
  // what the comparison already did on every wedge. Note what that costs: the
  // two sides of `findGitWorktreeRegistration` are compared *after*
  // normalization, so a fallback on one side only can miss a registration that
  // a successful walk would have matched. A miss is not a false match — it
  // authorizes removal with single `--force` rather than double
  // (`git-worktree-ownership.ts:474`), which is precisely the case git's own
  // lock is the backstop for, and the collector only reaches here after
  // `inspectWorktreeReclaimSafety` has proven the tree clean and pushed.
  if (isReclaimFsWedgedDir(path.dirname(resolved))) return resolved;
  return withReclaimFsDeadline(walkToRealPath(resolved, () => true), resolved).catch(() => resolved);
}

async function listLinkedGitWorktreePaths(repoRoot: string): Promise<Set<string>> {
  const output = await runGit(["worktree", "list", "--porcelain"], repoRoot, WORKTREE_LIST_GIT_OPTIONS);
  const paths = new Set<string>();
  for (const line of output.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const worktree = line.slice("worktree ".length).trim();
    if (!worktree) continue;
    paths.add(await resolvePathForWorktreeComparison(worktree));
  }
  return paths;
}

/**
 * Shared plumbing for the worktree-ownership guards (BLO-19607). The ownership
 * module takes git and path-normalization as parameters so it stays unit
 * testable; this binds it to the runtime's own implementations.
 *
 * Every git call here runs in `repoRoot`, which no inspector proves reachable —
 * `inspectWorktreeReclaimSafety` only ever stats the worktree. So they carry the
 * same budget the inspector uses, unless the caller passes its own: an unbounded
 * await in this path is also an unbounded await in the collector's shutdown drain.
 */
function gitWorktreeOwnershipContext(repoRoot: string, timeoutMs = WORKTREE_LIST_GIT_OPTIONS.timeoutMs) {
  return {
    // List options for every call: a truncated registry must throw, so the
    // ownership guards fail closed instead of reading "not registered".
    git: (args: string[], cwd: string) => runGit(args, cwd, { ...WORKTREE_LIST_GIT_OPTIONS, timeoutMs }),
    repoRoot,
    normalizePath: resolvePathForWorktreeComparison,
  };
}

/**
 * Claims a linked worktree for this workspace so that a *different* concurrent
 * run's cleanup cannot reclaim its registration. Git skips locked worktrees
 * during `git worktree prune`, which is what makes the claim effective even
 * against code paths that never learned about ownership.
 */
async function stampGitWorktreeOwnership(input: {
  repoRoot: string;
  worktreePath: string;
  branchName: string | null | undefined;
  executionWorkspaceId?: string | null;
  runId?: string | null;
}): Promise<string[]> {
  const branchName = asString(input.branchName, "").trim();
  if (!branchName) return [];
  const result = await lockGitWorktreeForOwner({
    ...gitWorktreeOwnershipContext(input.repoRoot),
    worktreePath: input.worktreePath,
    token: {
      branchName,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      runId: input.runId ?? null,
    },
  });
  return result.warnings;
}

/**
 * Whether `worktreePath` is a linked worktree registered with `repoRoot`, read
 * from the registration itself rather than from `git worktree list`: the
 * worktree's `.git` file names an admin dir under `<repoRoot>/.git/worktrees/`,
 * and that dir's `gitdir` file points back at the same `.git`. That pair is
 * what the list enumerates. Used only when the list failed (BLO-42089). A
 * missing or mismatched file resolves to "not registered", the verdict a failed
 * list already gave. A read that outlives the reclaim deadline answers nothing,
 * so it returns `null` and the caller decides.
 */
async function hasLinkedGitWorktreeRegistration(repoRoot: string, worktreePath: string): Promise<boolean | null> {
  const dotGit = path.join(worktreePath, ".git");
  // A read already abandoned under this dir holds a pool thread; don't spend another.
  if (isReclaimFsWedgedDir(path.dirname(path.resolve(dotGit)))) return null;
  const read = async () => {
    const adminRef = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, "utf8"))?.[1]?.trim();
    if (!adminRef) return false;
    const adminDir = await resolvePathForWorktreeComparison(path.resolve(worktreePath, adminRef));
    if (path.dirname(adminDir) !== await resolvePathForWorktreeComparison(path.join(repoRoot, ".git", "worktrees"))) {
      return false;
    }
    const backRef = (await fs.readFile(path.join(adminDir, "gitdir"), "utf8")).trim();
    return await resolvePathForWorktreeComparison(path.resolve(adminDir, backRef))
      === await resolvePathForWorktreeComparison(dotGit);
  };
  return withReclaimFsDeadline(read(), dotGit).catch((error: unknown) =>
    (error as { code?: unknown } | null)?.code === "ETIMEDOUT" ? null : false);
}

/**
 * Did `runGit` fail *without reaching a verdict* about the repository?
 *
 * `runGit` throws on four distinct conditions and only one of them is evidence
 * about the checkout:
 *
 * - `GitCommandTimeoutError` -- the budget expired while git was still running.
 * - an **asynchronous spawn failure** -- node tried to start git and the OS
 *   refused (ENOENT, EAGAIN or EMFILE under threadpool/fd pressure).
 *   `executeProcess` surfaces these by rejecting with the child's `error`
 *   event, so they arrive as system errors carrying `syscall`; the
 *   non-zero-exit `Error` built from stderr never has one, which is what makes
 *   this a sound discriminator rather than a guess.
 * - a **synchronous spawn failure** -- node rejected the arguments before any
 *   process existed, so `spawn()` threw out of `executeProcess`'s Promise
 *   executor instead of emitting `error`. These are node's own validation
 *   errors (`ERR_INVALID_ARG_TYPE` from a non-string command or a malformed
 *   options object, `ERR_INVALID_ARG_VALUE` from a bad `stdio`), and they
 *   carry **no `syscall`** -- measured on node 24: `TypeError`/`RangeError`
 *   with an `ERR_`-prefixed `code` and `syscall === undefined`.
 *
 *   Matching them on that prefix is sound only because the shape that IS a
 *   verdict is recognised **first and positively**, by its class
 *   (`GitCommandFailedError`). It does not rest on that error happening to
 *   carry no `code` -- an invariant that lived at the `runGit` throw 2,800
 *   lines away and that a `code` added there for diagnostics would have broken
 *   silently, turning every real verdict inconclusive (PEN-4900).
 *
 *   That prefix test is deliberately BROADER than synchronous spawn
 *   validation: it also catches any node-internal `ERR_*` rejection raised
 *   after the child already exists -- a stream error on stdio, say. Do not
 *   narrow it back to the spawn shapes. Breadth here is free because this
 *   predicate is one-way: a false positive only moves an error from *verdict*
 *   to *inconclusive*, and the worst an inconclusive outcome can do is skip a
 *   cleanup. It can never reach the `fs.rm`. A false NEGATIVE is the one that
 *   deletes a good `.git`, so when a shape is ambiguous, classify it here.
 * - a **non-zero exit** -- git ran and answered. That one IS a verdict, and
 *   arrives as `GitCommandFailedError`.
 *
 * The synchronous arm is unreachable from today's only call site, which builds
 * its arguments through `resolveServerGitInvocation`, but it is classified
 * rather than documented-around because reading it backwards fails in the
 * destructive direction: `relinkHuskGitWorktree` would `fs.rm` a `.git` it had
 * just written correctly, which is the exact path PEN-4877 exists to close
 * (PEN-4878).
 *
 * Callers must not act destructively on an inconclusive failure. Same
 * distinction BLO-18784/BLO-47493/BLO-42089 draw elsewhere in this file: a
 * stall is not a finding.
 */
function isInconclusiveGitFailure(error: unknown): boolean {
  // Positive, and first: a non-zero exit is git's answer however the error is
  // decorated, so no arm below can reclassify a verdict (PEN-4900).
  if (error instanceof GitCommandFailedError) return false;
  if (error instanceof GitCommandTimeoutError) return true;
  const candidate = error as NodeJS.ErrnoException | null;
  if (typeof candidate?.syscall === "string") return true;
  return typeof candidate?.code === "string" && candidate.code.startsWith("ERR_");
}

/**
 * Create `worktreePath/.git` exclusively *and atomically in content*.
 *
 * `fs.writeFile(..., { flag: "wx" })` is `open(O_CREAT|O_EXCL)` followed by a
 * **separate** `write()`, with an await and a threadpool round-trip between
 * them. A concurrent run gets `EEXIST` the moment the *name* appears, which can
 * be before the `gitdir:` line is in it -- so the loser reads an empty `.git`
 * and reports a perfectly healthy worktree unrepairable (PEN-4877; measured at
 * 0.075% of contended pairs, and the rate rises with threadpool pressure, i.e.
 * exactly under CI load).
 *
 * Staging the full content first and then `link()`ing it into place keeps the
 * exclusive-create semantics -- `link` fails `EEXIST` if the target exists, so
 * the winner/loser determination is unchanged -- while making the name atomic
 * in content: `.git` is never observable without its `gitdir:` line.
 *
 * The staged file lives in the admin dir, not the worktree, so a hard kill
 * between `link` and the cleanup cannot leave untracked noise inside a
 * checkout. A mount that refuses hard links (or spans devices, `EXDEV`) is
 * reported as `"unsupported"` so the caller degrades to the previous `wx`
 * write rather than to a refusal.
 */
async function createGitLinkExclusively(
  dotGit: string,
  stagingDir: string,
  content: string,
): Promise<"created" | "exists" | "unsupported"> {
  const staged = path.join(stagingDir, `.relink-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(staged, content);
  } catch {
    return "unsupported";
  }
  try {
    await fs.link(staged, dotGit);
    return "created";
  } catch (error) {
    // Only EEXIST means "another run won the race". Everything else is this
    // mount declining hard links, which must not read as a concurrent winner.
    return (error as NodeJS.ErrnoException | null)?.code === "EEXIST" ? "exists" : "unsupported";
  } finally {
    await fs.rm(staged, { force: true }).catch(() => {});
  }
}

/**
 * Test seams for the two PEN-4877 primitives.
 *
 * Both are deliberately internal to the re-link path, and both failure modes
 * they exist to fix are invisible from `relinkHuskGitWorktree`'s boolean
 * result alone: the atomicity window is sub-millisecond and the
 * verdict-vs-no-verdict split only shows up as *whether `.git` survives*. The
 * exclusive-create contract and the error discriminator are therefore asserted
 * directly, same rationale as `executeProcessForTests`.
 */
export const createGitLinkExclusivelyForTests = createGitLinkExclusively;
export const isInconclusiveGitFailureForTests = isInconclusiveGitFailure;

/**
 * Test seam for `runGit` itself (PEN-4900).
 *
 * `isInconclusiveGitFailureForTests` can only assert how a *given* error is
 * classified; it cannot assert that the production throw still has the shape
 * the classification keys on. Those two halves compose into the real guarantee
 * -- "a genuine non-zero exit is still a verdict, whatever it carries" -- only
 * if both are pinned, so the throw site is reachable from a test too.
 */
export const runGitForTests = runGit;

/**
 * BLO-49622: re-link a husk worktree — a dir whose `.git` link file is gone
 * while its registration under `<repoRoot>/.git/worktrees/<id>` survives. The
 * registration's `gitdir` names this exact `.git`, so writing the link back is
 * the whole repair: the index, HEAD and lock all live in the admin dir and the
 * files on disk are untouched. Only acts when `.git` is absent (never replaces
 * a file that exists) and keeps the link only if git then resolves the path as
 * its own top level. Returns whether the worktree is now linked.
 */
export async function relinkHuskGitWorktree(repoRoot: string, worktreePath: string): Promise<boolean> {
  const dotGit = path.join(worktreePath, ".git");
  if (await fs.lstat(dotGit).then(() => true, () => false)) return false;
  const adminRoot = path.join(repoRoot, ".git", "worktrees");
  const wanted = await resolvePathForWorktreeComparison(dotGit);
  // git names the admin dir after the worktree's basename in the common case,
  // so probe that first. The scan is bounded like every other reclaim fs walk:
  // a wedged CephFS getattr degrades to the BLO-47493 refusal, not a hung wake.
  const findAdminDir = async () => {
    const base = path.basename(worktreePath);
    const ids = await fs.readdir(adminRoot).catch(() => [] as string[]);
    for (const id of [base, ...ids.filter((id) => id !== base)]) {
      const adminDir = path.join(adminRoot, id);
      const backRef = await fs.readFile(path.join(adminDir, "gitdir"), "utf8").catch(() => null);
      if (!backRef || await resolvePathForWorktreeComparison(path.resolve(adminDir, backRef.trim())) !== wanted) continue;
      return await fs.stat(path.join(adminDir, "HEAD")).then(() => adminDir, () => null);
    }
    return null;
  };
  const adminDir = await withReclaimFsDeadline(findAdminDir(), adminRoot).catch(() => null);
  if (!adminDir) return false;
  // Read before the link is written: writing it bumps the dir mtime we want.
  const husk = await describeHusk(worktreePath, adminDir);
  /**
   * Tri-state on purpose (PEN-4877):
   * - `true`  -- git resolved this path as its own top level.
   * - `false` -- git ran and said otherwise. A real verdict about the worktree.
   * - `null`  -- git could not be asked (stall or spawn failure). NOT a verdict.
   *
   * The old catch-all `.catch(() => null)` collapsed the last two, so a
   * transient blip read identically to "this worktree does not resolve" -- and
   * the caller then deleted a `.git` it had just written correctly.
   */
  const resolvesToSelf = async (): Promise<boolean | null> => {
    let topLevel: string;
    try {
      topLevel = await runGit(["rev-parse", "--show-toplevel"], worktreePath);
    } catch (error) {
      if (!isInconclusiveGitFailure(error)) return false;
      // Logged at the point the inconclusive outcome is produced, because it is
      // the only point that still holds *why* (a stall, an ENOENT or EACCES on
      // PAPERCLIP_SERVER_GIT, an EMFILE under load). Both callers below collapse
      // it into `false`, which is outwardly identical to "this husk is not
      // repairable" -- so without this line a persistently broken git binary is
      // a silent repeating refusal, indistinguishable in the logs from a husk
      // that genuinely cannot be repaired (PEN-4878).
      logger.warn(
        { err: error, worktreePath, repoRoot },
        "relinkHuskGitWorktree: could not ask git whether the worktree resolves to itself; "
          + "treating as inconclusive (not a verdict) and leaving any .git link in place",
      );
      return null;
    }
    return !!topLevel
      && await resolvePathForWorktreeComparison(topLevel) === await resolvePathForWorktreeComparison(worktreePath);
  };
  const content = `gitdir: ${adminDir}\n`;
  let created = await createGitLinkExclusively(dotGit, adminDir, content);
  if (created === "unsupported") {
    // This mount refuses hard links. Degrade to the previous behaviour rather
    // than to a refusal: no worse than before, and still exclusive by name.
    created = await fs.writeFile(dotGit, content, { flag: "wx" }).then(
      () => "created" as const,
      () => "exists" as const,
    );
  }
  if (created === "exists") {
    // A concurrent run re-linked it first: healthy, not a refusal. An
    // inconclusive probe is reported as not-yet-linked, which is a refusal this
    // call does not act on -- never a reason to touch the winner's link.
    return (await resolvesToSelf()) === true;
  }
  const verdict = await resolvesToSelf();
  if (verdict === true) {
    // BLO-49622: the only server-side trace of a husk, so the deleter stays
    // measurable once heals are silent. An EMPTY dir points at a kubelet subPath
    // mkdir of an absent worktree; a populated one at something unlinking .git alone.
    logger.warn(
      { worktreePath, adminDir, ...husk },
      "relinkHuskGitWorktree: re-linked a worktree whose .git link was missing",
    );
    return true;
  }
  // Only a verdict earns the removal. Deleting the link on an inconclusive
  // probe would re-husk a worktree we just repaired, turning a transient git
  // failure into persistent damage -- strictly worse than refusing this wake.
  //
  // The kept link is therefore deliberately UNVERIFIED, and verifying it is not
  // this function's job: the early `lstat` return above means the next wake
  // returns early WITHOUT re-probing, and that early return is `false` -- "not
  // linked by this call", not "linked and healthy". Nothing in the return value
  // distinguishes a kept-but-unverified link from a refusal, which is exactly
  // why the inconclusive branch warns instead of staying silent. The link is
  // re-examined by the next health check that runs git against the worktree for
  // its own reasons (`inspectManagedGitWorktreeBranch` and the reuse probes),
  // not here. That is sound because the content is not a guess -- it is the
  // `gitdir` the admin dir's own back-ref already resolved to this exact path --
  // so keeping it beats deleting it on no evidence (PEN-4878).
  if (verdict === null) return false;
  await fs.rm(dotGit, { force: true });
  return false;
}

/**
 * Best-effort forensics for the re-link log; never throws, delays a wake by at
 * most 1s. Deliberately NOT under withReclaimFsDeadline: a timeout there marks
 * the worktree's parent wedged, which flips resolvesToSelf() to the unresolved
 * path and can delete a correct link (PEN-4878) -- a log line must not do that.
 */
async function describeHusk(worktreePath: string, adminDir: string) {
  const unavailable = { forensicsUnavailable: true } as const;
  if (isReclaimFsWedgedDir(path.dirname(worktreePath))) return unavailable;
  const mtime = (p: string) => fs.stat(p).then((st) => st.mtime.toISOString(), () => null);
  const read = (async () => ({
    entryCount: await fs.readdir(worktreePath).then((e) => e.filter((n) => n !== ".git").length, () => null),
    worktreeDirMtime: await mtime(worktreePath),
    adminHeadMtime: await mtime(path.join(adminDir, "HEAD")),
    adminIndexMtime: await mtime(path.join(adminDir, "index")),
  }))().catch(() => unavailable);
  return Promise.race([read, delay(1_000, unavailable, { ref: false })]);
}

export async function inspectManagedGitWorktreeBranch(input: {
  worktreePath: string;
  expectedBranchName: string | null | undefined;
  repoRoot?: string | null;
  /**
   * Whether a stalled registration check is rethrown (default) so the run
   * fails retryably, and likewise a stall or refusal before git was asked.
   * Finalize passes `false`: it runs after the adapter returned, where a retry
   * could replay finished work, so it keeps the non-replaying verdict. A failed
   * lookup of a stored `heads/<name>` record follows the same rule
   * (`branch_lookup_failed`).
   */
  rethrowListStall?: boolean;
}): Promise<ManagedGitWorktreeBranchInspection> {
  const worktreePath = await resolvePathForWorktreeComparison(input.worktreePath);
  const expectedBranchName = asString(input.expectedBranchName, "").trim() || null;
  const base = {
    worktreePath,
    expectedBranchName,
    actualBranchName: null,
  };

  if (!await directoryExists(worktreePath)) {
    return {
      ...base,
      valid: false,
      reason: `worktree path "${worktreePath}" does not exist`,
      reasonCode: "missing_worktree",
      repoRoot: input.repoRoot ? path.resolve(input.repoRoot) : null,
    };
  }

  const nullIfAnswered = input.rethrowListStall === false ? () => null : nullIfGitAnswered;
  const repoRoot = input.repoRoot
    ? path.resolve(input.repoRoot)
    : await resolveGitOwnerRepoRoot(worktreePath).catch(nullIfAnswered);
  if (!repoRoot) {
    return {
      ...base,
      valid: false,
      reason: "path is not a git checkout",
      reasonCode: "not_a_git_checkout",
      repoRoot: null,
    };
  }

  // BLO-42089: a failed `git worktree list` is not evidence this path is
  // unregistered. The list touches every registration (340-453 on the shared
  // CephFS checkouts), so one contended `getattr` can push it past its 30s
  // bound. Measured on 2026-10-09: 33s and 50s, then 0.1-1.5s minutes later,
  // with the worktree listed both times. Reporting that as `not_registered`
  // blocked healthy issues for manual repair, so read this one registration
  // directly instead.
  const listed = await listLinkedGitWorktreePaths(repoRoot).then(
    (paths) => ({ paths, error: null as unknown }),
    (error: unknown) => ({ paths: null, error }),
  );
  const registered = listed.paths
    ? listed.paths.has(worktreePath)
    : await hasLinkedGitWorktreeRegistration(repoRoot, worktreePath);
  // The list stalled and the direct read stalled too, so there is no answer.
  // `not_registered` would become a workspace-validation failure, which recovery
  // parks for manual repair. Rethrow the stall instead: the run fails as a
  // retryable setup/adapter failure and the next attempt re-checks. Only before
  // dispatch: see `rethrowListStall`.
  if (registered === null && input.rethrowListStall !== false && listed.error instanceof GitCommandTimeoutError) {
    throw listed.error;
  }
  if (!registered) {
    return {
      ...base,
      valid: false,
      reason: "path is not registered in `git worktree list`",
      reasonCode: "not_registered",
      repoRoot,
    };
  }

  const worktreeTopLevel = await runGit(["rev-parse", "--show-toplevel"], worktreePath).catch(nullIfAnswered);
  if (!worktreeTopLevel || path.resolve(worktreeTopLevel) !== worktreePath) {
    return {
      ...base,
      valid: false,
      reason: "git resolves this path to a different repository root",
      reasonCode: "wrong_repository_root",
      repoRoot,
    };
  }

  const actualBranchName = await readHeadBranch(worktreePath, nullIfAnswered);
  try {
    base.expectedBranchName = expectedBranchName && await resolveRecordedBranchName(worktreePath, expectedBranchName);
  } catch (error) {
    if (input.rethrowListStall !== false) throw error;
    // Not `branch_mismatch`: that starts a repair on an unanswered question.
    return {
      ...base,
      valid: false,
      reason: `could not look up the recorded branch: ${error instanceof Error ? error.message : String(error)}`,
      reasonCode: "branch_lookup_failed",
      repoRoot,
      actualBranchName,
    };
  }
  if (base.expectedBranchName && actualBranchName !== base.expectedBranchName) {
    return {
      ...base,
      valid: false,
      reason: `worktree HEAD is on "${actualBranchName ?? "<detached>"}" instead of "${base.expectedBranchName}"`,
      reasonCode: "branch_mismatch",
      repoRoot,
      actualBranchName,
    };
  }

  return {
    ...base,
    valid: true,
    reason: null,
    reasonCode: null,
    repoRoot,
    actualBranchName,
  };
}

async function validateLinkedGitWorktree(input: {
  repoRoot: string;
  worktreePath: string;
  expectedBranchName: string | null;
}): Promise<
  | { valid: true }
  | {
    valid: false;
    reason: string;
    reasonCode: Exclude<ManagedGitWorktreeBranchInspection["reasonCode"], null>;
    actualBranchName?: string | null;
  }
> {
  const inspection = await inspectManagedGitWorktreeBranch({
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    expectedBranchName: input.expectedBranchName,
  });
  return inspection.valid
    ? { valid: true }
    : {
        valid: false,
        reason: inspection.reason ?? "unknown git worktree mismatch",
        reasonCode: inspection.reasonCode ?? "not_a_git_checkout",
        actualBranchName: inspection.actualBranchName,
      };
}

export function formatManagedGitWorktreeBranchInspection(input: ManagedGitWorktreeBranchInspection) {
  return {
    valid: input.valid,
    reason: input.reason,
    reasonCode: input.reasonCode,
    repoRoot: input.repoRoot,
    worktreePath: input.worktreePath,
    expectedBranchName: input.expectedBranchName,
    actualBranchName: input.actualBranchName,
  };
}

/**
 * Signal a child and, where the platform allows it, everything it spawned.
 *
 * The negative pid targets the process group, which is why callers that may need
 * this must spawn `detached` (a non-detached child shares *our* group, so the
 * negative pid would either miss or, worse, hit us). Falls back to the direct
 * child when the group is already gone or the platform has no groups.
 */
function terminateChildProcess(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to the direct child kill.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already reaped; nothing left to signal.
  }
}

function buildWorkspaceCommandEnv(input: {
  base: ExecutionWorkspaceInput;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  created: boolean;
}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...buildAgentGitIdentityEnv(input.agent),
  };
  env.PAPERCLIP_WORKSPACE_CWD = input.worktreePath;
  env.PAPERCLIP_WORKSPACE_PATH = input.worktreePath;
  env.PAPERCLIP_WORKSPACE_WORKTREE_PATH = input.worktreePath;
  env.PAPERCLIP_WORKSPACE_BRANCH = input.branchName;
  env.PAPERCLIP_WORKSPACE_BASE_CWD = input.base.baseCwd;
  env.PAPERCLIP_WORKSPACE_REPO_ROOT = input.repoRoot;
  env.PAPERCLIP_WORKSPACE_SOURCE = input.base.source;
  env.PAPERCLIP_WORKSPACE_REPO_REF = input.base.repoRef ?? "";
  env.PAPERCLIP_WORKSPACE_REPO_URL = input.base.repoUrl ?? "";
  env.PAPERCLIP_WORKSPACE_CREATED = input.created ? "true" : "false";
  env.PAPERCLIP_PROJECT_ID = input.base.projectId ?? "";
  env.PAPERCLIP_PROJECT_WORKSPACE_ID = input.base.workspaceId ?? "";
  env.PAPERCLIP_AGENT_ID = input.agent.id ?? "";
  env.PAPERCLIP_AGENT_NAME = input.agent.name;
  env.PAPERCLIP_COMPANY_ID = input.agent.companyId;
  env.PAPERCLIP_ISSUE_ID = input.issue?.id ?? "";
  env.PAPERCLIP_ISSUE_IDENTIFIER = input.issue?.identifier ?? "";
  env.PAPERCLIP_ISSUE_TITLE = input.issue?.title ?? "";
  env.PAPERCLIP_ISSUE_WORK_MODE = input.issue?.workMode ?? "";
  return env;
}

function quoteShellArg(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// BLO-59765: async so an MDS stall on /paperclip does not block the event loop (sync access(2)).
async function pathExists(p: string) {
  return fs.access(p).then(() => true, () => false);
}

async function resolveRepoManagedWorkspaceCommand(command: string, repoRoot: string) {
  const patterns = [
    /^(?<prefix>(?:bash|sh|zsh)\s+)(?<quote>["']?)(?<relative>\.\/[^"'\s]+)\k<quote>(?<suffix>(?:\s.*)?)$/s,
    /^(?<quote>["']?)(?<relative>\.\/[^"'\s]+)\k<quote>(?<suffix>(?:\s.*)?)$/s,
  ];

  for (const pattern of patterns) {
    const match = command.match(pattern);
    if (!match?.groups) continue;

    const relativePath = match.groups.relative;
    const repoManagedPath = path.join(repoRoot, relativePath.slice(2));
    if (!(await pathExists(repoManagedPath))) continue;

    const prefix = match.groups.prefix ?? "";
    const suffix = match.groups.suffix ?? "";
    return `${prefix}${quoteShellArg(repoManagedPath)}${suffix}`;
  }

  return command;
}

async function runWorkspaceCommand(input: {
  command: string;
  resolvedCommand?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  label: string;
}) {
  const shell = resolveShell();
  const proc = await executeProcess({
    command: shell,
    args: ["-c", input.resolvedCommand ?? input.command],
    cwd: input.cwd,
    env: input.env,
  });
  if (proc.code === 0) return;

  const details = [proc.stderr.trim(), proc.stdout.trim()].filter(Boolean).join("\n");
  throw new Error(
    details.length > 0
      ? `${input.label} failed: ${details}`
      : `${input.label} failed with exit code ${proc.code ?? -1}`,
  );
}

async function recordGitOperation(
  recorder: WorkspaceOperationRecorder | null | undefined,
  input: {
    phase: WorkspaceOperationPhase;
    args: string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    metadata?: Record<string, unknown> | null;
    successMessage?: string | null;
    failureLabel?: string | null;
  },
): Promise<string> {
  if (!recorder) {
    return runGit(input.args, input.cwd, {
      env: input.env,
      timeoutMs: input.timeoutMs,
    });
  }

  let stdout = "";
  let stderr = "";
  let code: number | null = null;
  let timedOut = false;
  await recorder.recordOperation({
    phase: input.phase,
    // Display stays the plain `git <args>` the operator would recognise; only
    // the spawned binary is pinned past the egress wrapper. See
    // `resolveServerGitInvocation`.
    command: formatCommandForDisplay("git", input.args),
    cwd: input.cwd,
    metadata: input.metadata ?? null,
    run: async () => {
      const result = await executeServerGit(input.args, input.cwd, { env: input.env, timeoutMs: input.timeoutMs });
      stdout = result.stdout;
      stderr = result.stderr;
      code = result.code;
      timedOut = result.timedOut;
      return {
        status: result.code === 0 && !result.timedOut ? "succeeded" : "failed",
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        system: result.code === 0 ? input.successMessage ?? null : null,
        metadata:
          result.timedOut || result.stdoutTruncated || result.stderrTruncated
            ? {
                timedOut: result.timedOut,
                timeoutMs: input.timeoutMs ?? null,
                stdoutTruncated: result.stdoutTruncated,
                stderrTruncated: result.stderrTruncated,
                stdoutBytes: result.stdoutBytes,
                stderrBytes: result.stderrBytes,
              }
            : null,
      };
    },
  });

  if (timedOut) {
    throw new GitCommandTimeoutError(
      `${input.failureLabel ?? `git ${input.args.join(" ")}`} timed out after ${input.timeoutMs}ms`,
    );
  }

  if (code !== 0) {
    const details = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
    throw new Error(
      details.length > 0
        ? `${input.failureLabel ?? `git ${input.args.join(" ")}`} failed: ${details}`
        : `${input.failureLabel ?? `git ${input.args.join(" ")}`} failed with exit code ${code ?? -1}`,
    );
  }
  return stdout.trim();
}

async function recordWorkspaceCommandOperation(
  recorder: WorkspaceOperationRecorder | null | undefined,
  input: {
    phase: "workspace_provision" | "workspace_teardown";
    command: string;
    resolvedCommand?: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    label: string;
    metadata?: Record<string, unknown> | null;
    successMessage?: string | null;
  },
) {
  if (!recorder) {
    await runWorkspaceCommand(input);
    return null;
  }

  let stdout = "";
  let stderr = "";
  let code: number | null = null;
  const operation = await recorder.recordOperation({
    phase: input.phase,
    command: input.command,
    cwd: input.cwd,
    metadata: input.metadata ?? null,
    run: async () => {
      const shell = resolveShell();
      const result = await executeProcess({
        command: shell,
        args: ["-c", input.resolvedCommand ?? input.command],
        cwd: input.cwd,
        env: input.env,
      });
      stdout = result.stdout;
      stderr = result.stderr;
      code = result.code;
      return {
        status: result.code === 0 ? "succeeded" : "failed",
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        system: result.code === 0 ? input.successMessage ?? null : null,
        metadata:
          result.stdoutTruncated || result.stderrTruncated
            ? {
                stdoutTruncated: result.stdoutTruncated,
                stderrTruncated: result.stderrTruncated,
                stdoutBytes: result.stdoutBytes,
                stderrBytes: result.stderrBytes,
              }
            : null,
      };
    },
  });

  if (code === 0) return operation;

  const details = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
  throw new Error(
    details.length > 0
      ? `${input.label} failed: ${details}`
      : `${input.label} failed with exit code ${code ?? -1}`,
  );
}

/**
 * Stamp the running agent's git author identity onto a checkout that is about to
 * be handed to a run, and return the warning (if any) as an array ready to merge
 * into a `RealizedExecutionWorkspace.warnings` list (BLO-23894).
 *
 * This exists for the `project_primary` strategy, which does not go through
 * `provisionExecutionWorktree`: it runs the agent directly in the base checkout
 * (or, on the persisted path, in a recorded/rebound one). That strategy is the
 * *default* -- `asString(rawStrategy.type, "project_primary")` -- so leaving it
 * unstamped would leave the most common configuration exhibiting exactly the
 * defect this change is meant to close.
 *
 * Never throws: `ensureCheckoutGitIdentity` reports failures as a warning, and a
 * checkout that could not be stamped is still a usable checkout.
 */
async function stampCheckoutIdentity(
  cwd: string | null | undefined,
  agent: ExecutionWorkspaceAgentRef,
): Promise<string[]> {
  const identity = await ensureCheckoutGitIdentity({ cwd, agent });
  return identity.warning ? [identity.warning] : [];
}

/**
 * Final step of every worktree realization path: attempt the compatibility
 * checkout stamp (BLO-23894), then run the configured provision command if
 * there is one. Linked worktrees deliberately skip the local-config write
 * because it would mutate the common repository; the provision command and the
 * later adapter invocation receive the authoritative per-run GIT_* environment.
 *
 * Identity is applied here rather than at the four `git worktree add` call sites
 * because this function is the one thing all of them funnel through -- the
 * create, the attach-existing-branch fallback, the reuse-existing-worktree path,
 * and the persisted-workspace restore. It also must not be applied at the `add`
 * sites: their cwd is `repoRoot`, so a `git config` scoped off it would land in
 * the wrong repository.
 *
 * Returns warnings rather than throwing them: a checkout that cannot be stamped
 * is still a usable checkout, and taking the run down over it would be worse
 * than a misattributed commit.
 */
async function provisionExecutionWorktree(input: {
  strategy: Record<string, unknown>;
  base: ExecutionWorkspaceInput;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  created: boolean;
  recorder?: WorkspaceOperationRecorder | null;
}): Promise<string[]> {
  const identity = await ensureCheckoutGitIdentity({
    cwd: input.worktreePath,
    agent: input.agent,
  });
  const warnings = identity.warning ? [identity.warning] : [];

  const provisionCommand = asString(input.strategy.provisionCommand, "").trim();
  if (!provisionCommand) return warnings;
  const resolvedProvisionCommand = await resolveRepoManagedWorkspaceCommand(provisionCommand, input.repoRoot);

  await recordWorkspaceCommandOperation(input.recorder, {
    phase: "workspace_provision",
    command: provisionCommand,
    resolvedCommand: resolvedProvisionCommand,
    cwd: input.worktreePath,
    env: buildWorkspaceCommandEnv({
      base: input.base,
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      branchName: input.branchName,
      issue: input.issue,
      agent: input.agent,
      created: input.created,
    }),
    label: `Execution workspace provision command "${provisionCommand}"`,
    metadata: {
      repoRoot: input.repoRoot,
      worktreePath: input.worktreePath,
      branchName: input.branchName,
      created: input.created,
      resolvedCommand: resolvedProvisionCommand === provisionCommand ? null : resolvedProvisionCommand,
    },
    successMessage: `Provisioned workspace at ${input.worktreePath}\n`,
  });
  return warnings;
}

function buildExecutionWorkspaceCleanupEnv(input: {
  workspace: {
    cwd: string | null;
    providerRef: string | null;
    branchName: string | null;
    repoUrl: string | null;
    baseRef: string | null;
    projectId: string | null;
    projectWorkspaceId: string | null;
    sourceIssueId: string | null;
  };
  projectWorkspaceCwd?: string | null;
}) {
  const env: NodeJS.ProcessEnv = sanitizeRuntimeServiceBaseEnv(process.env);
  env.PAPERCLIP_WORKSPACE_CWD = input.workspace.cwd ?? "";
  env.PAPERCLIP_WORKSPACE_PATH = input.workspace.cwd ?? "";
  env.PAPERCLIP_WORKSPACE_WORKTREE_PATH =
    input.workspace.providerRef ?? input.workspace.cwd ?? "";
  env.PAPERCLIP_WORKSPACE_BRANCH = input.workspace.branchName ?? "";
  env.PAPERCLIP_WORKSPACE_BASE_CWD = input.projectWorkspaceCwd ?? "";
  env.PAPERCLIP_WORKSPACE_REPO_ROOT = input.projectWorkspaceCwd ?? "";
  env.PAPERCLIP_WORKSPACE_REPO_URL = input.workspace.repoUrl ?? "";
  env.PAPERCLIP_WORKSPACE_REPO_REF = input.workspace.baseRef ?? "";
  env.PAPERCLIP_PROJECT_ID = input.workspace.projectId ?? "";
  env.PAPERCLIP_PROJECT_WORKSPACE_ID = input.workspace.projectWorkspaceId ?? "";
  env.PAPERCLIP_ISSUE_ID = input.workspace.sourceIssueId ?? "";
  return env;
}

async function resolveGitRepoRootForWorkspaceCleanup(
  worktreePath: string,
  projectWorkspaceCwd: string | null,
): Promise<string | null> {
  if (projectWorkspaceCwd) {
    const resolvedProjectWorkspaceCwd = path.resolve(projectWorkspaceCwd);
    // Bounded: the project checkout can sit on the same wedged mount as the
    // worktree, and spawn's chdir into it would otherwise never return.
    const gitDir = await runGit(["rev-parse", "--git-common-dir"], resolvedProjectWorkspaceCwd, {
      timeoutMs: WORKTREE_RECLAIM_GIT_TIMEOUT_MS,
    }).catch(() => null);
    if (gitDir) {
      const resolvedGitDir = path.resolve(resolvedProjectWorkspaceCwd, gitDir);
      return path.dirname(resolvedGitDir);
    }
  }

  const gitDir = await runGit(["rev-parse", "--git-common-dir"], worktreePath, {
    timeoutMs: WORKTREE_RECLAIM_GIT_TIMEOUT_MS,
  }).catch(() => null);
  if (!gitDir) return null;
  const resolvedGitDir = path.resolve(worktreePath, gitDir);
  return path.dirname(resolvedGitDir);
}

// Kept out of realizeExecutionWorkspace's non-worktree branch on purpose: that
// branch is the identity seam for the default strategy, and
// git-checkout-identity.test.ts asserts the stampCheckoutIdentity call stays
// within a fixed window of the branch head. Inlining this logic pushes it out.
async function rebindProjectPrimaryToManagedCheckout(input: {
  base: ExecutionWorkspaceInput;
  agent: ExecutionWorkspaceAgentRef;
  recorder: WorkspaceOperationRecorder | null;
  warnings: string[];
}): Promise<RealizedExecutionWorkspace | null> {
  const expectedRepoUrl = asString(input.base.repoUrl, "").trim();
  const projectId = asString(input.base.projectId, "").trim();
  const companyId = asString(input.agent.companyId, "").trim();
  const managedCwd = expectedRepoUrl && projectId && companyId
    ? await findVerifiedManagedProjectPrimaryCheckout({
        companyId,
        projectId,
        expectedRepoUrl,
        currentCwd: input.base.baseCwd,
        warnings: input.warnings,
      })
    : null;
  if (!managedCwd) {
    await validateProjectPrimaryRepoOrigin({
      cwd: input.base.baseCwd,
      expectedRepoUrl,
      managedUnusable: input.warnings[0] ?? null,
    });
    return null;
  }
  const submoduleWarnings = await ensureGitSubmodulesReady({
    cwd: managedCwd,
    recorder: input.recorder,
  });
  return {
    ...input.base,
    baseCwd: managedCwd,
    cwd: managedCwd,
    strategy: "project_primary",
    branchName: null,
    worktreePath: null,
    warnings: [
      `Rebound stale project_primary cwd "${input.base.baseCwd}" to managed checkout "${managedCwd}".`,
      ...submoduleWarnings,
      ...(await stampCheckoutIdentity(managedCwd, input.agent)),
    ],
    created: false,
    baseRefSha: null,
  };
}

export async function realizeExecutionWorkspace(input: {
  db?: Db | null;
  base: ExecutionWorkspaceInput;
  config: Record<string, unknown>;
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  executionWorkspaceId?: string | null;
  heartbeatRunId?: string | null;
  enableWorkspaceBranchReconcileForward?: boolean;
  enableWorkspaceDirtyQuarantineRepair?: boolean;
  recorder?: WorkspaceOperationRecorder | null;
  /** Called before an existing or new worktree path is touched. Throws to defer the run. */
  claimWorktree?: (worktreePath: string, mustExist?: boolean) => Promise<void>;
  /** Called with the computed branch before its worktree path is reused or created; throws to defer the run. */
  claimBranch?: (branchName: string) => Promise<void>;
}): Promise<RealizedExecutionWorkspace> {
  const rawStrategy = parseObject(input.config.workspaceStrategy);
  const strategyType = asString(rawStrategy.type, "project_primary");
  if (strategyType !== "git_worktree") {
    // The base checkout can itself be, or sit inside, a worktree the collector removes.
    await input.claimWorktree?.(input.base.baseCwd, true);
    const baseIsGitCheckout = await isGitCheckout(input.base.baseCwd);
    const warnings: string[] = [];
    if (input.base.source === "project_primary" && baseIsGitCheckout) {
      const rebound = await rebindProjectPrimaryToManagedCheckout({
        base: input.base,
        agent: input.agent,
        recorder: input.recorder ?? null,
        warnings,
      });
      if (rebound) return rebound;
    }
    if (baseIsGitCheckout) {
      warnings.push(...await ensureGitSubmodulesReady({
        cwd: input.base.baseCwd,
        recorder: input.recorder ?? null,
      }));
    }
    // The default strategy runs the agent directly in the base checkout, so this
    // is the identity seam for it — there is no worktree funnel on this path.
    const identityWarnings = await stampCheckoutIdentity(input.base.baseCwd, input.agent);
    return {
      ...input.base,
      strategy: "project_primary",
      cwd: input.base.baseCwd,
      branchName: null,
      worktreePath: null,
      warnings: [...warnings, ...identityWarnings],
      created: false,
      baseRefSha: null,
    };
  }

  const repoRoot = await resolveGitOwnerRepoRoot(input.base.baseCwd);
  const branchTemplate = asString(rawStrategy.branchTemplate, "{{issue.identifier}}-{{slug}}");
  const renderedBranch = renderWorkspaceTemplate(branchTemplate, {
    issue: input.issue,
    agent: input.agent,
    projectId: input.base.projectId,
    repoRef: input.base.repoRef,
  });
  // BLO-31281: write-time validation only guards NEW config. A template
  // persisted before that validation existed still renders here, and the
  // failure is invisible — `applyIssueIdentifierToBranchName` prefixes the
  // issue identifier below, so the branch looks plausible while the template
  // contributes nothing but a constant literal.
  //
  // Warn, do NOT repair. The worktree path is derived from the branch name, so
  // silently re-rendering it would point this issue at a different directory
  // and orphan the existing worktree along with any uncommitted work in it.
  const branchTemplateWarnings = collectBranchTemplateProblems(branchTemplate).map(
    (problem) =>
      `Execution workspace ${problem} It rendered to "${renderedBranch}". Existing worktrees are `
      + `left untouched; correct workspaceStrategy.branchTemplate to change future branch names.`,
  );
  // Both git_worktree return shapes below (reuse and create) must surface these.
  // Composing every warning list through one helper keeps that guarantee in a
  // single place: this ticket is about a silent no-op, so the mitigation for it
  // must not itself be droppable by a later refactor that edits one of the two
  // arrays and not the other.
  const composeWarnings = (...groups: Array<readonly string[]>): string[] => [
    ...branchTemplateWarnings,
    ...groups.flat(),
  ];
  // Option (A) (BLO-9117): process-enforce the issue identifier into the branch
  // name so a merged PR reliably ref-links at merge time. See
  // applyIssueIdentifierToBranchName.
  //
  // BLO-19063: then, under `runScope: "per_run"`, append a run token so two
  // concurrent runs of this issue land in different trees instead of sharing
  // one. Applied after the identifier step, and handed the identifier so its
  // length clamp can re-anchor rather than truncate it (BLO-23144) — ordering
  // alone only protects an identifier that sits at the front.
  let branchName = applyRunScopeToBranchName(
    applyIssueIdentifierToBranchName(renderedBranch, input.issue?.identifier ?? null),
    resolveExecutionWorkspaceRunScope(rawStrategy.runScope),
    input.heartbeatRunId ?? null,
    input.issue?.identifier ?? null,
  );
  const configuredParentDir = asString(rawStrategy.worktreeParentDir, "");
  const worktreeParentDir = configuredParentDir
    ? resolveConfiguredPath(configuredParentDir, repoRoot)
    : path.join(repoRoot, REPO_MANAGED_WORKTREES_SUBPATH);
  let pendingForwardBranchReconcile: PendingForwardBranchReconcile | null = null;
  const configuredBaseRef = typeof rawStrategy.baseRef === "string" && rawStrategy.baseRef.length > 0
    ? rawStrategy.baseRef
    : input.base.repoRef ?? null;
  const { baseRef, warnings: baseRefreshWarnings, sha: currentBaseRefSha } = await resolveConfiguredBaseRef(
    repoRoot,
    configuredBaseRef,
    input.base.repoRef?.trim() || null,
  );

  const worktreePath = await resolveContainedWorktreePath(repoRoot, path.join(worktreeParentDir, branchName));
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });

  async function reuseExistingWorktree(reusablePath: string, effectiveBranchName = branchName, extraWarnings: string[] = []) {
    const refresh = currentBaseRefSha
      ? await refreshUnstartedWorktreeToBase({
          repoRoot,
          worktreePath: reusablePath,
          branchName: effectiveBranchName,
          baseRef,
          currentBaseRefSha,
          recorder: input.recorder ?? null,
        })
      : { refreshed: false, baseRefSha: null };
    const baseDrift = await inspectExecutionWorkspaceBaseDrift({
      repoRoot,
      worktreePath: reusablePath,
      branchName,
      baseRef,
      recordedBaseRefSha: null,
      skipRefresh: true,
    });
    if (input.recorder) {
      await input.recorder.recordOperation({
        phase: "worktree_prepare",
        cwd: repoRoot,
        metadata: {
          repoRoot,
          worktreePath: reusablePath,
          branchName: effectiveBranchName,
          baseRef,
          currentBaseRefSha: baseDrift.currentBaseRefSha,
          branchBaseRefSha: baseDrift.branchBaseRefSha,
          created: false,
          reused: true,
        },
        run: async () => ({
          status: "succeeded",
          exitCode: 0,
          system: `Reused existing git worktree at ${reusablePath}\n`,
        }),
      });
    }
    // Re-stamp on reuse so a worktree created before ownership tracking (or one
    // whose lock was dropped) is adopted rather than left collectable.
    const reuseOwnershipWarnings = await stampGitWorktreeOwnership({
      repoRoot,
      worktreePath: reusablePath,
      branchName: effectiveBranchName,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      runId: input.heartbeatRunId ?? null,
    });
    const submoduleWarnings = await ensureGitSubmodulesReady({
      cwd: reusablePath,
      recorder: input.recorder ?? null,
    });
    const identityWarnings = await provisionExecutionWorktree({
      strategy: rawStrategy,
      base: input.base,
      repoRoot,
      worktreePath: reusablePath,
      branchName: effectiveBranchName,
      issue: input.issue,
      agent: input.agent,
      created: false,
      recorder: input.recorder ?? null,
    });
    return {
      ...input.base,
      repoRef: baseRef,
      strategy: "git_worktree" as const,
      cwd: reusablePath,
      branchName: effectiveBranchName,
      worktreePath: reusablePath,
      warnings: composeWarnings(
        await readRecoveryWarnings(repoRoot, effectiveBranchName, baseRef),
        extraWarnings,
        baseRefreshWarnings,
        baseDrift.warnings,
        reuseOwnershipWarnings,
        submoduleWarnings,
        identityWarnings,
      ),
      created: false,
      baseRefSha: refresh.baseRefSha ?? baseDrift.branchBaseRefSha ?? baseDrift.currentBaseRefSha,
      pendingForwardBranchReconcile,
    };
  }

  async function validateReusableWorktree(reusablePath: string) {
    const validate = () => validateLinkedGitWorktree({
      repoRoot,
      worktreePath: reusablePath,
      expectedBranchName: branchName,
    }).catch(nullIfGitAnswered);
    let validation = await validate();
    // BLO-49622: re-link a husk whose registration survives, then re-validate.
    if (validation && !validation.valid && validation.reasonCode === "wrong_repository_root"
      && await relinkHuskGitWorktree(repoRoot, reusablePath)) {
      validation = await validate();
    }
    if (validation && !validation.valid && validation.reasonCode === "branch_mismatch") {
      const coherence = await ensureGitWorktreeBranchCoherent({
        db: input.db ?? null,
        repoRoot,
        worktreePath: reusablePath,
        expectedBranchName: branchName,
        actualBranchName: validation.actualBranchName ?? null,
        sourceIssue: input.issue,
        executionWorkspaceId: null,
        heartbeatRunId: input.heartbeatRunId ?? null,
        enableWorkspaceBranchReconcileForward: input.enableWorkspaceBranchReconcileForward === true,
        enableWorkspaceDirtyQuarantineRepair: input.enableWorkspaceDirtyQuarantineRepair === true,
        reconcileOperationPhase: "worktree_prepare",
        recorder: input.recorder ?? null,
        baseRef,
      });
      const effectiveBranchName = coherence.branchName ?? branchName;
      if (coherence.reconciledForward) {
        branchName = effectiveBranchName;
        pendingForwardBranchReconcile = coherence.pendingForwardBranchReconcile ?? null;
      }
      const nextValidation = await validateLinkedGitWorktree({
        repoRoot,
        worktreePath: reusablePath,
        expectedBranchName: effectiveBranchName,
      }).catch(nullIfGitAnswered);
      return {
        validation: nextValidation,
        branchName: effectiveBranchName,
        warnings: coherence.warnings,
      };
    }
    return { validation, branchName, warnings: [] };
  }

  await input.claimWorktree?.(worktreePath);
  // Claimed first, so a second run on this branch cannot reconcile, prune or re-add the path under this one.
  await input.claimBranch?.(branchName);
  const existingWorktree = await directoryExists(worktreePath);
  if (existingWorktree) {
    const reusable = await validateReusableWorktree(worktreePath);
    if (reusable.validation?.valid) {
      return await reuseExistingWorktree(worktreePath, reusable.branchName, reusable.warnings);
    }
    const validation = reusable.validation;
    const reason = validation && !validation.valid ? ` (${validation.reason})` : "";
    throw new Error(`Configured worktree path "${worktreePath}" already exists and is not a reusable git worktree${reason}.`);
  }

  // A locked registration whose directory is gone fails both the branch lookup and `worktree add` below.
  const pruneOwnStale = async (stalePath: string, lockedOnly: boolean) => {
    const outcome = await pruneOwnStaleGitWorktree({
      ...gitWorktreeOwnershipContext(repoRoot),
      worktreePath: stalePath,
      lockedOnly,
      token: {
        branchName,
        executionWorkspaceId: input.executionWorkspaceId ?? null,
        runId: input.heartbeatRunId ?? null,
      },
      isRunLive: async (runId) => {
        if (!input.db) return false;
        // A run that ended can still have a live K8s Job: an unreleased reservation says so (BLO-21602).
        const unreleased = input.db
          .select({ id: externalRuntimeReservations.id })
          .from(externalRuntimeReservations)
          .where(and(eq(externalRuntimeReservations.runId, heartbeatRuns.id), isNull(externalRuntimeReservations.releasedAt)));
        const live = await input.db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.id, runId),
            or(notInArray(heartbeatRuns.status, TERMINAL_HEARTBEAT_RUN_STATUS_VALUES), exists(unreleased)),
          ));
        return live.length > 0;
      },
    });
    // A declined cleanup is followed by a git error that does not say why.
    for (const warning of outcome.warnings) logger.warn({ worktreePath: stalePath, branchName }, warning);
    return outcome.removed;
  };
  await pruneOwnStale(worktreePath, false);

  let registeredBranchWorktree = await findRegisteredGitWorktreeByBranch(repoRoot, branchName);
  // Claimed before it is looked at or cleaned up.
  if (registeredBranchWorktree) await input.claimWorktree?.(registeredBranchWorktree);
  // The branch can be registered off the computed path, e.g. after `worktreeParentDir` changed. Only our lock,
  // below a worktree directory, shows that entry is ours: agent pods share `.git` and can hold worktrees unseen here.
  if (registeredBranchWorktree && registeredBranchWorktree !== worktreePath
    && await resolveContainedWorktreePath(repoRoot, registeredBranchWorktree).then(() => true, () => false)
    && !await directoryExists(registeredBranchWorktree)
    && await pruneOwnStale(registeredBranchWorktree, true)) {
    registeredBranchWorktree = null;
  }
  if (registeredBranchWorktree) {
    const reusable = await validateReusableWorktree(registeredBranchWorktree);
    if (reusable.validation?.valid) {
      return await reuseExistingWorktree(registeredBranchWorktree, reusable.branchName, reusable.warnings);
    }
    // Removed between the list and the claim: no longer registered, so create it again below.
    // A failed list proves nothing, so it keeps the refusal.
    const entries = await listRegisteredGitWorktrees(repoRoot);
    if (!entries || findGitWorktreeEntryByBranch(entries, branchName)) {
      const validation = reusable.validation;
      const reason = validation && !validation.valid ? ` (${validation.reason})` : "";
      throw new Error(`Registered worktree for branch "${branchName}" at "${registeredBranchWorktree}" is not reusable${reason}.`);
    }
  }

  // `add -b` would recreate a branch only a remote carries from base, without its commits.
  if (!await resolveBaseRefSha(repoRoot, `refs/heads/${branchName}`)) {
    // A record left by a `git branch` that created nothing would describe whatever is created now.
    await runGit(["config", "--unset", recoveredFromKey(branchName)], repoRoot).catch(() => null);
    const remoteRefs = await listRemoteBranchRefs(repoRoot, branchName);
    if (remoteRefs.length > 1) {
      throw conflict(
        `Cannot create ${worktreePath}: branch "${branchName}" has no local copy but exists as ${remoteRefs.join(", ")}. ` +
          `Create it from the one to keep (git branch ${branchName} <ref>), then retry.`,
      );
    }
    if (remoteRefs.length === 1) {
      // Recorded before the branch exists, so no later failure can lose it. `git branch -d` drops it too.
      const sha = await resolveBaseRefSha(repoRoot, remoteRefs[0]!);
      await runGit(["config", recoveredFromKey(branchName), `${remoteRefs[0]} at ${formatShortSha(sha)}`], repoRoot);
      // The `add -b` below then reports "already exists" and attaches this branch.
      await recordGitOperation(input.recorder, {
        phase: "worktree_prepare",
        args: ["branch", branchName, remoteRefs[0]!],
        cwd: repoRoot,
        metadata: { repoRoot, branchName, remoteRef: remoteRefs[0] },
        successMessage: `Created branch ${branchName} from ${remoteRefs[0]}\n`,
        failureLabel: `git branch ${branchName}`,
      }).catch((error) => {
        // A concurrent preparation can create it first.
        if (!gitErrorIncludes(error, "already exists")) throw error;
      });
    }
  }

  let createdBaseRefSha = currentBaseRefSha;
  try {
    await assertWorktreePathUnchanged(repoRoot, worktreePath);
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: ["worktree", "add", "-b", branchName, worktreePath, baseRef],
      cwd: repoRoot,
      metadata: {
        repoRoot,
        worktreePath,
        branchName,
        baseRef,
        baseRefSha: currentBaseRefSha,
        created: true,
      },
      successMessage: `Created git worktree at ${worktreePath}\n`,
      failureLabel: `git worktree add ${worktreePath}`,
    });
    // Not `currentBaseRefSha`: a fetch can move `baseRef` between that read and the add.
    createdBaseRefSha = await resolveBaseRefSha(worktreePath, "HEAD").catch(() => null) ?? currentBaseRefSha;
  } catch (error) {
    if (gitErrorIncludes(error, "invalid reference")) {
      throw new WorkspaceBaseRefUnresolvableError(
        `Base ref "${baseRef}" does not resolve in ${repoRoot}, so git worktree add cannot create ${worktreePath}. ` +
          `Set the project's workspaceStrategy.baseRef or the workspace's repoRef to a branch that exists in this repository.`,
      );
    }
    if (!gitErrorIncludes(error, "already exists")) {
      throw error;
    }
    try {
      await assertWorktreePathUnchanged(repoRoot, worktreePath);
      await recordGitOperation(input.recorder, {
        phase: "worktree_prepare",
        args: ["worktree", "add", worktreePath, branchName],
        cwd: repoRoot,
        metadata: {
          repoRoot,
          worktreePath,
          branchName,
          baseRef,
          baseRefSha: currentBaseRefSha,
          created: false,
          reusedExistingBranch: true,
        },
        successMessage: `Attached existing branch ${branchName} at ${worktreePath}\n`,
        failureLabel: `git worktree add ${worktreePath}`,
      });
      // An attached branch need not contain the current base tip.
      // By SHA: a literal `HEAD` base would otherwise mean this worktree's own HEAD.
      createdBaseRefSha = await runGit(["merge-base", "HEAD", currentBaseRefSha ?? baseRef], worktreePath)
        .catch(() => currentBaseRefSha);
    } catch (attachError) {
      if (!isBranchAlreadyRegisteredError(attachError)) {
        throw attachError;
      }
      const reusablePath = await findRegisteredGitWorktreeByBranch(repoRoot, branchName);
      if (!reusablePath || !await isGitCheckout(reusablePath)) {
        throw attachError;
      }
      await input.claimWorktree?.(reusablePath, true);
      return await reuseExistingWorktree(reusablePath);
    }
  }
  // Claim the registration before any long-running provisioning: until the lock
  // exists, a concurrent run's prune can still collect this worktree.
  const ownershipWarnings = await stampGitWorktreeOwnership({
    repoRoot,
    worktreePath,
    branchName,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    runId: input.heartbeatRunId ?? null,
  });
  const submoduleWarnings = await ensureGitSubmodulesReady({
    cwd: worktreePath,
    recorder: input.recorder ?? null,
  });
  const identityWarnings = await provisionExecutionWorktree({
    strategy: rawStrategy,
    base: input.base,
    repoRoot,
    worktreePath,
    branchName,
    issue: input.issue,
    agent: input.agent,
    created: true,
    recorder: input.recorder ?? null,
  });

  return {
    ...input.base,
    repoRef: baseRef,
    strategy: "git_worktree",
    cwd: worktreePath,
    branchName,
    worktreePath,
    warnings: composeWarnings(
      await readRecoveryWarnings(repoRoot, branchName, baseRef),
      baseRefreshWarnings,
      ownershipWarnings,
      submoduleWarnings,
      identityWarnings,
    ),
    created: true,
    baseRefSha: createdBaseRefSha,
  };
}

export async function ensurePersistedExecutionWorkspaceAvailable(input: {
  db?: Db | null;
  base: ExecutionWorkspaceInput;
  workspace: {
    id?: string | null;
    mode: string | null | undefined;
    strategyType: string | null | undefined;
    cwd: string | null | undefined;
    providerRef: string | null | undefined;
    projectId: string | null | undefined;
    projectWorkspaceId: string | null | undefined;
    repoUrl: string | null | undefined;
    baseRef: string | null | undefined;
    branchName: string | null | undefined;
    metadata?: Record<string, unknown> | null;
    config?: {
      provisionCommand?: string | null;
    } | null;
  };
  issue: ExecutionWorkspaceIssueRef | null;
  agent: ExecutionWorkspaceAgentRef;
  heartbeatRunId?: string | null;
  enableWorkspaceBranchReconcileForward?: boolean;
  enableWorkspaceDirtyQuarantineRepair?: boolean;
  recorder?: WorkspaceOperationRecorder | null;
  // The strategy's `baseRef`, read only when the branch is recreated and the recorded base is unset or gone.
  strategyBaseRef?: string | null;
  // Called before the branch is recreated: after any later throw, a retry reuses the worktree and never re-detects.
  onBaseRefRedetected?: (baseRef: string, previousBaseRef: string | null) => Promise<unknown>;
  // Stores the commit the worktree was cut from or reset to. Called before a branch is recreated, for the
  // same reason: a retry reports the recorded SHA.
  onBaseShaChanged?: (snapshot: { baseRef: string | null; resolvedSha: string }) => Promise<unknown>;
}): Promise<RealizedExecutionWorkspace | null> {
  const cwd = asString(input.workspace.cwd ?? input.workspace.providerRef, "").trim();
  if (!cwd) return null;

  const strategy = input.workspace.strategyType === "git_worktree" ? "git_worktree" : "project_primary";
  const realized: RealizedExecutionWorkspace = {
    baseCwd: input.base.baseCwd,
    source: input.workspace.mode === "shared_workspace" ? "project_primary" : "task_session",
    projectId: input.workspace.projectId ?? input.base.projectId,
    workspaceId: input.workspace.projectWorkspaceId ?? input.base.workspaceId,
    repoUrl: input.workspace.repoUrl ?? input.base.repoUrl,
    repoRef: input.workspace.baseRef ?? input.base.repoRef,
    strategy,
    cwd,
    branchName: input.workspace.branchName ?? null,
    worktreePath: strategy === "git_worktree" ? (input.workspace.providerRef ?? cwd) : null,
    warnings: [],
    created: false,
    baseRefSha: readRecordedBaseRefSha(input.workspace.metadata),
  };
  const provisionCommand = asString(input.workspace.config?.provisionCommand, "").trim();

  if (strategy !== "git_worktree") {
    const repoUrl = asString(input.workspace.repoUrl ?? input.base.repoUrl, "").trim();
    if (input.workspace.mode === "shared_workspace") {
      const cwdGitProbe = await probeGitCheckout(cwd);
      const cwdIsGitCheckout = cwdGitProbe.state === "checkout";
      const projectId = asString(input.workspace.projectId ?? input.base.projectId, "").trim();
      const companyId = asString(input.agent.companyId, "").trim();
      const managedCwd = repoUrl && projectId && companyId
        ? await findVerifiedManagedProjectPrimaryCheckout({
            companyId,
            projectId,
            expectedRepoUrl: repoUrl,
            currentCwd: cwd,
            warnings: realized.warnings,
          })
        : null;
      if (managedCwd) {
        const submoduleWarnings = await ensureGitSubmodulesReady({
          cwd: managedCwd,
          recorder: input.recorder ?? null,
        });
        return {
          ...realized,
          cwd: managedCwd,
          baseCwd: managedCwd,
          warnings: [
            `Rebound stale shared workspace cwd "${cwd}" to managed checkout "${managedCwd}".`,
            ...submoduleWarnings,
            ...(await stampCheckoutIdentity(managedCwd, input.agent)),
          ],
        };
      }
      const managedUnusable = realized.warnings[0] ?? null;
      if (cwdIsGitCheckout) {
        await validateProjectPrimaryRepoOrigin({ cwd, expectedRepoUrl: repoUrl, managedUnusable });
      } else if (repoUrl && projectId && companyId) {
        // PEN-3633: this branch never read `repoUrl` — it is reached solely
        // because the git probe did not return a checkout — so the refusal
        // states the condition it actually tested instead of describing a
        // repo-identity mismatch it never evaluated. The error type is
        // deliberately unchanged: heartbeat.ts routes on
        // `WorkspaceRepoMismatchError`, and re-classifying it here would move
        // this failure's wake policy as a side effect.
        const probeReason = cwdGitProbe.reason ?? "no diagnostic available";
        throw new WorkspaceRepoMismatchError(
          // PEN-3633 item 3: same shared-marker rule as the origin refusal above.
          [
            formatGitProbeRefusal({
              state: cwdGitProbe.state === "not_a_checkout" ? "not_a_checkout" : "indeterminate",
              cwd,
              probeReason,
            }),
            managedUnusable,
          ].filter(Boolean).join(" "),
        );
      }
    }
    if (!await directoryExists(cwd)) {
      return null;
    }
    // Persisted `project_primary` reuse: the recorded cwd is handed straight to
    // the run, so this is the last chance to stamp it (BLO-23894).
    return {
      ...realized,
      warnings: [...realized.warnings, ...(await stampCheckoutIdentity(cwd, input.agent))],
    };
  }
  const repoRoot = await runGit(["rev-parse", "--show-toplevel"], input.base.baseCwd);
  if (realized.branchName) realized.branchName = await resolveRecordedBranchName(repoRoot, realized.branchName);
  const recordedBaseRefSha = readRecordedBaseRefSha(input.workspace.metadata);
  if (await directoryExists(cwd)) {
    // A recorded `HEAD` means "detect" (BLO-64470): literal `HEAD` is never fetched, and the worktree's
    // own `HEAD` makes a drift check against it meaningless.
    const redetected = input.workspace.baseRef === "HEAD"
      ? await resolveAuthoritativeBaseRef(repoRoot, null)
      : null;
    if (redetected) realized.repoRef = redetected.baseRef;
    const reuseBaseRef = redetected
      ? (redetected.baseRef === "HEAD" ? null : redetected.baseRef)
      : input.workspace.baseRef ?? input.base.repoRef ?? null;
    const reuseWorktreePath = realized.worktreePath ?? cwd;
    const repairWarnings: string[] = [];
    if (await isGitCheckout(reuseWorktreePath)) {
      const coherence = await ensureGitWorktreeBranchCoherent({
        db: input.db ?? null,
        repoRoot,
        worktreePath: reuseWorktreePath,
        expectedBranchName: realized.branchName,
        sourceIssue: input.issue,
        executionWorkspaceId: input.workspace.id ?? null,
        heartbeatRunId: input.heartbeatRunId ?? null,
        enableWorkspaceBranchReconcileForward: input.enableWorkspaceBranchReconcileForward === true,
        enableWorkspaceDirtyQuarantineRepair: input.enableWorkspaceDirtyQuarantineRepair === true,
        persistForwardReconcile: false,
        reconcileOperationPhase: "worktree_prepare",
        recorder: input.recorder ?? null,
        baseRef: reuseBaseRef,
      });
      if (coherence.branchName) {
        realized.branchName = coherence.branchName;
      }
      if (coherence.reconciledForward) {
        realized.pendingForwardBranchReconcile = coherence.pendingForwardBranchReconcile ?? null;
      }
      repairWarnings.push(...coherence.warnings);
    }
    const validation = await validateLinkedGitWorktree({
      repoRoot,
      worktreePath: reuseWorktreePath,
      expectedBranchName: realized.branchName,
    });
    if (!validation.valid) {
      throw new WorkspaceRuntimeValidationFailure(
        `Persisted git worktree "${reuseWorktreePath}" is not reusable (${validation.reason}).`,
        {
          workspaceValidation: {
            reason: "git_worktree_not_reusable",
            reasonCode: validation.reasonCode,
            worktreePath: reuseWorktreePath,
            executionWorkspaceId: input.workspace.id ?? null,
          },
        },
      );
    }
    // As on a fresh reuse: a throw after `git worktree add` leaves the directory unlocked.
    const reuseOwnershipWarnings = await stampGitWorktreeOwnership({
      repoRoot,
      worktreePath: reuseWorktreePath,
      branchName: realized.branchName,
      executionWorkspaceId: input.workspace.id ?? null,
      runId: input.heartbeatRunId ?? null,
    });
    const baseRefreshWarnings = redetected
      ? redetected.warnings
      : reuseBaseRef
        ? await refreshRemoteTrackingBaseRef(repoRoot, reuseBaseRef)
        : [];
    // Without it the worktree is not moved to the base, and the check below warns.
    const currentBaseRefSha = reuseBaseRef ? await resolveBaseRefSha(repoRoot, reuseBaseRef).catch(() => null) : null;
    const refresh = reuseBaseRef && currentBaseRefSha
      ? await refreshUnstartedWorktreeToBase({
          repoRoot,
          worktreePath: reuseWorktreePath,
          branchName: realized.branchName,
          baseRef: reuseBaseRef,
          currentBaseRefSha,
          recorder: input.recorder ?? null,
        })
      : { refreshed: false, baseRefSha: null };
    // Non-null only when HEAD is at the base. Recorded after the fact, so a failed reset records
    // nothing, and a failed write is retried by the next restore.
    if (reuseBaseRef && refresh.baseRefSha && refresh.baseRefSha !== recordedBaseRefSha) {
      await input.onBaseShaChanged?.({ baseRef: reuseBaseRef, resolvedSha: refresh.baseRefSha });
    }
    const baseDrift = await inspectExecutionWorkspaceBaseDrift({
      repoRoot,
      worktreePath: reuseWorktreePath,
      branchName: realized.branchName,
      baseRef: reuseBaseRef,
      recordedBaseRefSha,
      skipRefresh: true,
    });
    realized.warnings = [
      // First, so the wake payload's warning cap cannot drop it.
      ...(realized.branchName
        ? await readRecoveryWarnings(repoRoot, realized.branchName, reuseBaseRef)
        : []),
      ...repairWarnings,
      ...reuseOwnershipWarnings,
      ...baseRefreshWarnings,
      ...baseDrift.warnings,
    ];
    realized.baseRefSha = refresh.baseRefSha ?? recordedBaseRefSha ?? baseDrift.branchBaseRefSha ?? baseDrift.currentBaseRefSha;
    // Unconditional, unlike the previous `if (provisionCommand)` guard: this is
    // the reuse path for an *already existing* worktree, which is exactly the
    // population BLO-23894 found unstamped. `provisionExecutionWorktree` is a
    // no-op for the command itself when none is configured.
    const identityWarnings = await provisionExecutionWorktree({
      strategy: {
        type: "git_worktree",
        ...(provisionCommand ? { provisionCommand } : {}),
      },
      base: input.base,
      repoRoot,
      worktreePath: realized.worktreePath ?? cwd,
      branchName: realized.branchName ?? "",
      issue: input.issue,
      agent: input.agent,
      created: false,
      recorder: input.recorder ?? null,
    });
    realized.warnings = [...realized.warnings, ...identityWarnings];
    return realized;
  }

  const worktreePath = realized.worktreePath ?? cwd;
  const branchName = asString(realized.branchName, "").trim();
  if (!branchName) {
    throw new Error(`Execution workspace "${cwd}" is missing and cannot be restored because no branch name is recorded.`);
  }

  const ownerRepoRoot = await resolveGitOwnerRepoRoot(repoRoot);
  const createdPath = await resolveContainedWorktreePath(ownerRepoRoot, worktreePath);
  await fs.mkdir(path.dirname(createdPath), { recursive: true });
  // Deliberately NOT `git worktree prune`: that is repo-global and deletes the
  // administrative files of every registration whose directory git cannot read
  // right now, including live worktrees belonging to other concurrent runs
  // (BLO-19607). Only this workspace's own stale entry is cleared, and only
  // after its ownership lock is confirmed.
  const stalePrune = await pruneOwnStaleGitWorktree({
    ...gitWorktreeOwnershipContext(repoRoot),
    worktreePath,
    token: {
      branchName,
      storedBranchName: input.workspace.branchName,
      executionWorkspaceId: input.workspace.id ?? null,
      runId: input.heartbeatRunId ?? null,
    },
  });
  const restoreBaseRef = input.workspace.baseRef ?? input.base.repoRef ?? null;
  const restoreRefreshWarnings = restoreBaseRef ? await refreshRemoteTrackingBaseRef(repoRoot, restoreBaseRef) : [];
  const restoreCurrentBaseRefSha = restoreBaseRef ? await resolveBaseRefSha(repoRoot, restoreBaseRef) : null;

  let created = false;
  let recreatedBaseRefSha: string | null = null;
  // Set when the base is chosen here: the ref the row holds from now on.
  let redetectedBaseRef: string | null = null;
  // With no local branch, `worktree add` would check a same-named tag out detached, so name the ref meant.
  const sameName = (await runGit(
    ["for-each-ref", "--format=%(refname)", `refs/heads/${branchName}`, `refs/tags/${branchName}`],
    repoRoot,
  )).split("\n");
  let reattachArgs = ["worktree", "add", createdPath, branchName];
  if (!sameName.includes(`refs/heads/${branchName}`) && sameName.includes(`refs/tags/${branchName}`)) {
    const [holder, ...others] = await listRemoteBranchRefs(repoRoot, branchName);
    // Without a sole remote branch, the missing full ref fails as "invalid reference" and is recreated below.
    reattachArgs = holder && others.length === 0
      ? ["worktree", "add", "-b", branchName, createdPath, holder]
      : ["worktree", "add", createdPath, `refs/heads/${branchName}`];
  }
  try {
    await assertWorktreePathUnchanged(ownerRepoRoot, createdPath);
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: reattachArgs,
      cwd: repoRoot,
      metadata: {
        repoRoot,
        worktreePath,
        branchName,
        baseRef: input.workspace.baseRef ?? input.base.repoRef ?? null,
        currentBaseRefSha: restoreCurrentBaseRefSha,
        created: false,
        restored: true,
      },
      successMessage: `Reattached missing git worktree at ${worktreePath}\n`,
      failureLabel: `git worktree add ${worktreePath}`,
    });
  } catch (error) {
    // git only guesses a tracking branch when one remote has it; a new branch from base would drop its commits.
    // A failed probe must not read as "no remote has it", which recreates from base below: keep git's add error.
    const remoteRefs = await listRemoteBranchRefs(repoRoot, branchName).catch(() => { throw error; });
    // Decided from the refs, not git's message: newer git answers an ambiguous add with a "multiple remotes" hint.
    const ambiguousRemotes = remoteRefs.length > 1
      && !await resolveBaseRefSha(repoRoot, `refs/heads/${branchName}`).catch(() => { throw error; });
    if (
      !ambiguousRemotes
      && !gitErrorIncludes(error, "invalid reference")
      && !gitErrorIncludes(error, "not a commit")
      && !gitErrorIncludes(error, "unknown revision")
      // git 2.56 says this itself when several remotes have the branch.
      && !gitErrorIncludes(error, "matched multiple")
    ) {
      throw error;
    }
    if (remoteRefs.length > 0) {
      throw conflict(
        `Cannot restore ${worktreePath}: branch "${branchName}" has no local copy but exists as ${remoteRefs.join(", ")}. ` +
          `Create it from the one to keep (git branch ${branchName} <ref>), then retry. ` +
          // The add can fail for an unrelated reason while several remotes carry the branch.
          `git said: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // Remotes with their own fetch refspecs keep the branch elsewhere; a new one from base would drop it.
    if (gitErrorIncludes(error, "matched multiple")) throw error;
    const stored = input.workspace.baseRef;
    const recorded = stored && stored !== "HEAD" ? stored : null;
    let baseRef = recorded;
    if (!baseRef || !restoreCurrentBaseRefSha) {
      // Unlike a fresh worktree, a restore does not fail on an unresolvable ref: it tries origin's
      // branch, then the configured refs, then detects. A recorded `HEAD` means "detect", as on reuse.
      const workspaceRef = input.base.repoRef?.trim() || null;
      const configured = stored === "HEAD"
        ? []
        : [input.strategyBaseRef, workspaceRef].filter((ref): ref is string => Boolean(ref));
      const firstResolving = async (refs: string[]) => {
        const originRefs = refs.filter((ref) => !ref.startsWith("origin/")).map((ref) => `origin/${ref}`);
        for (const ref of new Set([...refs, ...originRefs])) {
          const resolved = await resolveConfiguredBaseRef(repoRoot, ref, null, restoreBaseRef);
          restoreRefreshWarnings.push(...resolved.warnings);
          if (resolved.sha) return resolved.baseRef;
        }
        return null;
      };
      let chosen = recorded ? await firstResolving([recorded]) : null;
      // A fetch that failed for any other reason says nothing about the branch: fail, so a retry can succeed.
      if (recorded && !chosen && restoreRefreshWarnings.some((warning) => !warning.includes("couldn't find remote ref"))) {
        throw new Error(
          `Cannot recreate ${worktreePath} from recorded base ref "${recorded}": ${restoreRefreshWarnings.join(" ")}`,
        );
      }
      chosen ??= await firstResolving(configured);
      const detected = chosen ? null : await resolveConfiguredBaseRef(repoRoot, null, null);
      baseRef = chosen ?? detected!.baseRef;
      restoreRefreshWarnings.push(...detected?.warnings ?? []);
      const wanted = recorded ?? configured[0];
      if (wanted && baseRef !== wanted && baseRef !== `origin/${wanted}`) {
        restoreRefreshWarnings.push(
          `Base ref "${wanted}" does not resolve in ${repoRoot}; recreating from "${baseRef}" instead.`,
        );
      }
      // A recorded ref is rewritten only to name origin's branch; a configured one is kept over a detected
      // fallback. Either way a later fetch can still find it.
      redetectedBaseRef = recorded
        ? (baseRef === `origin/${recorded}` ? baseRef : recorded)
        : (chosen ?? (configured.length > 0 ? workspaceRef ?? configured[0]! : baseRef));
      if (redetectedBaseRef !== input.workspace.baseRef) {
        await input.onBaseRefRedetected?.(redetectedBaseRef, input.workspace.baseRef ?? null);
      }
    }
    const recordBaseSha = async (resolvedSha: string) =>
      input.onBaseShaChanged?.({ baseRef: redetectedBaseRef ?? realized.repoRef, resolvedSha });
    recreatedBaseRefSha = await resolveBaseRefSha(repoRoot, baseRef);
    if (recreatedBaseRefSha) await recordBaseSha(recreatedBaseRefSha);
    await assertWorktreePathUnchanged(ownerRepoRoot, createdPath);
    await recordGitOperation(input.recorder, {
      phase: "worktree_prepare",
      args: ["worktree", "add", "-b", branchName, createdPath, baseRef],
      cwd: repoRoot,
      metadata: {
        repoRoot,
        worktreePath,
        branchName,
        baseRef,
        baseRefSha: recreatedBaseRefSha,
        created: true,
        restored: true,
      },
      successMessage: `Recreated missing git worktree at ${worktreePath}\n`,
      failureLabel: `git worktree add ${worktreePath}`,
    });
    created = true;
    const cutSha = await resolveBaseRefSha(worktreePath, "HEAD").catch(() => null);
    if (cutSha && cutSha !== recreatedBaseRefSha) {
      recreatedBaseRefSha = cutSha;
      await recordBaseSha(cutSha);
    }
  }

  // The reattached worktree is a fresh registration, so it needs its ownership
  // claim restamped before another run's cleanup can observe it.
  const restoreOwnershipWarnings = await stampGitWorktreeOwnership({
    repoRoot,
    worktreePath,
    branchName,
    executionWorkspaceId: input.workspace.id ?? null,
    runId: input.heartbeatRunId ?? null,
  });

  const baseDrift = await inspectExecutionWorkspaceBaseDrift({
    repoRoot,
    worktreePath,
    branchName,
    baseRef: redetectedBaseRef ?? input.workspace.baseRef ?? input.base.repoRef ?? null,
    recordedBaseRefSha,
    skipRefresh: true,
  });

  const identityWarnings = await provisionExecutionWorktree({
    strategy: {
      type: "git_worktree",
      ...(provisionCommand ? { provisionCommand } : {}),
    },
    base: input.base,
    repoRoot,
    worktreePath,
    branchName,
    issue: input.issue,
    agent: input.agent,
    created,
    recorder: input.recorder ?? null,
  });

  return {
    ...realized,
    repoRef: redetectedBaseRef ?? realized.repoRef,
    cwd: worktreePath,
    worktreePath,
    warnings: [
      ...await readRecoveryWarnings(repoRoot, branchName, restoreBaseRef),
      ...stalePrune.warnings,
      ...restoreRefreshWarnings,
      ...restoreOwnershipWarnings,
      ...baseDrift.warnings,
      ...identityWarnings,
    ],
    created,
    // A recreated branch starts at the ref it was just cut from, not at the recorded SHA or `repoRef`.
    baseRefSha: created
      ? recreatedBaseRefSha
      : recordedBaseRefSha ?? baseDrift.branchBaseRefSha ?? baseDrift.currentBaseRefSha,
  };
}

/**
 * The reasons `inspectWorktreeReclaimSafety` can give. A runtime array rather
 * than a bare string-literal union because the collector encodes a retained
 * row's origin as a SUFFIX on these values (`encodeRetainedReason` in
 * `execution-workspace-cleanup.ts`), so the suffixes must stay collision-free
 * against every member. A hand-maintained mirror in the test would pass while
 * going stale; iterating this does not.
 */
export const WORKTREE_RECLAIM_SAFETY_REASONS = [
  "missing",
  "clean",
  "dirty",
  "unpushed",
  "unverifiable",
] as const;

export type WorktreeReclaimSafety = {
  /** True only when reclaiming the disk provably discards no work. */
  safe: boolean;
  reason: (typeof WORKTREE_RECLAIM_SAFETY_REASONS)[number];
  detail: string | null;
};

export const WORKTREE_RECLAIM_GIT_TIMEOUT_MS = 30_000;

/**
 * BLO-49622: `git worktree remove` is a DESTRUCTIVE walk, so it must not share
 * the 30s probe deadline. Killing it mid-walk leaves the worst possible state:
 * git deletes the tree before its admin dir, so a kill can take the `.git`
 * link and leave the registration, i.e. a husk the next wake refuses. Measured
 * 2026-11-15: 478 of 3,602 collector removals in 7d (13%) ran into the 30s
 * kill, and all five husks logged since b7d09fed had their dir modified 30-50s
 * after the collector's own `git status`. A wedged mount costs this pass up to
 * this bound on a child process; it holds no libuv thread.
 */
export const WORKTREE_REMOVE_GIT_TIMEOUT_MS = 10 * 60_000;

/**
 * BLO-51647: `git worktree list --porcelain` grows ~520 bytes per registration.
 * At 525 registrations onprem-k8s printed 271,934 bytes, past the default
 * 256 KiB capture, which keeps only the TAIL -- so the first ~20 registrations
 * silently vanished and their live worktrees failed validation as
 * `not_registered`. Every list read uses this cap and refuses a truncated answer.
 */
const WORKTREE_LIST_GIT_OPTIONS = {
  timeoutMs: WORKTREE_RECLAIM_GIT_TIMEOUT_MS,
  maxStdoutBytes: 64 * 1024 * 1024,
  rejectTruncatedStdout: true,
};

/**
 * The same list when it authorizes a removal. A list that runs out of time keeps
 * the worktree for another day: on 2026-12-23 onprem-k8s (about 1,340 worktrees)
 * hit 30s on 5 of 8 removals in 3h. Dispatch keeps 30s: there a run is waiting,
 * and validation falls back to reading the one registration when the list stalls.
 * An operator archive also keeps 30s: it runs inside an HTTP request. The row it
 * leaves at `cleanup_failed` is still the collector's to retry.
 */
const WORKTREE_CLEANUP_LIST_TIMEOUT_MS = 5 * 60_000;

const reclaimFsStalledTargets = new Map<string, number>();

/**
 * Directories with an abandoned call still outstanding — threads held right
 * now, refcounted because a directory can hold more than one.
 *
 * Ending the pass bounds a single window, not the process: the next window is
 * free to abandon one more on the same wedged mount, and four such windows
 * retire the default pool for every other fs/dns/crypto consumer in the server.
 * So the hold is on the *directory*, which is what makes it self-clearing and
 * keeps the collector working on every other mount instead of latching off.
 *
 * Refcounted, not a set: the pre-checks below make a second call under a held
 * directory rare rather than impossible — two callers can both check before
 * either expires, and the run-teardown and operator-PATCH callers of
 * `withReclaimFsDeadline` share this map. With a set, whichever syscall
 * answered first would clear the hold while the other still held its thread,
 * so the count the backstop reads would understate the pool in use.
 */
export function isReclaimFsWedgedDir(dir: string): boolean {
  return [...reclaimFsStalledTargets.keys()].some((target) => path.dirname(target) === dir);
}

/** Threads held by abandoned calls right now, summed across directories. */
export function reclaimFsOutstandingCount(): number {
  let outstanding = 0;
  for (const held of reclaimFsStalledTargets.values()) outstanding += held;
  return outstanding;
}

/**
 * Backstop for a spread of wedged roots: half the threadpool. A bounded burst,
 * not a bound — both gates that read it are pre-checks, so a candidate admitted
 * at `limit - 1` can still hold its inspector stat, its registry walk and its
 * cleanup-side stat before the next loop-top read sees any of them: `limit + 2`
 * from the collector alone on the default pool of 4. The run-teardown and
 * operator-PATCH callers of `withReclaimFsDeadline` never consult it at all.
 */
export const RECLAIM_FS_OUTSTANDING_LIMIT = (() => {
  // `Number.isFinite` rather than `|| 2`, which would also catch the legitimate
  // 0 that `UV_THREADPOOL_SIZE=1` floors to — the one pool size where the
  // backstop most needs to be 1.
  const poolSize = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
  return Number.isFinite(poolSize) ? Math.max(1, Math.floor(poolSize / 2)) : 2;
})();

/**
 * Bounds a filesystem call that can block indefinitely on a wedged mount. The
 * collector runs as tracked heartbeat-scheduler work, so an unbounded await in
 * its path is also an unbounded await in the shutdown drain. fs calls cannot be
 * cancelled: on expiry the call is abandoned and the caller takes its
 * fail-closed branch, with an ETIMEDOUT error in place of the errno.
 *
 * `target` is the path being read; its parent directory is what gets held while
 * the abandoned call is outstanding, so colocated siblings are not probed too.
 */
async function withReclaimFsDeadline<T>(operation: Promise<T>, target: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const stalled = path.resolve(target);
      reclaimFsStalledTargets.set(stalled, (reclaimFsStalledTargets.get(stalled) ?? 0) + 1);
      // Abandoned, not cancelled: the thread returns to the pool only when the
      // syscall itself finally answers, so release the hold on settle.
      const release = () => {
        const outstanding = (reclaimFsStalledTargets.get(stalled) ?? 1) - 1;
        if (outstanding > 0) reclaimFsStalledTargets.set(stalled, outstanding);
        else reclaimFsStalledTargets.delete(stalled);
      };
      void operation.then(release, release);
      reject(Object.assign(new Error(`filesystem call exceeded ${WORKTREE_RECLAIM_GIT_TIMEOUT_MS}ms`), {
        code: "ETIMEDOUT",
      }));
    }, WORKTREE_RECLAIM_GIT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fail-closed pre-check for reclaiming a worktree's disk (BLO-22984).
 *
 * `cleanupExecutionWorkspaceArtifacts` removes with `--force --force`, which is
 * correct for its existing callers — a persist-rollback tearing down a tree it
 * created seconds earlier, and an explicit operator PATCH. A background
 * collector has neither of those warrants, so it asks this first and leaves
 * anything it cannot *prove* clean alone. Every failure mode returns
 * `unverifiable`, never `clean`: an unreadable tree is a reason to skip, not a
 * reason to proceed.
 *
 * PEN-3692: the `git status --porcelain` below is a full tree walk charged to
 * the worker's own cgroup, and the collector makes it up to three times per candidate
 * — so it is observed into the teardown duration histogram under
 * `method: "inspect_safety"`. `trigger` is required rather than defaulted
 * precisely so a new PRODUCTION call site has to declare itself instead of
 * silently landing in an `unknown` bucket nobody reads. ⚠️ That guarantee stops
 * at `src/`: `server/tsconfig.json` excludes `src/__tests__`, so a test calling
 * this with one argument is NOT a compile error (BLO-24983). The runtime miss
 * is loud rather than silent, though: `options` is then `undefined`, so the
 * `finally` throws a `TypeError` dereferencing `options.trigger` *while
 * building* the observation — the walk runs, nothing is recorded under a bogus
 * label, and the call fails at that test. Pass a trigger in tests too.
 */
export async function inspectWorktreeReclaimSafety(
  worktreePath: string,
  options: {
    trigger: ExecutionWorkspaceTeardownTrigger;
    cleanupReason?: ExecutionWorkspaceCleanupReason;
  },
): Promise<WorktreeReclaimSafety> {
  // PEN-3692: `performance.now()` rather than `Date.now()` at all three sites
  // that feed this histogram. Its `_sum` IS the work integral §3(b) regresses
  // slab residual against, so a wall-clock step (NTP, suspend) would land
  // directly in the headline quantity as phantom or negative walking time.
  const inspectionStartedAt = performance.now();
  try {
    return await inspectWorktreeReclaimSafetyInner(worktreePath);
  } finally {
    // In `finally` so an inspection that threw still contributes the walking it
    // did before throwing — excluding it would bias the integral downward
    // exactly when the mount is misbehaving, which is the regime this measures.
    recordExecutionWorkspaceReclaimInspection({
      trigger: options.trigger,
      cleanupReason: options.cleanupReason,
      durationMs: performance.now() - inspectionStartedAt,
    });
  }
}

async function inspectWorktreeReclaimSafetyInner(
  worktreePath: string,
): Promise<WorktreeReclaimSafety> {
  // Deliberately not `directoryExists`, which is `stat().catch(() => false)`:
  // that collapses EACCES/EIO/ESTALE into "missing" and so returns `safe` for a
  // tree it never read. Only an errno that *proves* nothing is there counts as
  // missing; every other failure is unverifiable.
  try {
    // Same bound as the git probes below: a stat that never returns is an
    // unreadable tree (ETIMEDOUT lands in the catch as unverifiable).
    const stats = await withReclaimFsDeadline(fs.stat(worktreePath), worktreePath);
    if (!stats.isDirectory()) {
      return { safe: false, reason: "unverifiable", detail: `${worktreePath} exists but is not a directory` };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      // Nothing materialized: only a registry entry can remain, and removing
      // that discards no work.
      return { safe: true, reason: "missing", detail: null };
    }
    return { safe: false, reason: "unverifiable", detail: `stat failed: ${code ?? String(error)}` };
  }

  const git = async (args: string[]): Promise<{ ok: true; out: string } | { ok: false; error: string }> => {
    try {
      return { ok: true, out: await runGit(args, worktreePath, { timeoutMs: WORKTREE_RECLAIM_GIT_TIMEOUT_MS }) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const status = await git(["status", "--porcelain"]);
  if (!status.ok) return { safe: false, reason: "unverifiable", detail: `git status failed: ${status.error}` };
  if (status.out.trim()) {
    const changed = status.out.trim().split("\n");
    return {
      safe: false,
      reason: "dirty",
      detail: `${changed.length} uncommitted path(s), first: ${changed[0]?.trim() ?? ""}`,
    };
  }

  const head = await git(["rev-parse", "HEAD"]);
  if (!head.ok) return { safe: false, reason: "unverifiable", detail: `git rev-parse HEAD failed: ${head.error}` };
  const headSha = head.out.trim();
  if (!headSha) return { safe: false, reason: "unverifiable", detail: "empty HEAD" };

  // Containment in any remote-tracking branch is the cheap proof that HEAD is
  // published. It deliberately does not care *which* remote branch: a topic
  // branch pushed for review counts, and that is the common shape here.
  const remotes = await git(["branch", "-r", "--contains", headSha]);
  if (!remotes.ok) {
    return { safe: false, reason: "unverifiable", detail: `git branch -r --contains failed: ${remotes.error}` };
  }
  if (!remotes.out.trim()) {
    return { safe: false, reason: "unpushed", detail: `HEAD ${headSha.slice(0, 9)} is on no remote branch` };
  }

  return { safe: true, reason: "clean", detail: null };
}

export async function cleanupExecutionWorkspaceArtifacts(input: {
  workspace: {
    id: string;
    cwd: string | null;
    providerType: string;
    providerRef: string | null;
    branchName: string | null;
    repoUrl: string | null;
    baseRef: string | null;
    projectId: string | null;
    projectWorkspaceId: string | null;
    sourceIssueId: string | null;
    metadata?: Record<string, unknown> | null;
  };
  projectWorkspace?: {
    cwd: string | null;
    cleanupCommand: string | null;
  } | null;
  cleanupCommand?: string | null;
  teardownCommand?: string | null;
  recorder?: WorkspaceOperationRecorder | null;
  /**
   * Which caller asked for this teardown, for the PEN-3692 metrics split.
   *
   * Optional with an `unknown` default so adding it could not change any
   * caller's behaviour, but every production call site sets it explicitly —
   * the whole point of the label is to separate the periodic collector from
   * the per-failure run teardown, which PEN-3692 could not do because both
   * reach this function identically. A rising `unknown` share means a new call
   * site was added without being classified.
   *
   * ⚠️ Asymmetry worth knowing, since both paths land in the same histogram:
   * `inspectWorktreeReclaimSafety` makes `trigger` REQUIRED, so its drift
   * detector is opt-out (a new caller is a compile error), while this one's is
   * opt-in (a new caller silently lands in `unknown`). Defaulting here was
   * deliberate — making it required would have been a breaking change to an
   * existing entry point — but it means an `unknown` on the removal methods is
   * a missed classification, whereas `unknown` cannot arise on `inspect_safety`
   * from `src/` at all.
   */
  trigger?: ExecutionWorkspaceTeardownTrigger;
  /**
   * Why this workspace became eligible, for the `cleanup_reason` label. Only
   * the collector can supply one; the persist-rollback and operator callers
   * have no eligibility reason and default to `not_applicable`.
   *
   * ⛔ This, not `trigger`, is the run-attribution split: run end stamps
   * `cleanupReason: "run_ended"` and defers the removal to the collector, so
   * run-attributable work arrives here as `trigger="collector"`.
   */
  cleanupReason?: ExecutionWorkspaceCleanupReason;
  /**
   * Asked before the last git probe, so no run can arrive during it, and also when the
   * worktree is already missing. `false` keeps the worktree and its branch.
   */
  claimForRemoval?: () => Promise<boolean>;
  /** Asked right before the removal, after the slow checks; `false` keeps the worktree. */
  isStillIdle?: () => Promise<boolean>;
  /**
   * Repo roots whose worktree list ran out of time earlier in this pass: added to
   * here, and not listed again. Never a successful list, because a stale one could
   * authorize a removal.
   */
  timedOutRegistries?: Set<string>;
}) {
  const trigger = input.trigger ?? "unknown";
  const cleanupReason = input.cleanupReason ?? "not_applicable";
  const warnings: string[] = [];
  const workspacePath = input.workspace.providerRef ?? input.workspace.cwd;
  const repoRoot = input.workspace.providerType === "git_worktree" && workspacePath
    ? await resolveGitRepoRootForWorkspaceCleanup(
      workspacePath,
      input.projectWorkspace?.cwd ?? null,
    )
    : null;
  // A failed lookup keeps the record as stored; `branch -d` on a name that does not exist only warns.
  const storedBranchName = input.workspace.branchName;
  if (repoRoot && storedBranchName) {
    const branchName = await resolveRecordedBranchName(repoRoot, storedBranchName, WORKTREE_RECLAIM_GIT_TIMEOUT_MS)
      .catch(() => storedBranchName);
    input = { ...input, workspace: { ...input.workspace, branchName } };
  }
  const cleanupEnv = buildExecutionWorkspaceCleanupEnv({
    workspace: input.workspace,
    projectWorkspaceCwd: input.projectWorkspace?.cwd ?? null,
  });
  const createdByRuntime = input.workspace.metadata?.createdByRuntime === true;
  const cleanupCommands = [
    input.cleanupCommand ?? null,
    input.projectWorkspace?.cleanupCommand ?? null,
    input.teardownCommand ?? null,
  ]
    .map((value) => asString(value, "").trim())
    .filter(Boolean);

  for (const command of cleanupCommands) {
    try {
      const resolvedCommand = repoRoot
        ? await resolveRepoManagedWorkspaceCommand(command, repoRoot)
        : command;
      await recordWorkspaceCommandOperation(input.recorder, {
        phase: "workspace_teardown",
        command,
        resolvedCommand,
        cwd: workspacePath ?? input.projectWorkspace?.cwd ?? process.cwd(),
        env: cleanupEnv,
        label: `Execution workspace cleanup command "${command}"`,
        metadata: {
          workspaceId: input.workspace.id,
          workspacePath,
          branchName: input.workspace.branchName,
          providerType: input.workspace.providerType,
          resolvedCommand: resolvedCommand === command ? null : resolvedCommand,
        },
        successMessage: `Completed cleanup command "${command}"\n`,
      });
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  }

  // A stat that hits its deadline proves nothing either way: skip removal,
  // and do not stat the same wedged path again for the final check.
  let worktreeStatExpired = false;
  let missingPathClaimRefused = false;
  if (input.workspace.providerType === "git_worktree" && workspacePath) {
    const worktreeExists = await withReclaimFsDeadline(directoryExists(workspacePath), workspacePath).catch((err) => {
      worktreeStatExpired = true;
      warnings.push(`Could not stat "${workspacePath}": ${(err as NodeJS.ErrnoException)?.code ?? String(err)}.`);
      return false;
    });
    let worktreeKept = worktreeExists || worktreeStatExpired;
    // A run claims the path before it restores a missing worktree.
    if (!worktreeKept && input.claimForRemoval && !(await input.claimForRemoval())) {
      missingPathClaimRefused = true;
      worktreeKept = true;
      warnings.push(`Refusing to clean up missing git worktree "${workspacePath}": its path is claimed or cannot be read.`);
    }
    if (worktreeExists) {
      if (!repoRoot) {
        warnings.push(`Could not resolve git repo root for "${workspacePath}".`);
      } else if (input.timedOutRegistries?.has(repoRoot)) {
        warnings.push(
          `Refusing to clean up git worktree "${workspacePath}": listing the worktrees of "${repoRoot}" already timed out in this pass.`,
        );
      } else {
        // Teardown must prove the registration is this workspace's own before
        // removing it; an unowned or foreign-owned entry is reported instead of
        // destroyed (BLO-19607).
        const authorization = await authorizeOwnedGitWorktreeCleanup({
          ...gitWorktreeOwnershipContext(repoRoot, trigger === "operator" ? undefined : WORKTREE_CLEANUP_LIST_TIMEOUT_MS),
          worktreePath: workspacePath,
          token: {
            branchName: asString(input.workspace.branchName, "").trim(),
            storedBranchName,
            executionWorkspaceId: input.workspace.id,
            runId: null,
          },
        });
        warnings.push(...authorization.warnings);
        if (!authorization.authorized && authorization.registryError instanceof GitCommandTimeoutError) {
          input.timedOutRegistries?.add(repoRoot);
        }
        // BLO-45629: ownership is proven by the lock's branch string, and nothing
        // re-stamps that lock when an agent switches a reused worktree to another
        // branch in place. A stale row whose `branchName` still equals the lock
        // therefore classifies `owned` and would `--force --force` a live tree.
        // The operator archive is the one destructive caller with no reclaim
        // probe of its own, so refuse when the tree is dirty or its state
        // cannot be verified. A clean tree with unpushed commits remains
        // removable only while HEAD is on a branch: its commits stay on the
        // branch and branch deletion below already refuses to discard an
        // unmerged branch. On a detached HEAD (BLO-45957) nothing but the
        // worktree's own HEAD reaches them, so removal would orphan them; a
        // `symbolic-ref` that fails for any reason counts as detached.
        // The collector's own probe ran before the registry list above, which can
        // take minutes, and a run can take the worktree up again in that time. So
        // probe again here, and refuse any unpushed commit as that probe does.
        const claimed = !authorization.authorized || !input.claimForRemoval || (await input.claimForRemoval());
        const safety = authorization.authorized && (trigger === "operator" || trigger === "collector")
          ? await inspectWorktreeReclaimSafety(workspacePath, { trigger, cleanupReason })
          : null;
        const refusedUnpushed = safety?.reason === "unpushed"
          && (trigger === "collector"
            || !(await runGit(["symbolic-ref", "-q", "HEAD"], workspacePath, { timeoutMs: WORKTREE_RECLAIM_GIT_TIMEOUT_MS })
              .then(() => true, () => false)));
        if (safety?.reason === "dirty" || safety?.reason === "unverifiable" || refusedUnpushed) {
          const safetyMessage = safety?.reason === "dirty"
            ? "it has uncommitted changes"
            : refusedUnpushed
              ? trigger === "collector"
                ? "it has unpushed commits"
                : "its HEAD is detached with unpushed commits"
              : "its state could not be verified";
          warnings.push(
            `Refusing to remove git worktree "${workspacePath}": ${safetyMessage} (${safety?.detail}).`,
          );
        } else if (!claimed || (authorization.authorized && input.isStillIdle && !(await input.isStillIdle()))) {
          warnings.push(`Refusing to remove git worktree "${workspacePath}": its workspace is no longer idle.`);
        } else if (authorization.authorized) {
          // Monotonic, for the reason given at `inspectWorktreeReclaimSafety`.
          const startedAt = performance.now();
          let removalSucceeded = false;
          try {
            const removeForceArgs = authorization.removeForce === "double"
              ? ["--force", "--force"]
              : ["--force"];
            await recordGitOperation(input.recorder, {
              phase: "worktree_cleanup",
              args: ["worktree", "remove", ...removeForceArgs, workspacePath],
              cwd: repoRoot,
              timeoutMs: WORKTREE_REMOVE_GIT_TIMEOUT_MS,
              metadata: {
                workspaceId: input.workspace.id,
                workspacePath,
                branchName: input.workspace.branchName,
                cleanupAction: "worktree_remove",
                removeForce: authorization.removeForce,
              },
              successMessage: `Removed git worktree ${workspacePath}\n`,
              failureLabel: `git worktree remove ${workspacePath}`,
            });
            removalSucceeded = true;
            worktreeKept = false;
          } catch (err) {
            warnings.push(err instanceof Error ? err.message : String(err));
          } finally {
            // PEN-3692: the tree walk this removal just performed is charged to
            // the worker's own cgroup — `recordGitOperation` shells out, and an
            // execFile child shares its parent's cgroup. Recorded in `finally`
            // so a removal that threw still contributes the work it did before
            // throwing.
            recordExecutionWorkspaceTeardown({
              trigger,
              cleanupReason,
              method: "worktree_remove",
              succeeded: removalSucceeded,
              durationMs: performance.now() - startedAt,
            });
          }
        }
      }
    }
    // A kept worktree can be on another branch, where git no longer protects this one.
    if (createdByRuntime && input.workspace.branchName && !worktreeKept) {
      if (!repoRoot) {
        warnings.push(`Could not resolve git repo root to delete branch "${input.workspace.branchName}".`);
      } else {
        try {
          await recordGitOperation(input.recorder, {
            phase: "worktree_cleanup",
            args: ["branch", "-d", input.workspace.branchName],
            cwd: repoRoot,
            timeoutMs: WORKTREE_RECLAIM_GIT_TIMEOUT_MS,
            metadata: {
              workspaceId: input.workspace.id,
              workspacePath,
              branchName: input.workspace.branchName,
              cleanupAction: "branch_delete",
            },
            successMessage: `Deleted branch ${input.workspace.branchName}\n`,
            failureLabel: `git branch -d ${input.workspace.branchName}`,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          warnings.push(`Skipped deleting branch "${input.workspace.branchName}": ${message}`);
        }
      }
    }
  } else if (input.workspace.providerType === "local_fs" && createdByRuntime && workspacePath) {
    const projectWorkspaceCwd = input.projectWorkspace?.cwd ? path.resolve(input.projectWorkspace.cwd) : null;
    const resolvedWorkspacePath = path.resolve(workspacePath);
    const containsProjectWorkspace = projectWorkspaceCwd
      ? (
          resolvedWorkspacePath === projectWorkspaceCwd ||
          projectWorkspaceCwd.startsWith(`${resolvedWorkspacePath}${path.sep}`)
        )
      : false;
    if (containsProjectWorkspace) {
      warnings.push(`Refusing to remove path "${workspacePath}" because it contains the project workspace.`);
    } else {
      // Monotonic, for the reason given at `inspectWorktreeReclaimSafety`.
      const startedAt = performance.now();
      let removalSucceeded = false;
      try {
        await fs.rm(resolvedWorkspacePath, { recursive: true, force: true });
        removalSucceeded = true;
      } finally {
        // PEN-3692: try/finally, not try/catch — this call deliberately does
        // not swallow its error (the caller treats a failed local_fs removal as
        // fatal), so the throw still propagates and only the measurement is
        // added. A recursive delete must readdir+lstat+unlink every entry, and
        // unlike the worktree path it does so in-process, holding a libuv
        // threadpool thread throughout.
        recordExecutionWorkspaceTeardown({
          trigger,
          cleanupReason,
          method: "remove_local_fs",
          succeeded: removalSucceeded,
          durationMs: performance.now() - startedAt,
        });
      }
      if (input.recorder) {
        await input.recorder.recordOperation({
          phase: "workspace_teardown",
          cwd: projectWorkspaceCwd ?? process.cwd(),
          metadata: {
            workspaceId: input.workspace.id,
            workspacePath: resolvedWorkspacePath,
            cleanupAction: "remove_local_fs",
          },
          run: async () => ({
            status: "succeeded",
            exitCode: 0,
            system: `Removed local workspace directory ${resolvedWorkspacePath}\n`,
          }),
        });
      }
    }
  }

  const cleaned =
    !workspacePath ||
    (!worktreeStatExpired &&
      !missingPathClaimRefused &&
      (await withReclaimFsDeadline(directoryExists(workspacePath), workspacePath).then((exists) => !exists, () => false)));

  return {
    cleanedPath: workspacePath,
    cleaned,
    warnings,
  };
}

async function allocatePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        if (!address || typeof address === "string") {
          reject(new Error("Failed to allocate port"));
          return;
        }
        resolve(address.port);
      });
    });
    server.on("error", reject);
  });
}

function buildTemplateData(input: {
  workspace: RealizedExecutionWorkspace;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  adapterEnv: Record<string, string>;
  port: number | null;
}) {
  return {
    workspace: {
      cwd: input.workspace.cwd,
      branchName: input.workspace.branchName ?? "",
      worktreePath: input.workspace.worktreePath ?? "",
      repoUrl: input.workspace.repoUrl ?? "",
      repoRef: input.workspace.repoRef ?? "",
      env: input.adapterEnv,
    },
    issue: {
      id: input.issue?.id ?? "",
      identifier: input.issue?.identifier ?? "",
      title: input.issue?.title ?? "",
    },
    agent: {
      id: input.agent.id ?? "",
      name: input.agent.name,
    },
    port: input.port ?? "",
  };
}

function renderRuntimeServiceEnv(input: {
  envConfig: Record<string, unknown>;
  templateData: ReturnType<typeof buildTemplateData>;
}) {
  const rendered: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.envConfig)) {
    if (typeof value !== "string") continue;
    rendered[key] = renderTemplate(value, input.templateData);
  }
  return rendered;
}

function resolveRuntimeServiceReuseIdentity(input: {
  service: Record<string, unknown>;
  workspace: RealizedExecutionWorkspace;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  adapterEnv: Record<string, string>;
  scopeType: RuntimeServiceRef["scopeType"];
  scopeId: string | null;
}): {
  serviceName: string;
  lifecycle: RuntimeServiceRef["lifecycle"];
  command: string;
  serviceCwd: string;
  envConfig: Record<string, unknown>;
  envFingerprint: string;
  explicitPort: number;
  identityPort: number | null;
  reuseKey: string | null;
} {
  const serviceName = asString(input.service.name, "service");
  const lifecycle = asString(input.service.lifecycle, "shared") === "ephemeral" ? "ephemeral" : "shared";
  const command = asString(input.service.command, "");
  const serviceCwdTemplate = asString(input.service.cwd, ".");
  const portConfig = parseObject(input.service.port);
  const envConfig = parseObject(input.service.env);
  const explicitPort = asNumber(portConfig.value, asNumber(input.service.port, 0));
  const identityPort = explicitPort > 0 ? explicitPort : null;
  const templateData = buildTemplateData({
    workspace: input.workspace,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    port: identityPort,
  });
  const serviceCwd = resolveConfiguredPath(renderTemplate(serviceCwdTemplate, templateData), input.workspace.cwd);
  const renderedEnv = renderRuntimeServiceEnv({
    envConfig,
    templateData,
  });
  const envFingerprint = createHash("sha256").update(stableStringify(renderedEnv)).digest("hex");
  const reuseKey =
    lifecycle === "shared"
      ? createHash("sha256")
          .update(
            stableStringify({
              scopeType: input.scopeType,
              scopeId: input.scopeId,
              serviceName,
              command,
              cwd: serviceCwd,
              port: identityPort,
              env: renderedEnv,
            }),
          )
          .digest("hex")
      : null;

  return {
    serviceName,
    lifecycle,
    command,
    serviceCwd,
    envConfig,
    envFingerprint,
    explicitPort,
    identityPort,
    reuseKey,
  };
}

function resolveWorkspaceCommandExecution(input: {
  command: Record<string, unknown>;
  workspace: RealizedExecutionWorkspace;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  adapterEnv: Record<string, string>;
}) {
  const name =
    asString(input.command.name, "")
    || asString(input.command.label, "")
    || asString(input.command.title, "")
    || "workspace command";
  const command = asString(input.command.command, "");
  const templateData = buildTemplateData({
    workspace: input.workspace,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    port: null,
  });
  const cwd = resolveConfiguredPath(
    renderTemplate(asString(input.command.cwd, "."), templateData),
    input.workspace.cwd,
  );
  const env = {
    ...sanitizeRuntimeServiceBaseEnv(process.env),
    ...input.adapterEnv,
    ...renderRuntimeServiceEnv({
      envConfig: parseObject(input.command.env),
      templateData,
    }),
  } as Record<string, string>;

  return {
    name,
    command,
    cwd,
    env,
  };
}

export async function runWorkspaceJobForControl(input: {
  actor: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  command: Record<string, unknown>;
  adapterEnv?: Record<string, string>;
  recorder?: WorkspaceOperationRecorder | null;
  metadata?: Record<string, unknown> | null;
}) {
  const resolved = resolveWorkspaceCommandExecution({
    command: input.command,
    workspace: input.workspace,
    agent: input.actor,
    issue: input.issue,
    adapterEnv: input.adapterEnv ?? {},
  });
  if (!resolved.command) {
    throw new Error(`Workspace job "${resolved.name}" is missing command`);
  }

  await ensureServerWorkspaceLinksCurrent(resolved.cwd);
  return await recordWorkspaceCommandOperation(input.recorder, {
    phase: "workspace_provision",
    command: resolved.command,
    cwd: resolved.cwd,
    env: resolved.env,
    label: `Workspace job "${resolved.name}"`,
    metadata: {
      workspaceCommandKind: "job",
      workspaceCommandName: resolved.name,
      ...(input.metadata ?? {}),
    },
    successMessage: `Completed workspace job "${resolved.name}"\n`,
  });
}

function resolveServiceScopeId(input: {
  service: Record<string, unknown>;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  issue: ExecutionWorkspaceIssueRef | null;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
}): {
  scopeType: "project_workspace" | "execution_workspace" | "run" | "agent";
  scopeId: string | null;
} {
  const scopeTypeRaw = asString(input.service.reuseScope, input.service.lifecycle === "shared" ? "project_workspace" : "run");
  const scopeType =
    scopeTypeRaw === "project_workspace" ||
    scopeTypeRaw === "execution_workspace" ||
    scopeTypeRaw === "agent"
      ? scopeTypeRaw
      : "run";
  if (scopeType === "project_workspace") return { scopeType, scopeId: input.workspace.workspaceId ?? input.workspace.projectId };
  if (scopeType === "execution_workspace") {
    return { scopeType, scopeId: input.executionWorkspaceId ?? input.workspace.cwd };
  }
  if (scopeType === "agent") return { scopeType, scopeId: input.agent.id };
  return { scopeType: "run" as const, scopeId: input.runId };
}

function looksLikeWorkspaceDevServerCommand(command: string) {
  const normalized = command.trim().toLowerCase();
  if (!normalized) return false;
  return /(?:^|\s)(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?dev(?:\s|$)/.test(normalized);
}

export function resolveWorkspaceRuntimeReadinessTimeoutSec(service: Record<string, unknown>) {
  const readiness = parseObject(service.readiness);
  const explicitTimeoutSec = asNumber(readiness.timeoutSec, 0);
  if (explicitTimeoutSec > 0) {
    return Math.max(1, explicitTimeoutSec);
  }
  return looksLikeWorkspaceDevServerCommand(asString(service.command, "")) ? 90 : 30;
}

async function waitForReadiness(input: {
  service: Record<string, unknown>;
  serviceName?: string | null;
  command?: string | null;
  url: string | null;
  readinessUrl: string | null;
}) {
  const readiness = parseObject(input.service.readiness);
  const readinessType = asString(readiness.type, "");
  const readinessTargetUrl = input.readinessUrl ?? input.url;
  if (readinessType !== "http" || !readinessTargetUrl) return;
  const readinessUrl = resolveRuntimeServiceHealthUrl(readinessTargetUrl, {
    serviceName: input.serviceName,
    command: input.command,
  });
  if (!readinessUrl) {
    throw new Error(`Readiness check failed: could not resolve health URL for ${input.url}`);
  }
  const timeoutSec = resolveWorkspaceRuntimeReadinessTimeoutSec(input.service);
  const intervalMs = Math.max(100, asNumber(readiness.intervalMs, 500));
  const deadline = Date.now() + timeoutSec * 1000;
  let lastError = "service did not become ready";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(readinessUrl);
      if (response.ok) return;
      lastError = `received HTTP ${response.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await delay(intervalMs);
  }
  throw new Error(`Readiness check failed for ${readinessUrl}: ${lastError}`);
}

function isPaperclipDevRuntimeService(input: { serviceName?: string | null; command?: string | null }) {
  const serviceName = (input.serviceName ?? "").trim().toLowerCase();
  const command = (input.command ?? "").trim().toLowerCase();
  return (
    serviceName === "paperclip-dev"
    || serviceName === "paperclip-dev-once"
    || (command.includes("dev:once") && command.includes("tailscale-auth"))
  );
}

function resolveRuntimeServiceHealthUrl(
  url: string | null,
  input?: { serviceName?: string | null; command?: string | null },
) {
  if (!url || !isPaperclipDevRuntimeService(input ?? {})) return url;
  try {
    const parsed = new URL(url);
    if (parsed.pathname === "/" || parsed.pathname === "") {
      parsed.pathname = "/api/health";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString();
    }
  } catch {
    return url;
  }
  return url;
}

async function isRuntimeServiceUrlHealthy(
  url: string | null,
  input?: { serviceName?: string | null; command?: string | null },
) {
  if (!url) return true;
  const healthUrl = resolveRuntimeServiceHealthUrl(url, input);
  if (!healthUrl) return false;
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

function toPersistedWorkspaceRuntimeService(record: RuntimeServiceRecord): typeof workspaceRuntimeServices.$inferInsert {
  return {
    id: record.id,
    companyId: record.companyId,
    projectId: record.projectId,
    projectWorkspaceId: record.projectWorkspaceId,
    executionWorkspaceId: record.executionWorkspaceId,
    issueId: record.issueId,
    scopeType: record.scopeType,
    scopeId: record.scopeId,
    serviceName: record.serviceName,
    status: record.status,
    lifecycle: record.lifecycle,
    reuseKey: record.reuseKey,
    command: record.command,
    cwd: record.cwd,
    port: record.port,
    url: record.url,
    provider: record.provider,
    providerRef: record.providerRef,
    ownerAgentId: record.ownerAgentId,
    startedByRunId: record.startedByRunId,
    lastUsedAt: new Date(record.lastUsedAt),
    startedAt: new Date(record.startedAt),
    stoppedAt: record.stoppedAt ? new Date(record.stoppedAt) : null,
    stopPolicy: record.stopPolicy,
    healthStatus: record.healthStatus,
    updatedAt: new Date(),
  };
}

async function persistRuntimeServiceRecord(db: Db | undefined, record: RuntimeServiceRecord) {
  if (!db) return;
  const values = toPersistedWorkspaceRuntimeService(record);
  await db
    .insert(workspaceRuntimeServices)
    .values(values)
    .onConflictDoUpdate({
      target: workspaceRuntimeServices.id,
      set: {
        projectId: values.projectId,
        projectWorkspaceId: values.projectWorkspaceId,
        executionWorkspaceId: values.executionWorkspaceId,
        issueId: values.issueId,
        scopeType: values.scopeType,
        scopeId: values.scopeId,
        serviceName: values.serviceName,
        status: values.status,
        lifecycle: values.lifecycle,
        reuseKey: values.reuseKey,
        command: values.command,
        cwd: values.cwd,
        port: values.port,
        url: values.url,
        provider: values.provider,
        providerRef: values.providerRef,
        ownerAgentId: values.ownerAgentId,
        startedByRunId: values.startedByRunId,
        lastUsedAt: values.lastUsedAt,
        startedAt: values.startedAt,
        stoppedAt: values.stoppedAt,
        stopPolicy: values.stopPolicy,
        healthStatus: values.healthStatus,
        updatedAt: values.updatedAt,
      },
    });
}

async function findStoppedRuntimeServiceReuseCandidate(input: {
  db?: Db;
  companyId: string;
  reuseKey: string | null;
  serviceName: string;
  command: string;
  cwd: string;
  scopeType: RuntimeServiceRef["scopeType"];
  scopeId: string | null;
}): Promise<StoppedRuntimeServiceReuseCandidate | null> {
  if (!input.db) return null;
  if (input.reuseKey) {
    const row = await input.db
      .select({
        id: workspaceRuntimeServices.id,
        port: workspaceRuntimeServices.port,
      })
      .from(workspaceRuntimeServices)
      .where(
        and(
          eq(workspaceRuntimeServices.companyId, input.companyId),
          eq(workspaceRuntimeServices.reuseKey, input.reuseKey),
          eq(workspaceRuntimeServices.provider, "local_process"),
          eq(workspaceRuntimeServices.status, "stopped"),
        ),
      )
      .orderBy(desc(workspaceRuntimeServices.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (row) return row;
  }

  const scopeIdCondition = input.scopeId === null
    ? isNull(workspaceRuntimeServices.scopeId)
    : eq(workspaceRuntimeServices.scopeId, input.scopeId);
  const row = await input.db
    .select({
      id: workspaceRuntimeServices.id,
      port: workspaceRuntimeServices.port,
    })
    .from(workspaceRuntimeServices)
    .where(
      and(
        eq(workspaceRuntimeServices.companyId, input.companyId),
        eq(workspaceRuntimeServices.provider, "local_process"),
        eq(workspaceRuntimeServices.status, "stopped"),
        eq(workspaceRuntimeServices.scopeType, input.scopeType),
        scopeIdCondition,
        eq(workspaceRuntimeServices.serviceName, input.serviceName),
        eq(workspaceRuntimeServices.command, input.command),
        eq(workspaceRuntimeServices.cwd, input.cwd),
      ),
    )
    .orderBy(desc(workspaceRuntimeServices.updatedAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);

  return row ?? null;
}

function clearIdleTimer(record: RuntimeServiceRecord) {
  if (!record.idleTimer) return;
  clearTimeout(record.idleTimer);
  record.idleTimer = null;
}

export function normalizeAdapterManagedRuntimeServices(input: {
  adapterType: string;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  reports: AdapterRuntimeServiceReport[];
  now?: Date;
}): RuntimeServiceRef[] {
  const nowIso = (input.now ?? new Date()).toISOString();
  return input.reports.map((report) => {
    const scopeType = report.scopeType ?? "run";
    const scopeId =
      report.scopeId ??
      (scopeType === "project_workspace"
        ? input.workspace.workspaceId
        : scopeType === "execution_workspace"
          ? input.executionWorkspaceId ?? input.workspace.cwd
          : scopeType === "agent"
            ? input.agent.id
            : input.runId) ??
      null;
    const serviceName = asString(report.serviceName, "").trim() || "service";
    const status = report.status ?? "running";
    const lifecycle = report.lifecycle ?? "ephemeral";
    const healthStatus =
      report.healthStatus ??
      (status === "running" ? "healthy" : status === "failed" ? "unhealthy" : "unknown");
    return {
      id: stableRuntimeServiceId({
        adapterType: input.adapterType,
        runId: input.runId,
        scopeType,
        scopeId,
        serviceName,
        reportId: report.id ?? null,
        providerRef: report.providerRef ?? null,
        reuseKey: report.reuseKey ?? null,
      }),
      companyId: input.agent.companyId,
      projectId: report.projectId ?? input.workspace.projectId,
      projectWorkspaceId: report.projectWorkspaceId ?? input.workspace.workspaceId,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      issueId: report.issueId ?? input.issue?.id ?? null,
      serviceName,
      status,
      lifecycle,
      scopeType,
      scopeId,
      reuseKey: report.reuseKey ?? null,
      command: report.command ?? null,
      cwd: report.cwd ?? null,
      port: report.port ?? null,
      url: report.url ?? null,
      provider: "adapter_managed",
      providerRef: report.providerRef ?? null,
      ownerAgentId: report.ownerAgentId ?? input.agent.id ?? null,
      startedByRunId: input.runId,
      lastUsedAt: nowIso,
      startedAt: nowIso,
      stoppedAt: status === "running" || status === "starting" ? null : nowIso,
      stopPolicy: report.stopPolicy ?? null,
      healthStatus,
      reused: false,
    };
  });
}

type StartLocalRuntimeServiceInput = {
  db?: Db;
  runId: string;
  leaseRunId?: string | null;
  startedByRunId?: string | null;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  adapterEnv: Record<string, string>;
  service: Record<string, unknown>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  reuseKey: string | null;
  scopeType: "project_workspace" | "execution_workspace" | "run" | "agent";
  scopeId: string | null;
};

async function spawnLocalRuntimeService(input: StartLocalRuntimeServiceInput): Promise<LocalRuntimeServiceStart> {
  const leaseRunId = input.leaseRunId === undefined ? input.runId : input.leaseRunId;
  const startedByRunId = input.startedByRunId === undefined ? input.runId : input.startedByRunId;
  const identity = resolveRuntimeServiceReuseIdentity({
    service: input.service,
    workspace: input.workspace,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
  });
  const serviceName = identity.serviceName;
  const lifecycle = identity.lifecycle;
  const command = identity.command;
  if (!command) throw new Error(`Runtime service "${serviceName}" is missing command`);
  const portConfig = parseObject(input.service.port);
  const envConfig = identity.envConfig;
  const envFingerprint = identity.envFingerprint;
  const serviceIdentityFingerprint = input.reuseKey ?? envFingerprint;
  const explicitPort = identity.explicitPort;
  const identityPort = identity.identityPort;
  const stoppedReuseCandidate = await findStoppedRuntimeServiceReuseCandidate({
    db: input.db,
    companyId: input.agent.companyId,
    reuseKey: input.reuseKey,
    serviceName,
    command,
    cwd: identity.serviceCwd,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
  });
  let reusableStoppedPort: number | null = null;
  if (asString(portConfig.type, "") === "auto" && stoppedReuseCandidate?.port) {
    const ownerPid = await readLocalServicePortOwner(stoppedReuseCandidate.port);
    reusableStoppedPort = ownerPid ? null : stoppedReuseCandidate.port;
  }
  const port =
    asString(portConfig.type, "") === "auto"
      ? (reusableStoppedPort ?? await allocatePort())
      : explicitPort > 0
        ? explicitPort
        : null;
  const templateData = buildTemplateData({
    workspace: input.workspace,
    agent: input.agent,
    issue: input.issue,
    adapterEnv: input.adapterEnv,
    port,
  });
  const serviceCwd =
    port === identityPort
      ? identity.serviceCwd
      : resolveConfiguredPath(renderTemplate(asString(input.service.cwd, "."), templateData), input.workspace.cwd);
  const env: Record<string, string> = {
    ...sanitizeRuntimeServiceBaseEnv(process.env),
    ...input.adapterEnv,
  } as Record<string, string>;
  for (const [key, value] of Object.entries(renderRuntimeServiceEnv({ envConfig, templateData }))) {
    env[key] = value;
  }
  if (port) {
    const portEnvKey = asString(portConfig.envKey, "PORT");
    env[portEnvKey] = String(port);
  }

  const expose = parseObject(input.service.expose);
  const readiness = parseObject(input.service.readiness);
  const urlTemplate =
    asString(expose.urlTemplate, "") ||
    asString(readiness.urlTemplate, "");
  const url = urlTemplate ? renderTemplate(urlTemplate, templateData) : null;
  const readinessUrlTemplate = asString(readiness.urlTemplate, "");
  const readinessUrl = readinessUrlTemplate ? renderTemplate(readinessUrlTemplate, templateData) : null;
  const stopPolicy = parseObject(input.service.stopPolicy);
  const serviceKey = createLocalServiceKey({
    profileKind: "workspace-runtime",
    serviceName,
    cwd: serviceCwd,
    command,
    envFingerprint: serviceIdentityFingerprint,
    port: identityPort,
    scope: {
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      executionWorkspaceId: input.executionWorkspaceId ?? null,
      reuseKey: input.reuseKey,
    },
  });
  const adoptedRecord = await findAdoptableLocalService({
    serviceKey,
    profileKind: "workspace-runtime",
    serviceName,
    command,
    cwd: serviceCwd,
    envFingerprint: serviceIdentityFingerprint,
    port: port ?? identityPort,
    url,
  });
  if (adoptedRecord) {
    const adoptedUrl = adoptedRecord.url ?? url;
    if (!(await isRuntimeServiceUrlHealthy(adoptedUrl, { serviceName, command }))) {
      await terminateLocalService(adoptedRecord);
      await removeLocalServiceRegistryRecord(adoptedRecord.serviceKey);
    } else {
      return {
        record: {
          id: adoptedRecord.runtimeServiceId ?? randomUUID(),
          companyId: input.agent.companyId,
          projectId: input.workspace.projectId,
          projectWorkspaceId: input.workspace.workspaceId,
          executionWorkspaceId: input.executionWorkspaceId ?? null,
          issueId: input.issue?.id ?? null,
          serviceName,
          status: "running",
          lifecycle,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          reuseKey: input.reuseKey,
          command,
          cwd: serviceCwd,
          port: adoptedRecord.port ?? port,
          url: adoptedRecord.url ?? url,
          provider: "local_process",
          providerRef: String(adoptedRecord.pid),
          ownerAgentId: input.agent.id ?? null,
          startedByRunId,
          lastUsedAt: new Date().toISOString(),
          startedAt: adoptedRecord.startedAt,
          stoppedAt: null,
          stopPolicy,
          healthStatus: "healthy",
          reused: true,
          db: input.db,
          child: null,
          leaseRunIds: leaseRunId ? new Set([leaseRunId]) : new Set(),
          idleTimer: null,
          envFingerprint,
          serviceKey,
          profileKind: "workspace-runtime",
          processGroupId: adoptedRecord.processGroupId ?? null,
        },
        readiness: Promise.resolve(),
      };
    }
  }
  if (identityPort) {
      const ownerPid = await readLocalServicePortOwner(identityPort);
    if (ownerPid) {
      const ownerCwd = await readLocalServiceProcessCwd(ownerPid);
      const ownerIsInWorkspace = ownerCwd
        ? await isLocalServiceProcessInWorkspace(ownerCwd, serviceCwd)
        : null;
      const ownerDescription = ownerCwd ? `pid ${ownerPid} (cwd: ${ownerCwd})` : `pid ${ownerPid} (cwd unavailable)`;
      if (ownerIsInWorkspace === false) {
        throw new Error(
          `Runtime service "${serviceName}" could not start because port ${identityPort} has a cross-workspace port conflict with ${ownerDescription}; requested workspace: ${serviceCwd}. Stop the other service or configure a different port.`,
        );
      }
      throw new Error(
        `Runtime service "${serviceName}" could not start because port ${identityPort} is already in use by ${ownerDescription}`,
      );
    }
  }

  await ensureServerWorkspaceLinksCurrent(serviceCwd, {
    onLog: input.onLog,
  });

  const shell = resolveShell();
  const child = spawn(shell, ["-lc", command], {
    cwd: serviceCwd,
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const spawnErrorPromise = new Promise<never>((_, reject) => {
    child.once("error", (err) => {
      reject(err);
    });
  });
  let stderrExcerpt = "";
  let stdoutExcerpt = "";
  // Decode across chunk boundaries so a split multibyte character stays whole.
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", async (chunk) => {
    const text = String(chunk);
    stdoutExcerpt = tailChars(stdoutExcerpt + text, 4096);
    if (input.onLog) await input.onLog("stdout", `[service:${serviceName}] ${text}`);
  });
  child.stderr?.on("data", async (chunk) => {
    const text = String(chunk);
    stderrExcerpt = tailChars(stderrExcerpt + text, 4096);
    if (input.onLog) await input.onLog("stderr", `[service:${serviceName}] ${text}`);
  });

  const nowIso = new Date().toISOString();
  const record: RuntimeServiceRecord = {
    id: stoppedReuseCandidate?.id ?? randomUUID(),
    companyId: input.agent.companyId,
    projectId: input.workspace.projectId,
    projectWorkspaceId: input.workspace.workspaceId,
    executionWorkspaceId: input.executionWorkspaceId ?? null,
    issueId: input.issue?.id ?? null,
    serviceName,
    status: "starting",
    lifecycle,
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    reuseKey: input.reuseKey,
    command,
    cwd: serviceCwd,
    port,
    url,
    provider: "local_process",
    providerRef: child.pid ? String(child.pid) : null,
    ownerAgentId: input.agent.id ?? null,
    startedByRunId,
    lastUsedAt: nowIso,
    startedAt: nowIso,
    stoppedAt: null,
    stopPolicy,
    healthStatus: "unknown",
    reused: false,
    db: input.db,
    child,
    leaseRunIds: leaseRunId ? new Set([leaseRunId]) : new Set(),
    idleTimer: null,
    envFingerprint,
    serviceKey,
    profileKind: "workspace-runtime",
    processGroupId: child.pid ?? null,
  };

  if (child.pid) {
    await writeLocalServiceRegistryRecord({
      version: 1,
      serviceKey,
      profileKind: "workspace-runtime",
      serviceName,
      command,
      cwd: serviceCwd,
      envFingerprint: serviceIdentityFingerprint,
      port,
      url,
      pid: child.pid,
      processGroupId: child.pid,
      provider: "local_process",
      runtimeServiceId: record.id,
      reuseKey: input.reuseKey,
      startedAt: record.startedAt,
      lastSeenAt: record.lastUsedAt,
      metadata: {
        projectId: record.projectId,
        projectWorkspaceId: record.projectWorkspaceId,
        executionWorkspaceId: record.executionWorkspaceId,
        issueId: record.issueId,
        scopeType: record.scopeType,
        scopeId: record.scopeId,
      },
    });
  }

  const readinessPromise = Promise.race([
    waitForReadiness({ service: input.service, serviceName, command, url, readinessUrl }),
    spawnErrorPromise,
  ]).then(async () => {
    record.status = "running";
    record.healthStatus = "healthy";
    record.lastUsedAt = new Date().toISOString();
    record.stoppedAt = null;
    await touchLocalServiceRegistryRecord(record.serviceKey, {
      runtimeServiceId: record.id,
      lastSeenAt: record.lastUsedAt,
    });
  }).catch(async (err) => {
    terminateChildProcess(child);
    record.status = "stopped";
    record.healthStatus = "unhealthy";
    record.lastUsedAt = new Date().toISOString();
    record.stoppedAt = new Date().toISOString();
    await removeLocalServiceRegistryRecord(record.serviceKey).catch(() => undefined);
    throw new Error(
      `Failed to start runtime service "${serviceName}": ${err instanceof Error ? err.message : String(err)}${stderrExcerpt ? ` | stderr: ${stderrExcerpt.trim()}` : ""}`,
    );
  });

  return { record, readiness: readinessPromise };
}

async function startLocalRuntimeService(input: StartLocalRuntimeServiceInput): Promise<RuntimeServiceRecord> {
  const started = await spawnLocalRuntimeService(input);
  await started.readiness;
  return started.record;
}

function scheduleIdleStop(record: RuntimeServiceRecord) {
  clearIdleTimer(record);
  const stopType = asString(record.stopPolicy?.type, "manual");
  if (stopType !== "idle_timeout") return;
  const idleSeconds = Math.max(1, asNumber(record.stopPolicy?.idleSeconds, 1800));
  record.idleTimer = setTimeout(() => {
    stopRuntimeService(record.id).catch(() => undefined);
  }, idleSeconds * 1000);
}

async function stopRuntimeService(serviceId: string) {
  const record = runtimeServicesById.get(serviceId);
  if (!record) return;
  clearIdleTimer(record);
  record.status = "stopped";
  record.healthStatus = "unknown";
  record.lastUsedAt = new Date().toISOString();
  record.stoppedAt = new Date().toISOString();
  runtimeServicesById.delete(serviceId);
  if (record.reuseKey && runtimeServicesByReuseKey.get(record.reuseKey) === record.id) {
    runtimeServicesByReuseKey.delete(record.reuseKey);
  }
  if (record.child && record.child.pid) {
    await terminateLocalService({
      pid: record.child.pid,
      processGroupId: record.processGroupId ?? record.child.pid,
    });
  } else if (record.providerRef) {
    const pid = Number.parseInt(record.providerRef, 10);
    if (Number.isInteger(pid) && pid > 0) {
      await terminateLocalService({
        pid,
        processGroupId: record.processGroupId,
      });
    }
  }
  await removeLocalServiceRegistryRecord(record.serviceKey);
  await persistRuntimeServiceRecord(record.db, record);
}

async function markPersistedRuntimeServicesStoppedForExecutionWorkspace(input: {
  db: Db;
  executionWorkspaceId: string;
}) {
  const now = new Date();
  await input.db
    .update(workspaceRuntimeServices)
    .set({
      status: "stopped",
      healthStatus: "unknown",
      stoppedAt: now,
      lastUsedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(workspaceRuntimeServices.executionWorkspaceId, input.executionWorkspaceId),
        inArray(workspaceRuntimeServices.status, ["starting", "running"]),
      ),
    );
}

function registerRuntimeService(db: Db | undefined, record: RuntimeServiceRecord) {
  record.db = db;
  runtimeServicesById.set(record.id, record);
  if (record.reuseKey) {
    runtimeServicesByReuseKey.set(record.reuseKey, record.id);
  }

  record.child?.on("exit", (code, signal) => {
    const current = runtimeServicesById.get(record.id);
    if (!current) return;
    clearIdleTimer(current);
    current.status = code === 0 || signal === "SIGTERM" ? "stopped" : "failed";
    current.healthStatus = current.status === "failed" ? "unhealthy" : "unknown";
    current.lastUsedAt = new Date().toISOString();
    current.stoppedAt = new Date().toISOString();
    runtimeServicesById.delete(current.id);
    if (current.reuseKey && runtimeServicesByReuseKey.get(current.reuseKey) === current.id) {
      runtimeServicesByReuseKey.delete(current.reuseKey);
    }
    void removeLocalServiceRegistryRecord(current.serviceKey);
    void persistRuntimeServiceRecord(db, current);
  });
}

function readRuntimeServiceEntries(config: Record<string, unknown>) {
  return listWorkspaceServiceCommandDefinitions(parseObject(config.workspaceRuntime))
    .map((command) => command.rawConfig);
}

export function listConfiguredRuntimeServiceEntries(config: Record<string, unknown>) {
  return readRuntimeServiceEntries(config);
}

function readConfiguredServiceStates(config: Record<string, unknown>) {
  const raw = parseObject(config.serviceStates);
  const states: WorkspaceRuntimeServiceStateMap = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === "running" || value === "stopped" || value === "manual") {
      states[key] = value;
    }
  }
  return states;
}

function readDesiredRuntimeState(value: unknown): WorkspaceRuntimeDesiredState | null {
  return value === "running" || value === "stopped" || value === "manual" ? value : null;
}

export function buildWorkspaceRuntimeDesiredStatePatch(input: {
  config: Record<string, unknown>;
  currentDesiredState: WorkspaceRuntimeDesiredState | null;
  currentServiceStates: WorkspaceRuntimeServiceStateMap | null | undefined;
  action: "start" | "stop" | "restart";
  serviceIndex?: number | null;
}): {
  desiredState: WorkspaceRuntimeDesiredState;
  serviceStates: WorkspaceRuntimeServiceStateMap | null;
} {
  const configuredServices = listConfiguredRuntimeServiceEntries(input.config);
  const fallbackState: WorkspaceRuntimeDesiredState = readDesiredRuntimeState(input.currentDesiredState) ?? "stopped";
  const nextServiceStates: WorkspaceRuntimeServiceStateMap = {};

  for (let index = 0; index < configuredServices.length; index += 1) {
    nextServiceStates[String(index)] = input.currentServiceStates?.[String(index)] ?? fallbackState;
  }

  const nextState: WorkspaceRuntimeDesiredState = input.action === "stop" ? "stopped" : "running";
  const applyActionState = (index: number) => {
    const key = String(index);
    // Manual services are intentionally left under operator control even when
    // an API action targets that individual service.
    if (nextServiceStates[key] === "manual") return;
    nextServiceStates[key] = nextState;
  };
  if (input.serviceIndex === undefined || input.serviceIndex === null) {
    for (let index = 0; index < configuredServices.length; index += 1) {
      applyActionState(index);
    }
  } else if (input.serviceIndex >= 0 && input.serviceIndex < configuredServices.length) {
    applyActionState(input.serviceIndex);
  }

  const desiredState = Object.values(nextServiceStates).some((state) => state === "running")
    ? "running"
    : Object.values(nextServiceStates).some((state) => state === "manual")
      ? "manual"
      : "stopped";

  return {
    desiredState,
    serviceStates: Object.keys(nextServiceStates).length > 0 ? nextServiceStates : null,
  };
}

function selectRuntimeServiceEntries(input: {
  config: Record<string, unknown>;
  serviceIndex?: number | null;
  respectDesiredStates?: boolean;
  defaultDesiredState?: WorkspaceRuntimeDesiredState | null;
  serviceStates?: WorkspaceRuntimeServiceStateMap | null;
}) {
  const entries = listConfiguredRuntimeServiceEntries(input.config);
  const states = input.serviceStates ?? readConfiguredServiceStates(input.config);
  const fallbackState: WorkspaceRuntimeDesiredState = readDesiredRuntimeState(input.defaultDesiredState) ?? "stopped";

  return entries.filter((_, index) => {
    if (input.serviceIndex !== undefined && input.serviceIndex !== null) {
      return index === input.serviceIndex;
    }
    if (!input.respectDesiredStates) return true;
    return (states[String(index)] ?? fallbackState) === "running";
  });
}

export async function ensureRuntimeServicesForRun(input: {
  db?: Db;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  config: Record<string, unknown>;
  adapterEnv: Record<string, string>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}): Promise<RuntimeServiceRef[]> {
  const rawServices = selectRuntimeServiceEntries({
    config: input.config,
    respectDesiredStates: true,
    defaultDesiredState: readDesiredRuntimeState(input.config.desiredState) ?? "running",
    serviceStates: readConfiguredServiceStates(input.config),
  });
  // Held from an earlier acquire (k8s reattach). The live Job has these URLs, so hand them back
  // rather than start copies. Shared services already come back through their reuse key.
  const held = (runtimeServiceLeasesByRun.get(input.runId) ?? []).flatMap(
    (id) => runtimeServicesById.get(id) ?? [],
  );
  // Services run on the server, whatever the agent runs on. A board user can set other names in the
  // service's own `env`.
  const { env: adapterEnv, dropped } = pickServerEnv(input.adapterEnv);
  if (rawServices.length > 0 && dropped.length > 0) {
    await input.onLog?.("stderr", `[paperclip] Workspace services do not get these variables of the agent: ${dropped.join(", ")}\n`);
  }
  const refs: RuntimeServiceRef[] = [];

  try {
    for (const service of rawServices) {
      const { scopeType, scopeId } = resolveServiceScopeId({
        service,
        workspace: input.workspace,
        executionWorkspaceId: input.executionWorkspaceId,
        issue: input.issue,
        runId: input.runId,
        agent: input.agent,
      });
      const identity = resolveRuntimeServiceReuseIdentity({
        service,
        workspace: input.workspace,
        agent: input.agent,
        issue: input.issue,
        adapterEnv,
        scopeType,
        scopeId,
      });
      const { reuseKey } = identity;

      if (reuseKey) {
        const existingId = runtimeServicesByReuseKey.get(reuseKey);
        const existing = existingId ? runtimeServicesById.get(existingId) : null;
        if (existing && existing.status === "running") {
          existing.leaseRunIds.add(input.runId);
          existing.lastUsedAt = new Date().toISOString();
          existing.stoppedAt = null;
          clearIdleTimer(existing);
          void touchLocalServiceRegistryRecord(existing.serviceKey, {
            runtimeServiceId: existing.id,
            lastSeenAt: existing.lastUsedAt,
          });
          await persistRuntimeServiceRecord(input.db, existing);
          leaseRuntimeServiceForRun(input.runId, existing.id);
          refs.push(toRuntimeServiceRef(existing, { reused: true }));
          continue;
        }
      } else {
        const index = held.findIndex(
          (record) =>
            record.status === "running" &&
            record.serviceName === identity.serviceName &&
            record.command === identity.command &&
            record.cwd === identity.serviceCwd &&
            record.envFingerprint === identity.envFingerprint &&
            record.scopeType === scopeType &&
            record.scopeId === scopeId,
        );
        if (index >= 0) {
          // Spliced out so two identical entries in one config still get one service each.
          refs.push(toRuntimeServiceRef(held.splice(index, 1)[0]!, { reused: true }));
          continue;
        }
      }

      const record = await startLocalRuntimeService({
        db: input.db,
        runId: input.runId,
        agent: input.agent,
        issue: input.issue,
        workspace: input.workspace,
        executionWorkspaceId: input.executionWorkspaceId,
        adapterEnv,
        service,
        onLog: input.onLog,
        reuseKey,
        scopeType,
        scopeId,
      });
      registerRuntimeService(input.db, record);
      await persistRuntimeServiceRecord(input.db, record);
      leaseRuntimeServiceForRun(input.runId, record.id);
      refs.push(toRuntimeServiceRef(record));
    }
  } catch (err) {
    await releaseRuntimeServicesForRun(input.runId);
    throw err;
  }

  return refs;
}

type StartRuntimeServicesForWorkspaceControlInput = {
  db?: Db;
  invocationId?: string;
  actor: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  config: Record<string, unknown>;
  adapterEnv: Record<string, string>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  serviceIndex?: number | null;
  respectDesiredStates?: boolean;
};

type WorkspaceControlStartBatch = {
  refs: RuntimeServiceRef[];
  pendingReadiness: LocalRuntimeServiceStart[];
  startedServiceIds: string[];
};

async function startRuntimeServicesForWorkspaceControlUnlocked(
  input: StartRuntimeServicesForWorkspaceControlInput,
  rawServices: Record<string, unknown>[],
  invocationId: string,
  persistenceDb = input.db,
  registryDb = input.db,
  options?: { deferReadiness?: boolean },
): Promise<WorkspaceControlStartBatch> {
  const refs: RuntimeServiceRef[] = [];
  const pendingReadiness: LocalRuntimeServiceStart[] = [];
  const startedServiceIds: string[] = [];

  for (const service of rawServices) {
    const { scopeType, scopeId } = resolveServiceScopeId({
      service,
      workspace: input.workspace,
      executionWorkspaceId: input.executionWorkspaceId,
      issue: input.issue,
      runId: invocationId,
      agent: input.actor,
    });
    const reuseKey = resolveRuntimeServiceReuseIdentity({
      service,
      workspace: input.workspace,
      agent: input.actor,
      issue: input.issue,
      adapterEnv: input.adapterEnv,
      scopeType,
      scopeId,
    }).reuseKey;

    if (reuseKey) {
      const existingId = runtimeServicesByReuseKey.get(reuseKey);
      const existing = existingId ? runtimeServicesById.get(existingId) : null;
      if (existing && existing.status === "running") {
        existing.lastUsedAt = new Date().toISOString();
        existing.stoppedAt = null;
        clearIdleTimer(existing);
        void touchLocalServiceRegistryRecord(existing.serviceKey, {
          runtimeServiceId: existing.id,
          lastSeenAt: existing.lastUsedAt,
        });
        await persistRuntimeServiceRecord(persistenceDb, existing);
        refs.push(toRuntimeServiceRef(existing, { reused: true }));
        continue;
      }
    }

    const startInput: StartLocalRuntimeServiceInput = {
      db: persistenceDb,
      runId: invocationId,
      leaseRunId: null,
      startedByRunId: null,
      agent: input.actor,
      issue: input.issue,
      workspace: input.workspace,
      executionWorkspaceId: input.executionWorkspaceId,
      adapterEnv: input.adapterEnv,
      service,
      onLog: input.onLog,
      reuseKey,
      scopeType,
      scopeId,
    };

    // Manually controlled services are not tied to a heartbeat run lifecycle, so they do not
    // retain a run lease and never persist a startedByRunId foreign key.
    const started = options?.deferReadiness
      ? await spawnLocalRuntimeService(startInput)
      : {
          record: await startLocalRuntimeService(startInput),
          readiness: Promise.resolve(),
        };
    registerRuntimeService(registryDb, started.record);
    await persistRuntimeServiceRecord(persistenceDb, started.record);
    refs.push(toRuntimeServiceRef(started.record));

    if (options?.deferReadiness && !started.record.reused) {
      // Attach a rejection handler immediately; the caller awaits the same promise after
      // the DB transaction commits, but transaction failures may skip that wait path.
      started.readiness.catch(() => undefined);
      pendingReadiness.push(started);
      startedServiceIds.push(started.record.id);
    }
  }

  return { refs, pendingReadiness, startedServiceIds };
}

export async function startRuntimeServicesForWorkspaceControl(
  input: StartRuntimeServicesForWorkspaceControlInput,
): Promise<RuntimeServiceRef[]> {
  const rawServices = selectRuntimeServiceEntries({
    config: input.config,
    serviceIndex: input.serviceIndex,
    respectDesiredStates: input.respectDesiredStates,
    defaultDesiredState: readDesiredRuntimeState(input.config.desiredState) ?? "stopped",
    serviceStates: readConfiguredServiceStates(input.config),
  });
  const invocationId = input.invocationId ?? randomUUID();

  if (rawServices.length === 0 || !input.db || (!input.executionWorkspaceId && !input.workspace.workspaceId)) {
    const batch = await startRuntimeServicesForWorkspaceControlUnlocked(input, rawServices, invocationId);
    return batch.refs;
  }

  let startBatch: WorkspaceControlStartBatch = {
    refs: [],
    pendingReadiness: [],
    startedServiceIds: [],
  };
  try {
    await input.db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;

      if (input.executionWorkspaceId) {
        const [lockedExecutionWorkspace] = await tx
          .select({ id: executionWorkspaces.id })
          .from(executionWorkspaces)
          .where(
            and(
              eq(executionWorkspaces.id, input.executionWorkspaceId),
              eq(executionWorkspaces.companyId, input.actor.companyId),
            ),
          )
          .for("update");
        if (!lockedExecutionWorkspace) throw new Error("Execution workspace not found before starting runtime services");
      }

      if (input.workspace.workspaceId) {
        const [lockedProjectWorkspace] = await tx
          .select({ id: projectWorkspaces.id })
          .from(projectWorkspaces)
          .where(
            and(
              eq(projectWorkspaces.id, input.workspace.workspaceId),
              eq(projectWorkspaces.companyId, input.actor.companyId),
            ),
          )
          .for("update");
        if (!lockedProjectWorkspace) throw new Error("Project workspace not found before starting runtime services");
      }

      // Branch reconciliation takes these same parent row locks before mutating
      // a recorded branch. Persisting a `starting` service row before commit closes
      // the process-start window without holding the DB transaction for readiness.
      startBatch = await startRuntimeServicesForWorkspaceControlUnlocked(
        { ...input, db: txDb },
        rawServices,
        invocationId,
        txDb,
        input.db,
        { deferReadiness: true },
      );
    });

    for (const pending of startBatch.pendingReadiness) {
      try {
        await pending.readiness;
        await persistRuntimeServiceRecord(input.db, pending.record);
      } catch (error) {
        await persistRuntimeServiceRecord(input.db, pending.record).catch(() => undefined);
        throw error;
      }
    }

    return startBatch.refs.map((ref) => {
      const record = runtimeServicesById.get(ref.id);
      return record ? toRuntimeServiceRef(record, { reused: ref.reused }) : ref;
    });
  } catch (error) {
    for (const serviceId of startBatch.startedServiceIds) {
      await stopRuntimeService(serviceId).catch(() => undefined);
    }
    throw error;
  }
}

export async function releaseRuntimeServicesForRun(runId: string) {
  const acquired = runtimeServiceLeasesByRun.get(runId) ?? [];
  runtimeServiceLeasesByRun.delete(runId);
  for (const serviceId of acquired) {
    const record = runtimeServicesById.get(serviceId);
    if (!record) continue;
    record.leaseRunIds.delete(runId);
    record.lastUsedAt = new Date().toISOString();
    const stopType = asString(record.stopPolicy?.type, record.lifecycle === "ephemeral" ? "on_run_finish" : "manual");
    await persistRuntimeServiceRecord(record.db, record);
    if (record.leaseRunIds.size === 0) {
      if (record.lifecycle === "ephemeral" || stopType === "on_run_finish") {
        await stopRuntimeService(serviceId);
        continue;
      }
      scheduleIdleStop(record);
    }
  }
}

export async function stopRuntimeServicesForExecutionWorkspace(input: {
  db?: Db;
  executionWorkspaceId: string;
  workspaceCwd?: string | null;
  runtimeServiceId?: string | null;
}) {
  const normalizedWorkspaceCwd = input.workspaceCwd ? path.resolve(input.workspaceCwd) : null;
  const matchingServiceIds = Array.from(runtimeServicesById.values())
    .filter((record) => {
      if (input.runtimeServiceId) return record.id === input.runtimeServiceId;
      if (record.executionWorkspaceId === input.executionWorkspaceId) return true;
      if (!normalizedWorkspaceCwd || !record.cwd) return false;
      const resolvedCwd = path.resolve(record.cwd);
      return (
        resolvedCwd === normalizedWorkspaceCwd ||
        resolvedCwd.startsWith(`${normalizedWorkspaceCwd}${path.sep}`)
      );
    })
    .map((record) => record.id);

  for (const serviceId of matchingServiceIds) {
    await stopRuntimeService(serviceId);
  }

  if (input.db) {
    if (input.runtimeServiceId) {
      const now = new Date();
      await input.db
        .update(workspaceRuntimeServices)
        .set({
          status: "stopped",
          healthStatus: "unknown",
          stoppedAt: now,
          lastUsedAt: now,
          updatedAt: now,
        })
        .where(eq(workspaceRuntimeServices.id, input.runtimeServiceId));
    } else {
      await markPersistedRuntimeServicesStoppedForExecutionWorkspace({
        db: input.db,
        executionWorkspaceId: input.executionWorkspaceId,
      });
    }
  }
}

export async function stopRuntimeServicesForProjectWorkspace(input: {
  db?: Db;
  projectWorkspaceId: string;
  runtimeServiceId?: string | null;
}) {
  const matchingServiceIds = Array.from(runtimeServicesById.values())
    .filter((record) => {
      if (input.runtimeServiceId) return record.id === input.runtimeServiceId;
      return record.projectWorkspaceId === input.projectWorkspaceId && record.scopeType === "project_workspace";
    })
    .map((record) => record.id);

  for (const serviceId of matchingServiceIds) {
    await stopRuntimeService(serviceId);
  }

  if (input.db) {
    const now = new Date();
    await input.db
      .update(workspaceRuntimeServices)
      .set({
        status: "stopped",
        healthStatus: "unknown",
        stoppedAt: now,
        lastUsedAt: now,
        updatedAt: now,
      })
      .where(
        input.runtimeServiceId
          ? eq(workspaceRuntimeServices.id, input.runtimeServiceId)
          : and(
              eq(workspaceRuntimeServices.projectWorkspaceId, input.projectWorkspaceId),
              eq(workspaceRuntimeServices.scopeType, "project_workspace"),
              inArray(workspaceRuntimeServices.status, ["starting", "running"]),
            ),
      );
  }
}

export async function listWorkspaceRuntimeServicesForProjectWorkspaces(
  db: Db,
  companyId: string,
  projectWorkspaceIds: string[],
) {
  if (projectWorkspaceIds.length === 0) return new Map<string, typeof workspaceRuntimeServices.$inferSelect[]>();
  const rows = await db
    .select()
    .from(workspaceRuntimeServices)
    .where(
      and(
        eq(workspaceRuntimeServices.companyId, companyId),
        inArray(workspaceRuntimeServices.projectWorkspaceId, projectWorkspaceIds),
        eq(workspaceRuntimeServices.scopeType, "project_workspace"),
      ),
    )
    .orderBy(desc(workspaceRuntimeServices.updatedAt), desc(workspaceRuntimeServices.createdAt));

  const grouped = new Map<string, typeof workspaceRuntimeServices.$inferSelect[]>();
  for (const row of rows) {
    if (!row.projectWorkspaceId) continue;
    const existing = grouped.get(row.projectWorkspaceId);
    if (existing) existing.push(row);
    else grouped.set(row.projectWorkspaceId, [row]);
  }
  return grouped;
}

export async function reconcilePersistedRuntimeServicesOnStartup(db: Db) {
  const rows = await db
    .select()
    .from(workspaceRuntimeServices)
    .where(
      and(
        eq(workspaceRuntimeServices.provider, "local_process"),
        inArray(workspaceRuntimeServices.status, ["starting", "running", "stopped"]),
      ),
    );

  if (rows.length === 0) return { reconciled: 0, adopted: 0, stopped: 0 };

  let reconciled = 0;
  let adopted = 0;
  let stopped = 0;
  for (const row of rows) {
    let adoptedRecord = await findLocalServiceRegistryRecordByRuntimeServiceId({
      runtimeServiceId: row.id,
      profileKind: "workspace-runtime",
    });
    if (
      adoptedRecord
      && (
        adoptedRecord.command !== row.command
        || adoptedRecord.serviceName !== row.serviceName
        || adoptedRecord.envFingerprint !== (row.reuseKey ?? "")
        || adoptedRecord.port !== (row.port ?? null)
        || (row.cwd !== null && path.resolve(adoptedRecord.cwd) !== path.resolve(row.cwd))
      )
    ) {
      await removeLocalServiceRegistryRecord(adoptedRecord.serviceKey);
      adoptedRecord = null;
    }
    if (!adoptedRecord && row.command && row.cwd) {
      adoptedRecord = await findAdoptableLocalService({
        serviceKey: createLocalServiceKey({
          profileKind: "workspace-runtime",
          serviceName: row.serviceName,
          cwd: row.cwd,
          command: row.command,
          envFingerprint: row.reuseKey ?? "",
          port: null,
          scope: {
            scopeType: row.scopeType as RuntimeServiceRecord["scopeType"],
            scopeId: row.scopeId ?? null,
            executionWorkspaceId: row.executionWorkspaceId ?? null,
            reuseKey: row.reuseKey ?? null,
          },
        }),
        profileKind: "workspace-runtime",
        serviceName: row.serviceName,
        command: row.command,
        cwd: row.cwd,
        envFingerprint: row.reuseKey ?? "",
        port: row.port ?? null,
        url: row.url ?? null,
      });
    }
    if (adoptedRecord) {
      const adoptedUrl = adoptedRecord.url ?? row.url ?? null;
      if (!(await isRuntimeServiceUrlHealthy(adoptedUrl, { serviceName: row.serviceName, command: row.command }))) {
        await removeLocalServiceRegistryRecord(adoptedRecord.serviceKey);
      } else {
        const record: RuntimeServiceRecord = {
          id: row.id,
          companyId: row.companyId,
          projectId: row.projectId ?? null,
          projectWorkspaceId: row.projectWorkspaceId ?? null,
          executionWorkspaceId: row.executionWorkspaceId ?? null,
          issueId: row.issueId ?? null,
          serviceName: row.serviceName,
          status: "running",
          lifecycle: row.lifecycle as RuntimeServiceRecord["lifecycle"],
          scopeType: row.scopeType as RuntimeServiceRecord["scopeType"],
          scopeId: row.scopeId ?? null,
          reuseKey: row.reuseKey ?? null,
          command: row.command ?? null,
          cwd: row.cwd ?? null,
          port: adoptedRecord.port ?? row.port ?? null,
          url: adoptedRecord.url ?? row.url ?? null,
          provider: "local_process",
          providerRef: String(adoptedRecord.pid),
          ownerAgentId: row.ownerAgentId ?? null,
          startedByRunId: row.startedByRunId ?? null,
          lastUsedAt: new Date().toISOString(),
          startedAt: row.startedAt.toISOString(),
          stoppedAt: null,
          stopPolicy: (row.stopPolicy as Record<string, unknown> | null) ?? null,
          healthStatus: "healthy",
          reused: true,
          db,
          child: null,
          leaseRunIds: new Set(),
          idleTimer: null,
          envFingerprint: row.reuseKey ?? "",
          serviceKey: adoptedRecord.serviceKey,
          profileKind: "workspace-runtime",
          processGroupId: adoptedRecord.processGroupId ?? null,
        };
        registerRuntimeService(db, record);
        await touchLocalServiceRegistryRecord(adoptedRecord.serviceKey, {
          runtimeServiceId: row.id,
          lastSeenAt: record.lastUsedAt,
        });
        await persistRuntimeServiceRecord(db, record);
        reconciled += 1;
        adopted += 1;
        continue;
      }
    }

    if (row.status === "stopped") {
      continue;
    }

    const now = new Date();
    await db
      .update(workspaceRuntimeServices)
      .set({
        status: "stopped",
        healthStatus: "unknown",
        stoppedAt: now,
        lastUsedAt: now,
        updatedAt: now,
      })
      .where(eq(workspaceRuntimeServices.id, row.id));
    const registryRecord = await findLocalServiceRegistryRecordByRuntimeServiceId({
      runtimeServiceId: row.id,
      profileKind: "workspace-runtime",
    });
    if (registryRecord) {
      await removeLocalServiceRegistryRecord(registryRecord.serviceKey);
    }
    reconciled += 1;
    stopped += 1;
  }

  return { reconciled, adopted, stopped };
}

export async function restartDesiredRuntimeServicesOnStartup(db: Db) {
  let restarted = 0;
  let failed = 0;

  const projectWorkspaceRows = await db
    .select()
    .from(projectWorkspaces);
  const projectWorkspaceRowsById = new Map(projectWorkspaceRows.map((row) => [row.id, row] as const));

  for (const row of projectWorkspaceRows) {
    const runtimeConfig = readProjectWorkspaceRuntimeConfig((row.metadata as Record<string, unknown> | null) ?? null);
    if (runtimeConfig?.desiredState !== "running" || !runtimeConfig.workspaceRuntime || !row.cwd) continue;

    try {
      const refs = await startRuntimeServicesForWorkspaceControl({
        db,
        actor: { id: null, name: "Paperclip", companyId: row.companyId },
        issue: null,
        workspace: {
          baseCwd: row.cwd,
          source: "project_primary",
          projectId: row.projectId,
          workspaceId: row.id,
          repoUrl: row.repoUrl ?? null,
          repoRef: row.repoRef ?? null,
          strategy: "project_primary",
          cwd: row.cwd,
          branchName: row.defaultRef ?? row.repoRef ?? null,
          worktreePath: null,
          warnings: [],
          created: false,
        },
        config: {
          workspaceRuntime: runtimeConfig.workspaceRuntime,
          desiredState: runtimeConfig.desiredState,
          serviceStates: runtimeConfig.serviceStates ?? null,
        },
        adapterEnv: {},
        respectDesiredStates: true,
      });
      if (refs.length > 0) restarted += refs.filter((ref) => !ref.reused).length;
    } catch {
      failed += 1;
    }
  }

  const executionWorkspaceRows = await db
    .select()
    .from(executionWorkspaces)
    .where(inArray(executionWorkspaces.status, ["active", "idle", "in_review", "cleanup_failed"]));

  for (const row of executionWorkspaceRows) {
    const config = readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null);
    const inheritedRuntimeConfig = row.projectWorkspaceId
      ? readProjectWorkspaceRuntimeConfig(
          (projectWorkspaceRowsById.get(row.projectWorkspaceId)?.metadata as Record<string, unknown> | null) ?? null,
        )?.workspaceRuntime ?? null
      : null;
    const effectiveRuntimeConfig = config?.workspaceRuntime ?? inheritedRuntimeConfig;
    if (config?.desiredState !== "running" || !effectiveRuntimeConfig || !row.cwd) continue;

    try {
      const refs = await startRuntimeServicesForWorkspaceControl({
        db,
        actor: { id: null, name: "Paperclip", companyId: row.companyId },
        issue: row.sourceIssueId
          ? {
              id: row.sourceIssueId,
              identifier: null,
              title: row.name,
            }
          : null,
        workspace: {
          baseCwd: row.cwd,
          source: row.mode === "shared_workspace" ? "project_primary" : "task_session",
          projectId: row.projectId,
          workspaceId: row.projectWorkspaceId ?? null,
          repoUrl: row.repoUrl ?? null,
          repoRef: row.baseRef ?? null,
          strategy: row.strategyType === "git_worktree" ? "git_worktree" : "project_primary",
          cwd: row.cwd,
          branchName: row.branchName ?? null,
          worktreePath: row.strategyType === "git_worktree" ? row.cwd : null,
          warnings: [],
          created: false,
        },
        executionWorkspaceId: row.id,
        config: {
          workspaceRuntime: effectiveRuntimeConfig,
          desiredState: config.desiredState,
          serviceStates: config.serviceStates ?? null,
        },
        adapterEnv: {},
        respectDesiredStates: true,
      });
      if (refs.length > 0) restarted += refs.filter((ref) => !ref.reused).length;
    } catch {
      failed += 1;
    }
  }

  return { restarted, failed };
}

export async function persistAdapterManagedRuntimeServices(input: {
  db: Db;
  adapterType: string;
  runId: string;
  agent: ExecutionWorkspaceAgentRef;
  issue: ExecutionWorkspaceIssueRef | null;
  workspace: RealizedExecutionWorkspace;
  executionWorkspaceId?: string | null;
  reports: AdapterRuntimeServiceReport[];
}) {
  const refs = normalizeAdapterManagedRuntimeServices(input);
  if (refs.length === 0) return refs;

  const existingRows = await input.db
    .select()
    .from(workspaceRuntimeServices)
    .where(inArray(workspaceRuntimeServices.id, refs.map((ref) => ref.id)));
  const existingById = new Map(existingRows.map((row) => [row.id, row]));

  for (const ref of refs) {
    const existing = existingById.get(ref.id);
    const startedAt = existing?.startedAt ?? new Date(ref.startedAt);
    const createdAt = existing?.createdAt ?? new Date();
    await input.db
      .insert(workspaceRuntimeServices)
      .values({
        id: ref.id,
        companyId: ref.companyId,
        projectId: ref.projectId,
        projectWorkspaceId: ref.projectWorkspaceId,
        executionWorkspaceId: ref.executionWorkspaceId,
        issueId: ref.issueId,
        scopeType: ref.scopeType,
        scopeId: ref.scopeId,
        serviceName: ref.serviceName,
        status: ref.status,
        lifecycle: ref.lifecycle,
        reuseKey: ref.reuseKey,
        command: ref.command,
        cwd: ref.cwd,
        port: ref.port,
        url: ref.url,
        provider: ref.provider,
        providerRef: ref.providerRef,
        ownerAgentId: ref.ownerAgentId,
        startedByRunId: ref.startedByRunId,
        lastUsedAt: new Date(ref.lastUsedAt),
        startedAt,
        stoppedAt: ref.stoppedAt ? new Date(ref.stoppedAt) : null,
        stopPolicy: ref.stopPolicy,
        healthStatus: ref.healthStatus,
        createdAt,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: workspaceRuntimeServices.id,
        set: {
          projectId: ref.projectId,
          projectWorkspaceId: ref.projectWorkspaceId,
          executionWorkspaceId: ref.executionWorkspaceId,
          issueId: ref.issueId,
          scopeType: ref.scopeType,
          scopeId: ref.scopeId,
          serviceName: ref.serviceName,
          status: ref.status,
          lifecycle: ref.lifecycle,
          reuseKey: ref.reuseKey,
          command: ref.command,
          cwd: ref.cwd,
          port: ref.port,
          url: ref.url,
          provider: ref.provider,
          providerRef: ref.providerRef,
          ownerAgentId: ref.ownerAgentId,
          startedByRunId: ref.startedByRunId,
          lastUsedAt: new Date(ref.lastUsedAt),
          startedAt,
          stoppedAt: ref.stoppedAt ? new Date(ref.stoppedAt) : null,
          stopPolicy: ref.stopPolicy,
          healthStatus: ref.healthStatus,
          updatedAt: new Date(),
        },
      });
  }

  return refs;
}

export function buildWorkspaceReadyComment(input: {
  workspace: RealizedExecutionWorkspace;
  runtimeServices: RuntimeServiceRef[];
}) {
  const lines = ["## Workspace Ready", ""];
  lines.push(`- Strategy: \`${input.workspace.strategy}\``);
  if (input.workspace.branchName) lines.push(`- Branch: \`${input.workspace.branchName}\``);
  lines.push(`- CWD: \`${input.workspace.cwd}\``);
  if (input.workspace.worktreePath && input.workspace.worktreePath !== input.workspace.cwd) {
    lines.push(`- Worktree: \`${input.workspace.worktreePath}\``);
  }
  for (const warning of input.workspace.warnings) {
    lines.push(`- Warning: ${warning}`);
  }
  for (const service of input.runtimeServices) {
    const detail = service.url ? `${service.serviceName}: ${service.url}` : `${service.serviceName}: running`;
    const suffix = service.reused ? " (reused)" : "";
    lines.push(`- Service: ${detail}${suffix}`);
  }
  return lines.join("\n");
}
