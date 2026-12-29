import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  asString,
  asNumber,
  asBoolean,
  parseObject,
  readPaperclipRuntimeSkillEntries,
  resolvePaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
  ClaudeSkillSourceUnavailableError,
  prepareClaudePromptBundle,
  readCatalogBackedSkillKeys,
  toPodAddress,
} from "./prompt-cache.js";
import {
  PROMPT_BUNDLE_INSTRUCTIONS_DIR,
  PROMPT_BUNDLE_SECRET_MAX_BYTES,
  PromptBundleOverBudgetError,
  PromptBundleTooManyFilesError,
  buildPromptBundleSecretProjection,
  skillSourceNeedsProjection,
} from "./prompt-bundle-projection.js";
import type {
  PromptBundleSecretProjection,
  PromptBundleSymlinkCycleError,
  PromptBundleSymlinkEscapesTreeError,
  PromptBundleTooManyDirsError,
} from "./prompt-bundle-projection.js";
import {
  parseClaudeStreamJson,
  describeClaudeFailure,
  isClaudeMaxTurnsResult,
  isClaudeUnknownSessionError,
  isClaudeImmutableThinkingBlockError,
  classifyClaudeUpstreamFailure,
  isClaudeSkillNotFoundStartupFailure,
  extractClaudeRetryNotBefore,
} from "./parse.js";
import { getSelfPodInfo, getBatchApi, getCoreApi, getLogApi, SELF_POD_DATA_MOUNT_PATH } from "./k8s-client.js";
// PEN-5120: the collector half. Reads the marked transcript back off the
// container log when `podLogPath` addresses a volume this process cannot open.
import { collectPodLogStream, pumpPodLogRequest } from "./pod-log-stream.js";

/**
 * PEN-4932 stage 4b sizing cache — the MEASUREMENT only, never the payload.
 *
 * `buildPromptBundleSecretProjection` returns the projected file bytes, and this is a
 * module-level map on a long-lived server process: retaining those would be a megabyte
 * per distinct bundle held forever. Only the handful of numbers the log line prints is
 * kept, so a full cache costs kilobytes regardless of how large the trees are.
 */
type PromptBundleSizedOutcome = { outcome: "sized" } & Pick<
  PromptBundleSecretProjection,
  | "totalValueBytes"
  | "fileCount"
  | "binaryFileCount"
  | "resolvedSymlinkCount"
  | "danglingSymlinkCount"
  | "skippedNonRegularCount"
  | "bytesBySkillKey"
  | "escalationThresholdCrossed"
>;

/**
 * A refusal is cached too, and that is the whole point rather than a detail.
 *
 * `buildPromptBundleSecretProjection` throws on an over-budget or over-file-count
 * bundle, so caching only the success path would leave exactly the LARGEST bundles —
 * the ones this measurement exists to find — re-reading the whole skill farm on every
 * run forever. Sound to cache because both refusals are deterministic for a given
 * cache key: the key covers the content hash, the sources, the mount and the catalog
 * set, and the thresholds are constants, so the same key cannot refuse once and
 * succeed the next time.
 *
 * ⚠️ ONLY those two. An I/O fault (ENOENT mid-walk, EIO off CephFS) is transient, and
 * caching one would suppress the measurement for the life of the process on the
 * strength of a blip — so those are reported and NOT remembered.
 */
type PromptBundleRefusedOutcome = {
  outcome: "refused";
  errorName: string;
  /**
   * The refusal's STRUCTURED fields, never its rendered message.
   *
   * `PromptBundleOverBudgetError`'s message embeds the company and run that first hit
   * it. Caching that string would make a later run's warn line carry `runId: <this
   * run>` beside an `error` naming a different one, so a reader joining on the run id
   * in the message lands on the wrong run. Only run-independent facts are kept, and
   * the line is rendered per emit against the run actually emitting it.
   */
  detail:
    | {
        kind: "over_budget";
        totalValueBytes: number;
        maxBytes: number;
        fileCount: number;
        bytesBySkillKey: Record<string, number>;
      }
    | { kind: "too_many_files"; skillKey: string; limit: number }
    | { kind: "symlink_escapes_tree"; skillKey: string; linkPath: string; resolvedTarget: string; treeRoot: string }
    | { kind: "symlink_cycle"; skillKey: string; linkPath: string; resolvedTarget: string }
    | { kind: "too_many_dirs"; skillKey: string; limit: number };
};

/** The cached refusal's run-independent fields, as a refusal this run can report. */
export function describeProjectionRefusal(
  err:
    | PromptBundleOverBudgetError
    | PromptBundleTooManyFilesError
    | PromptBundleSymlinkEscapesTreeError
    | PromptBundleSymlinkCycleError
    | PromptBundleTooManyDirsError,
): PromptBundleRefusedOutcome {
  // `name`, not `instanceof` — see `isDeterministicProjectionRefusal`. Getting this
  // wrong does not throw: it silently reports a too-many-files refusal as an
  // over-budget one with undefined byte fields.
  if (err.name === "PromptBundleTooManyFilesError") {
    return {
      outcome: "refused",
      errorName: err.name,
      detail: { kind: "too_many_files", skillKey: err.skillKey, limit: err.limit },
    };
  }
  if (err.name === "PromptBundleTooManyDirsError") {
    return {
      outcome: "refused",
      errorName: err.name,
      detail: { kind: "too_many_dirs", skillKey: err.skillKey, limit: err.limit },
    };
  }
  if (err.name === "PromptBundleSymlinkEscapesTreeError") {
    return {
      outcome: "refused",
      errorName: err.name,
      detail: {
        kind: "symlink_escapes_tree",
        skillKey: err.skillKey,
        linkPath: err.linkPath,
        resolvedTarget: err.resolvedTarget,
        treeRoot: err.treeRoot,
      },
    };
  }
  if (err.name === "PromptBundleSymlinkCycleError") {
    return {
      outcome: "refused",
      errorName: err.name,
      detail: {
        kind: "symlink_cycle",
        skillKey: err.skillKey,
        linkPath: err.linkPath,
        resolvedTarget: err.resolvedTarget,
      },
    };
  }
  return {
    outcome: "refused",
    errorName: err.name,
    detail: {
      kind: "over_budget",
      totalValueBytes: err.totalValueBytes,
      maxBytes: err.maxBytes,
      fileCount: err.fileCount,
      bytesBySkillKey: err.bytesBySkillKey,
    },
  };
}

type PromptBundleSizing = PromptBundleSizedOutcome | PromptBundleRefusedOutcome;

const EMPTY_PROMPT_BUNDLE_SIZING: PromptBundleSizedOutcome = {
  outcome: "sized",
  totalValueBytes: 0,
  fileCount: 0,
  binaryFileCount: 0,
  resolvedSymlinkCount: 0,
  danglingSymlinkCount: 0,
  skippedNonRegularCount: 0,
  bytesBySkillKey: {},
  escalationThresholdCrossed: false,
};

function summarizePromptBundleProjection(
  projection: PromptBundleSecretProjection | null,
): PromptBundleSizedOutcome {
  if (!projection) return EMPTY_PROMPT_BUNDLE_SIZING;
  return {
    outcome: "sized",
    totalValueBytes: projection.totalValueBytes,
    fileCount: projection.fileCount,
    binaryFileCount: projection.binaryFileCount,
    resolvedSymlinkCount: projection.resolvedSymlinkCount,
    danglingSymlinkCount: projection.danglingSymlinkCount,
    skippedNonRegularCount: projection.skippedNonRegularCount,
    bytesBySkillKey: projection.bytesBySkillKey,
    escalationThresholdCrossed: projection.escalationThresholdCrossed,
  };
}

/**
 * The two deterministic refusals, as opposed to a transient I/O fault.
 *
 * Discriminated on the constructor-set `name`, NOT on `instanceof`. A prototype check
 * compares class identity, which is per module instance — and this module's graph is
 * partially mocked in tests, so the same class imported down two paths is two objects
 * and the check silently reports false. Measured: `instanceof` misrouted a
 * `PromptBundleTooManyFilesError` into the over-budget branch under the full suite
 * while passing in isolation. `name` is a string both constructors set explicitly, so
 * it cannot be duplicated apart from the value it carries.
 */
const DETERMINISTIC_PROJECTION_REFUSAL_NAMES = new Set([
  "PromptBundleOverBudgetError",
  "PromptBundleTooManyFilesError",
]);

/**
 * Refusals that are REPORTED but deliberately NOT cached.
 *
 * ⚠️ THE OBVIOUS REASONING HERE IS WRONG, AND IT WAS WRITTEN DOWN WRONG ONCE. The
 * tempting claim is that the symlink refusals are deterministic for a sizing key
 * "because `hashPathContents` hashes a link's target". It does not hash what these
 * checks read. `prompt-cache.ts:190-204` hashes `symlink:<relPath>` and then the
 * TARGET'S CONTENTS under the link's own relPath — the resolved **path** never enters
 * the hash, and the resolved path is the only input the escape and cycle tests use.
 *
 * So the key cannot separate the cases these refusals distinguish:
 *
 *   * **Escape.** `link -> ../outside/a.md` refuses. The operator does exactly what the
 *     error message tells them — re-points it at an in-tree `a.md` with identical bytes
 *     — and the hash is unchanged, so a cached refusal would replay for the life of the
 *     process against a tree that is now correct. The reverse retarget keeps a cached
 *     `sized`, so a real escape would never be reported.
 *   * **Cycle.** `hashPathContents` keeps ONE GLOBAL `seenDirectories`, so a revisited
 *     directory hashes as `dir:<rel>` + `loop` for a genuine cycle (`x/self -> x`) and
 *     for a lawful sibling link (`x/self -> y`, where `y` was hashed first) alike.
 *     Retargeting between them leaves the hash identical.
 *
 * Folding every resolved target path into `promptBundleSizingKey` would also fix it,
 * but these trees are rare and re-walking one costs little, so not caching is the
 * cheaper correct answer. Changing `hashPathContents` is NOT an option: it would move
 * `bundleKey` across the whole fleet.
 */
const UNCACHEABLE_PROJECTION_REFUSAL_NAMES = new Set([
  "PromptBundleSymlinkEscapesTreeError",
  "PromptBundleSymlinkCycleError",
  // Same reason: directory-visit blow-up is a property of the LINK GRAPH, and the link
  // graph is what the sizing key cannot see. A tree whose links are re-pointed to stop
  // expanding would otherwise keep replaying this refusal.
  "PromptBundleTooManyDirsError",
]);

function isDeterministicProjectionRefusal(err: unknown): boolean {
  return err instanceof Error && DETERMINISTIC_PROJECTION_REFUSAL_NAMES.has(err.name);
}

/** A refusal worth reporting on this run, but not worth remembering for later ones. */
function isUncacheableProjectionRefusal(err: unknown): boolean {
  return err instanceof Error && UNCACHEABLE_PROJECTION_REFUSAL_NAMES.has(err.name);
}

/**
 * Every DELIBERATE refusal `buildPromptBundleSecretProjection` can raise.
 *
 * The union of the two sets above — they partition the same five by whether a
 * sizing key may remember them, which is a question about the measurement path
 * and says nothing about how the DELIVERY path should report one.
 *
 * Keyed on `name` for the reason given above: this module is imported down more
 * than one path in a partially-mocked graph, where `instanceof` compares class
 * identity per module instance and silently reports false.
 */
function isProjectionRefusal(err: unknown): boolean {
  return isDeterministicProjectionRefusal(err) || isUncacheableProjectionRefusal(err);
}

/**
 * Everything the projection's SIZE depends on, hashed.
 *
 * `bundleKey` already covers the instructions and every skill's key, runtimeName and
 * tree contents. What it does not cover is the filter: `skillSourceNeedsProjection`
 * reads each `source` path, the server mount and the catalog-backed set, and two runs
 * could share a bundle key while disagreeing on which entries travel. Folding those in
 * makes an equal key a sufficient condition for an equal measurement, which is what
 * lets the cached value be reported as this run's own rather than as an approximation.
 *
 * All metadata, so building this reads no files — the point of the cache.
 */
export function promptBundleSizingKey(input: {
  bundleKey: string;
  serverDataMountPath: string;
  skills: Array<{ key: string; runtimeName: string; source: string }>;
  catalogBackedSkillKeys: ReadonlySet<string>;
}): string {
  const hash = createHash("sha256");
  hash.update("paperclip-prompt-bundle-sizing:v1\n");
  hash.update(`${input.bundleKey}\n`);
  hash.update(`mount:${input.serverDataMountPath}\n`);
  for (const entry of [...input.skills].sort((a, b) => a.key.localeCompare(b.key))) {
    hash.update(
      `skill:${entry.key}\u0000${entry.runtimeName}\u0000${entry.source}\u0000` +
        `${input.catalogBackedSkillKeys.has(entry.key) ? "1" : "0"}\n`,
    );
  }
  return hash.digest("hex");
}

/**
 * Bound on the sizing cache. A server sees one entry per distinct (bundle, skill-set)
 * pair across every company it runs; this caps the map rather than letting it track
 * that unboundedly. Oldest-first eviction via `Map`'s insertion order — not an LRU,
 * because the access pattern here is "the same few bundles, repeatedly" and the cost
 * of a miss is one re-read, not a fault.
 */
const PROMPT_BUNDLE_SIZING_CACHE_MAX_ENTRIES = 256;
const PROMPT_BUNDLE_SIZING_CACHE = new Map<string, PromptBundleSizing>();

/**
 * Refusal KINDS whose verdict the sizing key cannot reproduce — see
 * `UNCACHEABLE_PROJECTION_REFUSAL_NAMES` for the two collisions that make it so.
 *
 * Keyed on the outcome's `detail.kind` rather than on the error, so the decision is a
 * pure function of the thing being cached rather than a boolean threaded out of a
 * `catch`. That is what makes it directly testable: deleting the guard changes this
 * function's observable behaviour, instead of silently changing a call site.
 */
const UNCACHEABLE_PROJECTION_REFUSAL_KINDS = new Set(["symlink_escapes_tree", "symlink_cycle", "too_many_dirs"]);

/**
 * Remember this sizing for later runs, UNLESS it is a refusal the key cannot tell from
 * its own fix. Reporting is unaffected — an uncached refusal is recomputed and re-warned
 * on the next run, so the "refusals stay visible on every run" property is preserved;
 * only the re-walk is paid.
 */
export function rememberProjectionSizingUnlessUncacheable(key: string, sizing: PromptBundleSizing): void {
  if (sizing.outcome === "refused" && UNCACHEABLE_PROJECTION_REFUSAL_KINDS.has(sizing.detail.kind)) return;
  rememberPromptBundleSizing(key, sizing);
}

/** Test seam: what the sizing cache currently holds for a key, if anything. */
export function peekProjectionSizing(key: string): PromptBundleSizing | undefined {
  return PROMPT_BUNDLE_SIZING_CACHE.get(key);
}

function rememberPromptBundleSizing(key: string, sizing: PromptBundleSizing): void {
  PROMPT_BUNDLE_SIZING_CACHE.set(key, sizing);
  while (PROMPT_BUNDLE_SIZING_CACHE.size > PROMPT_BUNDLE_SIZING_CACHE_MAX_ENTRIES) {
    const oldest = PROMPT_BUNDLE_SIZING_CACHE.keys().next();
    if (oldest.done) break;
    PROMPT_BUNDLE_SIZING_CACHE.delete(oldest.value);
  }
}
import {
  ADAPTER_TYPE_LABEL,
  ADAPTER_TYPE as ADAPTER_TYPE_VALUE,
  createSweepGate,
  DEFAULT_SWEEP_AGE_FLOOR_SEC,
  DEFAULT_SWEEP_INTERVAL_SEC,
  DEFAULT_SWEEP_TIMEOUT_MS,
  LAUNCH_AT_ANNOTATION,
  MANAGED_BY_LABEL,
  MANAGED_BY_VALUE,
  RUN_ID_LABEL,
} from "./secret-sweep.js";
import {
  buildJobManifest,
  buildPodLogPath,
  // PEN-5120: the prefix the container stamps on each transcript line it writes
  // to stdout when the server cannot reach the Job volume. Read here so the
  // failure diagnostic can tell the run output apart from the run error.
  POD_LOG_STREAM_MARKER,
  resolveDataMountPath,
  resolveJobIsolation,
  // PEN-2585: the directive below names this run's durable memory root, and
  // `buildEnvVars` exports the same root as AGENT_HOME. Imported rather than
  // re-derived for the same reason as `resolvePromptCacheRoot` above — two
  // spellings of a durable path both LOOK durable, and a run handed the wrong
  // one cannot tell, which is the whole failure mode this directive closes.
  resolveMountedAgentBundleHome,
  sanitizeLabelValue,
  // PEN-4932: lives in job-manifest.ts because `buildJobManifest`'s
  // `data_claim_foreign` warning has to name the very directory this resolves.
  // Two copies would drift, and the warning would then name a path no run reads.
  resolvePromptCacheRoot,
  // PEN-4932 stage 4b, same reason as `resolvePromptCacheRoot` above: this
  // process has to answer "can the pod see what I am about to write" BEFORE it
  // calls `buildJobManifest`, and the answer is the builder's own claim
  // precedence. Imported rather than re-derived so the two cannot drift.
  resolveDataClaimName,
  // PEN-4932 stage 4b: the per-agent claim's GATE and NAME. Same reason again —
  // this process provisions the claim the builder will mount, so the two must
  // read the same derivation or the Job mounts a claim nothing created.
  resolveAgentWorkspaceClaimName,
  serverHoldsJobDataClaim,
  type JobIsolation,
  type PromptBundleSecret,
} from "./job-manifest.js";
import { ensureAgentWorkspacePvc } from "./workspace-pvc.js";
import type * as k8s from "@kubernetes/client-node";
import { PatchStrategy, setHeaderOptions } from "@kubernetes/client-node";

const POLL_INTERVAL_MS = 2000;
const KEEPALIVE_INTERVAL_MS = 15_000;
// How long cleanup waits for a Job's pods to actually disappear before giving
// up and leaving the Job + Secrets to K8s GC (BLO-35486).
//
// INVARIANT: this must exceed the pod's terminationGracePeriodSeconds, which is
// what the wait is actually waiting on. `buildJobManifest` (job-manifest.ts) sets
// none, so pods ride the K8s 30s default — 2x headroom. The two values live in
// different files: raising the grace period past this makes *every* teardown hit
// the timeout and fail closed, retaining Job + Secrets with no reaper to collect
// them.
const POD_TEARDOWN_TIMEOUT_MS = 60_000;
const K8S_CONCURRENCY_GUARD_TIMEOUT_MS = 15_000;
// RUN_ID_LABEL / MANAGED_BY_* / ADAPTER_TYPE_* are imported from secret-sweep.ts
// so the labels written at Secret creation and the selector the orphan sweep
// queries with cannot drift apart (BLO-21857).
const ISOLATION_MODE_LABEL = "paperclip.io/isolation-mode";
const ISOLATION_KEY_LABEL = "paperclip.io/isolation-key";
/** Pod-log path stamped on the Job at creation (BLO-39114). Read verbatim — never recomputed. */
const POD_LOG_PATH_ANNOTATION = "paperclip.io/pod-log-path";
/** Fresh per `createNamespacedJob` call: every attempt of a run shares the Job name and run-id label. */
const CREATE_ATTEMPT_ANNOTATION = "paperclip.io/create-attempt";
const TASK_KEY_LABEL = "paperclip.io/task-key";
const TASK_ID_LABEL = "paperclip.io/task-id";
const SESSION_ID_LABEL = "paperclip.io/session-id";
const CONCURRENT_RUN_BLOCKED_PATH = "/api/metrics/claude-k8s/concurrent-run-blocked";
const ISOLATED_RUN_STARTED_PATH = "/api/metrics/claude-k8s/isolated-run-started";
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "timeout", "timed_out"]);

/**
 * Module-level so the interval is shared across every execute() call in this
 * process. No adapter lifecycle hook exists to attach a real timer to, so the
 * ownerless-Secret sweep (BLO-21857) piggybacks on execute() instead.
 */
const maybeSweepOrphanedSecrets = createSweepGate();

async function withK8sConcurrencyGuardTimeout<T>(
  operation: Promise<T>,
  timeoutMs = K8S_CONCURRENCY_GUARD_TIMEOUT_MS,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(
        `Kubernetes Job concurrency guard timed out after ${timeoutMs / 1000}s`,
      ));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/** A guard list waited on this long is logged, so a creeping apiserver shows before the deadline. */
const K8S_CONCURRENCY_GUARD_SLOW_MS = 5_000;

/**
 * PEN-6095: the deadline alone cannot say why it fired. Read `waitedMs` first:
 * far above the deadline means the event loop was blocked, and a late settle then
 * says nothing about the apiserver (the timer can beat a response already in). A
 * stall ending near the deadline looks like a slow list.
 */
async function timedConcurrencyGuardList<T>(
  operation: Promise<T>,
  fields: Record<string, string>,
): Promise<T> {
  const startedAt = Date.now();
  let gaveUp = false;
  const report = (event: string, extra: Record<string, unknown>) =>
    console.warn(JSON.stringify({ level: "warn", event, ...fields, ...extra }));
  const settledLate = (outcome: "ok" | "failed", extra: Record<string, unknown> = {}) => {
    if (!gaveUp) return;
    report("claude_k8s.concurrency_guard_list_settled_late", { outcome, elapsedMs: Date.now() - startedAt, ...extra });
  };
  let settled = false;
  operation.then(
    () => { settled = true; settledLate("ok"); },
    // Name only: an ApiException message carries the response body and headers.
    (err: unknown) => { settled = true; settledLate("failed", { errorName: err instanceof Error ? err.name : "unknown" }); },
  );
  try {
    return await withK8sConcurrencyGuardTimeout(operation);
  } finally {
    gaveUp = !settled;
    const waitedMs = Date.now() - startedAt;
    if (waitedMs >= K8S_CONCURRENCY_GUARD_SLOW_MS) {
      report("claude_k8s.concurrency_guard_list_slow", { waitedMs, timedOut: gaveUp });
    }
  }
}

type IsolationMode = JobIsolation["mode"];

type GuardIdentity = {
  isolationMode: IsolationMode | null;
  isolationKey: string | null;
  taskKey: string | null;
  sessionId: string | null;
  validIsolationMetadata: boolean;
};

type ConcurrentRunBlockedReason =
  | "live_job_for_active_run"
  | "live_job_for_unknown_run"
  | "shared_mode_serialized"
  | "unknown_isolation_blocked";

type HeartbeatRunSnapshot = {
  id: string;
  status?: string | null;
  completedAt?: string | null;
  finishedAt?: string | null;
};

function readHeartbeatRunSnapshot(raw: unknown): HeartbeatRunSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = asString(obj.id, "").trim();
  if (!id) return null;
  return {
    id,
    status: asString(obj.status, "") || null,
    completedAt: asString(obj.completedAt, "") || null,
    finishedAt: asString(obj.finishedAt, "") || null,
  };
}

function isActiveHeartbeatRun(run: HeartbeatRunSnapshot): boolean {
  const status = (run.status ?? "").toLowerCase();
  if (TERMINAL_RUN_STATUSES.has(status)) return false;
  if (run.completedAt || run.finishedAt) return false;
  return status === "running";
}

async function fetchHeartbeatRunSnapshot(ctx: AdapterExecutionContext, runId: string): Promise<HeartbeatRunSnapshot | null> {
  const apiUrl = process.env.PAPERCLIP_API_URL?.replace(/\/+$/, "");
  if (!apiUrl) throw new Error("PAPERCLIP_API_URL is required for k8s run-table concurrency checks");

  const resp = await fetch(`${apiUrl}/api/heartbeat-runs/${encodeURIComponent(runId)}`, {
    headers: { Authorization: `Bearer ${ctx.authToken ?? ""}` },
  });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`run lookup failed for ${runId}: HTTP ${resp.status}`);
  return readHeartbeatRunSnapshot(await resp.json());
}

function readOptionalString(value: unknown): string | null {
  const parsed = asString(value, "").trim();
  return parsed || null;
}

function readJobGuardIdentity(job: k8s.V1Job): GuardIdentity {
  const labels = job.metadata?.labels ?? {};
  const rawMode = readOptionalString(labels[ISOLATION_MODE_LABEL]);
  const isolationMode = rawMode === "isolated"
    ? "workspace"
    : rawMode === "shared" || rawMode === "run" || rawMode === "workspace"
      ? rawMode
      : null;
  const isolationKey = readOptionalString(labels[ISOLATION_KEY_LABEL]);

  return {
    isolationMode,
    isolationKey,
    taskKey: readOptionalString(labels[TASK_KEY_LABEL]) ?? readOptionalString(labels[TASK_ID_LABEL]),
    sessionId: readOptionalString(labels[SESSION_ID_LABEL]),
    validIsolationMetadata: isolationMode !== null && isolationKey !== null,
  };
}

function readCurrentGuardIdentity(ctx: AdapterExecutionContext, isolation: JobIsolation): GuardIdentity {
  const runtimeIsolation = parseObject(
    (ctx.runtime as AdapterExecutionContext["runtime"] & { isolation?: unknown }).isolation,
  );
  const sessionScope = parseObject(runtimeIsolation.sessionScope);
  const sessionParams = parseObject(ctx.runtime.sessionParams);
  const isolationKey = readOptionalString(runtimeIsolation.isolationKey) ?? readOptionalString(isolation.key);

  return {
    isolationMode: isolation.mode,
    isolationKey,
    taskKey:
      readOptionalString(sessionScope.taskKey)
      ?? readOptionalString(ctx.runtime.taskKey)
      ?? readOptionalString(ctx.context.taskId)
      ?? readOptionalString(ctx.context.issueId),
    sessionId: readOptionalString(sessionParams.sessionId) ?? readOptionalString(ctx.runtime.sessionId),
    validIsolationMetadata: isolation.mode === "shared" || isolationKey !== null,
  };
}

function classifyConcurrentBlock(
  current: GuardIdentity,
  conflicting: GuardIdentity,
  conflictingRunId: string | null,
): ConcurrentRunBlockedReason {
  if (current.isolationMode === "shared") return "shared_mode_serialized";
  if (!conflicting.validIsolationMetadata) return "unknown_isolation_blocked";
  if (!conflictingRunId) return "live_job_for_unknown_run";
  return "live_job_for_active_run";
}

