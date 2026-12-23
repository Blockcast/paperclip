import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type * as k8s from "@kubernetes/client-node";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { buildCodexExecArgs } from "@paperclipai/adapter-codex-local/server";
import {
  asString,
  asNumber,
  asBoolean,
  asStringArray,
  parseObject,
  buildPaperclipEnv,
  renderTemplate,
  joinPromptSections,
  stringifyPaperclipWakePayload,
  renderPaperclipWakePrompt,
  paperclipWakeHasResumeDeltaContent,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
} from "@paperclipai/adapter-utils/server-utils";
import { resolvePaperclipInstanceId } from "../../home-paths.js";
import type { SelfPodInfo } from "./k8s-client.js";
import {
  buildImageWrapperPreflightShell,
  buildPrePushHookPreflightShell,
  IMAGE_WRAPPER_BIN_DIR,
} from "./preflight.js";
import {
  buildCodexConfigFiles,
  CODEX_CONFIG_DIR,
  CODEX_HOOK_NODE,
  CODEX_SECRET_VOLUME_NAME,
  CODEX_PROTECTED_OVERRIDES,
  type CodexMcpGateway,
} from "./codex-config.js";
import { dataRoots, resolveDataMounts, SERVER_DATA_ROOT, type DataMount } from "./data-mounts.js";
import {
  buildSharedDocOverlayShell,
  buildSharedDocSecretProjection,
  parseSharedDocOverlay,
  SHARED_DOC_SECRET_MOUNT_PATH,
  SHARED_DOC_SECRET_VOLUME_NAME,
} from "./shared-doc-overlay.js";
import {
  isAgentInheritableEnvFromRef,
  isAgentInheritableEnvName,
  isAgentInheritableSecretVolume,
  SERVER_ONLY_ENV_DENY,
} from "./inherit-allowlist.js";

/**
 * Project-scope MCP baseline. The chart points PAPERCLIP_SHARED_MCP_BASELINE_PATH
 * at a copy agents cannot write; an empty value means no baseline.
 */
function sharedMcpBaselinePath(): string {
  if (process.env.PAPERCLIP_SHARED_MCP_BASELINE_PATH === "") return "";
  return process.env.PAPERCLIP_SHARED_MCP_BASELINE_PATH || "/paperclip/.mcp.json";
}

function loadSharedMcpBaseline(): Record<string, unknown> {
  const baselinePath = sharedMcpBaselinePath();
  if (!baselinePath) return {};
  try {
    const parsed = JSON.parse(readFileSync(baselinePath, "utf8")) as { mcpServers?: unknown };
    if (parsed?.mcpServers && typeof parsed.mcpServers === "object") {
      return parsed.mcpServers as Record<string, unknown>;
    }
  } catch {
    // Missing / unreadable / malformed baseline: start from empty.
  }
  return {};
}

// Linux's per-env-var kernel limit is MAX_ARG_STRLEN = PAGE_SIZE * 32 =
// 131072 bytes (128 KiB). Setting any single env var beyond that makes the
// kernel reject the next exec with E2BIG ("argument list too long"), so the
// busybox init container fails before it can `printf "$PROMPT_CONTENT"` to
// disk. The previous 256 KiB threshold meant prompts in the 128–256 KiB
// band were silently routed via env var instead of via Secret and crashed
// the pod with exit code 255 at write-prompt. Pull the threshold below
// MAX_ARG_STRLEN with headroom for command line + other env values.
export const LARGE_PROMPT_THRESHOLD_BYTES = 100 * 1024;

const RUNTIME_PROMPT_TOKEN = "PAPERCLIP_RUNTIME_PROMPT_TOKEN";
const DOWNLOAD_RUNTIME_PROMPT = `
const { createWriteStream, rmSync } = require("node:fs");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setTimeout: delay } = require("node:timers/promises");
async function download() {
  const maxBytes = 16 * 1024 * 1024;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(process.env.PAPERCLIP_RUNTIME_PROMPT_URL, {
        headers: { Authorization: "Bearer " + process.env.PAPERCLIP_RUNTIME_PROMPT_TOKEN },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        if (response.status < 500 && response.status !== 429) {
          console.error("[paperclip] Prompt download returned HTTP " + response.status);
          process.exitCode = 1;
          return;
        }
        throw new Error("Prompt endpoint temporarily unavailable");
      }
      if (!response.headers.get("content-type")?.startsWith("text/plain")) {
        await response.body.cancel();
        console.error("[paperclip] Prompt endpoint did not return plain text");
        process.exitCode = 1;
        return;
      }
      const contentLength = Number(response.headers.get("content-length") || 0);
      if (contentLength > maxBytes) throw new Error("Prompt response exceeds the runtime limit");
      let bytes = 0;
      const bounded = new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          callback(bytes > maxBytes ? new Error("Prompt response exceeds the runtime limit") : null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), bounded, createWriteStream("/tmp/prompt/prompt.txt", { mode: 0o600 }));
      return;
    } catch {
      rmSync("/tmp/prompt/prompt.txt", { force: true });
      if (attempt < 2) await delay(1000 * (attempt + 1));
    }
  }
  console.error("[paperclip] Failed to download the runtime prompt");
  process.exitCode = 1;
}
void download();
`;

const DATA_VOLUME_NAME = "data";
/** Pod-local directory at the data root. The run's own trees are mounted inside it. */
const DATA_ROOT_VOLUME_NAME = "data-root";
const DATA_ROOT_SIZE_LIMIT = "5Gi";
const RUNTIME_CACHE_VOLUME_NAME = "runtime-cache";
const RUNTIME_CACHE_MOUNT_PATH = "/runtime-cache";

// PEN-3713/PEN-3732/PEN-3925. Where the paperclip agent image installs the
// root-owned GitHub egress wrappers (Dockerfile `COPY docker/github-wrappers/`).
// Declared once, in preflight.ts, and imported here: that bootstrap keys its
// own PATH ordering off the same directory (PEN-3925), so a value declared in
// both places could drift into a PATH entry no image carries. Must match
// `paperclip.imageWrapperBinDir` in the chart and the identical constant in the
// claude_k8s adapter.
// Only used when the merged env carries no PATH at all; see the prepend below.
const GITHUB_WRAPPER_FALLBACK_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const RUNTIME_CACHE_SIZE_LIMIT = "20Gi";
const AGENT_CACHE_ENV_LEAVES: Record<string, string> = {
  XDG_CACHE_HOME: "xdg",
  GOCACHE: "go-build",
  GOMODCACHE: "gomod",
  npm_config_cache: "npm",
  BUN_INSTALL_CACHE: "bun",
  PIP_CACHE_DIR: "pip",
  PLAYWRIGHT_BROWSERS_PATH: "ms-playwright",
  // Rust build output (BLO-15567): an agent clone with no redirect grew a
  // 34.81 GB `.cargo-target` on the shared paperclip-data PVC. Only the target
  // dir moves. CARGO_HOME and RUSTUP_HOME follow HOME, where an agent installs
  // them: the image ships no Rust, so pointing them at an empty per-job dir
  // would leave the rustup proxies with no toolchain.
  CARGO_TARGET_DIR: "cargo-target",
};

const AGENT_SESSION_ENV_LEAVES: Record<string, string> = {
  XDG_CONFIG_HOME: "xdg/config",
  XDG_DATA_HOME: "xdg/data",
  XDG_STATE_HOME: "xdg/state",
};

export type RunIsolationMode = "shared" | "run" | "workspace" | "isolated";
type IsolationStorage = "ephemeral" | "persistent";

export interface RunIsolationDescriptor {
  mode: RunIsolationMode;
  source: "runtime" | "legacy" | "shared";
  key: string | null;
  keyHash: string | null;
  workspaceRoot: string | null;
  homeRoot: string | null;
  sessionRoot: string | null;
  cacheRoot: string | null;
  tmpRoot: string | null;
  sessionScope: string | null;
  storage: {
    workspace: IsolationStorage;
    home: IsolationStorage;
    session: IsolationStorage;
    cache: IsolationStorage;
  };
}

const SHARED_RUN_ISOLATION: RunIsolationDescriptor = {
  mode: "shared",
  source: "shared",
  key: null,
  keyHash: null,
  workspaceRoot: null,
  homeRoot: null,
  sessionRoot: null,
  cacheRoot: null,
  tmpRoot: null,
  sessionScope: null,
  storage: {
    workspace: "persistent",
    home: "persistent",
    session: "ephemeral",
    cache: "ephemeral",
  },
};

function readObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readDescriptorString(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isolationKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function readStorageValue(raw: Record<string, unknown>, field: string): IsolationStorage {
  const value = readDescriptorString(raw, field);
  if (value !== "ephemeral" && value !== "persistent") {
    throw new Error(`runtime isolation descriptor has invalid storage.${field}`);
  }
  return value;
}

function readRuntimeIsolationDescriptor(value: unknown): RunIsolationDescriptor | null {
  if (value === null || value === undefined) return null;
  const raw = readObject(value);
  if (!raw) throw new Error("runtime isolation descriptor must be an object");
  const mode = readDescriptorString(raw, "isolationMode");
  if (mode === "shared" || !mode) return { ...SHARED_RUN_ISOLATION, source: "runtime" };
  if (mode !== "run" && mode !== "workspace") {
    return { ...SHARED_RUN_ISOLATION, source: "runtime" };
  }
  const key = readDescriptorString(raw, "isolationKey");
  const workspaceRoot = readDescriptorString(raw, "workspaceRoot");
  const homeRoot = readDescriptorString(raw, "homeRoot");
  const sessionRoot = readDescriptorString(raw, "sessionRoot");
  const cacheRoot = readDescriptorString(raw, "cacheRoot");
  const tmpRoot = readDescriptorString(raw, "tmpRoot");
  const storage = readObject(raw.storage);
  if (!key || !workspaceRoot || !homeRoot || !sessionRoot || !cacheRoot || !tmpRoot || !storage) {
    throw new Error(`runtime ${mode} isolation descriptor is incomplete`);
  }
  for (const [field, candidate] of Object.entries({ workspaceRoot, homeRoot, sessionRoot, cacheRoot, tmpRoot })) {
    if (!path.posix.isAbsolute(candidate)) {
      throw new Error(`runtime isolation descriptor ${field} must be absolute`);
    }
  }
  return {
    mode,
    source: "runtime",
    key,
    keyHash: isolationKeyHash(key),
    workspaceRoot,
    homeRoot,
    sessionRoot,
    cacheRoot,
    tmpRoot,
    sessionScope: readDescriptorString(readObject(raw.sessionScope) ?? {}, "isolationKey") ?? key,
    storage: {
      workspace: readStorageValue(storage, "workspace"),
      home: readStorageValue(storage, "home"),
      session: readStorageValue(storage, "session"),
      cache: readStorageValue(storage, "cache"),
    },
  };
}

export function readRunIsolationDescriptor(
  ctx: AdapterExecutionContext,
  config: Record<string, unknown> = parseObject(ctx.config),
): RunIsolationDescriptor {
  const runtimeIsolation = readRuntimeIsolationDescriptor(
    (ctx.runtime as unknown as { isolation?: unknown }).isolation,
  );
  if (runtimeIsolation) return runtimeIsolation;

  const context = (ctx.context ?? {}) as Record<string, unknown>;
  const candidates = [
    context.k8sRunIsolation,
    context.runIsolation,
    context.isolation,
    config.k8sRunIsolation,
    config.runIsolation,
    config.isolation,
  ];
  const raw = candidates.map(readObject).find((candidate): candidate is Record<string, unknown> => Boolean(candidate));
  if (!raw) return SHARED_RUN_ISOLATION;

  const mode = readDescriptorString(raw, "isolationMode") ?? readDescriptorString(raw, "mode");
  const key = readDescriptorString(raw, "isolationKey") ?? readDescriptorString(raw, "key");
  if (mode !== "isolated" || !key) return SHARED_RUN_ISOLATION;

  return {
    mode: "isolated",
    source: "legacy",
    key,
    keyHash: isolationKeyHash(key),
    workspaceRoot: readDescriptorString(raw, "workspaceRoot"),
    homeRoot: readDescriptorString(raw, "homeRoot"),
    sessionRoot: readDescriptorString(raw, "sessionRoot") ?? readDescriptorString(raw, "homeRoot"),
    cacheRoot: readDescriptorString(raw, "cacheRoot"),
    tmpRoot: readDescriptorString(raw, "tmpRoot"),
    sessionScope: readDescriptorString(raw, "sessionScope"),
    storage: {
      workspace: "persistent",
      home: "persistent",
      session: "persistent",
      cache: "persistent",
    },
  };
}

function isIsolatedRunMode(mode: RunIsolationMode): mode is Exclude<RunIsolationMode, "shared"> {
  return mode !== "shared";
}

function assertSafePathComponent(field: string, value: string): void {
  // Allow alphanumeric, hyphens, and colons (UUIDs like "550e8400-e29b-41d4-a716-446655440000")
  if (!/^[a-zA-Z0-9-:]+$/.test(value)) {
    throw new Error(`Invalid ${field}: ${value}`);
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface JobBuildInput {
  ctx: AdapterExecutionContext;
  selfPod: SelfPodInfo;
  /** Content of the agent's instructions file (e.g. AGENTS.md), prepended to the prompt. */
  instructionsContent?: string;
  /** Desired skills, linked into CODEX_HOME/skills so Codex discovers them. */
  skills?: Array<{ runtimeName: string; source: string }>;
  /** Paperclip-governed MCP gateways for this run. */
  mcpGateways?: CodexMcpGateway[];
  /** `model_provider` + `[model_providers.*]` TOML from resolveCodexProviderConfig. */
  providerConfig: { toml: string; notes: string[] };
  /** Company policy: only the governed gateways, no baseline or per-agent servers. */
  managedMcpOnly?: boolean;
  /** `config.labels` was set by the operator on the k8s environment, not by the agent. */
  labelsFromEnvironment?: boolean;
  promptSecretName?: string;
  /** Private run prompt staged by the Paperclip host. */
  runtimePromptPath?: string;
  /** Read the gzip-encoded Secret key instead of the plain prompt key. */
  promptSecretGzip?: boolean;
  /** Workspace PVC claim from a k8s execution environment; defaults to the server pod's. */
  workspaceVolumeClaim?: string;
  /** Workspace mount path from a k8s execution environment; defaults to `/paperclip`. */
  workspaceMountPath?: string;
  /** The Job's claim is the volume the server itself mounts. Defaults to comparing claim names. */
  serverHoldsDataVolume?: boolean;
  isolation?: RunIsolationDescriptor;
}

export interface RunSecret {
  name: string;
  namespace: string;
  data: Record<string, string>;
}

export interface JobBuildResult {
  job: k8s.V1Job;
  jobName: string;
  namespace: string;
  prompt: string;
  codexArgs: string[];
  /** Whether this Job resumes the saved Codex session. */
  resumeSessionId: string | null;
  codexHome: string;
  commandNotes: string[];
  promptMetrics: Record<string, number>;
  /** Sensitive literal env values staged in a per-run Secret. */
  envSecret: RunSecret | null;
  /** config.toml, requirements.toml and the env guard, mounted read-only at /etc/codex. */
  codexConfigSecret: RunSecret;
  sharedDocsSecret: RunSecret | null;
  /** The parts of the data volume this run may see. Mounted when there is a claim. */
  dataMounts: DataMount[];
}

const SENSITIVE_ENV_NAME_RE = /(TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL|AUTH)/i;
/** Credential-bearing names the pattern misses (claude_k8s pins the same, BLO-21858). */
const PINNED_SENSITIVE_ENV_NAMES = new Set(["ANTHROPIC_CUSTOM_HEADERS"]);

export function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_ENV_NAME_RE.test(name) || PINNED_SENSITIVE_ENV_NAMES.has(name);
}

export function findLiteralSensitiveEnvVars(env: k8s.V1EnvVar[]): string[] {
  return env
    .filter((entry) =>
      entry.name &&
      isSensitiveEnvName(entry.name) &&
      typeof entry.value === "string" &&
      entry.value.length > 0
    )
    .map((entry) => entry.name);
}

export function findLiteralSensitiveEnvVarsInPodSpec(podSpec: k8s.V1PodSpec): string[] {
  const containers: k8s.V1Container[] = [
    ...(podSpec.initContainers ?? []),
    ...(podSpec.containers ?? []),
    ...((podSpec.ephemeralContainers ?? []) as unknown as k8s.V1Container[]),
  ];
  return containers.flatMap((container) =>
    findLiteralSensitiveEnvVars(container.env ?? []).map(
      (name) => `${container.name || "<unnamed>"}/${name}`,
    )
  );
}

// Keys the adapter's own guards and the Job controller read. No configured
// label may set them.
const ADAPTER_LABEL_KEY =
  /^(?:(?:[^/]*\.)?paperclip\.io\/|app\.kubernetes\.io\/(?:managed-by|component)$|(?:(?:[^/]*\.)?kubernetes\.io\/)?(?:job-name|controller-uid)$)/i;

// Labels from agent config additionally may not use keys that cluster policy,
// cleanup and scheduling select on.
const RESERVED_LABEL_KEY =
  /^(?:(?:[^/]*\.)?(?:paperclip\.io|kubernetes\.io|k8s\.io|cilium\.io|kyverno\.io|penstock\.run)\/|(?:app|job-name|controller-uid)$)/i;

/** An array, or the config form's JSON text. Null means unset: inherit the server pod's. */
function parseTolerations(value: unknown): k8s.V1Toleration[] | null {
  if (Array.isArray(value)) return value as k8s.V1Toleration[];
  if (typeof value !== "string" || !value.trim()) return null;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(value);
  } catch {
    // reported below
  }
  if (!Array.isArray(parsed)) throw new Error("codex_k8s: tolerations must be a JSON array");
  return parsed as k8s.V1Toleration[];
}

/**
 * Parse a config field that may be a JSON object, a plain object, or a textarea
 * with "key=value" lines (one per line). Used for nodeSelector and labels.
 */
function parseKeyValueOrObject(value: unknown): Record<string, string> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string")
        .map(([k, v]) => [k, v as string]),
    );
  }
  if (typeof value !== "string") return {};
  const text = value.trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>)
          .filter(([, v]) => typeof v === "string")
          .map(([k, v]) => [k, v as string]),
      );
    }
  } catch {
    // fall through to key=value parsing
  }
  const result: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function sanitizeForK8sName(value: string, maxLen = 16): string {
  return value.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, maxLen);
}