async function reportGuardEvent(
  ctx: AdapterExecutionContext,
  path: typeof CONCURRENT_RUN_BLOCKED_PATH | typeof ISOLATED_RUN_STARTED_PATH,
  body: Record<string, unknown>,
): Promise<void> {
  const event = path === CONCURRENT_RUN_BLOCKED_PATH
    ? "k8s_concurrent_run_blocked"
    : "k8s_isolated_run_started";
  const logBestEffort = async (stream: "stdout" | "stderr", message: string) => {
    try {
      await ctx.onLog(stream, message);
    } catch {
      // Telemetry must never change the adapter's allow/block decision.
    }
  };
  await logBestEffort("stdout", `[paperclip] ${event}: ${JSON.stringify(body)}\n`);

  const apiUrl = process.env.PAPERCLIP_API_URL?.replace(/\/+$/, "");
  if (!apiUrl || !ctx.authToken) {
    await logBestEffort(
      "stderr",
      `[paperclip] Warning: cannot report ${event}; PAPERCLIP_API_URL or adapter auth token is missing\n`,
    );
    return;
  }

  try {
    const response = await fetch(`${apiUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
        "X-Paperclip-Run-Id": ctx.runId,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) {
      await logBestEffort("stderr", `[paperclip] Warning: ${event} report returned HTTP ${response.status}\n`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logBestEffort("stderr", `[paperclip] Warning: failed to report ${event}: ${message}\n`);
  }
}

async function reportConcurrentRunBlocked(
  ctx: AdapterExecutionContext,
  current: GuardIdentity,
  conflicting: GuardIdentity,
  conflictingRunId: string | null,
): Promise<void> {
  await reportGuardEvent(ctx, CONCURRENT_RUN_BLOCKED_PATH, {
    agentId: ctx.agent.id,
    companyId: ctx.agent.companyId,
    reason: classifyConcurrentBlock(current, conflicting, conflictingRunId),
    isolationMode: current.isolationMode ?? "shared",
    isolationKey: conflicting.isolationKey ?? current.isolationKey,
    taskKey: conflicting.taskKey ?? current.taskKey,
    sessionId: conflicting.sessionId ?? current.sessionId,
  });
}

async function reportIsolatedRunStarted(
  ctx: AdapterExecutionContext,
  current: GuardIdentity,
): Promise<void> {
  await reportGuardEvent(ctx, ISOLATED_RUN_STARTED_PATH, {
    agentId: ctx.agent.id,
    companyId: ctx.agent.companyId,
    isolationMode: current.isolationMode,
    isolationKey: current.isolationKey,
    taskKey: current.taskKey,
    sessionId: current.sessionId,
  });
}

// Module-level tracking of active Jobs for SIGTERM best-effort cleanup.
interface ActiveJobRef {
  namespace: string;
  jobName: string;
  promptSecretName?: string;
  promptSecretNamespace?: string;
  envSecretName?: string;
  envSecretNamespace?: string;
  mcpConfigSecretName?: string;
  mcpConfigSecretNamespace?: string;
  kubeconfigPath?: string;
}
const activeJobs = new Set<ActiveJobRef>();
// Per-agent serialization lock: prevents the TOCTOU race (FAR-29) where two
// concurrent execute() calls for the same agent both pass the list-then-create
// guard and create K8s Jobs simultaneously on the shared PVC.
const agentCreationMutex = new Map<string, Promise<void>>();

function resolveIsolationMutexKey(
  ctx: Pick<AdapterExecutionContext, "runtime" | "agent">,
  config: Record<string, unknown>,
): { mutexKey: string; isolationKey: string | null; isolation: JobIsolation } {
  const isolation = resolveJobIsolation(ctx, config);
  if (!isolation.enabled) return { mutexKey: ctx.agent.id, isolationKey: null, isolation };
  return {
    mutexKey: `${ctx.agent.id}:${isolation.key}`,
    isolationKey: isolation.key,
    isolation,
  };
}

async function listClaudeSessionJsonlFiles(root: string, sessionId: string): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  const target = `${sessionId}.jsonl`;

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name === target) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

async function moveIfExists(source: string, dest: string): Promise<boolean> {
  try {
    await fs.stat(source);
  } catch {
    return false;
  }
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.rename(source, dest);
  return true;
}

function timestampForPath(date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

async function quarantineClaudeSessionArtifacts(input: {
  sessionId: string | null;
  onLog: AdapterExecutionContext["onLog"];
}): Promise<void> {
  const sessionId = input.sessionId?.trim() ?? "";
  if (!/^[0-9a-fA-F-]{16,}$/.test(sessionId)) return;

  const home = process.env.HOME || "/paperclip";
  const projectsRoot = path.join(home, ".claude", "projects");
  const quarantineRoot = path.join(home, ".claude", "quarantine", `immutable-thinking-${timestampForPath()}`);
  const files = await listClaudeSessionJsonlFiles(projectsRoot, sessionId);
  let moved = 0;

  for (const file of files) {
    const relative = path.relative(projectsRoot, file);
    if (relative.startsWith("..")) continue;

    if (await moveIfExists(file, path.join(quarantineRoot, "projects", relative))) {
      moved++;
    }

    const sessionDir = path.join(path.dirname(file), sessionId);
    const relativeSessionDir = path.relative(projectsRoot, sessionDir);
    if (!relativeSessionDir.startsWith("..")) {
      if (await moveIfExists(sessionDir, path.join(quarantineRoot, "projects", relativeSessionDir))) {
        moved++;
      }
    }
  }

  if (moved > 0) {
    await input.onLog(
      "stdout",
      `[paperclip] Quarantined ${moved} Claude session artifact(s) for immutable thinking failure: ${sessionId}\n`,
    );
  }
}

/**
 * Tail a pod log file from the shared PVC, emitting complete lines via onLog.
 * Uses adaptive polling: 250ms when the file is actively growing, backed off
 * to 1000ms after 5 consecutive polls with no growth.
 */
interface TailOptions {
  onLog: AdapterExecutionContext["onLog"];
  stopSignal: { stopped: boolean };
}

export async function tailPodLogFile(
  filePath: string,
  opts: TailOptions,
): Promise<string> {
  const { onLog, stopSignal } = opts;
  const accumulator: string[] = [];
  let pendingLine = "";
  let consecutiveIdlePolls = 0;
  let pollInterval = 250;

  // Wait up to 30s for the file to appear
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      await fs.stat(filePath);
      break;
    } catch {
      if (stopSignal.stopped) throw new Error("Stop signal received before log file appeared");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  // Final check after the wait loop
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, "r");
  } catch {
    throw new Error(`Pod log file never appeared at ${filePath}`);
  }

  let offset = 0;
  // One decoder for the whole file: a read can end inside a multibyte character.
  const decoder = new StringDecoder("utf8");
  try {
    while (!stopSignal.stopped) {
      // BLO-58502: fstat the open handle rather than re-walking the CephFS path every
      // poll; per live run this was the top `stat` self-time frame in stall profiles.
      const { size } = await handle.stat();
      if (size > offset) {
        const buf = Buffer.alloc(size - offset);
        const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
        offset += bytesRead;
        consecutiveIdlePolls = 0;
        pollInterval = 250;

        const combined = pendingLine + decoder.write(buf.subarray(0, bytesRead));
        const lines = combined.split("\n");
        pendingLine = lines.pop() ?? "";
        for (const line of lines) {
          accumulator.push(line);
          await onLog("stdout", line + "\n");
        }
      } else {
        consecutiveIdlePolls++;
        if (consecutiveIdlePolls >= 5) pollInterval = 1000;
      }
      if (!stopSignal.stopped) await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }

    // Final drain.  When the pod's `tee` flushes the trailing JSON result
    // line moments before the Job is reported Complete, distributed
    // filesystems (e.g. cephfs RWX where pod and reader run on different
    // nodes) can lag on metadata propagation by a beat or two — a single
    // size+read pass can miss those last lines and the parser then fails
    // with "Failed to parse Claude JSON output" even though claude exited
    // 0.  Poll size up to ~5 s until it goes stable for two consecutive
    // checks before declaring drain complete.
    const DRAIN_MAX_MS = 5_000;
    const DRAIN_POLL_MS = 250;
    const drainDeadline = Date.now() + DRAIN_MAX_MS;
    let stableSize = -1;
    while (true) {
      const size = (await fs.stat(filePath)).size;
      if (size > offset) {
        const buf = Buffer.alloc(size - offset);
        const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
        offset += bytesRead;
        const combined = pendingLine + decoder.write(buf.subarray(0, bytesRead));
        const lines = combined.split("\n");
        pendingLine = lines.pop() ?? "";
        for (const line of lines) {
          accumulator.push(line);
          await onLog("stdout", line + "\n");
        }
        stableSize = -1; // reset stability counter — we just read more
      } else if (size === stableSize) {
        break; // size held steady across two polls — drain done
      } else {
        stableSize = size;
      }
      if (Date.now() >= drainDeadline) break;
      await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
    }
    pendingLine += decoder.end();
    if (pendingLine) {
      accumulator.push(pendingLine);
      await onLog("stdout", pendingLine + "\n");
      pendingLine = "";
    }
  } finally {
    await handle.close();
  }

  return accumulator.join("\n");
}

/**
 * PEN-5120 — `tailPodLogFile`'s counterpart for a Job whose claim this process
 * does not hold.
 *
 * Same contract: emit live through `onLog`, stop when `stopSignal` says the Job
 * is terminal, return the whole transcript. The difference is where the bytes
 * come from — the pod's container log rather than a file on a shared volume —
 * and that every accepted line is ALSO written to the server's own
 * `podLogPath`, so the belt-and-braces re-read and `reapPodLogFile` keep
 * finding the artifact they expect.
 *
 * It does NOT stand in for the orphan reader, and the Risks section says so:
 * `orphaned-run-terminal-result.ts` resolves `run-logs` from the server's root
 * and reads the POD-written `<run>.pod.ndjson`, which on a foreign claim is on
 * the agent's volume. That residual is PEN-5124, not something this copy
 * closes — the orphan path fires exactly when the process that would have
 * written this copy is the thing that died.
 *
 * Both halves of the transport go through `getLogApi().log`, not
 * `coreApi.readNamespacedPodLog`, and that is not a style choice: the generated
 * `CoreV1ApiReadNamespacedPodLogRequest` exposes `sinceSeconds` but **no
 * `sinceTime`**, so a resume through it could only say "the last N seconds" —
 * a window that is wrong by however long the reconnect took. `LogOptions` has
 * `sinceTime`, which is what makes the resume anchored rather than approximate.
 */
async function collectPodLogFromContainerStdout(input: {
  namespace: string;
  podName: string;
  podLogPath: string;
  kubeconfigPath?: string;
  onLog: AdapterExecutionContext["onLog"];
  stopSignal: { stopped: boolean };
}): Promise<string> {
  const logApi = getLogApi(input.kubeconfigPath);
  const container = "claude";

  // One append handle for the run, opened lazily so a run that produces no
  // transcript does not create an empty file where `reapPodLogFile` would then
  // report a reap of nothing.
  let handle: import("node:fs/promises").FileHandle | null = null;
  let persistFailed = false;
  const persist = async (line: string): Promise<void> => {
    if (persistFailed) return;
    try {
      if (!handle) {
        await fs.mkdir(path.dirname(input.podLogPath), { recursive: true });
        handle = await fs.open(input.podLogPath, "a");
      }
      await handle.write(`${line}\n`);
    } catch (err) {
      // Non-fatal by design. The stream is the delivery path for THIS run; the
      // file is what later readers want. Losing the file must not lose the run.
      persistFailed = true;
      const msg = err instanceof Error ? err.message : String(err);
      await input.onLog("stderr", `[paperclip] could not persist pod log to ${input.podLogPath}: ${msg} — the run's own output is unaffected.\n`);
    }
  };

  // Declared as a closure rather than inlined at the end: `handle` is only ever
  // assigned from inside `persist`, so at the outer call site TypeScript's flow
  // analysis still reads it as the `null` it was initialised to. A closure body
  // reads the declared type instead.
  const closeHandle = async (): Promise<void> => {
    try {
      await handle?.close();
    } catch {
      // The bytes are already in the returned transcript; a close failure
      // changes nothing this run depends on.
    }
  };

  /**
   * Drive one `Log.log` request into `onData`, resolving when it ends.
   *
   * The bounding lives in `pumpPodLogRequest` rather than here so that it is
   * reachable from a test without a live apiserver: every wait `Log.log` hands
   * back is unbounded, and a hang in either of them stalls the whole run inside
   * `Promise.allSettled`.
   */
  const pump = async (follow: boolean, sinceTime: string | undefined, onData: (chunk: string) => void): Promise<void> =>
    pumpPodLogRequest({
      follow,
      sinceTime,
      onData,
      stopSignal: input.stopSignal,
      openLog: (sink, options) => logApi.log(input.namespace, input.podName, container, sink, options),
    });

  const result = await collectPodLogStream({
    stopSignal: input.stopSignal,
    onLog: input.onLog,
    persist,
    follow: ({ sinceTime, onData }) => pump(true, sinceTime, onData),
    read: async ({ sinceTime }) => {
      let buffered = "";
      await pump(false, sinceTime, (chunk) => {
        buffered += chunk;
      });
      return buffered;
    },
  });

  await closeHandle();

  await input.onLog(
    "stdout",
    `[paperclip] Collected ${result.lines} transcript line(s) from the container log`
      + `${result.reconnects > 0 ? `, across ${result.reconnects + 1} connection(s)` : ""}`
      + `${result.duplicates > 0 ? `, ${result.duplicates} replayed line(s) de-duplicated` : ""}.\n`,
  );
  return result.stdout;
}

export function mergeEnvironmentConfig(
  adapterConfig: Record<string, unknown>,
  envConfig: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const merged = { ...adapterConfig };
  if (!envConfig) return merged;
  for (const [key, value] of Object.entries(envConfig)) {
    if (value !== null && value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * Detect a Kubernetes 404 (Not Found) error from @kubernetes/client-node.
 * Works for both v0.x (response.statusCode) and v1.0+ (response.status, message).
 * Exported for unit tests.
 */
export function isK8s404(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as unknown as Record<string, unknown>;
  const resp = e.response as Record<string, unknown> | undefined;
  if (resp?.statusCode === 404 || resp?.status === 404) return true;
  if (e.statusCode === 404) return true;
  return /HTTP-Code:\s*404\b/.test(err.message);
}

/**
 * Returns true for a Kubernetes 409 (`AlreadyExists` on a create).
 *
 * Mirrors isK8s404's shape, with one addition and one caveat, both measured
 * against the installed @kubernetes/client-node (1.4.0) rather than assumed.
 *
 * `ApiException` is constructed as `super("HTTP-Code: " + code + ...)` and
 * then sets **only** `this.code` — `statusCode` and `response` are both
 * `undefined`.  So:
 *
 *   - `err.code` is the reliable structured signal, and isK8s404 does not
 *     check it; that predicate works today purely on its message regex.
 *     Checking `code` here is the more robust half, not the fallback.
 *   - The `HTTP-Code:` probe is kept for symmetry with isK8s404 and to cover
 *     an error re-thrown as a plain Error carrying only the message text.
 *     It is redundant for a genuine ApiException, deliberately.
 */
export function isK8s409(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as unknown as Record<string, unknown>;
  const resp = e.response as Record<string, unknown> | undefined;
  if (resp?.statusCode === 409 || resp?.status === 409) return true;
  if (e.statusCode === 409 || e.code === 409) return true;
  return /HTTP-Code:\s*409\b/.test(err.message);
}

// A Secret the API rejects as invalid (e.g. too large) fails the same way every time, so it keeps
// the generic code, which recovery does not route back to the same assignee. A rejected adoption
// write is about the leftover object, which a successor run does not share.
function secretCreateErrorCode(err: unknown, code: string): string {
  const { adoptWrite } = (err ?? {}) as { adoptWrite?: boolean };
  return !adoptWrite && isRejectedAsInvalid(err) ? "k8s_job_create_failed" : code;
}

// Statuses with which the API refuses an object outright, so nothing was stored.
function isRejectedAsInvalid(err: unknown): boolean {
  const { code: status } = (err ?? {}) as { code?: unknown };
  return status === 400 || status === 413 || status === 422;
}

// Never connected, or refused at admission: nothing was stored.
const NEVER_SENT_CODES = new Set<unknown>(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
function isNeverStored(err: unknown, msg: string): boolean {
  const { code: status } = (err ?? {}) as { code?: unknown };
  return isRejectedAsInvalid(err) || NEVER_SENT_CODES.has(status)
    || (status === 500 && msg.includes("failed calling webhook"));
}

// A dropped connection (errno string `code`) or a timeout: the create can still commit after this,
// so a 404 read does not show the Job absent.
function mayStillBeCreating(err: unknown, msg: string): boolean {
  const { code: status } = (err ?? {}) as { code?: unknown };
  return typeof status === "string" || status === 504 || /time(d )?out|deadline/i.test(msg);
}

// The server also retries on provider-fault text in `errorMessage`, whatever the code, so the
// upstream error stays in the run log when this run may have a Job. A timed-out create is still
// marked: the server relaunches it under the same run id (`looksLikeRetryableDeadlineExceeded`).
function mayHaveJobErrorMessage(msg: string): string {
  const timedOut = /(?:deadline[_\s-]*exceeded|upstream request timeout|gateway timeout|504\b)/i.test(msg);
  return `this run may already have a Job (see the run log)${timedOut ? " (gateway timeout)" : ""}`;
}

type SecretDisposition = "created" | "adopted" | "recreated";

/**
 * Log verb per disposition.  Deliberately three distinct words: "Replaced" and
 * "Recreated" are operationally different events — a leftover that was still
 * there and got overwritten, versus one that vanished under us so the name had
 * to be retaken — and which of the two occurred is exactly what you want to
 * know when triaging the next occurrence.
 */
const SECRET_DISPOSITION_VERB = {
  created: "Created",
  adopted: "Replaced",
  recreated: "Recreated",
} as const satisfies Record<SecretDisposition, string>;

/**
 * Create one of the run-scoped Secrets (prompt / env / mcp-config), adopting
 * an existing object instead of failing when the name is already taken.
 *
 * Why adopting is safe here.  Every one of these names is
 * `${jobName}-{prompt,env,mcp}` where
 * `jobName = ac-<agentSlug>-<runSlug>-<shortHash(agentId:runId)>`
 * (job-manifest.ts).  The name therefore *encodes* the run identity, so a
 * collision on the full name is a collision with this same (agentId, runId) —
 * i.e. a leftover from an earlier attempt of this very run — and the contents
 * are re-derived from the same config, so replacing is idempotent.  Before
 * BLO-31665 every throw here was fatal, so a benign leftover killed the run.
 *
 * The obvious worry about replace-on-collision is yanking a Secret out from
 * under a pod that is still mounting it.  The concurrency guard above
 * (`k8s_concurrent_run_blocked`) removes most of that: it lists this agent's
 * Jobs and returns *before* buildJobManifest.  It does not remove all of it —
 * that filter counts a Job as running only when it carries no
 * `deletionTimestamp` and no Complete/Failed condition, so a Job mid-deletion
 * whose pod is still terminating passes the guard.  What closes the residual
 * window is the consumption model, not the guard: the env Secret is read via
 * `secretKeyRef` at container start, so a later replace cannot reach an
 * already-running container, and the prompt/mcp Secrets are volume-mounted but
 * re-derived byte-identically for the same (agentId, runId).
 *
 * The identity check fails closed only on *positive contradiction*: a Secret
 * whose labels actively disagree with this run is never overwritten.  Missing
 * labels are tolerated, because a Secret written by an older adapter build is
 * still one this run must be able to reclaim — a gate that requires labels to
 * be present would refuse to adopt precisely the objects that need adopting.
 *
 * Note the label vocabulary differs from the sandbox-provider sibling
 * (`app.kubernetes.io/managed-by: paperclip` here vs
 * `paperclip.io/managed-by: paperclip-k8s-plugin` there); a verbatim copy of
 * that gate would reject every Secret this adapter writes.
 *
 * @returns how the Secret came to exist, for logging.
 */
export async function createOrAdoptRunSecret(
  coreApi: k8s.CoreV1Api,
  input: {
    name: string;
    namespace: string;
    runId: string;
    data: Record<string, string>;
    /**
     * Already-base64 values for the Secret's `data` field, i.e. bytes that are
     * not valid UTF-8 and so cannot ride `stringData` (PEN-4932: a skill tree
     * may ship a PNG or a font). Omitted by every other caller, all of which
     * carry text.
     *
     * Kubernetes base64-decodes these before `ValidateSecret` sums them, so the
     * two halves count the same decoded bytes against `MaxSecretSize` — the
     * projection's `totalValueBytes` already budgets both.
     */
    base64Data?: Record<string, string>;
  },
): Promise<SecretDisposition> {
  const body: k8s.V1Secret = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: input.name,
      namespace: input.namespace,
      labels: {
        [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
        [ADAPTER_TYPE_LABEL]: ADAPTER_TYPE_VALUE,
        [RUN_ID_LABEL]: input.runId,
      },
      // On the create AND the adopt write (the PATCH below reuses this body):
      // a merge PATCH keeps the orphan's creationTimestamp, so without this the
      // orphan-Secret sweep would judge an adopted Secret by its old age and
      // could delete it before this run's Job exists (BLO-21857).
      annotations: { [LAUNCH_AT_ANNOTATION]: new Date().toISOString() },
    },
    stringData: input.data,
    // Omitted entirely when empty: an explicit `data: {}` is harmless but shows
    // up in every adopt PATCH body, and the other callers never set it.
    ...(input.base64Data && Object.keys(input.base64Data).length > 0
      ? { data: input.base64Data }
      : {}),
  };

  // At most two passes.  The second exists only for the read-404 case below,
  // where the name was freed under us and the create is worth exactly one
  // retry; bounding it here rather than recursing keeps the "give up" path
  // explicit and makes an infinite create/delete duel impossible.
  for (let attempt = 0; ; attempt++) {
    try {
      await coreApi.createNamespacedSecret({ namespace: input.namespace, body });
      return attempt === 0 ? "created" : "recreated";
    } catch (err) {
      if (!isK8s409(err)) throw err;

      let existing: k8s.V1Secret;
      try {
        existing = await coreApi.readNamespacedSecret({ namespace: input.namespace, name: input.name });
      } catch (readErr) {
        if (!isK8s404(readErr)) {
          throw new Error(
            `Secret ${input.namespace}/${input.name} already exists and could not be read`,
            { cause: readErr },
          );
        }
        // Create said "exists", read said "gone": a cleanup delete landed in
        // between (the adapter's own finally-block reaper races a retry).  The
        // name is free again, so the correct move is to take it — not to
        // resurface the stale 409, which is what the sandbox-provider sibling
        // does and is a live way to fail a run that had nothing wrong with it.
        if (attempt === 0) continue;
        // Twice in a row means something is actively churning this name.
        // Surface the original 409 rather than spinning.
        throw err;
      }

      const labels = existing.metadata?.labels ?? {};
      const existingRunId = labels[RUN_ID_LABEL];
      if (existingRunId !== undefined && existingRunId !== input.runId) {
        throw new Error(
          `Secret ${input.namespace}/${input.name} already exists and belongs to run ${existingRunId}, not ${input.runId}`,
        );
      }
      const existingManagedBy = labels[MANAGED_BY_LABEL];
      if (existingManagedBy !== undefined && existingManagedBy !== MANAGED_BY_VALUE) {
        throw new Error(
          `Secret ${input.namespace}/${input.name} already exists and is managed by ${existingManagedBy}, not ${MANAGED_BY_VALUE}`,
        );
      }

      try {
        // A merge PATCH, not `replaceNamespacedSecret`.  A replace is a PUT,
        // i.e. the `update` verb, which `deploy/helm/paperclip/templates/
        // role.yaml` did not grant — so the replace this call used to make was
        // refused 403 on *every* collision, deterministically, before it could
        // ever reach the races guarded below (BLO-32424).
        //
        // That 403 is no longer reachable from here, and as of BLO-34510 the
        // verb is no longer granted either: `update` was added to that Role by
        // #1837 on 2026-09-16 and RETIRED once this call became a PATCH, since
        // that made it the verb's last in-release-namespace consumer. SSAR
        // against `system:serviceaccount:paperclip:paperclip` in ns `paperclip`
        // now reports `update` denied and `patch` allowed.
        //
        // So this staying a PATCH is load-bearing, not incidental: `patch` was
        // already granted *before* #1837, which is why the retirement was safe,
        // and converting this back to a PUT would 403 on every collision again.
        // If a future adopt path genuinely needs a PUT, re-add `update` to
        // `deploy/helm/paperclip/templates/role.yaml` naming this call site and
        // update `deploy/helm/paperclip/tests/role-rbac.test.mjs` in the same
        // change — the test now asserts the verb's ABSENCE.
        //
        // The sandbox-provider plugin's PUT at `packages/plugins/
        // sandbox-providers/kubernetes/src/secret-manager.ts` runs under the
        // same service account but in a *tenant* namespace, which that
        // release-namespace Role never covered, so it neither justified nor
        // blocked the retirement.
        //
        // Merge semantics are also the closer fit for what adoption means here:
        // assert this run's keys and labels.  Unlike a PUT, a merge leaves
        // pre-existing `data` keys in place.  Every key this call DOES send is
        // overwritten with the current value, so an adopted Secret never serves
        // a stale body — the residual is only a key the new set no longer has.
        // Two of the four Secrets can strand one; `prompt.txt` and `mcp.json`
        // each carry a single fixed key, so they have no variable key set.
        //
        // The env Secret is consumed per-key via `secretKeyRef`, never as a
        // whole-Secret envFrom, so a key left behind by an older adapter build
        // is inert to the container.
        //
        // The shared-docs Secret (PEN-3329) has a variable key set too —
        // `doc-0`…`doc-N`, one per delivered document — so a retry whose doc
        // set SHRANK leaves the surplus high-index keys behind.  Inert for the
        // same reason, by a different mechanism: the Job projects the Secret
        // through an explicit `secret.items` list built from the same build
        // result as the data, so it names exactly the keys of the current set
        // and a stranded `doc-N` is never mounted.  Keys are positional rather
        // than path-derived, so a surplus key is also never confusable with a
        // live one for a different document.
        //
        // The residual is hygiene only in every case: such a key survives at
        // rest until the finally-block delete or ownerReference GC.
        // `resourceVersion` is still carried, so a concurrent writer is still
        // surfaced as a 409 instead of being silently clobbered.
        await coreApi.patchNamespacedSecret(
          {
            namespace: input.namespace,
            name: input.name,
            body: { ...body, metadata: { ...body.metadata, resourceVersion: existing.metadata?.resourceVersion } },
          },
          setHeaderOptions("Content-Type", PatchStrategy.MergePatch),
        );
      } catch (writeErr) {
        // 404: the reaper freed the name between our read and this write, so
        // the name is takeable again — go re-create.  409: `resourceVersion`
        // went stale under a concurrent writer — go re-read.  Both route back
        // through the loop's existing bound rather than adding a third code
        // path, so the retry budget is unchanged.  Note `continue` re-enters at
        // this loop's `createNamespacedSecret`, not at the read: on the 409
        // path that create 409s again and *that* is what reaches the re-read.
        // One doomed create per stale-version retry is the price of not adding
        // a third path.
        if (!isK8s404(writeErr) && !isK8s409(writeErr)) {
          // Marked, not wrapped: callers and tests rely on the thrown object's identity.
          if (writeErr instanceof Error) Object.assign(writeErr, { adoptWrite: true });
          throw writeErr;
        }
        if (attempt === 0) continue;
        // Twice in a row means something is actively churning this name.
        // Surface the original 409, matching the read-404 branch above — AC3
        // pins that identity, and the caller classifies on it.  Carry the
        // adoption failure as its `cause` so the diagnostic that says *which*
        // mode was churning (404 reaper vs 409 concurrent writer) is not lost;
        // same idiom as the read branch above, and it does not require
        // threading a logger into this helper.
        (err as { cause?: unknown }).cause ??= writeErr;
        throw err;
      }
      return "adopted";
    }
  }
}

export type JobAdoptionVerdict =
  | { adopt: true; jobUid: string }
  | { adopt: false; reason: string };

/**
 * Decide whether a `createNamespacedJob` 409 is this run reattaching to its own
 * still-live Job, or a genuine collision that must stay fatal.
 *
 * Why this exists (BLO-27155).  When the worker process restarts, in-flight
 * runs are re-executed from their persisted reservation, which carries the Job
 * identity (`ctx.externalRuntime`).  The Job name is deterministic per
 * (agentId, runId), so that re-execution's create *always* collides with the
 * run's own live Job.  The 409 was fatal — and, worse, the failure path deleted
 * the three run Secrets, which are mounted into the live pod.  So a worker
 * restart did not merely fail the run: it dismantled a still-running Job's
 * inputs, converting a recoverable stall into lost work.  Adopting is what
 * turns that into the reattach the reservation already expects.
 *
 * Why this gate is stricter than `createOrAdoptRunSecret`'s.  That one tolerates
 * missing labels, because a Secret written by an older adapter build must still
 * be reclaimable and its name already encodes the run identity.  Here something
 * far stronger is available — a server-assigned UID persisted at launch — so
 * there is no need to infer identity from a name.  Every condition below is
 * therefore *required*, not merely "not contradicted":
 *
 *   - no persisted identity => refuse.  Without it, "our own live Job" and "a
 *     same-named Job from an earlier attempt" are indistinguishable, and they
 *     want opposite handling.
 *   - UID mismatch          => refuse.  This is the BLO-17291 AC-3 guarantee:
 *     a same-name object that is not this exact object is never touched.
 *   - name mismatch         => refuse.  Cross-checked against the reservation
 *     because the two genuinely can disagree — an adapter-type change
 *     re-prefixes the Job name while the reservation holds the old one
 *     (BLO-28865).
 *   - run-id label mismatch => refuse.  Compared against the *sanitized* runId,
 *     because that is what job-manifest.ts writes.  An unlabelled Job is
 *     already fatal to the concurrency guard above and stays fatal here.
 *
 * Pure, so the fail-closed matrix is testable without a cluster; the caller
 * does the I/O.
 */
export function jobAdoptionVerdict(
  existing: k8s.V1Job | null | undefined,
  expected: {
    jobName: string;
    runId: string;
    identity: { jobName?: string | null; jobUid?: string | null } | null | undefined;
  },
): JobAdoptionVerdict {
  const persistedName = expected.identity?.jobName;
  const persistedUid = expected.identity?.jobUid;
  if (!persistedName || !persistedUid) {
    return { adopt: false, reason: "run has no persisted external-runtime Job identity" };
  }
  if (persistedName !== expected.jobName) {
    return {
      adopt: false,
      reason: `reservation holds Job name ${persistedName}, but this execution builds ${expected.jobName}`,
    };
  }
  const meta = existing?.metadata;
  if (!meta?.uid) {
    return { adopt: false, reason: "existing Job could not be read, or carries no UID" };
  }
  if (meta.name !== expected.jobName) {
    return { adopt: false, reason: `existing Job is named ${meta.name}, not ${expected.jobName}` };
  }
  if (meta.uid !== persistedUid) {
    return {
      adopt: false,
      reason: `existing Job UID ${meta.uid} is not this run's launched UID ${persistedUid}`,
    };
  }
  const expectedRunIdLabel = sanitizeLabelValue(expected.runId);
  const actualRunIdLabel = meta.labels?.[RUN_ID_LABEL];
  if (!expectedRunIdLabel || actualRunIdLabel !== expectedRunIdLabel) {
    return {
      adopt: false,
      reason:
        `existing Job ${RUN_ID_LABEL}=${actualRunIdLabel ?? "<none>"} `
        + `does not match run ${expectedRunIdLabel ?? "<unlabelable>"}`,
    };
  }
  return { adopt: true, jobUid: meta.uid };
}

/**
 * Returns true when the heartbeat-run status indicates the run was explicitly
 * cancelled and the K8s Job must be torn down.
 *
 * Only `cancelled` / `cancelling` qualify.  Treating any non-`running` status
 * as cancellation (the previous behaviour) produced spurious
 * k8s_job_deleted_externally errors for in-flight runs whenever the API
 * briefly reported a transient or stale status — Nancy's runs at
 * Privileged Escalation hit this without anyone actually cancelling them
 * (FAR-107).  Other terminal statuses (`succeeded`/`failed`/`completed`)
 * are unreachable in practice while the adapter is still executing
 * (the adapter's own return is what flips them) and even if observed,
 * they do not warrant our deleting a Job that may still be doing work.
 * Exported for unit tests.
 */
export function shouldAbortForCancellation(runStatus: string | undefined): boolean {
  if (!runStatus) return false;
  return runStatus === "cancelled" || runStatus === "cancelling";
}

/**
 * Linear scan for a `{"type":"result"}` line in raw stdout. Used as a recovery
 * path when `parseClaudeStreamJson` returns null even though stdout contains
 * a parseable result event — the streaming parser is sensitive to interleaved
 * non-JSON lines (e.g. paperclip keepalive prefixes), but the result event
 * itself is a complete single line we can pluck out and parse standalone.
 */
function scanForResultEvent(stdout: string): Record<string, unknown> | null {
  if (!stdout) return null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] !== "{") continue;
    if (!line.includes('"type":"result"')) continue;
    try {
      const obj = JSON.parse(line) as unknown;
      if (obj && typeof obj === "object" && (obj as { type?: unknown }).type === "result") {
        return obj as Record<string, unknown>;
      }
    } catch {
      // keep looking — may be a truncated result line followed by a complete one
    }
  }
  return null;
}

/**
 * Returns the first non-JSON/plain-text line in stdout, treating JSON objects
 * with a "type" field as protocol artefacts and skipping them.
 * Used by buildPartialRunError to detect init-only runs.
 */
function firstContentLine(stdout: string): string {
  return stdout.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => {
      if (!l) return false;
      try {
        const obj = JSON.parse(l);
        if (typeof obj === "object" && obj !== null) {
          const t = (obj as Record<string, unknown>).type;
          if (typeof t === "string" && t) return false;
        }
      } catch {
        // not JSON — treat as content
      }
      return true;
    }) ?? "";
}

function truncateMiddle(value: string, max = 800): string {
  if (value.length <= max) return value;
  const head = Math.max(0, Math.floor((max - 15) / 2));
  const tail = Math.max(0, max - 15 - head);
  return `${value.slice(0, head)} ...[truncated]... ${value.slice(value.length - tail)}`;
}

function redactDiagnosticLogLine(value: string): string {
  return value
    .replace(/(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4})Bearer\s+[A-Za-z0-9._:=/-]+/gi, "Bearer <redacted>")
    .replace(/(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4})eyJ[A-Za-z0-9._-]+/g, "<jwt-redacted>")
    .replace(/(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4})figd_[A-Za-z0-9._-]+/g, "figd_<redacted>")
    .replace(/(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4})gbrain_at_[A-Za-z0-9._-]+/g, "gbrain_at_<redacted>")
    .replace(/(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4})GOCSPX-[A-Za-z0-9_-]+/g, "GOCSPX-<redacted>")
    .replace(/(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4})sk-[A-Za-z0-9_-]+/g, "sk-<redacted>")
    .replace(/(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4})[A-Za-z0-9_-]{20,}:[A-Za-z0-9_-]{10,}:[A-Za-z0-9_-]{20,}\b/g, "<compound-token-redacted>")
    .replace(/(?<=\b|\\[bfnrt]|\\u[0-9a-fA-F]{4})(token|secret|password|api[_-]?key)=\S+/gi, "$1=<redacted>");
}

export function extractContainerLogDiagnostic(raw: string): string | null {
  const lines = raw
    .split(/\r?\n/)
    // PEN-5120: on a claim the server does not hold, the container also writes
    // the run's own transcript to stdout, marked, because the file it tees to is
    // unreachable. Those lines are the run's OUTPUT, not a diagnostic about why
    // it failed — and a stream-json line is long, so leaving them in would push
    // the actual error out of the last five every time.
    .filter((line) => !line.trimStart().startsWith(POD_LOG_STREAM_MARKER))
    .map((line) => redactDiagnosticLogLine(line.trim()))
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  return truncateMiddle(lines.slice(-5).join(" | "));
}

function normalizePodLogResponse(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const body = (value as { body?: unknown }).body;
    if (typeof body === "string") return body;
  }
  return "";
}

async function readPodContainerLogTail(input: {
  namespace: string;
  podName: string;
  kubeconfigPath?: string;
}): Promise<string | null> {
  const coreApi = getCoreApi(input.kubeconfigPath);
  try {
    const raw = await coreApi.readNamespacedPodLog({
      name: input.podName,
      namespace: input.namespace,
      container: "claude",
      tailLines: 120,
    });
    return extractContainerLogDiagnostic(normalizePodLogResponse(raw));
  } catch (err) {
    if (isK8s404(err)) return null;
    return `failed to read pod log: ${redactDiagnosticLogLine(err instanceof Error ? err.message : String(err))}`;
  }
}

/**
 * Returns true when stdout contains only init/system/assistant events from the
 * given model with no human-readable content lines.  Used to detect init-only
 * non-zero-exit runs that should be classified as claude_init_failed rather than
 * the generic "Claude exited with code N" message.
 */
function isInitOnlyRun(model: string, stdout: string): boolean {
  if (!stdout.trim() || !model) return false;
  const content = firstContentLine(stdout);
  if (content) return false;
  // Check that at least the init event for this model was seen
  const hasModelInit = stdout.includes(`"model":"${model}"`) || stdout.includes(`"model":"${model.replace(/-/g, "_")}"`);
  return hasModelInit;
}

/**
 * Append the pod's terminated-state detail (reason/message/signal) to a
 * partial-run error message when available.  Exit code is already in the
 * caller-supplied message, so we only append fields that add new signal —
 * specifically reason (e.g. OOMKilled, Error, ContainerCannotRun), message
 * (kubelet diagnostic text), and signal.  Saves the operator a kubectl trip.
 */
function appendPodCause(message: string, state: PodTerminatedState | null, containerLogTail: string | null = null): string {
  const parts: string[] = [];
  if (state?.reason) parts.push(`reason=${state.reason}`);
  if (state?.message) parts.push(`message=${state.message}`);
  if (state?.signal !== null && state?.signal !== undefined) parts.push(`signal=${state.signal}`);
  if (state?.exitCode === 137) parts.push("SIGKILL (commonly OOMKilled)");
  if (containerLogTail) parts.push(`container_log=${containerLogTail}`);
  if (parts.length === 0) return message;
  return `${message} [pod: ${parts.join(", ")}]`;
}

/**
 * Build the error message when Claude's stdout contains no result event.
 * Skips system/init event lines so the UI doesn't display the raw init JSON.
 * When `podState` is provided, appends the K8s container terminated reason/
 * message so failures self-explain without requiring `kubectl`.
 * Exported for unit tests.
 */
export function buildPartialRunError(
  exitCode: number | null,
  model: string,
  stdout: string,
  podState: PodTerminatedState | null = null,
  containerLogTail: string | null = null,
): string {
  if (exitCode === 0) return "Failed to parse Claude JSON output";

  // If the stream contained only structured events with no plain-text output,
  // surface the model name so the operator can diagnose missing credentials
  // or unsupported/misconfigured model.
  const contentLine = firstContentLine(stdout);
  if (contentLine) {
    return appendPodCause(`Claude exited with code ${exitCode ?? -1}: ${contentLine}`, podState, containerLogTail);
  }

  if (isInitOnlyRun(model, stdout) && (exitCode ?? 0) !== 0) {
    const modelHint = model ? ` (model: ${model})` : "";
    return appendPodCause(
      `Claude exited immediately after init${modelHint} (exit code ${exitCode ?? -1}) — the model may be unsupported or the session may have been rejected before producing output`,
      podState,
      containerLogTail,
    );
  }

  const initOnlyOutput = stdout.trim() !== "" && model !== "";
  if (initOnlyOutput) {
    const modelHint = model ? ` (model: ${model})` : "";
    return appendPodCause(
      `Claude started but did not produce a result${modelHint} — check API credentials, model support, and adapter config`,
      podState,
      containerLogTail,
    );
  }

  return appendPodCause(`Claude exited with code ${exitCode ?? -1}`, podState, containerLogTail);
}

export type OrphanClassification =
  | "reattach"
  | "block_session_mismatch"
  | "block_task_mismatch"
  | "block_task_unknown";

/**
 * Classify a non-terminal orphaned K8s Job (one whose `paperclip.io/run-id`
 * label does not match the current runId but does belong to this agent) as a
 * reattach candidate or a block reason.
 *
 * Decision matrix:
 *   - taskId mismatch (both present, different values)         → block_task_mismatch
 *   - taskId missing on either side                            → block_task_unknown
 *   - taskId match + both have sessionId + sessionIds differ   → block_session_mismatch
 *   - taskId match + one or both sides missing sessionId       → reattach (reconcile)
 *   - taskId match + both have sessionId + sessionIds match    → reattach (happy path)
 *
 * Exported for unit tests.
 */
export function classifyOrphan(
  job: k8s.V1Job,
  expected: { taskId: string | null; sessionId: string | null },
): OrphanClassification {
  const labels = job.metadata?.labels ?? {};
  const jobTaskId = labels["paperclip.io/task-id"] ?? null;
  const jobSessionId = labels["paperclip.io/session-id"] ?? null;

  // taskId missing on either side
  if (!expected.taskId || !jobTaskId) return "block_task_unknown";

  // taskId mismatch
  if (expected.taskId !== jobTaskId) return "block_task_mismatch";

  // taskId matches — check sessionId
  if (expected.sessionId && jobSessionId && expected.sessionId !== jobSessionId) {
    return "block_session_mismatch";
  }

  return "reattach";
}

/**
 * Build an error message for a pod that reached phase=Failed before or
 * instead of streaming logs. Includes the claude container's terminated exit
 * code and reason when available so operators can diagnose crashes without
 * needing kubectl.  Exported for unit tests.
 */
export function describePodTerminatedError(
  podName: string,
  phase: string,
  containerStatuses: k8s.V1ContainerStatus[],
): string {
  const mainCs = containerStatuses.find((cs) => cs.name === "claude");
  const terminated = mainCs?.state?.terminated;
  if (terminated) {
    const code = terminated.exitCode ?? "unknown";
    const reason = terminated.reason ?? terminated.message ?? "no reason";
    return `Pod ${podName} reached phase=${phase}: claude exited ${code} (${reason})`;
  }
  return `Pod ${podName} reached phase=${phase}`;
}

// Labels the Job controller stamps on every pod it creates. `controller-uid`
// is the legacy key (every supported release); the `batch.kubernetes.io/`
// prefixed key was added in 1.27. Both carry the owning Job's metadata.uid.
const JOB_CONTROLLER_UID_LABELS = ["batch.kubernetes.io/controller-uid", "controller-uid"] as const;

/**
 * Pick, from a `job-name=<jobName>` pod listing, the pod owned by THIS
 * execution's Job — identified by the server-assigned UID returned from
 * `createNamespacedJob` (or the adopted Job's UID).
 *
 * Why this exists (BLO-34577). The Job name is deterministic per
 * (agentId, runId) — see job-manifest.ts — and the server's in-run ccrotate
 * throttle loop re-invokes `execute()` for the SAME runId after a 429, so the
 * replacement Job gets the same name as the attempt that just returned. That
 * previous Job was deleted with `propagationPolicy: Background`, which removes
 * the Job object immediately but garbage-collects its pod asynchronously. For
 * a window after the replacement Job is created, `job-name=<name>` therefore
 * matches BOTH the stale pod (phase=Failed, `claude exited 1` from the 429)
 * and — once the controller creates it — the new one. Taking `items[0]` read
 * the stale pod ~100 ms after create and reported the prior attempt's terminal
 * state as this attempt's `k8s_pod_schedule_failed`, a code the server treats
 * as non-retryable; the review was dropped.
 *
 * Ownership is read from `metadata.ownerReferences` (controller: Job, matching
 * uid) with the controller-uid labels as the fallback. A pod carrying neither
 * is not provably ours and is not selected — fail closed, since selecting the
 * wrong pod is exactly the bug. Pure so the matrix is testable without a
 * cluster.
 */
export function selectJobOwnedPod(
  pods: readonly k8s.V1Pod[],
  jobUid: string,
): { owned: k8s.V1Pod | null; stale: k8s.V1Pod[] } {
  let owned: k8s.V1Pod | null = null;
  const stale: k8s.V1Pod[] = [];
  for (const pod of pods) {
    const meta = pod.metadata;
    const ownerMatch = (meta?.ownerReferences ?? []).some(
      (ref) => ref.kind === "Job" && ref.uid === jobUid,
    );
    const labelMatch = JOB_CONTROLLER_UID_LABELS.some((key) => meta?.labels?.[key] === jobUid);
    if (ownerMatch || labelMatch) {
      // The Job controller runs exactly one pod per attempt for this manifest
      // (parallelism 1, no restart of a Failed pod is ours to wait on here);
      // keep the first owned pod and let the caller's phase logic judge it.
      if (!owned) owned = pod;
      continue;
    }
    stale.push(pod);
  }
  return { owned, stale };
}

function describeStalePods(stale: readonly k8s.V1Pod[]): string {
  return stale
    .map((pod) => {
      const name = pod.metadata?.name ?? "unknown";
      const owner = pod.metadata?.ownerReferences?.find((ref) => ref.kind === "Job")?.uid
        ?? JOB_CONTROLLER_UID_LABELS.map((key) => pod.metadata?.labels?.[key]).find(Boolean)
        ?? "<no owner>";
      return `${name} (owner uid ${owner}, phase=${pod.status?.phase ?? "Unknown"})`;
    })
    .join(", ");
}

/**
 * Why waitForPod gave up.  Set at the throw site, where the pod's actual state
 * is known, so the caller never has to re-derive the category by matching prose
 * (BLO-33503: an init container that ran and exited non-zero used to fall
 * through a single `includes("pod containers to start")` test and get reported
 * as "Pod scheduling failed", pointing diagnosis at cluster capacity).
 *
 * `image_pull` and `crash_loop` are main-container-only: the init loop records
 * its image-pull and crash-loop failures as `init_container` so the label names
 * the phase the reader has to go look at, and the inline message still says
 * which of the two it was.  So these six do not partition the throw sites 1:1.
 */
export type PodFailureKind =
  | "scheduling"
  | "startup"
  | "init_container"
  | "image_pull"
  | "crash_loop"
  | "terminated";

export class PodWaitError extends Error {
  constructor(readonly kind: PodFailureKind, message: string) {
    super(message);
    this.name = "PodWaitError";
  }
}

const POD_FAILURE_LABELS: Record<PodFailureKind, string> = {
  scheduling: "Pod scheduling failed",
  startup: "Pod startup failed",
  init_container: "Init container failed",
  image_pull: "Image pull failed",
  crash_loop: "Container crash loop",
  // "before log streaming", not "before startup": describePodTerminatedError
  // emits `claude exited 1 (Error)` when the main container started and exited,
  // so "before startup" would contradict the evidence beside it.  waitForPod
  // returns when logs can be streamed; that is the boundary this label names.
  terminated: "Pod terminated before log streaming",
};

/**
 * Container `waiting.reason` values that never resolve on their own, so riding
 * the (now 1800s) start deadline only delays the real error by half an hour and
 * replaces it with a generic "Timed out waiting for pod containers to start".
 *
 * BLO-35486: `CreateContainerConfigError` is this ticket's own symptom — it is
 * the state a pod enters on `secret "ac-…-env" not found`.  Such a pod stays
 * `phase: Pending` (so the `phase === "Failed"` throw never fires) and is not
 * `Unschedulable`, so nothing else in this loop would ever see it.
 *
 * Throwing on first observation is safe here for the same reason it is safe for
 * `ErrImagePull`: all three run Secrets are created and awaited *before*
 * `createNamespacedJob`, so there is no legitimate transient window in which a
 * pod of ours sits in a config error and then recovers.  `InvalidImageName` is
 * a malformed reference, which no retry can fix.
 *
 * `CreateContainerError` is deliberately absent.  Its common causes are
 * node-local and transient — `failed to reserve container name …: name is
 * reserved`, a CRI `context deadline exceeded` — and the kubelet clears them on
 * its next sync, most often under exactly the image-pull contention the 1800s
 * deadline exists for.  Throwing on one observation would fail a run (no
 * `backoffLimit`, `restartPolicy: Never`) that the next 2s poll sees Running, so
 * it rides the deadline as it did before BLO-35486.
 *
 * This covers Secrets consumed through `secretKeyRef`, which is only
 * `envSecret`.  `promptSecret` and `mcpConfigSecret` are mounted as volumes
 * (`job-manifest.ts`), and a missing volume Secret produces none of these
 * reasons.  The pod stays `Pending` with its containers waiting at
 * `PodInitializing` (the pod always has an init container, so the kubelet
 * reports that rather than `ContainerCreating`), which also looks like a normal
 * init-image pull.  The cause shows up only as a `FailedMount` event, which
 * `waitForPod` does not read.  That case rides the full start deadline.
 */
const UNRECOVERABLE_WAITING_REASONS = new Set([
  "CreateContainerConfigError",
  "InvalidImageName",
]);

/**
 * Wait for the Job's pod to reach a terminal or running state.
 * Returns the pod name once logs can be streamed, or throws on failure.
 *
 * `jobUid` scopes the lookup to the Job this execution created or adopted;
 * same-name pods from an earlier attempt are ignored (see selectJobOwnedPod).
 */