/**
 * Strips chars outside [a-z0-9._-], lowercases, truncates to 63 chars (K8s label value limit).
 * Emits a stderr warning via `warn` when chars are dropped.
 */
export function sanitizeLabelValue(value: string, warn?: (msg: string) => void): string {
  const lower = value.toLowerCase();
  const sanitized = lower.replace(/[^a-z0-9._-]/g, "").slice(0, 63);
  if (warn && sanitized !== lower.slice(0, 63)) {
    warn(`[paperclip] sanitizeLabelValue: dropped chars from "${value}" -> "${sanitized}"\n`);
  }
  return sanitized;
}

function nameHash(...parts: string[]): string {
  return createHash("sha256").update(parts.join(":")).digest("hex").slice(0, 6);
}

function buildEnvVars(
  ctx: AdapterExecutionContext,
  selfPod: SelfPodInfo,
  config: Record<string, unknown>,
  isolation: RunIsolationDescriptor,
  envSecretName: string,
  sharedHome: string,
): { envVars: k8s.V1EnvVar[]; sensitiveEnvData: Record<string, string> } {
  const { runId, agent, context } = ctx;
  const envConfig = parseObject(config.env);

  // Layer 1: PAPERCLIP_* base vars
  const paperclipEnv = buildPaperclipEnv(agent);
  paperclipEnv.PAPERCLIP_RUN_ID = runId;

  const setIfPresent = (envKey: string, value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      paperclipEnv[envKey] = value.trim();
    }
  };

  setIfPresent("PAPERCLIP_TASK_ID", context.taskId ?? context.issueId);
  setIfPresent("PAPERCLIP_WAKE_REASON", context.wakeReason);
  setIfPresent("PAPERCLIP_WAKE_COMMENT_ID", context.wakeCommentId ?? context.commentId);
  setIfPresent("PAPERCLIP_APPROVAL_ID", context.approvalId);
  setIfPresent("PAPERCLIP_APPROVAL_STATUS", context.approvalStatus);

  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake);
  if (wakePayloadJson) {
    paperclipEnv.PAPERCLIP_WAKE_PAYLOAD_JSON = wakePayloadJson;
  }

  const workspaceContext = parseObject(context.paperclipWorkspace);
  setIfPresent("PAPERCLIP_WORKSPACE_CWD", workspaceContext.cwd);
  setIfPresent("PAPERCLIP_WORKSPACE_SOURCE", workspaceContext.source);
  setIfPresent("PAPERCLIP_WORKSPACE_STRATEGY", workspaceContext.strategy);
  setIfPresent("PAPERCLIP_WORKSPACE_ID", workspaceContext.workspaceId);
  setIfPresent("PAPERCLIP_WORKSPACE_REPO_URL", workspaceContext.repoUrl);
  setIfPresent("PAPERCLIP_WORKSPACE_REPO_REF", workspaceContext.repoRef);
  setIfPresent("PAPERCLIP_WORKSPACE_BRANCH", workspaceContext.branchName);
  setIfPresent("PAPERCLIP_WORKSPACE_WORKTREE_PATH", workspaceContext.worktreePath);

  // With an external instructions bundle, AGENTS.md reads companions through
  // $AGENT_HOME, and the server materializes them in the bundle root rather
  // than the per-task workspace.
  const instructionsBundleMode = asString(config.instructionsBundleMode, "").trim();
  const instructionsRootPath = asString(config.instructionsRootPath, "").trim();
  const externalBundleHome =
    instructionsBundleMode === "external" && instructionsRootPath ? instructionsRootPath : "";
  setIfPresent("AGENT_HOME", externalBundleHome || workspaceContext.agentHome);

  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
  if (linkedIssueIds.length > 0) {
    paperclipEnv.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  }
  if (Array.isArray(context.paperclipWorkspaces) && context.paperclipWorkspaces.length > 0) {
    paperclipEnv.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(context.paperclipWorkspaces);
  }
  if (Array.isArray(context.paperclipRuntimeServiceIntents) && context.paperclipRuntimeServiceIntents.length > 0) {
    paperclipEnv.PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON = JSON.stringify(context.paperclipRuntimeServiceIntents);
  }
  if (Array.isArray(context.paperclipRuntimeServices) && context.paperclipRuntimeServices.length > 0) {
    paperclipEnv.PAPERCLIP_RUNTIME_SERVICES_JSON = JSON.stringify(context.paperclipRuntimeServices);
  }
  setIfPresent("PAPERCLIP_RUNTIME_PRIMARY_URL", context.paperclipRuntimePrimaryUrl);

  if (ctx.authToken) {
    paperclipEnv.PAPERCLIP_API_KEY = ctx.authToken;
  }

  // Inherit PAPERCLIP_API_URL from Deployment env (in-cluster service URL)
  if (selfPod.inheritedEnv.PAPERCLIP_API_URL) {
    paperclipEnv.PAPERCLIP_API_URL = selfPod.inheritedEnv.PAPERCLIP_API_URL;
  }
  // Layer 3: Inherited from Deployment (Bedrock, API keys, etc.). Re-check the
  // boundary here because SelfPodInfo is a plain object supplied by the
  // executor and may be hand-built by a caller or replay path.
  const filteredInheritedEnv = Object.fromEntries(
    Object.entries(selfPod.inheritedEnv).filter(([name]) => isAgentInheritableEnvName(name)),
  );
  const merged: Record<string, string> = {
    ...filteredInheritedEnv,
    ...paperclipEnv,
  };

  // Agent jobs do dev/build work (npm install with devDependencies, running
  // source build/test toolchains). The base paperclip image bakes
  // NODE_ENV=production, which makes `npm install`/`npm ci` omit
  // devDependencies and breaks toolchain bootstrap for source builds
  // (e.g. shaka's closure-make-deps). Default to a non-production NODE_ENV so
  // dev tooling installs. Set before Layer 4 so the Deployment env (above) or
  // user config.env can still override it. See BLO-8661.
  if (!("NODE_ENV" in merged)) {
    merged.NODE_ENV = "development";
  }

  // Layer 4: User-defined overrides from adapterConfig.env
  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value === "string") merged[key] = value;
  }

  // Build/package/temp state is disposable writable cache. Durable workspace
  // descriptors route the XDG config/data/state roots to sessionRoot.
  const cacheMountPath = isolation.cacheRoot ?? RUNTIME_CACHE_MOUNT_PATH;
  for (const [key, leaf] of Object.entries(AGENT_CACHE_ENV_LEAVES)) {
    merged[key] = `${cacheMountPath}/${leaf}`;
  }
  const sessionMountPath = isolation.sessionRoot ?? cacheMountPath;
  for (const [key, leaf] of Object.entries(AGENT_SESSION_ENV_LEAVES)) {
    merged[key] = `${sessionMountPath}/${leaf}`;
  }

  merged.HOME = isolation.homeRoot ?? sharedHome;
  // Run-scoped so concurrent stateless Jobs never share a writable temp
  // directory (BLO-16219). Falls back to the flat runtime-cache mount for
  // shared mode, preserving its prior (unscoped) temp behavior.
  const tmpMountPath = isolation.tmpRoot ?? `${cacheMountPath}/tmp`;
  merged.TMPDIR = tmpMountPath;
  merged.TMP = tmpMountPath;
  merged.TEMP = tmpMountPath;
  if (isIsolatedRunMode(isolation.mode)) {
    merged.PAPERCLIP_K8S_ISOLATION_MODE = isolation.mode;
    if (isolation.key) merged.PAPERCLIP_K8S_ISOLATION_KEY = isolation.key;
    if (isolation.workspaceRoot) merged.PAPERCLIP_K8S_WORKSPACE_ROOT = isolation.workspaceRoot;
    if (isolation.homeRoot) merged.PAPERCLIP_K8S_HOME_ROOT = isolation.homeRoot;
    if (isolation.sessionRoot) merged.PAPERCLIP_K8S_SESSION_ROOT = isolation.sessionRoot;
    if (isolation.cacheRoot) merged.PAPERCLIP_K8S_CACHE_ROOT = isolation.cacheRoot;
    if (isolation.tmpRoot) merged.PAPERCLIP_K8S_TMP_ROOT = isolation.tmpRoot;
    if (isolation.sessionScope) merged.PAPERCLIP_K8S_SESSION_SCOPE = isolation.sessionScope;
    if (isolation.workspaceRoot) merged.PAPERCLIP_WORKSPACE_CWD = isolation.workspaceRoot;
  }


  // PEN-2527/PEN-3713/PEN-3732: keep the root-owned GitHub egress wrappers
  // first on PATH, whatever PATH the Deployment or adapterConfig.env produced.
  // Prepended rather than rejected: a bad PATH should not fail unrelated work.
  // Same block as the claude_k8s and opencode_k8s adapters.
  const existingPath = merged.PATH;
  // With no PATH to prepend to, emitting a bare wrapper directory would
  // CLOBBER the image's own `ENV PATH` — an explicit container env entry wins
  // outright — and leave the agent unable to resolve any other binary. Fall
  // back to the system default in that case rather than to one directory.
  // Leaving PATH unset instead is rejected for the reason the whole block
  // exists: no env entry means no chart guard and no inherited value either,
  // so the wrapper directory would be absent rather than merely late. This
  // branch is in practice unreachable — layer 3 `inheritedEnv` carries the
  // server pod's PATH, which the inherit allowlist admits by name.
  const pathEntries = (existingPath || GITHUB_WRAPPER_FALLBACK_PATH).split(":");
  const leadOrdered =
    pathEntries[0] === IMAGE_WRAPPER_BIN_DIR
      ? pathEntries
      : [IMAGE_WRAPPER_BIN_DIR, ...pathEntries.filter((entry) => entry !== IMAGE_WRAPPER_BIN_DIR)];

  // PEN-4357: the data-volume shell dotfiles front-prepend `$HOME/.local/bin`
  // and `$HOME/bin` when absent, which would put agent-writable directories
  // ahead of the wrappers. List them behind the lead so that is a no-op.
  const homeRoot = (merged.HOME ?? "").replace(/\/+$/, "");
  const missingToolingDirs = homeRoot
    ? [`${homeRoot}/.local/bin`, `${homeRoot}/bin`].filter((dir) => !leadOrdered.includes(dir))
    : [];
  merged.PATH = [leadOrdered[0], ...missingToolingDirs, ...leadOrdered.slice(1)].join(":");

  // Codex can be asked to run a command under any installed shell. These keep
  // that shell from reading agent-writable startup files off the data volume,
  // which would reorder PATH ahead of the egress wrappers. Set last so neither
  // adapter config nor the Deployment can override them.
  merged.ZDOTDIR = "/nonexistent";
  merged.BASH_ENV = "";
  merged.SHLVL = "2";

  // Consumed server-side to write config.toml.
  delete merged.PAPERCLIP_CODEX_PROVIDERS;
  delete merged.CODEX_API_KEY;

  // Keep credential-shaped values out of the Job spec. A Secret-backed
  // secretKeyRef is visible to the kubelet but not to a read-only Pod GET.
  const sensitiveEnvData: Record<string, string> = {};
  const envVars: k8s.V1EnvVar[] = Object.entries(merged).map(([name, value]) => {
    if (isSensitiveEnvName(name) && value) {
      sensitiveEnvData[name] = value;
      return { name, valueFrom: { secretKeyRef: { name: envSecretName, key: name } } };
    }
    return { name, value };
  });

  // Append valueFrom vars (Secret/ConfigMap-backed) only for names not already overridden
  for (const envVar of selfPod.inheritedEnvValueFrom) {
    if (
      envVar.name &&
      !Object.prototype.hasOwnProperty.call(merged, envVar.name) &&
      envVar.name !== "PAPERCLIP_CODEX_PROVIDERS" &&
      isAgentInheritableEnvName(envVar.name)
    ) {
      envVars.push({ name: envVar.name, valueFrom: envVar.valueFrom });
    }
  }

  return { envVars, sensitiveEnvData };
}