async function waitForPod(
  namespace: string,
  jobName: string,
  jobUid: string,
  scheduleTimeoutMs: number,
  startTimeoutMs: number,
  onLog: AdapterExecutionContext["onLog"],
  kubeconfigPath?: string,
): Promise<string> {
  const coreApi = getCoreApi(kubeconfigPath);
  const scheduleDeadline = Date.now() + scheduleTimeoutMs;
  const labelSelector = `job-name=${jobName}`;

  await onLog("stdout", `[paperclip] Waiting for pod to be scheduled (job: ${jobName})...\n`);

  let lastStatus = "";
  let lastStatusDetails = "no pod observed yet";
  let startDeadline = 0;
  let staleLogged = false;
  while (true) {
    const podList = await coreApi.listNamespacedPod({
      namespace,
      labelSelector,
    });
    const { owned: pod, stale } = selectJobOwnedPod(podList.items, jobUid);
    if (stale.length > 0 && !staleLogged) {
      staleLogged = true;
      await onLog(
        "stdout",
        `[paperclip] Ignoring ${stale.length} pod(s) named for Job ${jobName} but not owned by this Job (uid ${jobUid}); `
          + `they belong to an earlier attempt still being garbage-collected: ${describeStalePods(stale)}\n`,
      );
    }

    if (!pod) {
      if (Date.now() >= scheduleDeadline) {
        throw new PodWaitError("scheduling", `Timed out waiting for pod to be scheduled (${Math.round(scheduleTimeoutMs / 1000)}s)`);
      }
      if (lastStatus !== "no-pod") {
        await onLog("stdout", `[paperclip] Waiting for Job controller to create pod...\n`);
        lastStatus = "no-pod";
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      continue;
    }

    const podName = pod.metadata?.name ?? "unknown";
    const phase = pod.status?.phase ?? "Unknown";
    const conditions = pod.status?.conditions ?? [];
    const scheduledCondition = conditions.find((c) => c.type === "PodScheduled");
    const isScheduled = Boolean(pod.spec?.nodeName) || scheduledCondition?.status === "True";
    const initStatuses = pod.status?.initContainerStatuses ?? [];
    const containerStatuses = pod.status?.containerStatuses ?? [];

    // Log phase transitions
    const statusKey = `${phase}:${initStatuses.map((s) => s.state?.waiting?.reason ?? s.state?.terminated?.reason ?? "ok").join(",")}:${containerStatuses.map((s) => s.state?.waiting?.reason ?? (s.state?.running ? "running" : "waiting")).join(",")}`;
    if (statusKey !== lastStatus) {
      const details: string[] = [`phase=${phase}`];
      for (const init of initStatuses) {
        if (init.state?.waiting) details.push(`init/${init.name}: waiting (${init.state.waiting.reason ?? "unknown"})`);
        else if (init.state?.running) details.push(`init/${init.name}: running`);
        else if (init.state?.terminated) details.push(`init/${init.name}: done (exit ${init.state.terminated.exitCode})`);
      }
      for (const cs of containerStatuses) {
        if (cs.state?.waiting) details.push(`${cs.name}: waiting (${cs.state.waiting.reason ?? "unknown"})`);
        else if (cs.state?.running) details.push(`${cs.name}: running`);
        else if (cs.state?.terminated) details.push(`${cs.name}: terminated (exit ${cs.state.terminated.exitCode ?? "?"}, ${cs.state.terminated.reason ?? "no reason"})`);
      }
      await onLog("stdout", `[paperclip] Pod ${podName}: ${details.join(", ")}\n`);
      lastStatus = statusKey;
      lastStatusDetails = details.join(", ");
    }

    if (isScheduled && startDeadline === 0) {
      startDeadline = Date.now() + startTimeoutMs;
      await onLog("stdout", `[paperclip] Pod ${podName} scheduled; waiting for containers to start...\n`);
    }

    // Ready to stream logs
    if (phase === "Running" || phase === "Succeeded") {
      return podName;
    }
    // Check for init container failures.  This runs BEFORE the phase=Failed
    // check: restartPolicy is Never (job-manifest.ts), so a failed init
    // container takes the whole pod to phase=Failed, and the generic
    // "terminated" branch below would swallow the specific cause (BLO-33503).
    //
    // A native sidecar is the exception: an initContainer carrying its own
    // restartPolicy: "Always" (the DinD sidecar, job-manifest.ts) overrides the
    // pod-level Never and is *designed* to terminate when the main container
    // exits.  Its non-zero exit (SIGKILL 137 past the grace period, SIGTERM 143)
    // is collateral to a main-container failure, not the cause of one, so it
    // must not outrank describePodTerminatedError below.  Only its *terminated*
    // state is collateral — a sidecar stuck waiting still blocks startup, so the
    // waiting branches below apply to it as they do to any init container.
    // No cast: @kubernetes/client-node declares V1Container.restartPolicy
    // (1.0.0 V1Container.d.ts:69 through the resolved 1.4.0:70, so every
    // version in the declared ^1.0.0 range has it), so tsc checks this field
    // name.  A cast to a bare structural type would make an upstream *rename*
    // evaluate to undefined silently — sidecarNames goes empty and the DinD
    // mislabel below returns with no compile error and no test failure.
    const sidecarNames = new Set(
      (pod.spec?.initContainers ?? [])
        .filter((c) => c.restartPolicy === "Always")
        .map((c) => c.name),
    );
    for (const init of initStatuses) {
      const terminated = init.state?.terminated;
      if (terminated && (terminated.exitCode ?? 0) !== 0 && !sidecarNames.has(init.name)) {
        throw new PodWaitError("init_container", `Init container "${init.name}" failed with exit code ${terminated.exitCode}: ${terminated.reason ?? terminated.message ?? "unknown"}`);
      }
      const waiting = init.state?.waiting;
      if (waiting?.reason === "ErrImagePull" || waiting?.reason === "ImagePullBackOff") {
        throw new PodWaitError("init_container", `Init container "${init.name}" image pull failed: ${waiting.message ?? waiting.reason}`);
      }
      if (waiting?.reason === "CrashLoopBackOff") {
        throw new PodWaitError("init_container", `Init container "${init.name}" crash loop: ${waiting.message ?? waiting.reason}`);
      }
      if (waiting?.reason && UNRECOVERABLE_WAITING_REASONS.has(waiting.reason)) {
        throw new PodWaitError("init_container", `Init container "${init.name}" cannot start (${waiting.reason}): ${waiting.message ?? "no detail"}`);
      }
    }

    // phase=Failed means the pod crashed before we could stream logs.
    // Throwing here routes the caller into the error path with a structured
    // message instead of entering the log-streaming path with a dead pod.
    if (phase === "Failed") {
      throw new PodWaitError("terminated", describePodTerminatedError(podName, phase, containerStatuses));
    }

    // Init containers done + main running (phase may still say Pending briefly)
    const allInitsDone = initStatuses.length > 0 && initStatuses.every(
      (s) => s.state?.terminated?.exitCode === 0,
    );
    const mainRunning = containerStatuses.some((s) => s.state?.running);
    if (allInitsDone && mainRunning) {
      return podName;
    }

    // Check for unrecoverable scheduling failures
    const unschedulable = conditions.find(
      (c) => c.type === "PodScheduled" && c.status === "False" && c.reason === "Unschedulable",
    );
    if (unschedulable) {
      throw new PodWaitError("scheduling", `Pod unschedulable: ${unschedulable.message ?? "insufficient resources"}`);
    }

    if (!isScheduled && Date.now() >= scheduleDeadline) {
      throw new PodWaitError("scheduling", `Timed out waiting for pod to be scheduled (${Math.round(scheduleTimeoutMs / 1000)}s)`);
    }
    if (isScheduled && startDeadline > 0 && Date.now() >= startDeadline) {
      throw new PodWaitError("startup", `Timed out waiting for pod containers to start (${Math.round(startTimeoutMs / 1000)}s): ${lastStatusDetails}`);
    }

    // Check for main container image pull errors
    for (const cs of containerStatuses) {
      const waiting = cs.state?.waiting;
      if (waiting?.reason === "ErrImagePull" || waiting?.reason === "ImagePullBackOff") {
        throw new PodWaitError("image_pull", `Image pull failed for "${cs.name}": ${waiting.message ?? waiting.reason}`);
      }
      if (waiting?.reason === "CrashLoopBackOff") {
        throw new PodWaitError("crash_loop", `Container "${cs.name}" crash loop: ${waiting.message ?? waiting.reason}`);
      }
      if (waiting?.reason && UNRECOVERABLE_WAITING_REASONS.has(waiting.reason)) {
        throw new PodWaitError("startup", `Container "${cs.name}" cannot start (${waiting.reason}): ${waiting.message ?? "no detail"}`);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/**
 * Wait for the Job to reach a terminal state (Complete or Failed).
 * Returns the Job's final status.  A 404 (job deleted by TTL or externally)
 * is treated as a soft terminal: succeeded=false, timedOut=false, jobGone=true.
 * The caller should log this and fall through to stdout parsing.
 */
type JobConditionSnapshot = { type?: string; status?: string; reason?: string; message?: string };

/**
 * PEN-4023: which bound produced `timedOut`, and its value in seconds.
 *
 * `timedOut` has three distinct causes with three different bounds, and only
 * one of them is `config.timeoutSec`.  Reporting the configured value for all
 * of them is what made a fleet-wide 2-hour kill read as `Timed out after 0s`
 * for an unknown length of time (PEN-4016): the Job carried
 * `activeDeadlineSeconds: 7200` that this adapter never set and does not know
 * about, Kubernetes enforced it, and the number that actually fired was
 * written down nowhere.  Nobody can grep for a number that is never recorded.
 *
 * - `job_deadline` — Kubernetes failed the Job with `reason: DeadlineExceeded`.
 *   The bound is the Job's own `spec.activeDeadlineSeconds`, read off the same
 *   Job object that carries the condition.  It is NOT necessarily the value
 *   this adapter put there: the manifest omits the field entirely when
 *   `timeoutSec` is 0, and a 7200 observed under `timeoutSec: 0` is exactly
 *   the case this type exists to make legible.  `seconds` is null when the
 *   field is somehow absent from a Job that was nevertheless killed for
 *   exceeding it — unknown, which is reported as unknown rather than as 0.
 * - `adapter_completion_wait` — this function's own poll loop ran out of
 *   `timeoutMs`, i.e. `(timeoutSec + graceSec)`.  Unreachable when
 *   `timeoutSec` is 0, because the loop is then unbounded.
 * - `adapter_state_recheck` — the bounded re-check after an unexpected watch
 *   error gave up.  The Job may still be running; the bound is the re-check
 *   budget, which has nothing to do with any configured run timeout.
 */
type JobTimeoutBoundSource = "job_deadline" | "adapter_completion_wait" | "adapter_state_recheck";
export type JobTimeoutBound = { source: JobTimeoutBoundSource; seconds: number | null };

const TIMEOUT_BOUND_LABELS: Record<JobTimeoutBoundSource, string> = {
  job_deadline: "Job activeDeadlineSeconds",
  adapter_completion_wait: "adapter completion wait",
  adapter_state_recheck: "adapter job-state re-check",
};

/**
 * PEN-4023: render the bound that fired, and surface it for the run record.
 *
 * Three rules, each paid for by the PEN-4016 incident:
 *
 * 1. An observed bound always wins over `configuredTimeoutSec`.  The whole
 *    defect was preferring the configured value for a kill it did not cause.
 * 2. When the observed bound disagrees with config, say both.  A reader of
 *    `Timed out after 7200s` alone would reasonably assume something
 *    configured 7200; naming `timeoutSec=0` in the same sentence is what
 *    makes the Job-vs-adapter disagreement visible from a single log line.
 * 3. An unknown bound is reported as unknown.  Falling back to a configured
 *    `0` would reconstruct `Timed out after 0s`, which is the string this
 *    function exists to make unproducible.
 *
 * A non-positive observed value counts as no bound at all, under either
 * source.  Nothing can fire after zero seconds: Kubernetes rejects
 * `activeDeadlineSeconds: 0`, and a wait budget under half a second rounds
 * there.  Rendering it would rebuild the same uninterpretable string by a
 * different route.
 */
export function describeFiredTimeoutBound(
  bound: JobTimeoutBound | null,
  configuredTimeoutSec: number,
): { message: string; seconds: number | null; source: JobTimeoutBoundSource | "config" | "unknown" } {
  if (bound && bound.seconds != null && bound.seconds > 0) {
    const label = TIMEOUT_BOUND_LABELS[bound.source];
    const disagrees = bound.source === "job_deadline" && bound.seconds !== configuredTimeoutSec;
    const detail = disagrees
      ? `${label}; adapter timeoutSec=${configuredTimeoutSec}`
      : label;
    return { message: `Timed out after ${bound.seconds}s (${detail})`, seconds: bound.seconds, source: bound.source };
  }

  if (bound) {
    // A bound fired but reported nothing usable — a Job failed
    // `DeadlineExceeded` with `spec.activeDeadlineSeconds` unreadable, or a
    // sub-second wait budget that rounds to zero.
    return {
      message:
        `Timed out: ${TIMEOUT_BOUND_LABELS[bound.source]} fired but did not report a usable bound ` +
        `(adapter timeoutSec=${configuredTimeoutSec})`,
      seconds: null,
      source: bound.source,
    };
  }

  if (configuredTimeoutSec > 0) {
    return {
      message: `Timed out after ${configuredTimeoutSec}s (adapter timeoutSec)`,
      seconds: configuredTimeoutSec,
      source: "config",
    };
  }

  return {
    message:
      "Timed out, but no bound could be identified: the adapter configured none " +
      "(timeoutSec=0) and no Job deadline was observed",
    seconds: null,
    source: "unknown",
  };
}

/**
 * PEN-4023: the whole timed-out result, built from the bound that fired.
 *
 * Extracted from `execute()` so the one line that emits the user-visible
 * message is itself testable.  Driving `execute()` to this point needs a
 * running-pod and log-tail fixture that exists nowhere in this suite, so left
 * inline this was the single uncovered statement in the fix — and a one-line
 * revert of it restores `Timed out after 0s` with every test still green.
 * `execute: timeout result construction` in the test file also pins statically
 * that `execute` routes through here rather than re-interpolating `timeoutSec`.
 */
export function buildTimeoutExecutionResult(
  exitCode: number | null,
  bound: JobTimeoutBound | null,
  configuredTimeoutSec: number,
): AdapterExecutionResult {
  // These disagree in production — `timeoutSec` is 0 on every agent while the
  // Job carries `activeDeadlineSeconds: 7200` from a writer outside this
  // adapter — and interpolating `timeoutSec` is what reported a two-hour
  // Kubernetes kill as `Timed out after 0s`.
  const firedBound = describeFiredTimeoutBound(bound, configuredTimeoutSec);
  return {
    exitCode,
    signal: null,
    timedOut: true,
    errorMessage: firedBound.message,
    errorCode: "timeout",
    // Carried into the run record so the number that fired is greppable. The
    // server reconciles these against the configured policy rather than
    // persisting `timeoutFired: true` beside `timeoutConfigured: false`.
    resultJson: {
      observedTimeoutSec: firedBound.seconds,
      observedTimeoutSource: firedBound.source,
      configuredTimeoutSec,
    },
  };
}

// Exported for tests: the DeadlineExceeded branch is the only place the bound
// that actually killed a run can be read, and driving it through `execute()`
// needs a full running-pod + log-tail fixture that would pin a dozen unrelated
// behaviours alongside it.
export async function waitForJobCompletion(
  namespace: string,
  jobName: string,
  timeoutMs: number,
  kubeconfigPath?: string,
  observer?: { lastConditions: JobConditionSnapshot[] | null; pollCount: number },
  waitBoundSource: Extract<JobTimeoutBoundSource, "adapter_completion_wait" | "adapter_state_recheck"> = "adapter_completion_wait",
): Promise<{ succeeded: boolean; timedOut: boolean; jobGone?: boolean; timeoutBound?: JobTimeoutBound | null }> {
  const batchApi = getBatchApi(kubeconfigPath);
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;

  while (deadline === 0 || Date.now() < deadline) {
    let job;
    try {
      job = await batchApi.readNamespacedJob({ name: jobName, namespace });
    } catch (err: unknown) {
      if (isK8s404(err)) {
        // Job was deleted (TTL garbage collection or external deletion) before
        // we detected its terminal condition.  The container must have already
        // exited for TTL to fire, so log streaming will have captured the output.
        return { succeeded: false, timedOut: false, jobGone: true };
      }
      throw err;
    }
    const conditions = job.status?.conditions ?? [];
    if (observer) {
      observer.pollCount += 1;
      observer.lastConditions = conditions.map((c) => ({
        type: c.type, status: c.status, reason: c.reason, message: c.message,
      }));
    }

    const complete = conditions.find((c) => c.type === "Complete" && c.status === "True");
    if (complete) return { succeeded: true, timedOut: false };

    const failed = conditions.find((c) => c.type === "Failed" && c.status === "True");
    if (failed) {
      const isDeadlineExceeded = failed.reason === "DeadlineExceeded";
      if (!isDeadlineExceeded) return { succeeded: false, timedOut: false };
      // PEN-4023: the condition names the *reason* but carries no number — the
      // kubelet message is a fixed string.  The bound lives on the same Job
      // object we just read, so capture it here rather than falling back to a
      // configured value that may have had nothing to do with this kill.
      const activeDeadlineSeconds = job.spec?.activeDeadlineSeconds;
      return {
        succeeded: false,
        timedOut: true,
        timeoutBound: {
          source: "job_deadline",
          seconds: typeof activeDeadlineSeconds === "number" && Number.isFinite(activeDeadlineSeconds)
            ? activeDeadlineSeconds
            : null,
        },
      };
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  return {
    succeeded: false,
    timedOut: true,
    timeoutBound: { source: waitBoundSource, seconds: Math.round(timeoutMs / 1000) },
  };
}

/**
 * Get the claude container's terminated state (exit code, reason, message,
 * signal) from the Job's pod. Returns null if the pod or container is gone.
 * Used by the no-result error path to explain *why* a run was truncated.
 */
export interface PodTerminatedState {
  exitCode: number | null;
  reason: string | null;
  message: string | null;
  signal: number | null;
}

/**
 * Result of a pod-state lookup.  `state` is the terminated state when available;
 * `phase` and `podMissing` give the caller enough context to render an honest
 * truncation-cause message instead of guessing "likely deleted" (FAR-107).
 */
export interface PodLookupResult {
  state: PodTerminatedState | null;
  phase: string | null;
  podMissing: boolean;
}

async function lookupPodState(
  namespace: string,
  jobName: string,
  jobUid: string,
  kubeconfigPath?: string,
): Promise<PodLookupResult> {
  const coreApi = getCoreApi(kubeconfigPath);
  const podList = await coreApi.listNamespacedPod({
    namespace,
    labelSelector: `job-name=${jobName}`,
  });
  // Same ownership scoping as waitForPod: a same-name pod from an earlier
  // attempt must not be read as this attempt's terminal state (BLO-34577).
  const { owned: pod } = selectJobOwnedPod(podList.items, jobUid);
  if (!pod) return { state: null, phase: null, podMissing: true };

  const phase = pod.status?.phase ?? null;
  const containerStatus = pod.status?.containerStatuses?.find((s) => s.name === "claude");
  const terminated = containerStatus?.state?.terminated;
  if (!terminated) return { state: null, phase, podMissing: false };
  return {
    state: {
      exitCode: terminated.exitCode ?? null,
      reason: terminated.reason ?? null,
      message: (terminated.message ?? "").trim() || null,
      signal: terminated.signal ?? null,
    },
    phase,
    podMissing: false,
  };
}

/**
 * Read the claude container's terminated state, retrying briefly when the pod
 * exists in a terminal phase but kubelet has not yet propagated the
 * containerStatuses[].state.terminated field.  Without this retry, fast
 * truncated-stream exits surface as "pod state unavailable" (FAR-107) and
 * mask the real exit code / OOMKilled / SIGTERM cause.
 */
async function getPodLookupWithRetry(
  namespace: string,
  jobName: string,
  jobUid: string,
  kubeconfigPath: string | undefined,
  onLog: AdapterExecutionContext["onLog"],
  attempts = 4,
  delayMs = 500,
): Promise<PodLookupResult> {
  let last: PodLookupResult = { state: null, phase: null, podMissing: true };
  for (let i = 0; i < attempts; i++) {
    try {
      last = await lookupPodState(namespace, jobName, jobUid, kubeconfigPath);
    } catch (err) {
      // A failed re-read must not discard the run's captured output; a failed first read still throws.
      if (i === 0) throw err;
      await onLog("stderr", `[paperclip] pod re-query failed (${err instanceof Error ? err.message : String(err)})\n`).catch(() => {});
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
      continue;
    }
    if (last.state) return last;
    if (last.podMissing) return last;
    // Pod exists but no terminated state.  If it is in a terminal phase the
    // containerStatuses update is in flight — wait briefly and retry.  If it
    // is still Running/Pending, retrying is unlikely to help, so bail.
    if (last.phase !== "Succeeded" && last.phase !== "Failed") return last;
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  return last;
}

/**
 * Format a human-readable explanation for a truncated run, including the
 * pod's claude-container terminated state when available. Exit code 137
 * is annotated as SIGKILL/OOM since that is the most common cause.
 * Exported for unit tests.
 */
export function describeTruncationCause(
  state: PodTerminatedState | null,
  lookup?: PodLookupResult,
): string {
  if (!state) {
    if (lookup?.podMissing) {
      return "pod is gone — Job pod was removed (eviction, preemption, or external delete) before exit could be read";
    }
    if (lookup && !lookup.podMissing) {
      const phaseHint = lookup.phase ? `pod phase=${lookup.phase}` : "pod present";
      return `container terminated state not yet observable (${phaseHint}) — kubelet status update did not land within retry window; exit cause unknown`;
    }
    return "pod state unavailable — exit cause unknown";
  }
  const parts: string[] = [];
  if (state.exitCode !== null) {
    parts.push(`exit code ${state.exitCode}`);
    if (state.exitCode === 137) parts.push("SIGKILL (commonly OOMKilled)");
    else if (state.exitCode === 143) parts.push("SIGTERM");
  } else {
    parts.push("no exit code");
  }
  if (state.signal !== null) parts.push(`signal ${state.signal}`);
  if (state.reason) parts.push(`reason=${state.reason}`);
  if (state.message) parts.push(`message=${state.message}`);
  return parts.join(", ");
}

/**
 * Emit a cleanup log line that can never throw.  `cleanupJob` runs inside the
 * `finally` of the execute path, where an escaping rejection would mask the
 * block's original outcome.  Swallows a rejecting sink *and* a sink that
 * returns no promise at all — `.catch()` alone would TypeError on the latter.
 */
async function logQuietly(
  onLog: AdapterExecutionContext["onLog"],
  stream: "stdout" | "stderr",
  message: string,
): Promise<void> {
  try {
    await onLog(stream, message);
  } catch {
    // The log sink is gone; there is nowhere left to report that it is gone.
  }
}

/**
 * Is this string plausibly a pod log we are allowed to unlink?
 *
 * Only the foreign-reap path needs this: it reads the path off a mutable
 * Kubernetes object, whereas the three own-run callers pass
 * `buildJobManifest`'s own return value.  Every path `buildPodLogPath`
 * produces satisfies all three clauses, so this rejects nothing the producer
 * can emit — it just stops `fs.unlink` being aimed at something that is not a
 * pod log at all, without the delete having to trust a second file.
 */
export function isReapablePodLogPath(podLogPath: string): boolean {
  return podLogPath.startsWith("/")
    && podLogPath.endsWith(".pod.ndjson")
    && !podLogPath.split("/").includes("..");
}

/** Unsettled unlinks per pod-log path. Node cannot cancel one, and a same-run relaunch reuses the path. */
const pendingPodLogUnlinks = new Map<string, Promise<unknown>>();

async function unlinkPodLog(podLogPath: string): Promise<void> {
  const unlinking = fs.unlink(podLogPath);
  const settled = Promise.allSettled([pendingPodLogUnlinks.get(podLogPath), unlinking]);
  pendingPodLogUnlinks.set(podLogPath, settled);
  void settled.then(() => {
    if (pendingPodLogUnlinks.get(podLogPath) === settled) pendingPodLogUnlinks.delete(podLogPath);
  });
  await unlinking;
}

/**
 * Reap the on-disk pod log for a finished run.  Best-effort: a missing file is
 * the normal case (the pod may never have written one), so ENOENT is silent.
 * Any other failure is surfaced, because a log we failed to delete for a real
 * reason accumulates on the shared PVC and nothing else reports it.
 *
 * `reportMissing` flips the silence off for the *foreign*-run reap (BLO-39114).
 * There the caller is deleting another run's Job and gets the path from that
 * Job's `paperclip.io/pod-log-path` annotation, so "no path" and "path not
 * there" are states worth naming: the first means we knowingly leaked a file
 * (a Job predating the annotation), the second means there was nothing to
 * leak.  They are reported on different streams because only the first is a
 * problem — warning on both would cry wolf on every orphan whose pod died
 * before it ever wrote a log, which is the common case.
 */
async function reapPodLogFile(
  podLogPath: string | undefined,
  jobName: string,
  onLog: AdapterExecutionContext["onLog"],
  reportMissing: boolean,
): Promise<void> {
  if (!podLogPath) {
    if (reportMissing) {
      await logQuietly(onLog, "stderr", `[paperclip] Warning: cannot reap pod log for Job ${jobName} — it carries no ${POD_LOG_PATH_ANNOTATION} annotation; its log is left on the shared PVC\n`);
    }
    return;
  }
  try {
    await unlinkPodLog(podLogPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      if (reportMissing) {
        await logQuietly(onLog, "stdout", `[paperclip] Pod log ${podLogPath} for Job ${jobName} was already gone — nothing to reap.\n`);
      }
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    await logQuietly(onLog, "stderr", `[paperclip] Warning: failed to remove pod log ${podLogPath}: ${msg}\n`);
  }
}

/**
 * Outcome of `deleteJobPodsAndWait` (BLO-38096).
 *
 * `alive` and `unobserved` are both "not confirmed gone", but they are
 * different facts and collapsing them into one `false` cost two things: the
 * retention warnings claimed pods were seen when nothing had been seen, and
 * `teardownCancelledJob` could not tell a wedged pod from an apiserver it
 * could not reach at all.
 *
 * - `gone`       — the pod list came back empty, or the namespace itself 404s.
 * - `alive`      — the list succeeded and still showed pods at the deadline.
 *                  Returned only when the pod delete was accepted, so they are
 *                  Terminating.
 * - `undeleted`  -- the list still showed pods at the deadline and at least
 *                  one pod's delete was refused (non-404) on the last poll
 *                  whose list succeeded, so that pod is NOT Terminating and
 *                  can still start a container.  A successful list proves
 *                  nothing about the delete: `list` and
 *                  `delete` are separate verbs, and a read-only Role grants
 *                  one without the other.
 * - `unobserved` — no list call ever succeeded, so nothing was observed either
 *                  way.  Notably this is also the branch where the pod delete
 *                  itself may never have been issued.  A list whose body has no
 *                  `items` array counts as not having succeeded: an
 *                  unparseable read is a third input to this outcome, not zero
 *                  pods (see the `Array.isArray` guard below).
 */
type PodTeardownOutcome = "gone" | "alive" | "undeleted" | "unobserved";

/**
 * The clause describing a non-`gone` teardown outcome.  Split because
 * `unobserved` must not claim pods were "still present": nothing was seen —
 * the poll failed to look.
 */
function podTeardownFailureClause(
  outcome: Exclude<PodTeardownOutcome, "gone">,
  subject: string,
): string {
  const secs = Math.round(POD_TEARDOWN_TIMEOUT_MS / 1000);
  if (outcome === "alive") return `pod(s) for ${subject} still present after ${secs}s`;
  if (outcome === "undeleted") {
    return `pod(s) for ${subject} still present after ${secs}s and the pod delete was refused`;
  }
  return `could not confirm pods for ${subject} are gone after ${secs}s (no pod list succeeded)`;
}

/**
 * Delete the Job's pods and wait for them to actually be gone.
 *
 * A Pod object is only removed from the API after the kubelet has confirmed
 * teardown, so "no pods match `job-name=<jobName>`" is a sound signal that no
 * container can still be started for this run.
 */
async function deleteJobPodsAndWait(
  namespace: string,
  jobName: string,
  onLog: AdapterExecutionContext["onLog"],
  kubeconfigPath?: string,
  signal?: AbortSignal,
): Promise<PodTeardownOutcome> {
  const coreApi = getCoreApi(kubeconfigPath);
  const labelSelector = `job-name=${jobName}`;
  const deadline = Date.now() + POD_TEARDOWN_TIMEOUT_MS;
  // Whether the most recent poll marked every pod it observed for deletion.
  // Evaluated per poll rather than latched once: the delete is re-issued every
  // poll, so one transient fault heals into `alive`, and `undeleted` means
  // refused right up to the deadline.
  let deleteAccepted = false;
  // The delete error already written to the log, and the most recent one.  They
  // diverge when a transient fault degrades into a persistent one (503 on poll
  // 1, then 403 to the deadline): the first explains why the retry started, the
  // last explains why the verdict is `undeleted`.  Logging only the first left
  // the warning naming a cause that had since been superseded.
  let loggedDeleteError: string | null = null;
  let lastDeleteError: string | null = null;
  let listErrorLogged = false;
  // Survives across polls: one late list failure after several good reads
  // still leaves us knowing pods were there, which is `alive`, not
  // `unobserved`.  Only a poll that never once succeeded is `unobserved`.
  let lastObserved: number | null = null;
  // Pods whose delete the API already accepted, so a retry poll does not
  // re-issue it.  Keyed by name because the delete is now per pod.
  const deletedPods = new Set<string>();
  while (true) {
    // List first — the delete below is per-pod, so it needs the names.
    let observed: k8s.V1Pod[] | null = null;
    try {
      const podList = await coreApi.listNamespacedPod({ namespace, labelSelector });
      // A response we cannot parse is not "zero pods".  `?? []` collapsed the
      // two, and `lastObserved === 0` below is the caller's licence to delete
      // the run's mounted Secrets — so an unparseable read authorised deleting
      // them under a pod that may still be alive, the exact BLO-35486 failure
      // by another route.  Throw into the catch below rather than branching
      // here: that is the "could not observe" path, and it already logs once,
      // retries to the deadline, and fails closed into `unobserved` (or
      // `alive`/`undeleted` if an earlier poll did see pods).  The message must
      // not look like a 404 to `isK8s404`, which would return "gone".
      if (!Array.isArray(podList?.items)) {
        throw new Error(`pod list for ${labelSelector} returned no items array`);
      }
      observed = podList.items;
      lastObserved = observed.length;
    } catch (err) {
      // Can't observe the pods, so we can't prove they are gone — unless the
      // namespace itself is gone, in which case they are.
      if (isK8s404(err)) return "gone";
      // Log the first non-404 once. A persistent RBAC/5xx failure retries
      // silently to the deadline and then fails closed on the same path as a
      // genuinely wedged pod, so without this the two are indistinguishable in
      // a postmortem — and both leave the Job + Secrets behind.
      if (!listErrorLogged) {
        listErrorLogged = true;
        const msg = err instanceof Error ? err.message : String(err);
        // logQuietly: see the delete-failure log below — a rejection here unwinds
        // the cancel-path teardown before the Job is deleted.
        await logQuietly(
          onLog,
          "stderr",
          `[paperclip] Warning: cannot list pods for job ${jobName} to confirm teardown: ${msg}\n`,
        );
      }
    }
    if (lastObserved === 0) return "gone";
    if (observed !== null) {
      // Per-pod `delete` over the list result, not one `deleteCollection`:
      // Role/paperclip-k8s-adapters does not grant `deletecollection` on pods
      // (SelfSubjectAccessReview from `paperclip:paperclip`, 2026-10-06 —
      // `deletecollection` false, `delete` true, against a fake-subresource
      // control reading false).  The collection call was therefore refused on
      // every poll: every teardown returned `undeleted`, run Secrets were never
      // deleted, and the cancel path never deleted the Job.
      let pollAccepted = true;
      for (const pod of observed) {
        const name = pod.metadata?.name;
        if (!name) continue;
        // Already marked, or already accepted on an earlier poll.  Re-issuing
        // is pure API load, and skipping it is what the collection-wide
        // `deleteAccepted` latch this replaces was doing, now per pod.
        if (pod.metadata?.deletionTimestamp || deletedPods.has(name)) continue;
        if (signal?.aborted) return "unobserved";
        try {
          await coreApi.deleteNamespacedPod({ name, namespace });
          deletedPods.add(name);
        } catch (err) {
          // A 404 on a *named* pod delete means that one pod is already gone,
          // which is not a refusal.  Unlike the `deleteCollection`
          // 404-as-accepted branch this replaces, it cannot fail open: `gone`
          // is still returned only by a list that observed zero pods, never by
          // anything the delete call reports.
          if (isK8s404(err)) continue;
          pollAccepted = false;
          lastDeleteError = err instanceof Error ? err.message : String(err);
          if (loggedDeleteError === null) {
            loggedDeleteError = lastDeleteError;
            // logQuietly: this runs on the cancel path under the keepalive's
            // unsupervised `void (async () => {…})()`, so a rejecting onLog
            // would unwind past `teardownCancelledJob` before it can delete the
            // Job — the run then never settles.  That is the hang the fail-open
            // exists to prevent, reached by the logging of it.
            await logQuietly(
              onLog,
              "stderr",
              `[paperclip] Warning: failed to delete pods for job ${jobName}: ${lastDeleteError}\n`,
            );
          }
        }
      }
      deleteAccepted = pollAccepted;
    }
    if (Date.now() >= deadline) {
      if (lastObserved === null) return "unobserved";
      if (deleteAccepted) return "alive";
      // Emitted at the deadline, not per poll, so this is bounded at one extra
      // line and only when the cause actually changed.
      if (lastDeleteError !== null && lastDeleteError !== loggedDeleteError) {
        await logQuietly(
          onLog,
          "stderr",
          `[paperclip] Warning: pod delete for job ${jobName} still refused at the ` +
            `teardown deadline: ${lastDeleteError}\n`,
        );
      }
      return "undeleted";
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/**
 * Delete Job and its pods, then reap the run's pod log.  Best-effort —
 * failures are logged but not thrown.
 *
 * Returns true only when every pod for the Job is confirmed gone and the Job
 * delete succeeded (or 404'd), which is the caller's licence to delete the run's
 * mounted Secrets: a surviving Job can still create a pod that mounts them.
 * The one exception is `waitForPods: false`, which skips the wait and returns
 * true unconditionally; only the concurrency guard's foreign-Job reap passes
 * it, and it ignores the result.
 *
 * BLO-35486: ordering here is load-bearing.  This used to delete the Job with
 * `propagationPolicy: Background` — which returns before the GC has removed the
 * pod — and every caller deleted the per-run Secrets immediately after.  A pod
 * still mid-image-pull (a cold 3.3 GB agent image took ~12 min under 8-way
 * contention, well past the pod-start timeout) would then finish pulling and
 * start its container into `Error: secret "ac-…-env" not found`.  Pods first,
 * confirmed gone, then the Job, then the Secrets.
 *
 * The pod-log reap runs on every path, independent of both the Job delete and
 * the pod wait (BLO-32734); see `deleteJobOnly`.  It is not gated on pods
 * being gone: nothing else will ever unlink this file.  The concurrency
 * guard's annotation-driven reap (BLO-39114) only looks at non-terminal Jobs,
 * and a retained Job is normally already Complete or Failed, so
 * `ttlSecondsAfterFinished` deletes it, annotation and all, while the log
 * stays on the shared PVC.  A pod still writing it keeps its open descriptor;
 * the run that log belongs to has already ended.
 */
export async function cleanupJob(
  namespace: string,
  jobName: string,
  onLog: AdapterExecutionContext["onLog"],
  kubeconfigPath?: string,
  podLogPath?: string,
  reportMissingPodLog = false,
  opts?: { waitForPods?: boolean; signal?: AbortSignal },
): Promise<boolean> {
  // The concurrency guard reaps *other* runs' stale Jobs in a loop with no time
  // bound (only its Job list sits inside the 15s guard timeout), and never
  // deletes this run's Secrets, so it opts out of the wait.  Waiting would add
  // up to POD_TEARDOWN_TIMEOUT_MS per stale Job, serially, at every run start.
  if (opts?.waitForPods === false) {
    await deleteJobOnly(namespace, jobName, onLog, kubeconfigPath, podLogPath, reportMissingPodLog);
    return true;
  }
  const outcome = await deleteJobPodsAndWait(namespace, jobName, onLog, kubeconfigPath, opts?.signal);
  // The caller gave up: a later attempt may own this Job name and pod-log path by now.
  if (opts?.signal?.aborted) return false;
  if (outcome !== "gone") {
    // On `undeleted` at least one pod was not marked for deletion, so "leaving … for
    // K8s GC" would read as deferred cleanup when nothing is pending: the
    // ownerReference GC that would have stopped the pod runs under the
    // controller-manager's own credentials, and retaining the Job gives up that
    // lever.  Same trade as `teardownCancelledJob`, and it is named on both
    // paths so a postmortem is not left inferring it from one of them.
    const retainCost =
      outcome === "undeleted"
        ? `; a pod whose delete was refused is not Terminating and keeps running until a later run's ` +
          `concurrency guard reaps the Job as stale`
        : "";
    await logQuietly(
      onLog,
      "stderr",
      `[paperclip] Warning: ${podTeardownFailureClause(outcome, `job ${jobName}`)}; ` +
        `leaving Job and run Secrets for K8s GC ` +
        `rather than deleting a Secret a live pod mounts${retainCost}\n`,
    );
    // Not deferred to the Job's eventual reaper: see the docstring.
    // Re-checked: the warning above can outlast the caller's bound.
    if (!opts?.signal?.aborted) await reapPodLogFile(podLogPath, jobName, onLog, reportMissingPodLog);
    return false;
  }
  return deleteJobOnly(namespace, jobName, onLog, kubeconfigPath, podLogPath, reportMissingPodLog, opts?.signal);
}

/**
 * Delete the Job itself, cascading to any pods, then reap the run's pod log.
 * Best-effort — failures are logged but not thrown.  Returns true when the Job
 * is gone: deleted, or already absent (404).
 *
 * The two steps are deliberately independent (BLO-32734).  The Job delete
 * routinely fails with a 404: by the time cleanup runs the Job has often
 * already been removed by its own `ttlSecondsAfterFinished`, deleted
 * externally, or reaped by a prior reattach — the SIGTERM handler above
 * documents that we *intentionally* leave Jobs alive across restarts for the
 * orphan-reattach path to pick up.  Sequencing the unlink after the delete
 * inside a single `try` meant every one of those threw past the unlink into
 * the catch, leaking the pod log permanently.  The warning names the Job, so
 * the leaked *file* appeared in no log line and the accumulation was silent.
 */
async function deleteJobOnly(
  namespace: string,
  jobName: string,
  onLog: AdapterExecutionContext["onLog"],
  kubeconfigPath?: string,
  podLogPath?: string,
  reportMissingPodLog = false,
  signal?: AbortSignal,
): Promise<boolean> {
  let gone = true;
  try {
    const batchApi = getBatchApi(kubeconfigPath);
    await batchApi.deleteNamespacedJob({
      name: jobName,
      namespace,
      body: { propagationPolicy: "Background" },
    });
  } catch (err) {
    gone = isK8s404(err);
    const msg = err instanceof Error ? err.message : String(err);
    await logQuietly(onLog, "stderr", `[paperclip] Warning: failed to cleanup job ${jobName}: ${msg}\n`);
  }
  // Unconditional: the pod log's lifetime is not a function of whether the
  // Kubernetes Job could be deleted.  They are unrelated resources.
  if (!signal?.aborted) await reapPodLogFile(podLogPath, jobName, onLog, reportMissingPodLog);
  return gone;
}

/**
 * Tear down a Job whose Paperclip run was cancelled externally.
 *
 * BLO-35486: deletes the pods and waits for them to go *before* deleting the
 * Job.  Deleting the Job reaps this run's Secrets through their
 * `ownerReference`, so doing it while a pod is still mid-image-pull starts
 * that container into `secret "ac-…-env" not found` — the same defect
 * `cleanupJob` fixes, reached by a path that used to bypass `cleanupJob`
 * entirely and call `deleteNamespacedJob` directly.
 *
 * Unlike `cleanupJob` this fails *open* when a pod is still there: a cancelled
 * run only settles once `waitForJobCompletion` sees the Job 404, and
 * `completionTimeoutMs` may be 0 (run indefinitely), so refusing to delete the
 * Job would hang the run forever.  That trade is only sound when the pod delete
 * actually landed, which is what `alive` means: `deleteJobPodsAndWait` returns
 * it only when the per-pod `delete` was accepted for every pod it observed.  A
 * successful list is not that evidence: a Role granting pods `list` but not
 * `delete` (or a 5xx on the delete alone) sees the pod and never marks it
 * Terminating; that is `undeleted`, and it fails closed like `unobserved`.
 *
 * Retaining on `undeleted` has a pod-side cost the Secret-side argument does
 * not show.  `deleteJobOnly` deletes the Job with `propagationPolicy:
 * Background`, and that dependent deletion is done by the kube-controller-
 * manager garbage collector under its own credentials, so it would stop the pod
 * even though this ServiceAccount cannot.  Retaining gives up that last lever:
 * the pod is not Terminating and the cancelled agent keeps running, with no
 * local bound (`activeDeadlineSeconds` is unset when `timeoutSec` is 0, and
 * `ttlSecondsAfterFinished` only starts once the Job finishes).  It clears only
 * when a later run's concurrency guard reaps the Job as stale.  The trade taken:
 * a cancelled pod that keeps running, rather than run Secrets reaped under a pod
 * that can still start.  Because the delete is retried on every poll, this is
 * paid only for a delete refused for the whole budget (a persistent RBAC
 * denial), not for one transient fault.
 *
 * BLO-38096: it does NOT fail open on `unobserved`.  The delete is issued per
 * pod over the list result, so a fault denying `list` (RBAC, 5xx) leaves the
 * pod delete never issued *and* nothing observed.  Deleting the Job there reaps the Secrets through
 * their `ownerReference` under a pod that can still start — BLO-35486's exact
 * failure on the cancel path.  So `unobserved` retains the Job and accepts the
 * hang; it needs a total read outage, where the run is already not settling.
 * That premise is `unobserved`'s alone: on `undeleted` the list path is healthy
 * and the run was settling normally up to this branch.
 */
export async function teardownCancelledJob(
  namespace: string,
  jobName: string,
  onLog: AdapterExecutionContext["onLog"],
  kubeconfigPath?: string,
): Promise<void> {
  const outcome = await deleteJobPodsAndWait(namespace, jobName, onLog, kubeconfigPath);
  if (outcome === "unobserved" || outcome === "undeleted") {
    const deleteStatus =
      outcome === "unobserved" ? "the pod delete may never have been issued, so " : "";
    await logQuietly(
      onLog,
      "stderr",
      `[paperclip] Warning: ${podTeardownFailureClause(outcome, `cancelled job ${jobName}`)}; ` +
        `${deleteStatus}leaving the Job rather than letting ` +
        `ownerReference GC reap the run Secrets under a pod that can still start\n`,
    );
    return;
  }
  if (outcome === "alive") {
    await logQuietly(
      onLog,
      "stderr",
      `[paperclip] Warning: ${podTeardownFailureClause(outcome, `cancelled job ${jobName}`)}; ` +
        `deleting the Job anyway so the run can settle\n`,
    );
  }
  await deleteJobOnly(namespace, jobName, onLog, kubeconfigPath);
}

/**
 * Best-effort delete of the per-run Secrets.  Only safe to call once the pod
 * that mounts them is confirmed gone — see `cleanupJob` (BLO-35486).
 * Failures are swallowed: TTL and the ownerReference-driven Job GC catch
 * stragglers.
 */
async function deleteRunSecrets(
  coreApi: k8s.CoreV1Api,
  secrets: ({ name: string; namespace: string } | null)[],
): Promise<void> {
  for (const secret of secrets) {
    if (!secret) continue;
    try {
      await coreApi.deleteNamespacedSecret({ name: secret.name, namespace: secret.namespace });
    } catch {
      // Best-effort cleanup — TTL or manual deletion will catch stragglers
    }
  }
}

/**
 * PEN-2585. The harness system prompt tells every run it has a "persistent
 * file-based memory" at `<sessionRoot>/.claude/projects/<cwd-slug>/memory/`.
 * In `run` isolation `sessionRoot` is `/runtime-cache/paperclip-runs/<runId>/
 * session` on a 20 GiB emptyDir, deliberately so — BLO-31443 keeps it per-run
 * precisely so a saved session cannot be resumed against a root that never
 * held it. The memory tree is collateral: it inherits an ephemerality the
 * session wants and memory cannot survive.
 *
 * It fails in the one mode that produces no error. The `Write` succeeds, a
 * same-run `Read` confirms the file, wikilinks resolve — every check available
 * INSIDE the run passes, and the tree is gone at teardown. Measured on the Ceo
 * seat: 9 of 40 banked memories absent, and the losing run's own verification
 * had reported success. Only a cross-run read can see it, and nothing prompts
 * for one.
 *
 * So the remedy is an announcement, not a mount: say which root is durable, at
 * the one site every seat's charter already passes through. Moving `sessionRoot`
 * onto the PVC instead would hand run B a `--resume` for a transcript run A
 * wrote, which is the defect BLO-31443 exists to prevent.
 *
 * Pure and exported so the arms can be rendered in a test. The first revision
 * assembled this inline and was pinned by source regexes, which is exactly why
 * it shipped asserting ephemerality in every isolation mode (Ally review of
 * #3537): a regex over the source can see that a sentence exists, never that
 * the run receiving it is the run it is true of.
 */
export function buildMemoryDirective(input: {
  /** The caller's one `resolveMountedAgentBundleHome` result — `""` when this pod mounts no agent bundle. */
  memoryHome: string;
  /** PEN-5191 invariant 8. False ⇒ the agent root is mounted READ-ONLY. */
  serverHoldsDataClaim: boolean;
  /**
   * `isolation.storage.session === "ephemeral"`, which at the producer
   * (`buildK8sRunIsolationDescriptor`, `server/src/services/heartbeat.ts` —
   * grep `const persistent =`) is exactly `isolationMode === "run"`, the one
   * mode whose `sessionRoot` is both run-scoped and off the volume.
   *
   * ⚠ Do NOT infer this from the path looking run-scoped, and do not default it
   * true. `shared` isolation — whose own comment calls itself "the common case"
   * — puts `sessionRoot` on the PVC, as do config-isolated runs and the
   * disabled path. Telling one of those that its harness tree is scratch is
   * this issue's failure with the sign FLIPPED, and the flipped sign is worse:
   * a destroyed write eventually shows up as an absence, whereas a run that
   * obeys "do not record anything you need next run" and records nothing is
   * byte-identical to a run that had nothing to say. That arm can never be
   * audited, so it is the one to get right first.
   */
  harnessSessionIsEphemeral: boolean;
}): string {
  const { memoryHome, serverHoldsDataClaim, harnessSessionIsEphemeral } = input;
  // Naming the durable root is only half the remedy: a run told two roots and
  // not told which claim is false has no way to choose, and the harness states
  // its own with more authority. So the rebuttal is shared text on every arm —
  // but it is a claim about THIS run's session root, so it is only ever as
  // strong as what that root actually is.
  const harnessClaim = harnessSessionIsEphemeral
    ? `The harness system prompt names a memory directory under the run-scoped session root instead. ` +
      `That tree is pod-local scratch: a write to it returns success and a same-run read confirms it, ` +
      `and it is destroyed when this run ends, so nothing you can check from inside this run ` +
      `distinguishes "persisted" from "persisted until teardown."`
    : `The harness system prompt names a memory directory under this run's session root instead. ` +
      `That root is NOT run-scoped in this pod, so that tree is not destroyed at teardown — but it is ` +
      `addressed by the session root and the working directory, and nothing guarantees the next run ` +
      `resolves the same path, so a write there is not reliably readable next run.`;
  // Both negative arms end on the same question — this run has no writable
  // canonical memory root, so what do I do with what I would have recorded —
  // and the answer turns on the same fact `harnessClaim` turns on. Derived from
  // it once, so no later edit can leave one arm asserting what the other denies.
  const noDestinationTail = harnessSessionIsEphemeral
    ? `There is no durable memory destination for this run: report what you would have recorded rather ` +
      `than writing it somewhere that will not survive, and do not record anything you need next run.`
    : `There is no canonical memory destination for this run: report what you would have recorded rather ` +
      `than writing it somewhere the next run has no reason to look.`;
  // Three cases, and the two negative ones are the point — a directive that only
  // knew how to name a good path would have to invent one for the pods that have
  // none, which is this bug by a new route.
  if (!memoryHome) {
    return (
      `\n\nThis pod mounts no durable agent root, so no directory here is your seat's canonical memory ` +
      `root. ${harnessClaim} ${noDestinationTail}`
    );
  }
  if (serverHoldsDataClaim) {
    return (
      `\n\nYour durable memory root in this pod is ${memoryHome}/memory/ — it is on the mounted ` +
      `data volume and survives this run. ${harnessClaim} Write memory to the durable root above, ` +
      `and confirm next run that what you wrote is still there.`
    );
  }
  // `resolveScopedWritableMounts` emits the agent root READ-ONLY on a foreign
  // claim rather than dropping it, so the root exists and a write EROFSes.
  // Saying "durable" here would be true of the directory and false of the write.
  //
  // It is also EMPTY: a per-agent claim is a fresh subvolume (see that function's
  // own doc), and the canonical charter is read through the server's mount. So
  // the run must be told what an absent tree there means, or it reads nothing and
  // concludes it has never recorded anything — a false negative in the same
  // family as the false positive this directive exists to close.
  return (
    `\n\nThis pod mounts your agent root ${memoryHome} READ-ONLY, so ${memoryHome}/memory/ can be ` +
    `READ but a write to it fails with EROFS, and it is a fresh per-agent claim, so expect it to be ` +
    `EMPTY: nothing there does not mean you never recorded anything. ${harnessClaim} ${noDestinationTail}`
  );
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, runtime, config: rawConfig, onLog, onMeta } = ctx;
  const onExternalRuntimeLaunched = (ctx as AdapterExecutionContext & {
    onExternalRuntimeLaunched?: (identity: { jobName: string; jobUid: string }) => Promise<void>;
  }).onExternalRuntimeLaunched;
  // Phase E.1 — when paperclip dispatches a heartbeat with a remote/k8s
  // executionTarget, merge `executionTarget.config` (the env's K8sRemoteSpec)
  // over the agent's adapter_config.  Environment fields win, but keys whose
  // env value is null/undefined are skipped so a partially filled K8sRemoteSpec
  // doesn't clobber adapter defaults.  Any other transport (ssh, sandbox) and
  // local targets fall through to the agent's adapter_config unchanged.
  // TODO(env-config): plumb cross-namespace secret resolution.  `secretsNamespace`
  //  is merged through here so it lands in `effectiveConfig`, but downstream
  //  Secret reads currently always use the Job's own namespace; a future patch
  //  needs to pass `secretsNamespace` into the Secret-resolution path.
  const target = (ctx as unknown as { executionTarget?: { kind?: string; transport?: string; config?: Record<string, unknown> } }).executionTarget;
  const isK8sRemoteTarget = target?.kind === "remote" && target?.transport === "k8s";
  const adapterConfigObj = parseObject(rawConfig);
  const effectiveConfig = isK8sRemoteTarget
    ? mergeEnvironmentConfig(adapterConfigObj, target?.config ?? null)
    : adapterConfigObj;
  // Build a derived context whose `config` is the merged result so every
  // downstream call (incl. buildJobManifest) sees the env-supplied fields.
  const effectiveCtx: AdapterExecutionContext = isK8sRemoteTarget
    ? ({ ...ctx, config: effectiveConfig } as AdapterExecutionContext)
    : ctx;
  const config = effectiveConfig;
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 60);
  const retainJobs = asBoolean(config.retainJobs, false);
  let isolationKey: string | null = null;
  let jobIsolation!: JobIsolation;
  let creationMutexKey = "";
  try {
    const isolation = resolveIsolationMutexKey(effectiveCtx, config);
    isolationKey = isolation.isolationKey;
    jobIsolation = isolation.isolation;
    creationMutexKey = isolation.mutexKey;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await onLog("stderr", `[paperclip] Cannot create K8s Job: ${msg}\n`);
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: msg,
      errorCode: "k8s_isolation_key_invalid",
    };
  }
  const currentGuardIdentity = readCurrentGuardIdentity(effectiveCtx, jobIsolation);
  // K8sRemoteSpec.kubeconfig is *content* (resolved by the env driver), but
  // the adapter's existing config interprets `kubeconfig` as a filesystem
  // path. When the env supplies null we fall through to in-cluster auth as
  // today (mergeEnvironmentConfig skips null values, so adapter's
  // "no kubeconfig" wins → undefined → loadFromCluster).
  // TODO(env-config): when env supplies non-null kubeconfig content, write
  //  it to a tmp file and load that path through getKubeConfig() so the
  //  client uses the env-supplied credential. Out of scope for E.1.
  const kubeconfigPath = asString(config.kubeconfig, "") || undefined;
  const paperclipApiUrl = process.env.PAPERCLIP_API_URL ?? "";
  if (!paperclipApiUrl) {
    await onLog("stderr", "[paperclip] Warning: PAPERCLIP_API_URL not set — cancel polling disabled\n");
  }

  // Guard: claude_k8s must not run concurrently for the same agent (shared PVC/session).
  // After a server restart, orphaned K8s Jobs from previous (now-failed) runs may
  // still be running.  We detect those by comparing the Job's run-id label against
  // the current runId.  When reattachOrphanedJobs is enabled and the orphan matches
  // the current agent+task+session, we attach to it instead of deleting it (FAR-124).
  const agentId = ctx.agent.id;
  const sanitizedAgentId = sanitizeLabelValue(agentId);
  if (!sanitizedAgentId) {
    await onLog("stderr", `[paperclip] Cannot create K8s Job: agent.id "${agentId}" produces no valid RFC 1123 label characters\n`);
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: `Agent ID "${agentId}" cannot be sanitized to a valid Kubernetes label`,
      errorCode: "k8s_agent_id_invalid",
    };
  }
  // FAR-29: serialize guard+create per agent within this process to prevent the
  // TOCTOU race where two concurrent execute() calls both pass the list-then-create
  // guard and create K8s Jobs simultaneously on the shared PVC.
  const _prevCreation = agentCreationMutex.get(creationMutexKey) ?? Promise.resolve();
  let _releaseMutex: () => void = () => {};
  const _mutexSlot = new Promise<void>((resolve) => { _releaseMutex = resolve; });
  // Chain: next caller for this agent waits on _mutexSlot, which resolves in finally.
  agentCreationMutex.set(creationMutexKey, _prevCreation.then(() => _mutexSlot, () => _mutexSlot));
  // Wait for any prior execute() call to finish its guard+create phase.
  const mutexWaitStartedAt = Date.now();
  await _prevCreation.catch(() => {});
  const mutexWaitMs = Date.now() - mutexWaitStartedAt;

  // Hoist declarations used in both the guard+create phase and the log-streaming
  // section so the mutex try/finally can be added without a large re-indent.
  // eslint-disable-next-line prefer-const
  let jobName!: string;
  // eslint-disable-next-line prefer-const
  let namespace!: string;
  // eslint-disable-next-line prefer-const
  let podLogPath!: string;
  // PEN-5120: taken from the builder rather than re-derived — see
  // `podLogStreamedToContainerStdout` on JobBuildResult.
  let podLogStreamed = false;
  // Run Secrets whose ownerReference patch did not land, so the Job GC that
  // collects the rest can never reach them.  Named on every retain path below.
  const unownedSecrets: { name: string; namespace: string }[] = [];
  // Shared by every path that retains the run Secrets: the teardown `finally`
  // and both early aborts, which `return` before that `finally` is entered.
  const warnUnownedSecrets = async (): Promise<void> => {
    if (unownedSecrets.length === 0) return;
    await logQuietly(
      onLog,
      "stderr",
      `[paperclip] Warning: retaining ${unownedSecrets.length} Secret(s) for job ${jobName} ` +
        `with no ownerReference, so no GC will ever collect them; delete by hand once the ` +
        `pod is gone: ${unownedSecrets.map((s) => s.name).join(", ")}\n`,
    );
  };
  let promptSecret: { name: string; namespace: string; data: Record<string, string> } | null = null;
  let envSecret: { name: string; namespace: string; data: Record<string, string> } | null = null;
  let mcpConfigSecret: { name: string; namespace: string; data: Record<string, string> } | null = null;
  let sharedDocsSecret: { name: string; namespace: string; data: Record<string, string> } | null = null;
  let promptBundleSecret: PromptBundleSecret | null = null;
  // runtimeSessionParams and currentSessionIdRaw are also used after the
  // try block (in the result-parsing section) so hoist them here.
  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const currentSessionIdRaw = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  const currentJobIdentity = (ctx as AdapterExecutionContext & {
    externalRuntime?: { jobName?: string | null; jobUid?: string | null };
  }).externalRuntime;
  const coreApi = getCoreApi(kubeconfigPath);
  const batchApi = getBatchApi(kubeconfigPath);

  // UID of the Job this execution created or adopted, bound once the launch
  // identity is acknowledged. Every pod lookup below is scoped to it (BLO-34577).
  let jobUid: string;
  try {
  const selfPod = await getSelfPodInfo(kubeconfigPath);
  // Without isolation roots the manifest builder can only mount the whole data
  // volume. The server supplies a descriptor for every claude_k8s run, so a run
  // without one is a caller bug: stop it instead of widening the mount.
  const dataClaim = resolveDataClaimName({
    workspaceVolumeClaim: config.workspaceVolumeClaim,
    agentWorkspaceClaimName: resolveAgentWorkspaceClaimName({ config, agentId }),
    selfPodPvcClaimName: selfPod.pvcClaimName,
  });
  if (!jobIsolation.enabled && dataClaim) {
    const errorMessage =
      "claude_k8s: refusing to start a run without an isolation descriptor, because its Job would mount the whole data volume";
    await onLog("stderr", `[paperclip] ${errorMessage}\n`);
    return { exitCode: null, signal: null, timedOut: false, errorMessage, errorCode: "k8s_isolation_key_invalid" };
  }
  const guardNamespace = asString(config.namespace, "") || selfPod.namespace;
  // Best-effort, rate-limited sweep of run Secrets orphaned by a control-plane
  // crash between Secret creation and the ownerReferences patch (BLO-21857).
  // Never throws and never hangs: this await sits inside the per-agent creation
  // mutex, whose slot is released only by the `finally` at the bottom of this
  // function, so an unbounded wait here would wedge the agent permanently rather
  // than merely delay one run. The gate enforces both bounds.
  await maybeSweepOrphanedSecrets({
    namespace: guardNamespace,
    coreApi,
    batchApi,
    onLog,
    intervalMs:
      Math.max(0, asNumber(config.orphanSecretSweepIntervalSec, DEFAULT_SWEEP_INTERVAL_SEC)) * 1000,
    ageFloorMs:
      Math.max(0, asNumber(config.orphanSecretSweepAgeFloorSec, DEFAULT_SWEEP_AGE_FLOOR_SEC)) * 1000,
    timeoutMs: asNumber(config.orphanSecretSweepTimeoutMs, DEFAULT_SWEEP_TIMEOUT_MS),
  });
  try {
    const existing = await timedConcurrencyGuardList(
      batchApi.listNamespacedJob({
        namespace: guardNamespace,
        labelSelector: `paperclip.io/agent-id=${sanitizedAgentId},paperclip.io/adapter-type=claude_k8s`,
      }),
      { companyId: ctx.agent.companyId, agentId: ctx.agent.id, runId: ctx.runId, namespace: guardNamespace },
    );
    const running = existing.items.filter(
      (j) =>
        !j.metadata?.deletionTimestamp &&
        !j.status?.conditions?.some((c) => (c.type === "Complete" || c.type === "Failed") && c.status === "True"),
    );
    if (running.length > 0) {
      const activeRunning: typeof running = [];
      for (const job of running) {
        const jobRunId = job.metadata?.labels?.[RUN_ID_LABEL] ?? "";
        const jobName = job.metadata?.name ?? "unknown";
        const jobNamespace = job.metadata?.namespace ?? guardNamespace;

        const conflictingIdentity = readJobGuardIdentity(job);

        if (
          jobRunId === runId
          && currentJobIdentity?.jobName
          && currentJobIdentity.jobUid
          && job.metadata?.name === currentJobIdentity.jobName
          && job.metadata?.uid === currentJobIdentity.jobUid
        ) {
          await onLog("stdout", `[paperclip] Ignoring current lifecycle Job ${jobName} during concurrency admission.\n`);
          continue;
        }

        if (!jobRunId) {
          await onLog("stderr", `[paperclip] Blocked: running Job ${jobName} has no ${RUN_ID_LABEL} provenance label\n`);
          await reportConcurrentRunBlocked(effectiveCtx, currentGuardIdentity, conflictingIdentity, null);
          return {
            exitCode: null,
            signal: null,
            timedOut: false,
            errorMessage: `Concurrent run blocked: orphaned Job ${jobName} has unknown run provenance`,
            errorCode: "k8s_orphan_task_unknown",
          };
        }

        if (jobRunId === runId) {
          activeRunning.push(job);
          continue;
        }

        const priorRun = await fetchHeartbeatRunSnapshot(ctx, jobRunId);
        if (!priorRun || !isActiveHeartbeatRun(priorRun)) {
          // Reap that run's pod log too (BLO-39114).  This run died before it
          // could reach its own `cleanupJob` — pod OOM, node eviction,
          // job_failed — so this is the only code path that will ever delete
          // its log, and we are already deleting its Job.  The path is read
          // verbatim off the Job rather than rebuilt from labels: see the
          // annotation's comment in job-manifest.ts for why rebuilding it
          // fails silently.  `reportMissingPodLog` is on because here a miss
          // is information, not the routine no-op it is for the owning run.
          //
          // This is the one `cleanupJob` call whose path is externally
          // sourced — the other three pass `buildJobManifest`'s own return
          // value — so it is the one that owes a check before handing a
          // string to `fs.unlink` on the shared multi-tenant PVC.  The check
          // is on the *shape* rather than the run-logs root: every path
          // `buildPodLogPath` emits ends in `.pod.ndjson`, so requiring that
          // suffix (plus absolute, no `..`) means this unlink cannot be aimed
          // at a kubeconfig, a secret, or anyone's source, while staying
          // assertable from a tmpdir in the tests below.
          const annotated = readOptionalString(job.metadata?.annotations?.[POD_LOG_PATH_ANNOTATION]) ?? undefined;
          const reapable = annotated === undefined || isReapablePodLogPath(annotated);
          if (!reapable) {
            await logQuietly(onLog, "stderr", `[paperclip] Warning: Job ${jobName} has an implausible ${POD_LOG_PATH_ANNOTATION} (${annotated}); refusing to unlink it\n`);
          }
          // `waitForPods: false`: this reaps *another* run's stale Job in an
          // unbounded loop and never deletes this run's Secrets; see cleanupJob.
          await cleanupJob(
            jobNamespace,
            jobName,
            onLog,
            kubeconfigPath,
            reapable ? annotated : undefined,
            /* reportMissingPodLog */ reapable,
            { waitForPods: false },
          );
          await onLog("stdout", `[paperclip] Ignoring stale Job ${jobName}: run ${jobRunId} is terminal or missing in Paperclip.\n`);
          continue;
        }

        if (
          isolationKey
          && conflictingIdentity.validIsolationMetadata
          && conflictingIdentity.isolationMode !== "shared"
          && conflictingIdentity.isolationKey !== isolationKey
        ) {
          await onLog("stdout", `[paperclip] Allowing concurrent Job ${jobName}: isolation-key ${conflictingIdentity.isolationKey} differs from ${isolationKey}.\n`);
          continue;
        }

        activeRunning.push(job);
      }

      // Separate orphaned jobs (from a previous server-side run) from truly
      // concurrent jobs (same runId — shouldn't happen but guard defensively).
      const orphaned = activeRunning.filter(
        (j) => (j.metadata?.labels?.[RUN_ID_LABEL] ?? "") !== runId,
      );
      const samRun = activeRunning.filter(
        (j) => (j.metadata?.labels?.[RUN_ID_LABEL] ?? "") === runId,
      );

      if (orphaned.length > 0) {
        const names = orphaned.map((j) => j.metadata?.name).join(", ");
        await onLog("stderr", `[paperclip] Concurrent run blocked: active run-backed Job(s) still running for this agent: ${names}\n`);
        const conflictingJob = orphaned[0]!;
        await reportConcurrentRunBlocked(
          effectiveCtx,
          currentGuardIdentity,
          readJobGuardIdentity(conflictingJob),
          readOptionalString(conflictingJob.metadata?.labels?.[RUN_ID_LABEL]),
        );
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Concurrent run blocked: active run-backed Job ${names} is still running for this agent`,
          errorCode: "k8s_concurrent_run_blocked",
        };
      }

      // If there are still running Jobs that belong to THIS run (shouldn't happen
      // since we haven't created the Job yet), block execution.
      if (samRun.length > 0) {
        const names = samRun.map((j) => j.metadata?.name).join(", ");
        await onLog("stderr", `[paperclip] Concurrent run blocked: existing Job(s) still running for this run: ${names}\n`);
        const conflictingJob = samRun[0]!;
        await reportConcurrentRunBlocked(
          effectiveCtx,
          currentGuardIdentity,
          readJobGuardIdentity(conflictingJob),
          readOptionalString(conflictingJob.metadata?.labels?.[RUN_ID_LABEL]),
        );
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Concurrent run blocked: Job ${names} is still running for this agent`,
          errorCode: "k8s_concurrent_run_blocked",
        };
      }
    }
  } catch (err: unknown) {
    // If we can't list jobs, fail closed — the K8s concurrency guard is the
    // only thing preventing zombie Jobs on a shared PVC from corrupting
    // sessions.  404 (namespace not found) is treated as a hard failure;
    // other errors (5xx, network) are also surfaced.
    const msg = err instanceof Error ? err.message : String(err);
    // Pod-stdout record: the run-log line below is invisible to `kubectl logs`,
    // so before this an unreachable guard left no trace on the worker (BLO-54721).
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "claude_k8s.concurrency_guard_unreachable",
        companyId: ctx.agent.companyId,
        agentId: ctx.agent.id,
        runId: ctx.runId,
        namespace: guardNamespace,
        mutexWaitMs,
        errorName: err instanceof Error ? err.name : "unknown",
        error: msg,
      }),
    );
    await onLog("stderr", `[paperclip] Concurrency guard failed: unable to list jobs: ${msg}\n`);
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: `Concurrency guard unreachable: ${msg}`,
      errorCode: "k8s_concurrency_guard_unreachable",
    };
  }

  // PEN-4932 stage 4b — the per-agent workspace claim.
  //
  // Every agent Job today mounts ONE RWX CephFS claim, so every agent pod on a
  // node shares a single ceph-csi volume handle; ceph-csi serialises per volume
  // ID and its `NodeUnstageVolume` hold is an uninterruptible kernel `umount`
  // with no timeout, so one wedged unstage strands every agent pod on that node
  // (3 independent wedges in 30h at the measured baseline). Distinct claims get
  // distinct CephFS subvolumes and therefore distinct handles, which confines a
  // wedge to one agent.
  //
  // Provisioned HERE rather than in the manifest builder because the builder is
  // pure and this is two Core API calls. The NAME comes from the same pure
  // derivation the builder uses (`resolveAgentWorkspaceClaimName`), so the claim
  // this creates and the claim the Job mounts cannot be different objects.
  //
  // Returns "" for every agent not opted in, and then this whole block is a
  // single boolean test — no API call, no behaviour change.
  const agentWorkspaceClaim = resolveAgentWorkspaceClaimName({ config, agentId });
  // The claim this Job will ACTUALLY mount, by the builder's own precedence.
  // Resolved once here and reused by the prompt-bundle delivery decision below,
  // which asks a different question about the same fact.
  const resolvedDataClaim = resolveDataClaimName({
    workspaceVolumeClaim: config.workspaceVolumeClaim,
    agentWorkspaceClaimName: agentWorkspaceClaim,
    selfPodPvcClaimName: selfPod.pvcClaimName,
  });
  // Gated on the per-agent claim being the one that WINS, not merely on the
  // agent being opted in. An operator `workspaceVolumeClaim` outranks it, and
  // for an agent carrying both, provisioning anyway would create and re-read a
  // PVC no Job ever mounts — and, worse, a transient API error on that unused
  // claim would fail the run. (Ally, #3172.)
  if (agentWorkspaceClaim && resolvedDataClaim === agentWorkspaceClaim) {
    try {
      // Storage class and capacity are deliberately NOT exposed as config
      // keys. `ensureAgentWorkspacePvc` accepts both, and the defaults it
      // applies are measured (`cephfs`, `50Gi` ≈ 4x the ≈13.2 G per-company
      // steady state) rather than picked — but a key read from the MERGED run
      // config is reachable from an issue-scope overlay, and these two are read
      // only on the CREATE path, so the first opted-in run would fix whatever
      // an overlay happened to say. `allowVolumeExpansion` is true on the class,
      // so an operator who needs a different size can expand the claim without
      // a config key existing for anyone else to set.
      await ensureAgentWorkspacePvc({
        agentId,
        namespace: guardNamespace,
        kubeconfigPath,
      });
    } catch (err) {
      // Fail the run, and do NOT fall back to the shared claim. Two reasons,
      // and the second is the one that matters: a silent fallback would mount
      // the very volume the opt-in exists to leave, so the blast radius this
      // change exists to cut would be quietly restored on exactly the runs
      // where something was already wrong; and the pod would come up with a
      // prompt bundle delivered for the OTHER claim shape, since
      // `promptBundleNeedsSecretDelivery` below is resolved from the claim we
      // are refusing to abandon. Mounting a claim that does not exist is not an
      // option either — the pod would sit `Pending` on an unbound PVC with no
      // run-level error to read.
      const msg = err instanceof Error ? err.message : String(err);
      await onLog(
        "stderr",
        `[paperclip] Cannot provision the per-agent workspace claim ${agentWorkspaceClaim} in ${guardNamespace}: ${msg}\n`,
      );
      // No explicit mutex release: this return is inside the guard+create `try`
      // whose `finally` releases it, exactly like the two concurrency-guard
      // returns above.
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: `Per-agent workspace claim ${agentWorkspaceClaim} unavailable: ${msg}`,
        errorCode: "k8s_agent_workspace_pvc_failed",
      };
    }
  }

  // Prepare the prompt bundle (skills + instructions) on the server filesystem.
  // One volume, TWO mount points: this process writes at
  // `SELF_POD_DATA_MOUNT_PATH` and the K8s Job pod reaches the same bytes at
  // `resolveDataMountPath(config)`. They coincide on the default mount and
  // diverge under a custom `workspaceMountPath`, which is why both are passed
  // to `prepareClaudePromptBundle` below rather than one absolute path being
  // reused as write target, `--add-dir` and `--append-system-prompt-file`
  // (BLO-37760).
  const skillEntries = await readPaperclipRuntimeSkillEntries(config, import.meta.dirname ?? __dirname);
  const desiredSkillNames = new Set(resolvePaperclipDesiredSkillNames(config, skillEntries));
  const desiredSkills = skillEntries.filter((e) => desiredSkillNames.has(e.key));
  // BLO-32055: which of these came from a company-skill catalog row, which is
  // the discriminator between a transient materialization race and a permanent
  // config fault. `readPaperclipRuntimeSkillEntries` returns EITHER the
  // server-injected `paperclipRuntimeSkills` (resolved by `listRuntimeSkillEntries`
  // from catalog rows, and the only ones the rolling sweep rewrites) OR, when that
  // is empty, the adapter's own bundled on-disk skills. A missing file under the
  // latter is a packaging fault in a read-only image path — permanent, and it must
  // not be retried as though a sweep were about to finish writing it.
  const catalogBackedSkillKeys = readCatalogBackedSkillKeys(config);
  const skillSummary = desiredSkills.length > 0 ? desiredSkills.map((s) => s.runtimeName ?? s.key).join(", ") : "none";
  await onLog("stdout", `[paperclip] Skills bundled (${desiredSkills.length}): ${skillSummary}\n`);
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const instructionsFileDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  // `instructionsRootPath` arrives from instance scope, so an agent whose own
  // `adapterConfig` is `{}` still has one. Falling back to the entry file's directory
  // keeps the two in agreement when it is absent — that directory is what the mount is
  // rooted at either way.
  const instructionsRootPath = asString(config.instructionsRootPath, "").trim() ||
    (instructionsFilePath ? path.dirname(instructionsFilePath) : "");
  // Hoisted above the directive (PEN-5183). The claim decides whether the instructions
  // DIRECTORY is reachable from the pod, and therefore whether the directive may name
  // it — so the predicate has to be known before the directive is written, not only
  // before the bundle is staged. Same resolver, same inputs, one evaluation.
  const serverHoldsDataClaim = serverHoldsJobDataClaim({
    dataClaimName: resolvedDataClaim,
    selfPodPvcClaimName: selfPod.pvcClaimName,
  });
  let instructionsContents: string | null = null;
  // Hoisted out of the try alongside `instructionsContents` (PEN-5183, Ally review). The
  // sibling set must be derived from the charter's OWN bytes: `instructionsContents` is
  // `raw + pathDirective`, and the foreign-claim directive below names `./HEARTBEAT.md`,
  // `./SOUL.md` and `./TOOLS.md` itself — so deriving from it would project those three
  // whether or not this agent's charter ever named one, with the directive selecting its
  // own payload.
  let instructionsEntryContents: string | null = null;
  if (instructionsFilePath) {
    try {
      const raw = await fs.readFile(instructionsFilePath, "utf-8");
      instructionsEntryContents = raw;
      // Invariant 6 (PEN-5183). The shared-claim directive is kept BYTE-IDENTICAL — it is
      // correct there, and it is the negative control the done-when asks for.
      //
      // On a foreign claim it was worse than absent: the instructions root is a `subPath`
      // of a volume this pod no longer mounts, so every `./HEARTBEAT.md` the run was told
      // to resolve ENOENTs while the Job still exits 0. The Secret channel carries the
      // named siblings into `PROMPT_BUNDLE_INSTRUCTIONS_DIR` beside this file, so the
      // directive names THAT, relative to the file it is appended to.
      //
      // Relative, not absolute, and not by preference: the bundle root is content-addressed
      // by a key derived from these very bytes, so naming it absolutely would make the
      // directive depend on its own content.
      const pathDirective = serverHoldsDataClaim
        ? `\nThe above agent instructions were loaded from ${instructionsFilePath}. ` +
          `Resolve any relative file references from ${instructionsFileDir}. ` +
          `This base directory is authoritative for sibling instruction files such as ` +
          `./HEARTBEAT.md, ./SOUL.md, and ./TOOLS.md; do not resolve those from the parent agent directory.`
        : `\nThe above agent instructions were loaded from ${instructionsFilePath} on the server. ` +
          `That directory is NOT mounted in this pod, so do not try to read from it. ` +
          `The sibling instruction files it names — such as ./HEARTBEAT.md, ./SOUL.md and ./TOOLS.md — ` +
          `have been delivered into the "${PROMPT_BUNDLE_INSTRUCTIONS_DIR}/" directory beside this file; ` +
          `resolve every relative instruction reference from there. ` +
          `A file named by these instructions but absent from that directory was not delivered and does not exist in this pod.`;
      // PEN-2585. The memory directive is built by `buildMemoryDirective` above —
      // pure, exported and rendered in the tests, because its correctness is a
      // property of WHICH arm a given run receives, which no regex over this file
      // can see. The first revision learned that the expensive way.
      //
      // `jobIsolation.storage.session` is the only sound test for the rebuttal:
      // `sessionRoot` is run-scoped and off the volume in `run` isolation and on
      // the PVC in every other mode, and the path alone does not say which.
      const memoryDirective = buildMemoryDirective({
        memoryHome: resolveMountedAgentBundleHome(config),
        serverHoldsDataClaim,
        harnessSessionIsEphemeral: jobIsolation.storage.session === "ephemeral",
      });
      instructionsContents = raw + pathDirective + memoryDirective;
    } catch (err) {
      await onLog(
        "stderr",
        `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  let promptBundle: Awaited<ReturnType<typeof prepareClaudePromptBundle>>;
  try {
    promptBundle = await prepareClaudePromptBundle({
      companyId: ctx.agent.companyId,
      skills: desiredSkills,
      instructionsContents,
      rootDir: resolvePromptCacheRoot(config, effectiveCtx, jobIsolation),
      // `rootDir` above is a POD address (the isolation roots are derived from
      // `resolveDataMountPath`), but the bundle is written HERE. Hand over both
      // mounts so the writer and the reported `--add-dir` name the same bytes
      // under a custom `workspaceMountPath` (BLO-37760).
      podDataMountPath: resolveDataMountPath(config),
      serverDataMountPath: SELF_POD_DATA_MOUNT_PATH,
      catalogBackedSkillKeys,
      onLog,
    });
  } catch (err) {
    // BLO-32055. This throw happens before the Claude CLI is spawned, so there is
    // no stdout, no result event and no `parsed` — every BLO-7991 AC3 classifier
    // in parse.ts reads a Claude-CLI-authored surface and is structurally unable
    // to see it. Untyped, it fell through to the anonymous `adapter_failed`,
    // which reports an agent-pool/adapter fault for what is actually a skill
    // configuration fault and hides it from skill-health sweeps.
    //
    // Classified on the source of truth (which skill owns the path), never on
    // the message text: nothing here scans transcript or model output, so the
    // BLO-31794 false-positive hazard — a run that merely *discusses* a missing
    // skill — cannot reach this branch.
    if (!(err instanceof ClaudeSkillSourceUnavailableError)) throw err;
    await onLog(
      "stderr",
      `[paperclip] ${err.message} (source: ${err.skillSource})\n`,
    );
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: err.message,
      // A catalog row exists => the sweep is mid-refresh and the tree completes
      // on its own, so this must stay retryable: `skill_materialization_pending`
      // is a member of TRANSIENT_INFRA_CONTINUATION_ERROR_CODES (the set that
      // already held `adapter_failed`, so retryability is preserved exactly, not
      // widened). Like `adapter_failed` it is also absent from
      // ZERO_TOKEN_STARTUP_FAILURE_ERROR_CODES, so it is NOT escalated as a
      // structural startup wedge — a self-healing race is the opposite of one.
      // It is separately not the DETERMINISTIC_SKILL_FAILURE_ERROR_CODE; that
      // non-membership does not imply zero-token eligibility, which is an
      // independent test.
      //
      // No catalog row => a genuine, permanent configuration fault, which keeps
      // the existing non-retryable `skill_not_found`.
      //
      // BLO-35668: that first sentence is true and INSUFFICIENT, and this is the
      // comment the next rename starts from. Inheriting `adapter_failed`'s
      // membership in ONE set does not inherit its behaviour — this code has to be
      // enrolled at THREE sites in the paperclip server, and shipping only the
      // first left pr_review runs with no retry path at all (13 failures / 0
      // retries over 18h) and stranded issue runs routed up the manager ladder:
      //
      //   1. TRANSIENT_INFRA_CONTINUATION_ERROR_CODES
      //      (server/src/services/recovery/service.ts) — issue continuation budget.
      //      This is the one the sentence above names; it is issue-scoped.
      //   2. shouldScheduleAutomaticRunRetry (server/src/services/heartbeat.ts) —
      //      the ONLY retry path for a pr_review run, admitted by literal only.
      //   3. ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES
      //      (server/src/services/recovery/zero-token-startup-failure.ts) —
      //      owner-vs-manager routing, the recovery audit stamp, and productivity
      //      review classification.
      //
      // Renaming this code, or adding a sibling here, means changing all three.
      // Sites 2 and 3 are pinned against `adapter_failed` in
      // server/src/__tests__/heartbeat-recoverable-error-family.test.ts; site 1 is
      // not exported and is still unasserted.
      errorCode: err.catalogBacked ? "skill_materialization_pending" : "skill_not_found",
    };
  }

  // PEN-4932 stage 4b. The bundle `prepareClaudePromptBundle` just wrote reaches the
  // pod only because the server and the pod are two mount points on ONE volume. Stage
  // 4b gives each agent its own claim, at which point that write lands somewhere the
  // pod cannot see and the agent silently loses its instructions. `prompt-bundle-projection.ts`
  // is the channel that replaces the shared volume with a per-Job Secret.
  //
  // MEASUREMENT ONLY, DELIBERATELY. Nothing consumes this projection yet — the pod
  // still reads the bundle off the shared volume, and will until `dataClaimName` is
  // swapped. So this call is here to do the one thing §4.2 asks for ahead of the swap
  // and cannot be done any other way: measure the projected per-run Secret size on real
  // traffic. Finding 3 could size exactly ONE company (a `GET /companies` from an agent
  // seat is `403 Board access required`), so the fleet distribution against the 50 %
  // escalation trigger is unmeasured, and the trigger was chosen to fire against a
  // measurement rather than under an outage.
  //
  // It therefore must not fail a run. `buildPromptBundleSecretProjection` refuses
  // over-budget by design — that refusal is correct once the Secret IS the delivery
  // path and a truncated projection would mean an agent missing skills, and it is
  // tested as such. Today it would abort a run over a budget that buys that run
  // nothing, which is a pure regression. The refusal becomes load-bearing in the same
  // change that makes the pod read from the Secret; until then every outcome here is
  // reported and stepped over.
  //
  // ⚠️ MEASUREMENT IS THE `else` BRANCH NOW. When the server does NOT hold the
  // Job's claim the projection is the DELIVERY path, and every sentence above
  // about stepping over outcomes stops applying: a refusal there means the pod
  // would come up without its instructions, so it must fail the run. The two
  // branches are kept apart rather than flagged inside one because they differ
  // in all three of what they do with a refusal, whether they may use the sizing
  // cache, and whether they may skip a run.
  let promptBundleProjection: PromptBundleSecretProjection | null = null;
  let promptBundleSkillLinks: Array<{ runtimeName: string; target: string }> = [];
  // Gated on claim IDENTITY, through the same resolver `buildJobManifest` uses,
  // so the two cannot drift into the permissive direction — this process
  // deciding its own write is visible to a pod that cannot see it.
  // `serverHoldsDataClaim` is the same evaluation, hoisted above the instructions
  // directive by PEN-5183 so the directive and the delivery decision cannot disagree
  // about whether the instructions directory is reachable.
  const promptBundleNeedsSecretDelivery = promptBundle !== null && !serverHoldsDataClaim;
  if (promptBundleNeedsSecretDelivery) {
    // NOT cached, and that is not an oversight. The sizing cache holds a summary,
    // not the bytes, so a hit would leave this path with nothing to deliver; and
    // the delivery path needs the real contents every run regardless, because the
    // Secret is per-run.
    //
    // Caught only to NAME the refusal, never to step over it — the opposite of
    // the measurement branch below. `buildPromptBundleSecretProjection` refuses
    // rather than truncates (over budget, too many files, too many dirs, a
    // symlink escaping the tree, a symlink cycle), and each of those refusals is
    // exactly the "agent silently came up missing half its instructions" outcome
    // this invariant exists to prevent. Every one still fails the run; the catch
    // exists so it fails with a typed `errorCode` and the measured detail, which
    // is what §4.2's escalation and the skill-health sweeps can actually read.
    // See the catch itself for why only the five deliberate refusals are claimed.
    // Bound to a local first: `promptBundleProjection` is a `let` that has to
    // outlive this block to reach `buildJobManifest`, and TypeScript drops the
    // non-null narrowing across the `await` boundary below.
    let projection: PromptBundleSecretProjection | null;
    try {
      projection = await buildPromptBundleSecretProjection({
        companyId: ctx.agent.companyId,
        runLabel: ctx.runId,
        skills: desiredSkills,
        instructionsContents,
        // Invariant 6 (PEN-5183): the DELIVERY path, and the only path that carries them.
        // The measurement branch below deliberately does not pass these — it sizes what
        // ships today, and siblings only ship when the pod cannot reach the directory.
        instructionsRootPath,
        instructionsFilePath,
        // The charter's raw bytes, NOT `instructionsContents`. See the hoist above.
        instructionsEntryContents: instructionsEntryContents ?? undefined,
        serverDataMountPath: SELF_POD_DATA_MOUNT_PATH,
        catalogBackedSkillKeys,
      });
    } catch (err) {
      // Still fails the run — that posture is the point, and a truncated bundle
      // would be the silent missing-instructions outcome. What this adds is a
      // NAME. Untyped, a refusal escapes `execute()` and is reported as the
      // anonymous `adapter_failed`, which is the BLO-32055 problem the
      // `ClaudeSkillSourceUnavailableError` catch above exists to avoid: an
      // agent-pool/adapter fault reported for what is a skill CONFIGURATION
      // fault, invisible to skill-health sweeps and to §4.2's escalation —
      // which is the one consumer this whole budget was sized for.
      //
      // Only the five deliberate refusals are claimed. A transient ENOENT
      // mid-walk or an EIO off CephFS is not a configuration fault and is
      // rethrown to whatever already classifies it.
      if (!isProjectionRefusal(err)) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      const errorName = err instanceof Error ? err.name : "unknown";
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "claude_k8s.prompt_bundle_projection_refused",
          msg: "the prompt bundle cannot be projected into a Secret and this Job's claim is not the server's own, so there is no other channel; failing the run rather than starting an agent without its instructions",
          companyId: ctx.agent.companyId,
          runId: ctx.runId,
          errorName,
          refusal: detail,
        }),
      );
      await onLog("stderr", `[paperclip] prompt bundle cannot be delivered: ${detail}\n`);
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: `Prompt bundle projection refused (${errorName}): ${detail}`,
        errorCode: "k8s_prompt_bundle_projection_refused",
      };
    }
    promptBundleProjection = projection;
    // The EXACT COMPLEMENT of the projection, both sides keyed off the same
    // predicate so they cannot drift into overlapping or into a gap.
    //
    // `skillSourceNeedsProjection` leaves image-path skills out on the correct
    // grounds that the pod already has their bytes — but the agent reaches a
    // skill through its `.claude/skills/<runtimeName>` farm link, and
    // `prepareClaudePromptBundle` writes that link into the SERVER'S volume. On
    // a foreign claim the pod never sees it, so the skill is unreachable even
    // though every byte of it is present in the image. Review found this on
    // #3170; it would have silently dropped every adapter-bundled skill on
    // every run once the claim is per-agent.
    //
    // `toPodAddress` rather than `entry.source` verbatim: the two coincide for
    // a true image path today, and a second translation here could diverge from
    // the one `prompt-cache.ts` writes the moment the mounts differ.
    const podDataMountPath = resolveDataMountPath(config);
    promptBundleSkillLinks = desiredSkills
      .filter((entry) => !skillSourceNeedsProjection(entry, SELF_POD_DATA_MOUNT_PATH, catalogBackedSkillKeys))
      .map((entry) => ({
        runtimeName: entry.runtimeName,
        target: toPodAddress(entry.source, podDataMountPath, SELF_POD_DATA_MOUNT_PATH),
      }));
    if (!projection) {
      // "Nothing to carry" — no instructions and no projectable skills — which is
      // a complete delivery of an empty bundle, not a failure. `buildJobManifest`
      // stages no Secret and emits no materialization step, and nothing is lost:
      // a null projection means there were no bytes for the shared volume to have
      // carried either.
      console.info(
        JSON.stringify({
          level: "info",
          event: "claude_k8s.prompt_bundle_projection_empty",
          msg: "prompt bundle has nothing to project; no Secret staged (PEN-4932 stage 4b)",
          companyId: ctx.agent.companyId,
          runId: ctx.runId,
          // Not necessarily an empty bundle: a run whose skills are ALL
          // image-path projects nothing and is still fully delivered, by links
          // alone. That is why the link step is not gated on the projection.
          relinkedSkillCount: promptBundleSkillLinks.length,
        }),
      );
    } else {
      console.info(
        JSON.stringify({
          level: "info",
          event: "claude_k8s.prompt_bundle_projection_delivered",
          msg: "prompt bundle is travelling by Secret; the Job's claim is not this server's own (PEN-4932 stage 4b)",
          companyId: ctx.agent.companyId,
          runId: ctx.runId,
          totalValueBytes: projection.totalValueBytes,
          fileCount: projection.fileCount,
          binaryFileCount: projection.binaryFileCount,
          resolvedSymlinkCount: projection.resolvedSymlinkCount,
          // Files the walk stepped over, so the byte total is read with its own
          // omissions. A dangling link gives the pod nothing on either channel, so
          // it is counted rather than refused — but on THIS path it is the last
          // place anyone will see it.
          danglingSymlinkCount: projection.danglingSymlinkCount,
          skippedNonRegularCount: projection.skippedNonRegularCount,
          maxBytes: PROMPT_BUNDLE_SECRET_MAX_BYTES,
          escalationThresholdCrossed: projection.escalationThresholdCrossed,
          bytesBySkillKey: projection.bytesBySkillKey,
        }),
      );
    }
  } else {
    try {
      // Sized at most once per distinct bundle, not once per run. `buildPromptBundleSecretProjection`
      // re-reads every desired skill file, and `prepareClaudePromptBundle` has already
      // hashed those same trees a few lines above — so without this, every run pays a
      // second full content read of the skill farm on the Job-creation critical path, on
      // the CephFS mount whose stalls are this issue's entire subject, purely to produce
      // a log line.
      //
      // `bundleKey` is a sha256 over the instructions plus every skill's key, runtimeName
      // and full tree contents, so an equal key means the projected BYTES are equal. It
      // does not cover what the filter in `skillSourceNeedsProjection` reads — the source
      // paths, the server mount and the catalog set — so those are folded in here; two
      // runs agreeing on all of it cannot disagree about the measurement.
      const sizingKey = promptBundleSizingKey({
        bundleKey: promptBundle.bundleKey,
        serverDataMountPath: SELF_POD_DATA_MOUNT_PATH,
        skills: desiredSkills,
        catalogBackedSkillKeys,
      });
      const cached = PROMPT_BUNDLE_SIZING_CACHE.get(sizingKey);
      let sized: PromptBundleSizing;
      if (cached) {
        sized = cached;
      } else {
        try {
          sized = summarizePromptBundleProjection(
            await buildPromptBundleSecretProjection({
              companyId: ctx.agent.companyId,
              runLabel: ctx.runId,
              skills: desiredSkills,
              instructionsContents,
              serverDataMountPath: SELF_POD_DATA_MOUNT_PATH,
              // The discriminator `prompt-cache.ts` keys on. Without it the prefix test
              // alone would call every catalog skill an image path and drop it from the
              // projection wherever PAPERCLIP_HOME is not under the server mount.
              catalogBackedSkillKeys,
            }),
          );
        } catch (err) {
          // A deterministic refusal is remembered under the same key, so the bundles
          // that cannot fit the channel stop re-reading the whole skill farm every run.
          // Anything else is rethrown unremembered: a transient I/O fault must not
          // suppress the measurement for the life of the process.
          //
          // The symlink refusals take a THIRD path: reported, never remembered. The
          // sizing key cannot tell their fixed trees from their broken ones — see
          // `UNCACHEABLE_PROJECTION_REFUSAL_NAMES` — so caching one would keep refusing a
          // tree the operator has already repaired exactly as the error told them to.
          if (!isUncacheableProjectionRefusal(err) && !isDeterministicProjectionRefusal(err)) throw err;
          sized = describeProjectionRefusal(
            err as
              | PromptBundleOverBudgetError
              | PromptBundleTooManyFilesError
              | PromptBundleSymlinkEscapesTreeError
              | PromptBundleSymlinkCycleError
              | PromptBundleTooManyDirsError,
          );
        }
        // Skips the uncacheable refusals: still reported below on THIS run, just not
        // remembered for later ones.
        rememberProjectionSizingUnlessUncacheable(sizingKey, sized);
      }
      if (sized.outcome === "refused") {
        // Same warn the catch below emits, reached without rebuilding the projection.
        // The refusals ARE the signal this measurement exists to find, so a company
        // that would not fit the channel stays visible on every run rather than only
        // on the first one that happened to compute it.
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "claude_k8s.prompt_bundle_projection_failed",
            msg: "could not size the projected prompt-bundle Secret; run is unaffected (measurement only)",
            // The company and run EMITTING this line. The refusal's own fields below are
            // run-independent by construction, so these are never a prior run's.
            companyId: ctx.agent.companyId,
            runId: ctx.runId,
            errorName: sized.errorName,
            refusal: sized.detail,
            sizingCacheHit: cached !== undefined,
          }),
        );
      } else {
        console.info(
          JSON.stringify({
            level: "info",
            event: "claude_k8s.prompt_bundle_projection_sized",
            msg: "measured the projected per-run prompt-bundle Secret size (PEN-4932 stage 4b; not yet the delivery path)",
            companyId: ctx.agent.companyId,
            runId: ctx.runId,
            // Raw value bytes — the quantity `ValidateSecret` checks, across `stringData`
            // and base64 `data` alike. See the module header: §4.2's sample figure was
            // base64-inflated.
            totalValueBytes: sized.totalValueBytes,
            fileCount: sized.fileCount,
            // Non-UTF-8 files, which have to travel base64. Zero today is the expected
            // reading; a non-zero one says some skill tree ships an asset, which is worth
            // knowing before the Secret becomes the delivery path.
            binaryFileCount: sized.binaryFileCount,
            // Files the walk stepped over and the pod will therefore not get. Emitted so
            // that "visible rather than silent" is a property of this channel rather than
            // a claim about it, and so the byte total is read with its own omissions.
            resolvedSymlinkCount: sized.resolvedSymlinkCount,
            danglingSymlinkCount: sized.danglingSymlinkCount,
            skippedNonRegularCount: sized.skippedNonRegularCount,
            maxBytes: PROMPT_BUNDLE_SECRET_MAX_BYTES,
            escalationThresholdCrossed: sized.escalationThresholdCrossed,
            bytesBySkillKey: sized.bytesBySkillKey,
            sizingCacheHit: cached !== undefined,
          }),
        );
      }
    } catch (err) {
      // The TRANSIENT faults only — an ENOENT mid-walk, an EIO off CephFS. All FIVE
      // deliberate refusals are handled above as a `refused` outcome; two of them are
      // cached and three are deliberately not (see
      // `UNCACHEABLE_PROJECTION_REFUSAL_NAMES` — do NOT "fix" those back into the cache,
      // the sizing key cannot tell a fixed tree from a broken one). Anything reaching
      // HERE is this run's own fresh fault, so `error` is its message and no cached
      // string can be stale. A consumer tells the two apart by `errorName`, and by
      // `refusal` versus `error`.
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "claude_k8s.prompt_bundle_projection_failed",
          msg: "could not size the projected prompt-bundle Secret; run is unaffected (measurement only)",
          companyId: ctx.agent.companyId,
          runId: ctx.runId,
          errorName: err instanceof Error ? err.name : "unknown",
          error: err instanceof Error ? err.message : String(err),
          sizingCacheHit: false,
        }),
      );
    }
  }

  // Build Job manifest
    const { stageRuntimePrompt } = effectiveCtx as AdapterExecutionContext & {
      stageRuntimePrompt?: (prompt: string) => Promise<string>;
    };
    let built = buildJobManifest({ ctx: effectiveCtx, selfPod, promptBundle, promptBundleProjection, promptBundleSkillLinks });
    if (stageRuntimePrompt) {
      try {
        const runtimePromptPath = await stageRuntimePrompt(built.prompt);
        built = buildJobManifest({
          ctx: effectiveCtx,
          selfPod,
          promptBundle,
          promptBundleProjection,
          promptBundleSkillLinks,
          runtimePromptPath,
        });
      } catch (err) {
        // Only the host's own staging error is prompt-free; a database error quotes its parameters.
        const errorMessage = err instanceof Error && err.name === "RuntimePromptStagingError"
          ? `Failed to prepare the runtime prompt download: ${err.message}`
          : "Failed to prepare the runtime prompt download";
        await onLog("stderr", `[paperclip] ${errorMessage}\n`);
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage,
          errorCode: "k8s_job_create_failed",
        };
      }
    }
    const job = built.job;
    jobName = built.jobName;
    namespace = built.namespace;
    const prompt = built.prompt;
    const claudeArgs = built.claudeArgs;
    const promptMetrics = built.promptMetrics;
    promptSecret = built.promptSecret;
    envSecret = built.envSecret;
    mcpConfigSecret = built.mcpConfigSecret;
    sharedDocsSecret = built.sharedDocsSecret;
    promptBundleSecret = built.promptBundleSecret;
    podLogPath = built.podLogPath;
    podLogStreamed = built.podLogStreamedToContainerStdout;
    // An abandoned unlink that lands late would remove this attempt's log.
    const pendingUnlink = pendingPodLogUnlinks.get(podLogPath);
    if (pendingUnlink) {
      try {
        await withK8sConcurrencyGuardTimeout(pendingUnlink);
      } catch {
        const errorMessage = `Pod log ${podLogPath} of an earlier attempt is still being removed`;
        await logQuietly(onLog, "stderr", `[paperclip] ${errorMessage}\n`);
        return { exitCode: null, signal: null, timedOut: false, errorMessage, errorCode: "k8s_pod_log_unlink_pending" };
      }
    }
    // Create the `subPath` targets before the Job exists (BLO-32734). Without
    // fsGroup, the kubelet creates a missing subPath dir as root:root 0755,
    // which is EACCES for the pod's uid 1000 — so a first run for a new company
    // or workspace would fail at init. This process holds the broad rw mount, so
    // creating them here lets ownership inherit from the 2775 setgid parent.
    // Best-effort per directory: an already-present dir is the common case, and
    // a failure here must surface as the pod's own error rather than pre-empting
    // the run with a less specific one.
    //
    // No longer the only mechanism, and no longer the one correctness rests on:
    // since PEN-4932 the Job carries a `seed-writable-dirs` init container that
    // does the same `mkdir` + `chown` from inside the pod, which is what lets a
    // Job narrow onto a volume this process does not hold. `scopedWritableDirs`
    // is empty in exactly that case, so this loop never addresses a claim it
    // cannot reach; for the server's own PVC it stays as the cheaper path that
    // has the directories already present when the pod starts.
    for (const dir of built.scopedWritableDirs) {
      try {
        await fs.mkdir(dir, { recursive: true });
      } catch (err) {
        await onLog("stderr", `[paperclip] Warning: could not pre-create scoped mount dir ${dir}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    await onLog("stdout", `[paperclip] Resolved ServiceAccount: ${built.serviceAccountName}\n`);
    if (built.skippedLabels.length > 0) {
      await onLog("stderr", `[paperclip] Warning: skipped ${built.skippedLabels.length} extra label(s) with reserved prefix: ${built.skippedLabels.join(", ")}\n`);
    }

    // Report invocation metadata
    if (onMeta) {
      await onMeta({
        adapterType: "claude_k8s",
        command: `kubectl job/${jobName}`,
        cwd: namespace,
        commandArgs: claudeArgs,
        commandNotes: [
          `Image: ${job.spec?.template.spec?.containers[0]?.image ?? "unknown"}`,
          `Claude Code: ${built.claudeCodeVersion ? `${built.claudeCodeVersion} (adapter-managed on the data PVC)` : "bundled in the image"}`,
          `Namespace: ${namespace}`,
          `ServiceAccount: ${built.serviceAccountName}`,
          `Timeout: ${timeoutSec}s`,
          `Skills (${desiredSkills.length}): ${skillSummary}`,
        ],
        prompt,
        ...(promptMetrics ? { promptMetrics } : {}),
        context: ctx.context,
      } as Parameters<typeof onMeta>[0]);
    }

    // If the prompt is large, create a Secret to hold it (avoids the ~1 MiB
    // PodSpec limit).  The Secret is cleaned up in the finally block.
    if (promptSecret) {
      try {
        const disposition = await createOrAdoptRunSecret(coreApi, {
          name: promptSecret.name,
          namespace: promptSecret.namespace,
          runId,
          data: promptSecret.data,
        });
        await onLog("stdout", `[paperclip] ${SECRET_DISPOSITION_VERB[disposition]} prompt Secret: ${promptSecret.name} (${Math.round(Buffer.byteLength(prompt, "utf-8") / 1024)} KiB)\n`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await onLog("stderr", `[paperclip] Failed to create prompt Secret: ${msg}\n`);
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Failed to create prompt Secret: ${msg}`,
          errorCode: secretCreateErrorCode(err, "k8s_prompt_secret_create_failed"),
        };
      }
    }

    const ownSecretByJob = (secret: { name: string; namespace: string }, uid: string) =>
      coreApi.patchNamespacedSecret({
        name: secret.name,
        namespace: secret.namespace,
        body: [
          {
            op: "add",
            path: "/metadata/ownerReferences",
            value: [{ apiVersion: "batch/v1", kind: "Job", name: jobName, uid, blockOwnerDeletion: false }],
          },
        ],
      }, setHeaderOptions("Content-Type", PatchStrategy.JsonPatch));

    // What a failed Secret write does with the Secrets already written. A persisted Job UID
    // means a reattach: that Job mounts these same names, so keep them, owned by it so GC
    // collects them if it is already gone. Otherwise delete them.
    const reattachedJobUid = currentJobIdentity?.jobUid;
    const releaseStagedSecrets = async (...written: Array<{ name: string; namespace: string } | null | undefined>) => {
      for (const secret of written) {
        if (!secret) continue;
        try {
          await (reattachedJobUid
            ? ownSecretByJob(secret, reattachedJobUid)
            : coreApi.deleteNamespacedSecret({ name: secret.name, namespace: secret.namespace }));
        } catch { /* best-effort */ }
      }
    };

    // Sensitive-named env vars (BLO-17980/BLO-17973) are staged as a Secret
    // by buildJobManifest and referenced via secretKeyRef in the Job's env —
    // create it before the Job the same way as the prompt Secret above, and
    // clean it up in the finally block. Never log envSecret.data (values).
    if (envSecret) {
      try {
        const disposition = await createOrAdoptRunSecret(coreApi, {
          name: envSecret.name,
          namespace: envSecret.namespace,
          runId,
          data: envSecret.data,
        });
        await onLog("stdout", `[paperclip] ${SECRET_DISPOSITION_VERB[disposition]} env Secret: ${envSecret.name} (keys: ${Object.keys(envSecret.data).join(", ")})\n`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await onLog("stderr", `[paperclip] Failed to create env Secret: ${msg}\n`);
        await releaseStagedSecrets(promptSecret);
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Failed to create env Secret: ${msg}`,
          errorCode: secretCreateErrorCode(err, "k8s_env_secret_create_failed"),
        };
      }
    }

    // mcp.json (BLO-17980/BLO-17973) routinely embeds MCP server credentials
    // (e.g. an HTTP-transport server's Authorization header), so it is
    // always staged as a Secret and mounted read-only by the init container
    // — never a literal env var. Never log mcpConfigSecret.data (values).
    if (mcpConfigSecret) {
      try {
        const disposition = await createOrAdoptRunSecret(coreApi, {
          name: mcpConfigSecret.name,
          namespace: mcpConfigSecret.namespace,
          runId,
          data: mcpConfigSecret.data,
        });
        await onLog("stdout", `[paperclip] ${SECRET_DISPOSITION_VERB[disposition]} mcp-config Secret: ${mcpConfigSecret.name}\n`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await onLog("stderr", `[paperclip] Failed to create mcp-config Secret: ${msg}\n`);
        await releaseStagedSecrets(promptSecret, envSecret);
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Failed to create mcp-config Secret: ${msg}`,
          errorCode: secretCreateErrorCode(err, "k8s_mcp_config_secret_create_failed"),
        };
      }
    }

    // PEN-3329. The documents the agent's instructions tell it to read. A run-isolated
    // pod cannot reach the execution workspace they were materialized into — that
    // workspace is deliberately absent from its mount set — so the bodies are staged
    // here and projected into the pod as a read-only volume.
    //
    // This fails the run when it fails, which is the opposite of how the pod-side copy
    // behaves, and the asymmetry is deliberate. In the pod, a document must never be able
    // to fail a bootstrap, so every error is reported and stepped over. Here, the Secret
    // is referenced by the Job with `optional: false`: if it is missing the pod cannot
    // start at all and would sit in `CreateContainerConfigError` until the run timed out.
    // Failing now, with a named error, is strictly better than that.
    if (sharedDocsSecret) {
      try {
        const disposition = await createOrAdoptRunSecret(coreApi, {
          name: sharedDocsSecret.name,
          namespace: sharedDocsSecret.namespace,
          runId,
          data: sharedDocsSecret.data,
        });
        await onLog(
          "stdout",
          `[paperclip] ${SECRET_DISPOSITION_VERB[disposition]} shared-docs Secret: ${sharedDocsSecret.name} (${Object.keys(sharedDocsSecret.data).length} documents)\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await onLog("stderr", `[paperclip] Failed to create shared-docs Secret: ${msg}\n`);
        await releaseStagedSecrets(promptSecret, envSecret, mcpConfigSecret);
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Failed to create shared-docs Secret: ${msg}`,
          errorCode: secretCreateErrorCode(err, "k8s_shared_docs_secret_create_failed"),
        };
      }
    }

    // PEN-4932 stage 4b, invariant 1. The prompt bundle, when the Job's claim is
    // not this server's own and the bundle therefore cannot reach the pod over
    // the data volume. `buildJobManifest` produces this Secret only in that case,
    // so on today's fleet it is null and this block is skipped.
    //
    // Fails the run when it fails, for the same reason as the shared-docs Secret
    // above and more sharply: the Job references it `optional: false`, and the
    // thing it carries is the agent's INSTRUCTIONS. A pod that started without
    // them would be indistinguishable from an agent that read them and chose
    // otherwise.
    if (promptBundleSecret) {
      try {
        const disposition = await createOrAdoptRunSecret(coreApi, {
          name: promptBundleSecret.name,
          namespace: promptBundleSecret.namespace,
          runId,
          data: promptBundleSecret.stringData,
          // BOTH halves. Passing only `stringData` here would drop every
          // non-UTF-8 file while the volume's `items[]` still projected its key,
          // which Kubernetes reports as a Secret whose key is missing — the pod
          // never starts. See `PromptBundleSecret`.
          base64Data: promptBundleSecret.base64Data,
        });
        await onLog(
          "stdout",
          `[paperclip] ${SECRET_DISPOSITION_VERB[disposition]} prompt-bundle Secret: ${promptBundleSecret.name} (${
            Object.keys(promptBundleSecret.stringData).length + Object.keys(promptBundleSecret.base64Data).length
          } files)\n`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await onLog("stderr", `[paperclip] Failed to create prompt-bundle Secret: ${msg}\n`);
        await releaseStagedSecrets(promptSecret, envSecret, mcpConfigSecret, sharedDocsSecret);
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Failed to create prompt-bundle Secret: ${msg}`,
          errorCode: secretCreateErrorCode(err, "k8s_prompt_bundle_secret_create_failed"),
        };
      }
    }

    // Create the Job
    let createdJobUid: string | undefined;
    // Set when the Job below already existed and is provably this run's own
    // live Job (worker-restart reattach, BLO-27155).  It gates the two abort
    // paths that follow: an object we adopted rather than created must never be
    // torn down by them, because it is carrying live work.
    let adoptedExistingJob = false;
    const createAttempt = randomUUID();
    job.metadata = {
      ...job.metadata,
      annotations: { ...job.metadata?.annotations, [CREATE_ATTEMPT_ANNOTATION]: createAttempt },
    };
    try {
      const created = await batchApi.createNamespacedJob({ namespace, body: job });
      createdJobUid = created.metadata?.uid;
    } catch (err) {
      let verdict: JobAdoptionVerdict = { adopt: false, reason: "create failed with a non-409 error" };
      if (isK8s409(err)) {
        let existing: k8s.V1Job | null = null;
        try {
          existing = await batchApi.readNamespacedJob({ name: jobName, namespace });
        } catch (readErr) {
          // Leave `existing` null and let the verdict refuse: a 409 we cannot
          // corroborate by reading is exactly the case that must fail closed.
          const readMsg = readErr instanceof Error ? readErr.message : String(readErr);
          await logQuietly(onLog, "stderr", `[paperclip] Job ${jobName} already exists but could not be read: ${readMsg}\n`);
        }
        verdict = jobAdoptionVerdict(existing, { jobName, runId, identity: currentJobIdentity });
      }

      if (verdict.adopt) {
        createdJobUid = verdict.jobUid;
        adoptedExistingJob = true;
        await onLog(
          "stdout",
          `[paperclip] Reattached to existing Job ${jobName} (uid ${verdict.jobUid}): this run's launched Job is still live, so it is adopted rather than recreated.\n`,
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        const why = isK8s409(err) ? ` (not adoptable: ${verdict.reason})` : "";
        await logQuietly(onLog, "stderr", `[paperclip] Failed to create K8s Job: ${msg}${why}\n`);
        // Unless nothing was stored, the create may have landed despite the error. `release`
        // means no Job is left to need the Secrets; the ownerless sweep collects kept ones.
        let absent = isNeverStored(err, msg);
        let release = absent;
        if (!absent) {
          let found: k8s.V1Job | undefined;
          let state = "exists";
          try {
            // Bounded: this holds the creation mutex.
            found = await withK8sConcurrencyGuardTimeout(
              batchApi.readNamespacedJob({ name: jobName, namespace }),
            );
          } catch (readErr) {
            // Any 404 releases them: a Job committed after this read then finds no Secrets to mount
            // (unless a same-run relaunch re-creates them).
            release = isK8s404(readErr);
            absent = release && !mayStillBeCreating(err, msg);
            state = `could not be read (${readErr instanceof Error ? readErr.message : String(readErr)})`;
          }
          // Nothing will supervise a Job this create landed, so tear it down. Not on a 409 (it may
          // be another invocation's live Job) or a reattach (the server preserves that Job).
          if (!isK8s409(err) && !reattachedJobUid && found?.metadata?.annotations?.[CREATE_ATTEMPT_ANNOTATION] === createAttempt) {
            // Bounded for the same mutex; longer than the pod wait inside. A timeout keeps the Secrets.
            const abort = new AbortController();
            release = await withK8sConcurrencyGuardTimeout(
              cleanupJob(namespace, jobName, onLog, kubeconfigPath, podLogPath, false, { signal: abort.signal }),
              POD_TEARDOWN_TIMEOUT_MS + K8S_CONCURRENCY_GUARD_TIMEOUT_MS,
            ).catch(async () => {
              // Stop the stalled teardown acting later, and reap the log while the mutex is still ours.
              abort.abort();
              // Bounded too: a stalled log volume must not hold the mutex.
              await withK8sConcurrencyGuardTimeout(reapPodLogFile(podLogPath, jobName, onLog, false)).catch(() => {});
              return false;
            });
            state = release ? "had landed and was torn down" : "had landed and could not be torn down";
          }
          if (!absent) {
            const secrets = release ? "deleting" : "keeping";
            await withK8sConcurrencyGuardTimeout(
              logQuietly(onLog, "stderr", `[paperclip] Job ${jobName} ${state}; ${secrets} the run Secrets\n`),
            ).catch(() => {});
          }
        }
        // A reattach keeps them either way, owned by the launched Job's UID.
        if (release || reattachedJobUid) {
          await releaseStagedSecrets(promptSecret, envSecret, mcpConfigSecret, sharedDocsSecret, promptBundleSecret);
        }
        return {
          exitCode: null,
          signal: null,
          timedOut: false,
          errorMessage: `Failed to create Kubernetes Job: ${absent ? msg : mayHaveJobErrorMessage(msg)}`,
          errorCode: "k8s_job_create_failed",
        };
      }
    }
    // Attach ownerReference so K8s GC cleans up the Secret(s) if the process
    // crashes before the finally block runs.  It must land before the two
    // abort paths below: when cleanupJob() refuses to delete the Secrets
    // because a pod outlived teardown (BLO-35486), this ownerReference is the
    // only thing that will ever collect them; the adapter has no Secret reaper.
    //
    // The patch body is a JSON Patch array, and its Content-Type is stated
    // explicitly rather than inherited.  The generated client picks the first
    // entry of its accepted-media-type list via
    // `ObjectSerializer.getPreferredMediaType`, which happens to be
    // `application/json-patch+json` — so the default is load-bearing here, and
    // a client-version change that reorders that list would break it silently.
    // The adoption write at `createOrAdoptRunSecret` sets its own MergePatch
    // header, so leaving this implicit would also make it the only unstated
    // patch content-type in this file.
    //
    // A Secret whose patch did not land therefore has no collector at all, so
    // the failures are tracked here and named on every retain path rather than
    // logged once and forgotten.
    for (const [label, secret] of [
      ["prompt", promptSecret],
      ["env", envSecret],
      ["mcp-config", mcpConfigSecret],
      ["shared-docs", sharedDocsSecret],
      ["prompt-bundle", promptBundleSecret],
    ] as const) {
      if (!secret) continue;
      if (!createdJobUid) {
        unownedSecrets.push(secret);
        continue;
      }
      try {
        await ownSecretByJob(secret, createdJobUid);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        unownedSecrets.push(secret);
        // Guarded like every other retain-path log: a throw here unwinds out of
        // execute() through the mutex `finally`, so neither abort nor the
        // teardown `finally` runs and the entry just pushed is discarded unread.
        await logQuietly(onLog, "stderr", `[paperclip] Warning: failed to set ownerReference on ${label} Secret: ${msg}\n`);
      }
    }
    if (!createdJobUid || !onExternalRuntimeLaunched) {
      // Only tear down what this execution actually created.  An adopted Job is
      // live and its Secrets are mounted into a running pod; deleting either
      // here would destroy work that is still progressing, which is the failure
      // this whole change exists to stop.  Leaking a Job is recoverable by the
      // existing reapers — deleting a live one is not.  The short-circuit keeps
      // cleanupJob() off the adopted path while still routing it to the warning:
      // adoption assigns createdJobUid, so an adopted run reaches the patch loop
      // above and can retain unowned Secrets just as a created one can.
      if (!adoptedExistingJob && (await cleanupJob(namespace, jobName, onLog, kubeconfigPath, podLogPath))) {
        await deleteRunSecrets(coreApi, [promptSecret, envSecret, mcpConfigSecret, sharedDocsSecret, promptBundleSecret]);
      } else {
        await warnUnownedSecrets();
      }
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: !createdJobUid
          ? "Created Kubernetes Job did not return a UID"
          : "Paperclip did not provide an external-runtime launch acknowledgment",
        errorCode: "k8s_job_identity_unacknowledged",
      };
    }
    // From here on every pod read is scoped to this exact Job object. The
    // deterministic name alone cannot identify it (BLO-34577).
    jobUid = createdJobUid;
    try {
      await onExternalRuntimeLaunched({ jobName, jobUid });
    } catch (err) {
      // Same reasoning as above.  Re-acking an adopted Job re-asserts an
      // identity the server already persisted, so a throw here means we could
      // not confirm ownership — which is the least safe moment to delete a
      // live in-cluster object, not the most.  The adopted path still reaches
      // the warning, for the reason given at the first abort.
      if (!adoptedExistingJob && (await cleanupJob(namespace, jobName, onLog, kubeconfigPath, podLogPath))) {
        await deleteRunSecrets(coreApi, [promptSecret, envSecret, mcpConfigSecret, sharedDocsSecret, promptBundleSecret]);
      } else {
        await warnUnownedSecrets();
      }
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: `External runtime launch acknowledgment failed: ${err instanceof Error ? err.message : String(err)}`,
        errorCode: "k8s_job_identity_unacknowledged",
      };
    }

    if (jobIsolation.enabled) {
      await reportIsolatedRunStarted(effectiveCtx, currentGuardIdentity);
    }

    await onLog("stdout", `[paperclip] Created K8s Job: ${jobName} in namespace ${namespace} (deadline: ${timeoutSec > 0 ? `${timeoutSec}s` : "none"})\n`);
  } finally {
    // Release the per-agent creation mutex so the next queued execute() call
    // can proceed with its guard+create phase (FAR-29).
    _releaseMutex();
  }

  // eslint-disable-next-line @typescript-eslint/no-shadow
  let stdout = "";
  let exitCode: number | null = null;
  let podTerminatedState: PodTerminatedState | null = null;
  let podLookup: PodLookupResult | undefined;
  let jobTimedOut = false;
  // PEN-4023: the bound that actually produced `jobTimedOut`, as observed at
  // runtime.  Null means no timeout fired, or one fired whose bound could not
  // be named — which is reported as unknown rather than silently as
  // `config.timeoutSec`.
  let jobTimeoutBound: JobTimeoutBound | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  // Set when we return a mismatch error so the finally block knows not to
  // delete a job that is still alive and the UI is waiting on.
  let skipCleanup = false;
  // Set when the job disappeared (404) or grace-timer fired before we saw a
  // terminal condition — used to emit a clearer error when stdout parsing fails.
  let jobDeletedExternally = false;
  // Forensics for k8s_job_deleted_externally — captures which of the three
  // detection paths observed the 404, the last successful Job-condition read
  // before deletion, and timing.  Surfaced in the error message so the next
  // occurrence is self-diagnosing instead of opaque (FAR-107).
  let jobGoneDetectionPath: string | null = null;
  let jobGoneAt: number | null = null;
  const jobObserver: { lastConditions: JobConditionSnapshot[] | null; pollCount: number } = {
    lastConditions: null,
    pollCount: 0,
  };
  let podRunningAt: number | null = null;
  let podName: string | null = null;
  let containerLogTail: string | null = null;

  const activeJobRef: ActiveJobRef = {
    namespace,
    jobName,
    ...(promptSecret ? { promptSecretName: promptSecret.name, promptSecretNamespace: promptSecret.namespace } : {}),
    ...(envSecret ? { envSecretName: envSecret.name, envSecretNamespace: envSecret.namespace } : {}),
    ...(mcpConfigSecret ? { mcpConfigSecretName: mcpConfigSecret.name, mcpConfigSecretNamespace: mcpConfigSecret.namespace } : {}),
    kubeconfigPath,
  };
  activeJobs.add(activeJobRef);

  try {
    // Wait for pod to be ready for log streaming
    const scheduleTimeoutMs = Math.max(0, asNumber(config.podScheduleTimeoutSec, 120)) * 1000;
    // BLO-35486: 600s was shorter than a cold pull of the agent image under
    // contention — 8 concurrent pods on one node measured 11m12s–12m36s from
    // schedule to container start, of which the transfer itself was 2–33s and
    // the rest was queueing behind one uncached 3.3 GB layer set.  The failure
    // modes waitForPod knows (ErrImagePull/ImagePullBackOff/InvalidImageName/
    // CrashLoopBackOff/CreateContainerConfigError/Unschedulable/phase=Failed/
    // init-container exit) are detected and thrown above without waiting for
    // this deadline.  `CreateContainerError` is transient-capable and rides it.  That list is not every
    // never-clearing reason (`ErrImageNeverPull`, with an operator-set
    // `imagePullPolicy: Never`, is absent).  A reason
    // added to the kubelet's vocabulary belongs in UNRECOVERABLE_WAITING_REASONS,
    // not here.
    //
    // NOT covered: a missing *volume*-mounted run Secret (`promptSecret`,
    // `mcpConfigSecret`).  It leaves the containers at `PodInitializing` and
    // reports only as a `FailedMount` event, which this path does not read, so
    // it costs the full deadline: 1800s, up from 600s.  That needs a Secret to
    // disappear between creation and mount, and the pods-before-Secrets
    // ordering in cleanupJob closes that race for this adapter's own teardown.
    // Detecting it would mean reading `FailedMount` events in waitForPod.
    const startTimeoutMs = Math.max(0, asNumber(config.podStartTimeoutSec, 1800)) * 1000;
    try {
      podName = await waitForPod(namespace, jobName, jobUid, scheduleTimeoutMs, startTimeoutMs, onLog, kubeconfigPath);
      await onLog("stdout", `[paperclip] Pod running: ${podName}\n`);
      podRunningAt = Date.now();

    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Label from the kind the throw site recorded, never from the prose.
      // Anything that is not a PodWaitError (k8s API error, auth, network) is
      // genuinely unclassified - say so rather than inheriting "scheduling",
      // which sends the reader to cluster capacity for a non-capacity fault.
      // errorCode deliberately stays `k8s_pod_schedule_failed` for every kind.
      // Server-side consumers key on it to mean "cannot prove external work
      // never began, so do not auto-retry"; splitting the code would silently
      // drop these failures out of every set below. AT LEAST SIX behavioural
      // sites as of 2026-09-29 - this enumeration is a floor, not a closed
      // list: it read "four" when this PR opened and master grew two more
      // while it was in review. Re-grep before splitting, do not audit off it:
      //   heartbeat.ts shouldScheduleAutomaticRunRetry
      //   heartbeat.ts isNonRetryablePrReviewTerminalOutcome
      //   heartbeat.ts reclassifyK8sReplacementLaunchFailureAfterThrottle
      //   metrics.ts   retainSourceIds (whether agent_id survives into labels)
      //   recovery/service.ts  no-continuation-replay set
      //   recovery/zero-token-startup-failure.ts ROUTE_TO_ORIGINAL_INFRA_ERROR_CODES
      // `git grep -n k8s_pod_schedule_failed -- server/src` regenerates it.
      // See BLO-33503.
      const failureLabel =
        err instanceof PodWaitError ? POD_FAILURE_LABELS[err.kind] : "Pod failure (unclassified)";
      await onLog("stderr", `[paperclip] ${failureLabel}: ${msg}\n`);
      return {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorMessage: `${failureLabel}: ${msg}`,
        errorCode: "k8s_pod_schedule_failed",
      };
    }

    // Stream logs and wait for completion concurrently.
    // The log stream will end when the container exits.
    // We also poll the Job status to detect deadline exceeded.
    // 0 = no timeout (run indefinitely, matching claude_local behavior)
    const completionTimeoutMs = timeoutSec > 0 ? (timeoutSec + graceSec) * 1000 : 0;

    // Keepalive: periodically send a status line via onLog so the
    // Paperclip server knows the adapter is still alive even when the
    // pod produces no output (e.g. Claude is in a long thinking phase).
    let lastLogAt = Date.now();
    let keepaliveJobTerminal = false;
    let consecutiveTerminalReadings = 0;
    // Shared signal: when job completion resolves, tell the log streamer to
    // stop.  Declared before keepaliveTimer so the cancel path inside the
    // timer can set it without temporal dead zone issues.
    const logStopSignal = { stopped: false };
    // Set when the run is externally cancelled (cancel-poll path).
    let cancelled = false;

    keepaliveTimer = setInterval(() => {
      // Fire-and-forget the async work; setInterval callbacks must be
      // synchronous or the timer will drift.
      void (async () => {
        if (keepaliveJobTerminal || cancelled) return;

        // Verify the Job is still alive before announcing or refreshing.
        // Require two consecutive terminal readings before latching to
        // guard against a stale K8s API cache returning a false terminal
        // status on a single read (finding #5, FAR-15).
        try {
          const job = await batchApi.readNamespacedJob({ name: jobName, namespace });
          const terminal = job.status?.conditions?.some(
            (c) => (c.type === "Complete" || c.type === "Failed") && c.status === "True",
          );
          if (terminal) {
            consecutiveTerminalReadings++;
            if (consecutiveTerminalReadings >= 2) {
              keepaliveJobTerminal = true;
            }
            return;
          }
          consecutiveTerminalReadings = 0;
        } catch (err: unknown) {
          // Only treat 404 (Job deleted) as terminal.  Transient 5xx or
          // connection resets should NOT permanently disable the keepalive —
          // the next tick will re-check and the reaper uses the staleness
          // window as a safety net.
          if (isK8s404(err)) {
            keepaliveJobTerminal = true;
            return;
          }
          // Log transient errors but leave keepaliveJobTerminal false so
          // the next tick retries.
          const msg = err instanceof Error ? err.message : String(err);
          void onLog("stderr", `[paperclip] keepalive: transient error checking job status: ${msg}\n`).catch(() => {});
          return;
        }

        // Cancel-polling: check if the Paperclip run was cancelled externally.
        // HTTP non-2xx is treated as transient — never interpret a 5xx as cancel.
        if (paperclipApiUrl && ctx.authToken) {
          try {
            const resp = await fetch(`${paperclipApiUrl}/api/heartbeat-runs/${runId}`, {
              headers: { Authorization: `Bearer ${ctx.authToken}` },
            });
            if (resp.ok) {
              const data = await resp.json() as { status?: string };
              if (shouldAbortForCancellation(data.status)) {
                void onLog("stdout", `[paperclip] Run cancelled externally — deleting Job ${jobName}\n`).catch(() => {});
                cancelled = true;
                logStopSignal.stopped = true;
                await teardownCancelledJob(namespace, jobName, onLog, kubeconfigPath);
                return;
              }
            } else if (resp.status >= 500) {
              void onLog("stderr", `[paperclip] keepalive: cancel poll returned HTTP ${resp.status} — transient, ignoring\n`).catch(() => {});
            }
          } catch {
            // network error — transient, skip this tick
          }
        }

        const silenceSec = Math.round((Date.now() - lastLogAt) / 1000);
        void onLog("stdout", `[paperclip] keepalive — job ${jobName} running (${silenceSec}s since last output)\n`).catch(() => {});
      })();
    }, KEEPALIVE_INTERVAL_MS);
    const wrappedOnLog: typeof onLog = async (stream, chunk) => {
      lastLogAt = Date.now();
      return onLog(stream, chunk);
    };

    // PEN-5120. Two transports, one contract. `podLogStreamed` comes from the
    // builder (`podLogStreamedToContainerStdout`), so the collector and the pod
    // command cannot disagree about which one is in use.
    //
    // The file tail stays the implementation for every run on the server's own
    // claim — byte-identical behaviour for today's fleet, which is the point.
    // It is selected here rather than inside one merged function so that the
    // shared-claim path keeps its exact code, not a generalisation of it.
    const collectStdout = podLogStreamed && podName
      ? collectPodLogFromContainerStdout({
          namespace,
          podName,
          podLogPath,
          kubeconfigPath,
          onLog: wrappedOnLog,
          stopSignal: logStopSignal,
        })
      : tailPodLogFile(podLogPath, { onLog: wrappedOnLog, stopSignal: logStopSignal });
    if (podLogStreamed && !podName) {
      // `waitForPod` throws rather than returning null, so reaching the tail
      // with no pod name means the Job was adopted after its pod was already
      // gone. Tailing an unreachable file is the honest failure there; say so
      // instead of letting "Pod log file never appeared" read as a bug.
      await onLog("stderr", "[paperclip] Pod log is streamed for this Job's claim, but no pod name was resolved — falling back to the file tail, which this process cannot read.\n");
    }
    const [tailResult, completionResult] = await Promise.allSettled([
      collectStdout,
      waitForJobCompletion(namespace, jobName, completionTimeoutMs, kubeconfigPath, jobObserver).then(r => { logStopSignal.stopped = true; return r; }),
    ]);

    stdout = tailResult.status === "fulfilled" ? tailResult.value : "";

    // Belt-and-braces: tailPodLogFile's drain can still miss the trailing
    // `result` line on cephfs RWX when metadata propagation lags Job
    // completion.  Read the full file from disk while it still exists —
    // the cleanupJob path in `finally` will delete it before the parser
    // runs further down.  Prefer the longer of (tail, file).
    //
    // Skipped on the streamed path, and not as an optimisation: there the file
    // at `podLogPath` is written by THIS process from the very accumulator
    // `stdout` came from, so re-reading it cannot add a line. It can only differ
    // by the trailing newline the file carries and the join() does not — which
    // would satisfy `onDisk.length > stdout.length` on every single run and
    // print a "tail accumulator < on-disk pod log" warning that means nothing.
    // The streamed path's own analogue of this re-read is the final non-follow
    // pass inside `collectPodLogStream`.
    if (podLogPath && !podLogStreamed) {
      try {
        const fsp = await import("node:fs/promises");
        const onDisk = await fsp.readFile(podLogPath, "utf-8");
        if (onDisk.length > stdout.length) {
          await onLog("stderr", `[paperclip] tail accumulator (${stdout.length}b) < on-disk pod log (${onDisk.length}b); using on-disk for parse.\n`);
          stdout = onDisk;
        }
      } catch {
        // already cleaned up or unreadable — fall through with tail content
      }
    }

    if (completionResult.status === "fulfilled") {
      jobTimedOut = completionResult.value.timedOut;
      jobTimeoutBound = completionResult.value.timeoutBound ?? null;
      if (completionResult.value.jobGone) {
        // Job was deleted by TTL or externally before we observed the Complete/Failed
        // condition.  The container must have exited first (TTL only fires after
        // completion), so log streaming has captured the full output — continue
        // to stdout parsing rather than returning an error.
        jobDeletedExternally = true;
        if (!jobGoneDetectionPath) {
          jobGoneDetectionPath = "completion-poll-404";
          jobGoneAt = Date.now();
        }
        await onLog("stdout", `[paperclip] Job ${jobName} was deleted before terminal condition was observed (TTL or external deletion) — proceeding with captured output.\n`);
      }
    } else {
      // waitForJobCompletion threw an unexpected error — re-check job state to
      // avoid returning while the job is still running.  Use a bounded timeout
      // (60s) so we don't hang the heartbeat indefinitely if the K8s API is degraded.
      jobTimedOut = false;
      jobTimeoutBound = null;
      const RECHECK_TIMEOUT_MS = 60_000;
      const actualState = await waitForJobCompletion(namespace, jobName, RECHECK_TIMEOUT_MS, kubeconfigPath, jobObserver, "adapter_state_recheck");
      if (actualState.timedOut) {
        // Re-check itself timed out — the job may still be running.
        // Return an error so the UI knows the run is not done.
        jobTimedOut = true;
        jobTimeoutBound = actualState.timeoutBound ?? null;
      } else if (actualState.jobGone) {
        // Job was deleted before we could confirm terminal state — same as the
        // fulfilled+jobGone case above: proceed with captured output.
        jobDeletedExternally = true;
        if (!jobGoneDetectionPath) {
          jobGoneDetectionPath = "recheck-poll-404";
          jobGoneAt = Date.now();
        }
        await onLog("stdout", `[paperclip] Job ${jobName} was deleted before terminal condition was observed (TTL or external deletion) — proceeding with captured output.\n`);
      } else if (!actualState.succeeded) {
        // Job still not terminal — the completion error was likely transient.
        // Return an error so the UI knows the run is not done, rather than
        // returning with parsed (potentially incomplete) stdout.
        await onLog("stderr", `[paperclip] Job ${jobName} still not terminal after log/completion mismatch — returning error to keep UI in sync.\n`);
        skipCleanup = true;
        return {
          exitCode,
          signal: null,
          timedOut: false,
          errorMessage: `Job ${jobName} did not complete cleanly (log stream ended before job reached terminal state)`,
          errorCode: "k8s_job_state_mismatch",
        };
      }
    }

    // Read before the `finally` deletes the pod: a later lookup only ever finds it gone.
    podLookup = await getPodLookupWithRetry(namespace, jobName, jobUid, kubeconfigPath, onLog);
    podTerminatedState = podLookup.state;
    exitCode = podTerminatedState?.exitCode ?? null;
    if ((exitCode ?? 0) !== 0 && podName) {
      containerLogTail = await readPodContainerLogTail({ namespace, podName, kubeconfigPath });
      if (containerLogTail) {
        await onLog("stderr", `[paperclip] failed pod container log tail: ${containerLogTail}\n`);
      }
    }
  } finally {
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    activeJobs.delete(activeJobRef);
    // Both retain paths share one branch so a single test pins `podsGone`
    // staying false for each: the state-mismatch path is not reachable from the
    // unit harness, the retainJobs one is.
    const retainReason = skipCleanup
      ? "state mismatch — UI is waiting on it"
      : retainJobs
        ? "for debugging, retainJobs=true"
        : null;
    let podsGone = false;
    if (retainReason) {
      await onLog("stdout", `[paperclip] Retaining job ${jobName} (${retainReason})\n`);
    } else {
      podsGone = await cleanupJob(namespace, jobName, onLog, kubeconfigPath, podLogPath);
    }
    // Clean up prompt/env/mcp-config Secrets — but only once the pod that
    // mounts them is confirmed gone (BLO-35486).  When the Job is retained, or
    // a pod outlived teardown, the Secrets stay too: the ownerReference-driven
    // Job GC collects them, and a retained Job's pod must keep its mounts.
    if (podsGone) {
      await deleteRunSecrets(coreApi, [promptSecret, envSecret, mcpConfigSecret, sharedDocsSecret, promptBundleSecret]);
    } else {
      // If any Secret's ownerReference patch did not land, that Secret carries
      // no ownerReference, so the Job GC that eventually collects the rest will
      // never reach it and the adapter has no Secret reaper: it leaks until
      // someone deletes it by hand.  Deleting them here is the exact hazard
      // this change exists to stop — a pod that outlived teardown still mounts
      // them — so name them instead of reaping them.  No-ops when none failed.
      await warnUnownedSecrets();
    }
  }

  // Parse Claude output (reuse claude_local parsing)
  const parsedStream = parseClaudeStreamJson(stdout);

  // BLO-43344: a declared MCP server that fails to connect contributes no tools
  // and is otherwise indistinguishable from one that was never configured, so
  // its absence reads as deliberate policy. The CLI does report it — the init
  // event carries every declared server with a status — so name the ones that
  // did not come up. Logged rather than raised: a dead MCP server degrades a run
  // but does not fail it, and failing the run here would turn one unreachable
  // endpoint into a fleet-wide outage. `logQuietly` is what makes that true of
  // the log call itself: a rejecting sink must not become the throw site, and
  // the trigger is fleet-correlated — one dead endpoint puts every run here.
  //
  // Emitted above the `jobTimedOut` return, not below it: a run that spun
  // because a tool namespace was missing is a likely candidate for hitting the
  // wall, so the timeout path is one of the cases that most wants this signal.
  // `parseClaudeStreamJson` is pure and `stdout` is final from the tail/on-disk
  // reconciliation above, so moving the parse up costs only the parse itself on
  // the paths that used to return before it.
  const unconnectedMcpServers = parsedStream.mcpServers.filter((s) => s.status !== "connected");
  if (unconnectedMcpServers.length > 0) {
    // `name` is interpolated into a `[paperclip] `-prefixed line that is read
    // back as host run output, so quote it: a name carrying a newline would
    // otherwise forge a second such line. Names come from operator
    // `adapterConfig.mcpServers` rather than from the model, so this is
    // defence in depth, not a live escape.
    await logQuietly(
      onLog,
      "stderr",
      `[paperclip] MCP servers declared but not connected: ` +
        `${unconnectedMcpServers.map((s) => `${JSON.stringify(s.name)}=${s.status}`).join(", ")} ` +
        `(connected: ${
          parsedStream.mcpServers
            .filter((s) => s.status === "connected")
            .map((s) => JSON.stringify(s.name))
            .join(", ") || "none"
        }). ` +
        `Each contributes no mcp__<name>__* tools to this run.\n`,
    );
  }

  if (jobTimedOut) {
    return buildTimeoutExecutionResult(exitCode, jobTimeoutBound, timeoutSec);
  }

  let parsed = parsedStream.resultJson;

  // Recovery path for malformed or partially duplicated streams: if a complete
  // result event is present as its own line, preserve the successful run rather
  // than reporting a parser failure.
  if (!parsed) {
    const recovered = scanForResultEvent(stdout);
    if (recovered) {
      await onLog(
        "stderr",
        `[paperclip] parseClaudeStreamJson returned null but stdout contains a result event ` +
          `(subtype=${String((recovered as { subtype?: unknown }).subtype ?? "")}, ` +
          `is_error=${(recovered as { is_error?: unknown }).is_error === true}); recovering directly.\n`,
      );
      parsed = recovered;
    }
  }

  // If the session was stale, clear it so the next heartbeat starts fresh.
  // Claude can reject resumed sessions when immutable thinking blocks in the
  // saved transcript no longer match the latest assistant turn; that has the
  // same recovery path as an unknown/missing session.
  if (
    parsed &&
    (exitCode ?? 0) !== 0 &&
    (isClaudeUnknownSessionError(parsed) || isClaudeImmutableThinkingBlockError(parsed))
  ) {
    if (isClaudeImmutableThinkingBlockError(parsed)) {
      const parsedSessionId = asString(parsed.session_id as string, "").trim();
      await quarantineClaudeSessionArtifacts({
        sessionId: parsedSessionId || currentSessionIdRaw || null,
        onLog,
      });
    }
    await onLog("stdout", `[paperclip] Claude session is unavailable; clearing for next run.\n`);
    return {
      exitCode,
      signal: null,
      timedOut: false,
      errorMessage: describeClaudeFailure(parsed) ?? "Session unavailable",
      errorCode: "session_unavailable",
      clearSession: true,
      resultJson: parsed,
    };
  }

  if (!parsed) {
    if (jobDeletedExternally && exitCode === null) {
      // Forensic context (FAR-107): users sometimes see this error when nothing
      // actually deleted the Job manually.  Surface enough state in the message
      // to distinguish self-delete (SIGTERM/cancel), TTL-after-completion, and
      // genuine external deletion without needing cluster shell access.
      const detailParts: string[] = [];
      if (jobGoneDetectionPath) detailParts.push(`detected_via=${jobGoneDetectionPath}`);
      detailParts.push(`job=${jobName}`);
      detailParts.push(`ns=${namespace}`);
      if (podRunningAt !== null && jobGoneAt !== null) {
        detailParts.push(`elapsed_since_pod_running=${Math.round((jobGoneAt - podRunningAt) / 1000)}s`);
      }
      detailParts.push(`completion_polls=${jobObserver.pollCount}`);
      const lastConds = jobObserver.lastConditions;
      if (lastConds && lastConds.length > 0) {
        const summary = lastConds
          .map((c) => `${c.type}=${c.status}${c.reason ? `(${c.reason})` : ""}`)
          .join(",");
        detailParts.push(`last_job_conditions=[${summary}]`);
      } else {
        detailParts.push("last_job_conditions=none_observed");
      }
      detailParts.push(`stdout_bytes=${stdout.length}`);
      const stdoutLines = stdout.split("\n").filter((l) => l.trim()).length;
      detailParts.push(`stdout_nonempty_lines=${stdoutLines}`);
      return {
        exitCode,
        signal: null,
        timedOut: false,
        errorMessage: `K8s Job was deleted externally before Claude could complete [${detailParts.join(", ")}]`,
        errorCode: "k8s_job_deleted_externally",
        resultJson: { stdout },
      };
    }
    if (parsedStream.llmApiEmptyResponse) {
      return {
        exitCode,
        signal: null,
        timedOut: false,
        errorMessage: "LLM API returned an empty response (stop_reason: null, output_tokens: 0) — the upstream model API may be degraded or misconfigured",
        errorCode: "llm_api_error",
        resultJson: { stdout },
      };
    }
    if (parsedStream.truncatedMidStream) {
      const cause = describeTruncationCause(podTerminatedState, podLookup);
      const modelHint = parsedStream.model ? ` (model: ${parsedStream.model})` : "";
      return {
        exitCode,
        signal: null,
        timedOut: false,
        errorMessage: `Claude run was truncated mid-stream${modelHint} — assistant produced content but no result event arrived; ${cause}`,
        errorCode: podTerminatedState?.reason === "OOMKilled" ? "oom_killed" : "claude_truncated",
        resultJson: { stdout },
      };
    }
    // No result event ever arrived, so classifyClaudeUpstreamFailure (which
    // needs `parsed`) is unreachable from here and this return would otherwise
    // carry no errorCode at all. `truncatedMidStream` is the
    // assistant-produced-output flag, and it is false on every path that
    // reaches this line — passing it keeps the transcript-scan guard explicit
    // rather than positional.
    const skillNotFound = isClaudeSkillNotFoundStartupFailure({
      stdout,
      assistantContentSeen: parsedStream.truncatedMidStream,
    });
    return {
      exitCode,
      signal: null,
      timedOut: false,
      errorMessage: buildPartialRunError(exitCode, parsedStream.model, stdout, podTerminatedState, containerLogTail),
      ...(skillNotFound ? { errorCode: "skill_not_found" } : {}),
      resultJson: { stdout },
    };
  }

  const usage = parsedStream.usage ?? (() => {
    const usageObj = parseObject(parsed.usage as Record<string, unknown>);
    return {
      inputTokens: asNumber(usageObj.input_tokens, 0),
      cachedInputTokens: asNumber(usageObj.cache_read_input_tokens, 0),
      // BLO-29842: keep cache WRITE out of inputTokens; billed 1.25x-2x.
      cacheCreationInputTokens: asNumber(usageObj.cache_creation_input_tokens, 0),
      outputTokens: asNumber(usageObj.output_tokens, 0),
    };
  })();

  const fallbackSessionId = currentSessionIdRaw;
  const resolvedSessionId = parsedStream.sessionId
    ?? (asString(parsed.session_id as string, fallbackSessionId) || fallbackSessionId);
  const model = asString(config.model, "");
  const workspaceContext = parseObject(ctx.context.paperclipWorkspace);
  const workspaceId = asString(workspaceContext.workspaceId, "") || null;
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "") || null;
  const workspaceRepoRef = asString(workspaceContext.repoRef, "") || null;
  const cwd = asString(workspaceContext.cwd, "");

  const resolvedSessionParams = resolvedSessionId
    ? {
        sessionId: resolvedSessionId,
        ...(model ? { model } : {}),
        ...(cwd ? { cwd } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
        ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
      } as Record<string, unknown>
    : null;

  const clearSessionForMaxTurns = isClaudeMaxTurnsResult(parsed);
  const failed = (exitCode ?? 0) !== 0;
  const baseErrorMessage = failed
    ? describeClaudeFailure(parsed) ?? `Claude exited with code ${exitCode ?? -1}`
    : null;
  // "Before any token usage": the run consumed no input/cached/output tokens.
  const zeroTokenProgress =
    usage.inputTokens === 0 && usage.cachedInputTokens === 0 && usage.outputTokens === 0;
  const upstream = classifyClaudeUpstreamFailure({
    failed,
    zeroTokenProgress,
    parsed,
    stdout,
    errorMessage: baseErrorMessage,
  });
  const capacityExhausted = upstream.family === "upstream_capacity_exhausted";
  const transientUpstream = upstream.family === "transient_upstream";
  const requestedModel =
    parsedStream.model || asString(parsed.model as string, "") || model || "(unknown)";
  // A no-capacity tier fails identically forever, so surface it clearly instead
  // of reporting `transient_upstream` (which feeds core's tight-reschedule loop).
  // Retries then come at the agent's normal heartbeat cadence — paced + visible.
  const errorMessage = capacityExhausted
    ? `Provider capacity exhausted for model "${requestedModel}" before any token usage (penstock: ${upstream.capacityCode}); all subscriptions for this tier are exhausted, so the run made no progress. Not retried as a transient throttle — add capacity for this model to the vault pool or reassign the agent to a healthy tier.`
    : baseErrorMessage;
  // retryNotBefore stays informative for both throttle families (a capacity 429
  // carries a Retry-After); on its own it does not re-arm the transient loop.
  const retryNotBefore = (transientUpstream || capacityExhausted)
    ? extractClaudeRetryNotBefore({ parsed, stdout, errorMessage: baseErrorMessage })
    : null;
  const resultJson = upstream.family
    ? {
        ...parsed,
        errorFamily: upstream.family,
        ...(upstream.capacityCode ? { upstreamCapacityCode: upstream.capacityCode } : {}),
        ...(retryNotBefore ? { retryNotBefore } : {}),
      }
    : parsed;

  return {
    exitCode,
    signal: null,
    timedOut: false,
    errorMessage,
    errorCode: upstream.errorCode,
    // errorFamily is the strict shared union (only "transient_upstream"). A
    // capacity-exhausted run is deliberately NOT tagged transient — that is what
    // stops core's tight-reschedule loop. Its structured signal rides errorMeta.
    errorFamily: transientUpstream ? "transient_upstream" : null,
    ...(capacityExhausted
      ? {
          errorMeta: {
            errorFamily: "upstream_capacity_exhausted",
            upstreamCapacityCode: upstream.capacityCode,
          } as Record<string, unknown>,
        }
      : {}),
    retryNotBefore,
    usage,
    sessionId: resolvedSessionId || null,
    sessionParams: resolvedSessionParams,
    sessionDisplayId: resolvedSessionId || null,
    provider: "anthropic",
    model: parsedStream.model || asString(parsed.model as string, model),
    // WARNING PEN-4515 - DO NOT "fix" this to "subscription". It looks wrong because it is:
    // this lane runs through Penstock, so nothing here is billed per-token by Anthropic.
    // But this adapter CANNOT classify. The ANTHROPIC_BASE_URL that decides the lane is
    // supplied by the Job pod's image ($HOME/.bashrc, see job-manifest.ts) and is not in
    // anything this process holds, so any answer written here is a guess.
    //
    // Classification therefore happens server-side, where the lane IS resolvable, in
    // `server/src/services/billing-classification.ts` - which rewrites this very value to
    // `unknown` for a brokered lane. Changing it here to "subscription" would instead reach
    // `normalizeBilledCostCents`, which zeroes `cost_cents` for `subscription_included`, and
    // take every budget cap in the fleet to $0 silently. That is the failure the PEN-4463
    // ruling exists to prevent.
    billingType: "api",
    costUsd: parsedStream.costUsd ?? asNumber(parsed.total_cost_usd, 0),
    resultJson,
    summary: parsedStream.summary || asString(parsed.result as string, ""),
    clearSession: clearSessionForMaxTurns,
  } as AdapterExecutionResult;
}