/**
 * docker:dind sidecar exposing /var/run/docker.sock to the agent container
 * via a shared emptyDir. Deployed as a native Kubernetes 1.29+ sidecar
 * (initContainer with restartPolicy: "Always"): starts before the main
 * container, lives for the duration of the Job, terminates when main exits.
 *
 * Privileged because dockerd needs cgroups + devices. The cluster does not
 * enforce PodSecurityStandards (see the k8s repo's
 * feedback_pss_enforcement.md), so a privileged Pod is acceptable for
 * opt-in agent toolchain use.
 *
 * DOCKER_TLS_CERTDIR="" disables dockerd's auto-TLS bootstrap — traffic
 * stays on the unix socket inside the pod network namespace, no TCP
 * exposure, no TLS handshakes adding to startup time.
 */
function buildDindSidecar(opts: {
  image: string;
  cpuLimit: string;
  memoryLimit: string;
}): k8s.V1Container {
  // restartPolicy: "Always" on an init container is the native sidecar
  // pattern (k8s 1.29 GA, 1.28 beta). The @kubernetes/client-node
  // V1Container type predates this addition, so we declare an intersection
  // type that adds the field instead of any-casting the whole container.
  type SidecarContainer = k8s.V1Container & { restartPolicy?: string };
  const sidecar: SidecarContainer = {
    name: "dind",
    image: opts.image,
    imagePullPolicy: "IfNotPresent",
    // `--group=1000` makes dockerd create /var/run/docker.sock with group 1000
    // (mode 0660 root:1000). The main agent container runs as uid 1000 with
    // the pod's primary runAsGroup=1000, so without this it can't connect to
    // the socket (which dockerd otherwise creates root:root mode 0660).
    // BLO-5492.
    args: ["dockerd", "--host=unix:///var/run/docker.sock", "--storage-driver=overlay2", "--group=1000"],
    securityContext: { privileged: true, runAsUser: 0, runAsNonRoot: false },
    env: [{ name: "DOCKER_TLS_CERTDIR", value: "" }],
    resources: {
      requests: { cpu: "100m", memory: "256Mi" },
      limits: { cpu: opts.cpuLimit, memory: opts.memoryLimit },
    },
    volumeMounts: [
      { name: "docker-graph", mountPath: "/var/lib/docker" },
      { name: "docker-sock", mountPath: "/var/run" },
    ],
    restartPolicy: "Always",
  };
  return sidecar;
}

/**
 * Shell snippet the main container prepends to its command when the DinD
 * sidecar is enabled. Polls for /var/run/docker.sock to appear (sidecar
 * dockerd needs ~5–15 s to come up) and bails out if it never does, so
 * agent runs never silently proceed without docker available.
 */
const DIND_WAIT_PREAMBLE =
  `i=0; while [ ! -S /var/run/docker.sock ] && [ $i -lt 60 ]; do sleep 0.5; i=$((i+1)); done; ` +
  `if [ ! -S /var/run/docker.sock ]; then echo "dind sidecar socket /var/run/docker.sock never appeared after 30s" >&2; exit 1; fi`;

/**
 * PEN-6275: operator-controlled allowlist of ServiceAccount names an agent Job
 * pod may run as. Same env var and parser as claude_k8s and opencode_k8s. The
 * pod inherits automountServiceAccountToken from the account it names, so an
 * unchecked name mounts that account's RBAC. Unset means not enforced; when set,
 * a pod naming no account is checked as `default`.
 */
export const SERVICE_ACCOUNT_ALLOWLIST_ENV = "PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES";

const IMPLICIT_SERVICE_ACCOUNT_NAME = "default";

/**
 * Parse the allowlist env var. Returns `null` for "no allowlist configured"
 * and a non-empty Set otherwise — the two are different dispositions, so they
 * get different types rather than an empty Set standing for both. An empty or
 * whitespace-only value parses to `null`.
 *
 * Exported for unit tests.
 */
export function parseServiceAccountAllowlist(raw: string | null | undefined): Set<string> | null {
  const names = (raw ?? "")
    .split(/[\s,]+/)
    .map((name) => name.trim())
    .filter(Boolean);
  return names.length > 0 ? new Set(names) : null;
}

/** Resolve the Job pod's ServiceAccount name, refusing one the allowlist does not admit. */
export function resolveServiceAccountName(config: Record<string, unknown>): string | undefined {
  const raw = asString(config.serviceAccountName, "");
  const rendered = raw || undefined;
  const allowlist = parseServiceAccountAllowlist(process.env[SERVICE_ACCOUNT_ALLOWLIST_ENV]);
  if (!allowlist) return rendered;
  const effective = raw.trim() || IMPLICIT_SERVICE_ACCOUNT_NAME;
  if (!allowlist.has(effective)) {
    throw new Error(
      `codex_k8s: refusing to build a Job pod running as ServiceAccount "${effective}" — it is not in ${SERVICE_ACCOUNT_ALLOWLIST_ENV} (${[...allowlist].sort().join(", ")}). `
        + "The pod inherits automountServiceAccountToken from the ServiceAccount it NAMES, so naming a sibling account in this namespace does not relabel the pod — it mounts that account's RBAC. "
        + (raw.trim()
          ? ""
          : `This agent names no serviceAccountName, so the pod would run as the namespace's "${IMPLICIT_SERVICE_ACCOUNT_NAME}" ServiceAccount, which is an identity like any other and is not implicitly exempt. `)
        + "Either correct the value for this agent, or add this name to the allowlist on the paperclip Deployment once someone has decided the identity is appropriate for agent runs (PEN-6275).",
    );
  }
  return rendered;
}

/**
 * `enableDocker` can be set through agent and issue config, but it hands the run
 * a privileged Docker daemon, which no mount list can contain. So it is the
 * deployment's choice, not the agent's.
 */
export const ALLOW_DOCKER_ENV = "PAPERCLIP_CODEX_K8S_ALLOW_DOCKER";

export function buildJobManifest(input: JobBuildInput): JobBuildResult {
  const { ctx, selfPod } = input;
  const { runId, agent, runtime, config: rawConfig, context, onLog } = ctx;
  const warnLabel = (msg: string) => void onLog("stderr", msg).catch(() => {});
  const config = parseObject(rawConfig);
  const isolation = input.isolation ?? readRunIsolationDescriptor(ctx, config);

  // These become path components, labels and names.
  const companyId = agent.companyId;
  const agentId = agent.id;
  assertSafePathComponent("companyId", companyId);
  assertSafePathComponent("agentId", agentId);
  assertSafePathComponent("runId", runId);

  const namespace = asString(config.namespace, "") || selfPod.namespace;
  const serviceAccountName = resolveServiceAccountName(config);
  const image = asString(config.image, "") || selfPod.image;
  const enableDocker = asBoolean(config.enableDocker, false);
  if (enableDocker && process.env[ALLOW_DOCKER_ENV] !== "true") {
    throw new Error(
      `codex_k8s: refusing enableDocker. Its privileged sidecar can reach the node, and through it data the pod does not mount. ` +
        `An operator can allow it by setting ${ALLOW_DOCKER_ENV}=true on the Paperclip server.`,
    );
  }
  const dockerImage = asString(config.dockerImage, "docker:28-dind");
  const dockerCpuLimit = asString(config.dockerCpuLimit, "4");
  const dockerMemoryLimit = asString(config.dockerMemoryLimit, "8Gi");
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const ttlSeconds = asNumber(config.ttlSecondsAfterFinished, 300);
  const resources = parseObject(config.resources);
  const hasConfigKey = (key: string) => Object.prototype.hasOwnProperty.call(config, key);
  const configuredNodeSelector = parseKeyValueOrObject(config.nodeSelector);
  const nodeSelector = hasConfigKey("nodeSelector") ? configuredNodeSelector : selfPod.nodeSelector;
  const tolerations = parseTolerations(config.tolerations) ?? selfPod.tolerations;
  const extraLabels = parseKeyValueOrObject(config.labels);

  // Resolve working directory
  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const configuredCwd = asString(config.cwd, "");
  // Kubernetes resolves the container workingDir before the non-root process
  // starts. For a fresh run-scoped emptyDir that would create workspaceRoot as
  // root and prevent uid 1000 from creating its sibling HOME/session roots.
  // Start from the existing source checkout; workspaceSetup prepares and enters
  // the independent clone after the container has started as uid 1000.
  const runCwd = isolation.mode === "run"
    ? workspaceCwd || configuredCwd
    : isolation.workspaceRoot || workspaceCwd || configuredCwd;
  const workingDir = runCwd || "/paperclip";
  // The run works in its own clone and only reads the source checkout.
  const clonesWorkspace = isolation.mode === "run" && Boolean(workspaceCwd) && workspaceCwd !== isolation.workspaceRoot;

  const workspaceClaim = input.workspaceVolumeClaim ?? selfPod.pvcClaimName;
  const serverHoldsDataVolume = input.serverHoldsDataVolume ?? workspaceClaim === selfPod.pvcClaimName;
  const workspaceMountPath = input.workspaceMountPath ?? SERVER_DATA_ROOT;
  const instanceId = resolvePaperclipInstanceId();
  const ownTrees = { companyId, agentId, instanceId, mountRoot: workspaceMountPath };
  const dataPlan = workspaceClaim
    ? resolveDataMounts({
        ...ownTrees,
        isolation,
        cwd: runCwd,
        cwdReadOnly: clonesWorkspace,
        skillSources: (input.skills ?? []).map((skill) => skill.source),
      })
    : null;

  // Job naming: slug + 6-char hash for collision resistance; strip trailing hyphens
  const jobName = `agent-codex-${sanitizeForK8sName(agent.id)}-${sanitizeForK8sName(runId)}-${nameHash(agent.id, runId)}`
    .replace(/-+$/, "");

  // Models are bare Codex ids; accept the `openai/` prefix agents carry over from opencode_k8s.
  const model = asString(config.model, "").trim().replace(/^openai\//, "");

  const promptTemplate = asString(config.promptTemplate, DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE);
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
  // One flag drives both `resume <id>` and the resume-delta prompt, so the two
  // cannot disagree. A `run`-isolated Job has an empty CODEX_HOME, so nothing to resume.
  const isResuming =
    Boolean(runtimeSessionId) &&
    asBoolean(config.resumeLastSession, true) &&
    isolation.mode !== "run" &&
    (!runtimeSessionCwd || !workspaceCwd || path.posix.resolve(runtimeSessionCwd) === path.posix.resolve(workspaceCwd));
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const renderedBootstrapPrompt =
    !isResuming && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const wakePrompt = renderPaperclipWakePrompt(context.paperclipWake, { resumedSession: isResuming });
  const taskMarkdown = asString(context.paperclipTaskMarkdown, "").trim();
  const useResumeDeltaPrompt = isResuming && paperclipWakeHasResumeDeltaContent(context.paperclipWake);
  const renderedPrompt = useResumeDeltaPrompt ? "" : renderTemplate(promptTemplate, templateData);
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const instructionsContent = useResumeDeltaPrompt ? "" : input.instructionsContent?.trim() ?? "";
  const instructionsSection = instructionsContent
    ? `${instructionsContent}\n\nThe above agent instructions were loaded from ${instructionsFilePath}. ` +
      `Resolve any relative file references from ${path.posix.dirname(instructionsFilePath)}/.`
    : "";
  const prompt = joinPromptSections([
    instructionsSection,
    renderedBootstrapPrompt,
    wakePrompt,
    taskMarkdown,
    sessionHandoffNote,
    renderedPrompt,
  ]);
  const promptMetrics = {
    promptChars: prompt.length,
    instructionsChars: instructionsContent.length,
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    wakePromptChars: wakePrompt.length,
    taskMarkdownChars: taskMarkdown.length,
    sessionHandoffChars: sessionHandoffNote.length,
    heartbeatPromptChars: renderedPrompt.length,
  };

  // The pod is the sandbox boundary: Codex's own sandbox needs privileges the
  // pod drops, and there is no TTY to answer an approval. The protected `-c`
  // overrides go last so they win over `extraArgs`.
  const execArgs = buildCodexExecArgs(
    {
      ...config,
      model,
      dangerouslyBypassApprovalsAndSandbox: true,
      extraArgs: [...asStringArray(config.extraArgs), ...CODEX_PROTECTED_OVERRIDES],
    },
    { resumeSessionId: isResuming ? runtimeSessionId : null, skipGitRepoCheck: true },
  );
  const codexArgs = execArgs.args;

  // Build env vars. Sensitive literal values are returned separately so the
  // executor can create the Secret before creating the Job.
  const envSecretName = `${jobName}-env`;
  const builtEnv = buildEnvVars(
    ctx,
    selfPod,
    config,
    isolation,
    envSecretName,
    // Not the data root: that is pod-local, so a HOME there would not outlive the run.
    dataPlan ? path.posix.join(workspaceMountPath, "instances", instanceId, "workspaces", agentId) : SERVER_DATA_ROOT,
  );
  const envVars = builtEnv.envVars;
  let runtimePromptUrl: string | undefined;
  if (input.runtimePromptPath) {
    const base = new URL(selfPod.inheritedEnv.PAPERCLIP_API_URL || process.env.PAPERCLIP_API_URL || "");
    const expectedPath = `/api/heartbeat-runs/${encodeURIComponent(ctx.runId)}/runtime-prompt`;
    if (input.runtimePromptPath !== expectedPath || !["http:", "https:"].includes(base.protocol) ||
        base.username || base.password || !ctx.authToken) {
      throw new Error("Runtime prompt download requires the Paperclip API origin and a run token");
    }
    runtimePromptUrl = new URL(base.pathname.replace(/\/+$/, "") + expectedPath, base).href;
    builtEnv.sensitiveEnvData[RUNTIME_PROMPT_TOKEN] = ctx.authToken;
    builtEnv.envVars.push({
      name: RUNTIME_PROMPT_TOKEN,
      valueFrom: { secretKeyRef: { name: envSecretName, key: RUNTIME_PROMPT_TOKEN } },
    });
  }
  const envSecret: RunSecret | null = Object.keys(builtEnv.sensitiveEnvData).length > 0
    ? { name: envSecretName, namespace, data: builtEnv.sensitiveEnvData }
    : null;

  // CODEX_HOME is computed here and never taken from config: the startup command
  // empties it, so an operator-supplied path could erase unrelated data.
  const codexHome = isolation.sessionRoot
    ? path.posix.join(isolation.sessionRoot, "codex-home")
    : path.posix.join(
        workspaceMountPath,
        "instances",
        instanceId,
        "companies",
        companyId,
        "agents",
        agentId,
        isolation.keyHash ? `codex-k8s-home-${isolation.keyHash}` : "codex-k8s-home",
      );
  const setEnv = (name: string, value: string) => {
    const index = envVars.findIndex((entry) => entry.name === name);
    if (index >= 0) envVars[index] = { name, value };
    else envVars.push({ name, value });
  };
  setEnv("CODEX_HOME", codexHome);
  // SQLite state is rebuilt from the session files and does not belong on a
  // shared network filesystem.
  setEnv("CODEX_SQLITE_HOME", `${RUNTIME_CACHE_MOUNT_PATH}/codex-sqlite`);

  const files = buildCodexConfigFiles({
    providerToml: input.providerConfig.toml,
    podEnvNames: envVars.map((entry) => entry.name),
    apiBaseUrl:
      envVars.find((entry) => entry.name === "PAPERCLIP_API_URL")?.value || buildPaperclipEnv(agent).PAPERCLIP_API_URL,
    mcpServers: input.managedMcpOnly ? {} : { ...loadSharedMcpBaseline(), ...parseObject(config.mcpServers) },
    mcpGateways: input.mcpGateways ?? [],
  });
  const codexConfigSecret: RunSecret = { name: `${jobName}-codex`, namespace, data: files.data };

  // Resource defaults
  // The config form stores flat "resources.limits.memory" keys; environments
  // supply the nested object, which wins.
  const resourceSetting = (kind: "requests" | "limits", name: "cpu" | "memory", fallback: string) =>
    asString(parseObject(resources[kind])[name], "") || asString(config[`resources.${kind}.${name}`], "") || fallback;
  const containerResources: k8s.V1ResourceRequirements = {
    requests: {
      cpu: resourceSetting("requests", "cpu", "1000m"),
      memory: resourceSetting("requests", "memory", "2Gi"),
    },
    limits: {
      cpu: resourceSetting("limits", "cpu", "4000m"),
      memory: resourceSetting("limits", "memory", "8Gi"),
    },
  };

  // Labels: sanitize all values to [a-z0-9._-] max 63 chars (K8s RFC 1123)
  const labels: Record<string, string> = {
    "app.kubernetes.io/managed-by": "paperclip",
    "app.kubernetes.io/component": "agent-job",
    "paperclip.io/agent-id": sanitizeLabelValue(agent.id, warnLabel),
    "paperclip.io/run-id": sanitizeLabelValue(runId, warnLabel),
    "paperclip.io/company-id": sanitizeLabelValue(agent.companyId, warnLabel),
    "paperclip.io/adapter-type": "codex_k8s",
    "paperclip.io/isolation-mode": isolation.mode,
  };
  if (isolation.keyHash) labels["paperclip.io/isolation-key-hash"] = isolation.keyHash;
  if (isolation.sessionScope) labels["paperclip.io/session-scope"] = sanitizeLabelValue(isolation.sessionScope, warnLabel);
  const taskId = asString(context.taskId ?? context.issueId, "").trim();
  if (taskId) labels["paperclip.io/task-id"] = sanitizeLabelValue(taskId, warnLabel);
  if (runtimeSessionId) labels["paperclip.io/session-id"] = sanitizeLabelValue(runtimeSessionId, warnLabel);
  const reservedLabelKey = input.labelsFromEnvironment ? ADAPTER_LABEL_KEY : RESERVED_LABEL_KEY;
  for (const [key, value] of Object.entries(extraLabels)) {
    if (reservedLabelKey.test(key)) warnLabel(`[paperclip] Ignoring reserved Job label "${key}".\n`);
    else if (typeof value === "string") labels[key] = sanitizeLabelValue(value, warnLabel);
  }

  // Volumes
  const volumes: k8s.V1Volume[] = [
    { name: "prompt", emptyDir: {} },
    { name: RUNTIME_CACHE_VOLUME_NAME, emptyDir: { sizeLimit: RUNTIME_CACHE_SIZE_LIMIT } },
    { name: CODEX_SECRET_VOLUME_NAME, secret: { secretName: codexConfigSecret.name, optional: false } },
  ];
  const volumeMounts: k8s.V1VolumeMount[] = [
    { name: "prompt", mountPath: "/tmp/prompt" },
    { name: RUNTIME_CACHE_VOLUME_NAME, mountPath: RUNTIME_CACHE_MOUNT_PATH },
    // Read-only and outside CODEX_HOME: the agent cannot edit the hook or the pins.
    { name: CODEX_SECRET_VOLUME_NAME, mountPath: CODEX_CONFIG_DIR, readOnly: true },
  ];

  if (input.promptSecretName) {
    volumes.push({ name: "prompt-secret", secret: { secretName: input.promptSecretName } });
  }

  // Codex's sandbox is off, so these mounts are what separates companies. Only
  // the run's own trees are mounted, for reading as well as writing: see
  // data-mounts.ts. Under a custom mount path they also appear at /paperclip,
  // because git worktree pointers and saved sessions hold server-side paths.
  if (dataPlan) {
    volumes.push(
      { name: DATA_VOLUME_NAME, persistentVolumeClaim: { claimName: workspaceClaim! } },
      { name: DATA_ROOT_VOLUME_NAME, emptyDir: { sizeLimit: DATA_ROOT_SIZE_LIMIT } },
    );
    for (const root of dataRoots(workspaceMountPath)) {
      volumeMounts.push({ name: DATA_ROOT_VOLUME_NAME, mountPath: root });
      for (const mount of dataPlan.mounts) {
        volumeMounts.push({
          name: DATA_VOLUME_NAME,
          mountPath: path.posix.join(root, mount.podPath),
          subPath: mount.subPath,
          ...(mount.readOnly ? { readOnly: true } : {}),
        });
      }
    }
  }

  // Mount only agent-approved Secret volumes. The same filter is applied by
  // getSelfPodInfo(); repeat it for hand-built SelfPodInfo values.
  for (const sv of selfPod.secretVolumes) {
    if (!isAgentInheritableSecretVolume(sv.secretName)) continue;
    volumes.push({
      name: sv.volumeName,
      secret: {
        secretName: sv.secretName,
        defaultMode: sv.defaultMode,
        ...(sv.items ? { items: sv.items } : {}),
        optional: true,
      },
    });
    volumeMounts.push({
      name: sv.volumeName,
      mountPath: sv.mountPath,
      readOnly: true,
    });
  }

  // The runtime creates a missing workingDir as root, and cannot on a read-only
  // mount. Start from the mount itself unless the checkout is known to exist.
  const startDir =
    dataPlan?.cwdMountPath && (clonesWorkspace || !serverHoldsDataVolume) ? dataPlan.cwdMountPath : workingDir;
  const enterWorkspace = startDir !== workingDir && !clonesWorkspace
    ? `{ mkdir -p ${shellQuote(workingDir)} && cd ${shellQuote(workingDir)}; } || { echo "[paperclip] failed to enter the workspace" >&2; exit 1; }; `
    : "";

  // The kubelet creates a missing subPath as root, which uid 1000 could not
  // write. This container mounts the same subPaths, never the volume root, and
  // hands over the root-owned ones. It runs a fixed script in a fixed image.
  const ownDataDirs: k8s.V1Container[] = dataPlan
    ? [{
        name: "own-data-dirs",
        image: "busybox:1.36",
        imagePullPolicy: "IfNotPresent",
        command: [
          "sh",
          "-c",
          `for dir in ${dataPlan.mounts.map((_, index) => `/data/${index}`).join(" ")}; do ` +
            `[ "$(stat -c %u "$dir")" != 0 ] || chown 1000:1000 "$dir" || exit 1; done`,
        ],
        volumeMounts: dataPlan.mounts.map((mount, index) => ({
          name: DATA_VOLUME_NAME,
          mountPath: `/data/${index}`,
          subPath: mount.subPath,
        })),
        securityContext: {
          capabilities: { drop: ["ALL"], add: ["CHOWN"] },
          readOnlyRootFilesystem: true,
          runAsNonRoot: false,
          runAsUser: 0,
          allowPrivilegeEscalation: false,
        },
        resources: {
          requests: { cpu: "10m", memory: "16Mi" },
          limits: { cpu: "100m", memory: "64Mi" },
        },
      }]
    : [];

  const securityContext: k8s.V1SecurityContext = {
    capabilities: { drop: ["ALL"] },
    readOnlyRootFilesystem: false,
    runAsNonRoot: true,
    runAsUser: 1000,
    allowPrivilegeEscalation: false,
  };

  const podSecurityContext: k8s.V1PodSecurityContext = {
    runAsNonRoot: true,
    runAsUser: 1000,
    runAsGroup: 1000,
  };

  // Link company docs into the working dir for external instruction bundles (BLO-10315).
  const sharedDocsBridge =
    asString(config.instructionsBundleMode, "").trim() === "external" &&
    asString(config.instructionsRootPath, "").trim()
      ? `( [ -e docs ] || { __pcd="$(dirname "$(dirname "\${AGENT_HOME:-/nonexistent}")")/docs"; [ -n "$(ls -A "$__pcd" 2>/dev/null)" ] && ln -sfn "$__pcd" docs; } ) 2>/dev/null || true; `
      : "";
  const isolatedRuntimePrep = isIsolatedRunMode(isolation.mode)
    ? `mkdir -p ${[isolation.homeRoot, isolation.sessionRoot, isolation.cacheRoot, isolation.tmpRoot, isolation.workspaceRoot]
        .filter((p): p is string => Boolean(p))
        .map(shellQuote)
        .join(" ")} || { echo "[paperclip] failed to prepare isolated runtime roots" >&2; exit 1; }; `
    : "";
  const workspaceSetup = clonesWorkspace
    ? `{ ${[
        `if git -C ${shellQuote(workspaceCwd)} rev-parse --verify HEAD >/dev/null 2>&1; then`,
        `${[
          `source_head=$(git -C ${shellQuote(workspaceCwd)} rev-parse HEAD)`,
          `rm -rf ${shellQuote(isolation.workspaceRoot!)}`,
          // Share only immutable Git objects; refs, index, locks, and worktree are run-owned.
          `git clone --shared --no-checkout -- ${shellQuote(workspaceCwd)} ${shellQuote(isolation.workspaceRoot!)}`,
          `git -C ${shellQuote(isolation.workspaceRoot!)} checkout --detach "$source_head"`,
        ].join(" && ")};`,
        // Issue-scoped review/monitor wakes can start from the generic per-agent
        // fallback directory, which intentionally is not a repository. Give the
        // run a private empty cwd; the agent can inspect external state or clone
        // a target repository without sharing mutable workspace state.
        `else rm -rf ${shellQuote(isolation.workspaceRoot!)} && mkdir -p ${shellQuote(isolation.workspaceRoot!)};`,
        `fi && cd ${shellQuote(isolation.workspaceRoot!)}`,
      ].join(" ")}; } || { echo "[paperclip] failed to prepare isolated workspace" >&2; exit 1; }; `
    : "";
  // PEN-3329. The docs an agent's instructions name are not in its workspace. Nothing on
  // the server writes them there for this adapter, so this adds the declared set in every
  // mode, after `workspaceSetup` where there is a clone.
  //
  // This does NOT replace `sharedDocsBridge` above, and the two are not redundant. That
  // one symlinks a whole company `docs/` directory in, and does nothing at all when a
  // `docs/` already exists — which is every project repo that ships its own docs, i.e.
  // exactly the case where the materialized company docs are missing and the tracked
  // ones are not. This copies the declared files individually and skips only the
  // individual paths that are already present, so the two compose: the bridge keeps
  // covering repos with no `docs/` of their own, this covers the rest.
  //
  // THE BRIDGE MUST RUN FIRST, and `baseMainCommand` orders it that way. Both halves of
  // that sentence are load-bearing and the opposite order silently loses documents:
  //
  //   * Bridge first, overlay second — on a repo with no `docs/`, the bridge links the
  //     whole company directory in and the overlay then finds every declared path already
  //     present and copies nothing. The bridge's coverage is strictly wider, because it
  //     serves docs referenced only from inside another doc, which never appear in the
  //     declared set.
  //   * Overlay first, bridge second — the overlay's `mkdir -p "$(dirname …)"` creates a
  //     real `docs/`, and the bridge's own guard is `[ -e docs ] || ln -sfn …`, so the
  //     bridge then never fires. The repo ends up with only the declared subset, and the
  //     transitively-referenced company docs are gone with nothing logged. That was the
  //     shape this PR shipped at `3d01f3e3` and Ally caught it on review.
  //
  // The overlay refuses to write through a symlinked ancestor (see `shared-doc-overlay.ts`),
  // which is what keeps bridge-first safe: a declared doc that is absent even from the
  // company directory is reported, not `cp`-ed through the link into shared storage.
  const sharedDocOverlay = parseSharedDocOverlay(context.paperclipSharedDocs);
  // The bodies travel with the Job, so delivery does not depend on what the pod mounts.
  const sharedDocProjection = sharedDocOverlay ? buildSharedDocSecretProjection(sharedDocOverlay) : null;
  let sharedDocsSecret: RunSecret | null = null;
  if (sharedDocProjection) {
    const sharedDocsSecretName = `${jobName}-shared-docs`;
    sharedDocsSecret = { name: sharedDocsSecretName, namespace, data: sharedDocProjection.data };
    volumes.push({
      name: SHARED_DOC_SECRET_VOLUME_NAME,
      // `items` restores `docs/<name>.md` from the positional keys, so the mount has the
      // same shape the copy loop expects and the loop needs no per-path knowledge of the
      // staging scheme. `optional: false` — a Secret that failed to create must surface
      // as a pod that cannot start, not as a run that silently reads no documentation.
      secret: { secretName: sharedDocsSecretName, optional: false, items: sharedDocProjection.items },
    });
    volumeMounts.push({
      name: SHARED_DOC_SECRET_VOLUME_NAME,
      mountPath: SHARED_DOC_SECRET_MOUNT_PATH,
      readOnly: true,
    });
  }
  const sharedDocOverlaySetup = sharedDocOverlay
    ? `${buildSharedDocOverlayShell({
        overlay: sharedDocOverlay,
        workspaceRoot: clonesWorkspace ? isolation.workspaceRoot! : workingDir,
        quote: shellQuote,
        ...(sharedDocProjection ? { sourceDir: SHARED_DOC_SECRET_MOUNT_PATH } : {}),
      })}; `
    : "";

  // Only `sessions/` (resume) survives between runs. Everything else a previous
  // run could have planted there changes how Codex starts: `.env` overrides
  // PATH, and config.toml, hooks.json, plugins or auth.json change behaviour.
  const hiddenSkills = new Set(dataPlan?.hiddenSkillSources);
  const skillLinks = (input.skills ?? [])
    .filter((skill) => !hiddenSkills.has(skill.source))
    .filter((skill) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skill.runtimeName) && path.posix.isAbsolute(skill.source))
    .map((skill) => `ln -sfn ${shellQuote(skill.source)} ${shellQuote(path.posix.join(codexHome, "skills", skill.runtimeName))}`);
  const home = shellQuote(codexHome);
  const codexHomeSetup =
    `{ mkdir -p ${home} "$CODEX_SQLITE_HOME" && [ ! -L ${home} ] && ` +
    `find ${home} -mindepth 1 -maxdepth 1 ! -name sessions -exec rm -rf -- {} + && ` +
    `mkdir -p ${shellQuote(path.posix.join(codexHome, "skills"))}; } || { echo "[paperclip] failed to prepare CODEX_HOME" >&2; exit 1; }; ` +
    (skillLinks.length > 0 ? `${skillLinks.join("; ")}; ` : "");

  const imageWrapperPreflight = buildImageWrapperPreflightShell();
  const prePushHookPreflight = buildPrePushHookPreflightShell({ dataMountPath: workspaceMountPath });
  const codexCommand = ["codex", ...codexArgs.map(shellQuote)].join(" ");
  // No tee to the data volume: the adapter streams the container log, so there
  // is no unredacted copy of the transcript left on shared storage.
  // The env-dump guard is a node hook and Codex runs the command anyway if the
  // hook cannot start, so refuse to launch without its interpreter.
  const baseMainCommand = `set -o pipefail; [ -x ${CODEX_HOOK_NODE} ] || { echo "[paperclip] ${CODEX_HOOK_NODE} missing; refusing to run without the env guard" >&2; exit 1; }; ${imageWrapperPreflight}; ${prePushHookPreflight}; ${isolatedRuntimePrep}${enterWorkspace}${workspaceSetup}${sharedDocsBridge}${sharedDocOverlaySetup}${codexHomeSetup}cat /tmp/prompt/prompt.txt | ${codexCommand}`;

  // Redirect Chrome's BrowserMetrics spool off the shared CephFS HOME to the
  // main container's per-pod runtime-cache emptyDir. The
  // agent-browser designer tool launches system Chrome with the default
  // $HOME/.config/google-chrome profile; on headless Chrome's unclean shutdown
  // its ~4MiB BrowserMetrics-*.pma buffers are never reaped and accumulated to
  // 42GiB on the shared PVC, walling the agent fleet at workspace setup with
  // EDQUOT (BLO-10699). Only BrowserMetrics is redirected — the rest of the
  // profile (claude.ai/design auth + cookies) stays persistent. Best-effort
  // and idempotent: never fails the run, skipped when already a symlink.
  const CHROME_METRICS_REDIRECT =
    `mkdir -p "$HOME/.config/google-chrome" ${RUNTIME_CACHE_MOUNT_PATH}/chrome-browser-metrics 2>/dev/null; ` +
    `{ [ -L "$HOME/.config/google-chrome/BrowserMetrics" ] || { rm -rf "$HOME/.config/google-chrome/BrowserMetrics"; ln -sfn ${RUNTIME_CACHE_MOUNT_PATH}/chrome-browser-metrics "$HOME/.config/google-chrome/BrowserMetrics"; }; } 2>/dev/null || true`;
  // When the DinD sidecar is wired in, prepend the wait-for-socket loop
  // so the agent never starts before dockerd is listening on the shared
  // unix socket.
  const mainCommand = enableDocker
    ? `${CHROME_METRICS_REDIRECT}; ${DIND_WAIT_PREAMBLE}; ${baseMainCommand}`
    : `${CHROME_METRICS_REDIRECT}; ${baseMainCommand}`;

  // Wire the DinD sidecar's shared volumes + DOCKER_HOST env into the main
  // container. Done after volumes/volumeMounts/envVars are otherwise built
  // so this is a single localized change, easy to remove if we later move
  // dockerd to a dedicated pod.
  if (enableDocker) {
    volumes.push(
      { name: "docker-graph", emptyDir: {} },
      { name: "docker-sock", emptyDir: {} },
    );
    volumeMounts.push({ name: "docker-sock", mountPath: "/var/run" });
    envVars.push({ name: "DOCKER_HOST", value: "unix:///var/run/docker.sock" });
  }

  const job: k8s.V1Job = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: jobName,
      namespace,
      labels,
      annotations: {
        "paperclip.io/adapter-type": "codex_k8s",
        "paperclip.io/agent-name": agent.name,
      },
    },
    spec: {
      backoffLimit: 0,
      ...(timeoutSec > 0 ? { activeDeadlineSeconds: timeoutSec } : {}),
      ttlSecondsAfterFinished: ttlSeconds,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: "Never",
          serviceAccountName,
          securityContext: podSecurityContext,
          ...(selfPod.imagePullSecrets.length > 0 ? { imagePullSecrets: selfPod.imagePullSecrets } : {}),
          ...(selfPod.dnsConfig ? { dnsConfig: selfPod.dnsConfig } : {}),
          ...(Object.keys(nodeSelector).length > 0 ? { nodeSelector: nodeSelector as Record<string, string> } : {}),
          ...(tolerations.length > 0 ? { tolerations: tolerations as k8s.V1Toleration[] } : {}),
          initContainers: [
            // First: every later container writes to these directories.
            ...ownDataDirs,
            (() => {
              const initEnv: k8s.V1EnvVar[] = runtimePromptUrl
                ? [
                    { name: "PAPERCLIP_RUNTIME_PROMPT_URL", value: runtimePromptUrl },
                    { name: RUNTIME_PROMPT_TOKEN, valueFrom: { secretKeyRef: { name: envSecretName, key: RUNTIME_PROMPT_TOKEN } } },
                  ]
                : input.promptSecretName
                ? []
                : [{ name: "PROMPT_CONTENT", value: prompt }];
              const writePrompt = input.promptSecretName
                ? input.promptSecretGzip
                  ? "gzip -dc /tmp/prompt-secret/prompt.gz > /tmp/prompt/prompt.txt"
                  : "cp /tmp/prompt-secret/prompt /tmp/prompt/prompt.txt"
                : `printf '%s' \"$PROMPT_CONTENT\" > /tmp/prompt/prompt.txt`;
              const initVolumeMounts: k8s.V1VolumeMount[] = [{ name: "prompt", mountPath: "/tmp/prompt" }];
              if (input.promptSecretName) {
                initVolumeMounts.push({ name: "prompt-secret", mountPath: "/tmp/prompt-secret", readOnly: true });
              }
              const initContainer: k8s.V1Container = {
                name: "write-prompt",
                image: runtimePromptUrl ? selfPod.image : "busybox:1.36",
                imagePullPolicy: "IfNotPresent",
                command: runtimePromptUrl ? ["node", "-e", DOWNLOAD_RUNTIME_PROMPT] : ["sh", "-c", writePrompt],
                ...(initEnv.length > 0 ? { env: initEnv } : {}),
                volumeMounts: initVolumeMounts,
                securityContext,
                resources: {
                  requests: { cpu: "10m", memory: "16Mi" },
                  limits: { cpu: "100m", memory: runtimePromptUrl ? "128Mi" : "64Mi" },
                },
              };
              return initContainer;
            })(),
            ...(enableDocker
              ? [buildDindSidecar({ image: dockerImage, cpuLimit: dockerCpuLimit, memoryLimit: dockerMemoryLimit })]
              : []),
          ],
          containers: [
            {
              name: "codex",
              image,
              imagePullPolicy: asString(config.imagePullPolicy, "IfNotPresent"),
              workingDir: startDir,
              command: ["sh", "-c", mainCommand],
              env: envVars,
              ...(selfPod.inheritedEnvFrom.filter((source) => {
                const refName = source.secretRef?.name ?? source.configMapRef?.name;
                return typeof refName === "string" && isAgentInheritableEnvFromRef(refName);
              }).length > 0
                ? {
                    envFrom: selfPod.inheritedEnvFrom.filter((source) => {
                      const refName = source.secretRef?.name ?? source.configMapRef?.name;
                      return typeof refName === "string" && isAgentInheritableEnvFromRef(refName);
                    }),
                  }
                : {}),
              volumeMounts,
              securityContext,
              resources: containerResources,
            },
          ],
          volumes,
        },
      },
    },
  };

  const podSpec = job.spec?.template.spec;
  if (!podSpec) throw new Error("codex_k8s: generated Job is missing a pod spec");
  const literalSensitiveNames = findLiteralSensitiveEnvVarsInPodSpec(podSpec);
  if (literalSensitiveNames.length > 0) {
    throw new Error(
      `codex_k8s: refusing to build Job manifest - sensitive-named env var(s) would be injected as a literal value instead of secretKeyRef: ${literalSensitiveNames.join(", ")}`,
    );
  }
  const serverOnlyNames = findServerOnlyEnvVarsInPodSpec(podSpec);
  if (serverOnlyNames.length > 0) {
    throw new Error(
      `codex_k8s: refusing to build Job manifest - server-only credential env var(s) would be propagated to the agent pod: ${serverOnlyNames.join(", ")}`,
    );
  }

  return {
    job,
    jobName,
    namespace,
    prompt,
    codexArgs,
    resumeSessionId: isResuming ? runtimeSessionId : null,
    codexHome,
    commandNotes: [
      ...input.providerConfig.notes,
      ...files.notes,
      ...(execArgs.fastModeIgnoredReason ? [execArgs.fastModeIgnoredReason] : []),
      ...[...hiddenSkills].map((source) => `Skill source not linked, it is outside the directories this agent may read: ${source}`),
    ],
    promptMetrics,
    envSecret,
    codexConfigSecret,
    sharedDocsSecret,
    dataMounts: (dataPlan ?? resolveDataMounts({ ...ownTrees, isolation: SHARED_RUN_ISOLATION })).mounts,
  };
}

/** Return server-only env names present in any generated pod container. */
export function findServerOnlyEnvVarsInPodSpec(podSpec: k8s.V1PodSpec): string[] {
  const containers: k8s.V1Container[] = [
    ...(podSpec.initContainers ?? []),
    ...(podSpec.containers ?? []),
    ...((podSpec.ephemeralContainers ?? []) as unknown as k8s.V1Container[]),
  ];
  return containers.flatMap((container) =>
    (container.env ?? [])
      .filter((entry) => entry.name && SERVER_ONLY_ENV_DENY.has(entry.name))
      .map((entry) => `${container.name || "<unnamed>"}/${entry.name}`),
  );
}
