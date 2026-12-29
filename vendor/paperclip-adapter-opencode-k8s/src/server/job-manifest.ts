import { createHash } from "crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { buildImageWrapperPreflightShell, buildOpencodeRuntimeShell, buildPrePushHookPreflightShell, IMAGE_WRAPPER_BIN_DIR, resolveOpencodeVersion } from "./runtime-pin.js";
import type * as k8s from "@kubernetes/client-node";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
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
} from "@paperclipai/adapter-utils/server-utils";
import type { SelfPodInfo } from "./k8s-client.js";
import {
  bundleRoot,
  dataInstanceId,
  dataRoots,
  podLogDir,
  resolveDataMounts,
  resolveExternalBundle,
  SERVER_DATA_ROOT,
  type DataMount,
  type ExternalBundle,
} from "./data-mounts.js";
import { buildEnvGuardPluginCleanupShell, buildEnvGuardPluginSetupShell } from "./env-guard-plugin.js";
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
 * Path to the project-scope .mcp.json that paperclip's helm-chart seed-init
 * writes on every pod start (claude-style schema). The opencode adapter
 * runs inside the paperclip StatefulSet pod, which mounts the same
 * /paperclip PVC the Job pods will mount, so reading this path here gives
 * us the same baseline the claude_k8s adapter uses. We translate it into
 * opencode's `mcp` schema (different from claude's `mcpServers`) and ship
 * it via OPENCODE_CONFIG.
 */
const SHARED_MCP_BASELINE_PATH = "/paperclip/.mcp.json";

function loadSharedMcpBaseline(): Record<string, unknown> {
  try {
    const raw = readFileSync(SHARED_MCP_BASELINE_PATH, "utf8");
    const parsed = JSON.parse(raw) as { mcpServers?: unknown };
    if (parsed && typeof parsed === "object" && parsed.mcpServers && typeof parsed.mcpServers === "object") {
      return parsed.mcpServers as Record<string, unknown>;
    }
  } catch {
    // Missing / unreadable / malformed baseline → start from empty.
  }
  return {};
}

/**
 * Translate one MCP server entry from claude's .mcp.json schema into
 * opencode's opencode.json `mcp` schema. The two schemas express the
 * same intent with different field names:
 *   claude  {command: "X", args: [...], env: {...}}
 *     -> opencode {type: "local", command: ["X", ...args], environment: {...}}
 *   claude  {type: "http", url: "...", headers: {...}} / {type: "sse", url: "..."}
 *     -> opencode {type: "remote", url: "...", headers: {...}}
 * SSE entries are emitted as remote — opencode's MCP client may surface a
 * per-server transport error if it can't negotiate SSE; the rest of the
 * fleet stays usable.
 *
 * Already-opencode-shaped entries (have `type: "local" | "remote"`) pass
 * through unchanged so per-agent adapterConfig.mcpServers can be authored
 * directly in opencode's native schema when the operator prefers it.
 */
function translateMcpEntryToOpencode(spec: unknown): Record<string, unknown> | null {
  if (!spec || typeof spec !== "object") return null;
  const s = spec as Record<string, unknown>;
  if (s.type === "local" || s.type === "remote") {
    return s;
  }
  if (typeof s.command === "string") {
    const args = Array.isArray(s.args) ? (s.args as unknown[]).filter((x): x is string => typeof x === "string") : [];
    const out: Record<string, unknown> = {
      type: "local",
      command: [s.command as string, ...args],
    };
    if (s.env && typeof s.env === "object") out.environment = s.env;
    return out;
  }
  if (typeof s.url === "string") {
    const out: Record<string, unknown> = { type: "remote", url: s.url };
    if (s.headers && typeof s.headers === "object" && !Array.isArray(s.headers)) out.headers = s.headers;
    return out;
  }
  return null;
}

function buildOpencodeMcpSection(merged: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(merged)) {
    const translated = translateMcpEntryToOpencode(raw);
    if (translated) out[name] = translated;
  }
  return out;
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
const { copyFileSync, createWriteStream, rmSync } = require("node:fs");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setTimeout: delay } = require("node:timers/promises");
if (process.argv[1] === "copy-mcp") {
  copyFileSync("/tmp/mcp-secret/opencode.json", "/tmp/prompt/opencode.json");
}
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

const RUNTIME_CACHE_VOLUME_NAME = "runtime-cache";
const RUNTIME_CACHE_MOUNT_PATH = "/runtime-cache";

// PEN-3713/PEN-3732/PEN-3925. Where the paperclip agent image installs the
// root-owned GitHub egress wrappers (Dockerfile `COPY docker/github-wrappers/`).
// Declared once, in runtime-pin.ts, and imported here: that bootstrap keys its
// own PATH ordering off the same directory (PEN-3925), so a value declared in
// both places could drift into a PATH entry no image carries. Must match
// `paperclip.imageWrapperBinDir` in the chart and the identical constant in the
// claude_k8s adapter.
// Only used when the merged env carries no PATH at all; see the prepend below.
const GITHUB_WRAPPER_FALLBACK_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const RUNTIME_CACHE_SIZE_LIMIT = "20Gi";
const DATA_VOLUME_NAME = "data";
/** Pod-local directory at the data root. The run's own trees are mounted inside it. */
const DATA_ROOT_VOLUME_NAME = "data-root";
const DATA_ROOT_SIZE_LIMIT = "20Gi";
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
  // them: pointing them at an empty per-job dir would leave the rustup proxies
  // with no toolchain on an image that ships no Rust.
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

export function buildPodLogPath(companyId: string, agentId: string, runId: string): string {
  return `${SERVER_DATA_ROOT}/${podLogDir(dataInstanceId(), companyId, agentId)}/${runId}.pod.ndjson`;
}

function buildIsolatedPodLogPath(isolation: RunIsolationDescriptor, runId: string): string | null {
  if (!isIsolatedRunMode(isolation.mode) || !isolation.cacheRoot || isolation.storage.cache === "ephemeral") return null;
  return path.posix.join(isolation.cacheRoot, "run-logs", `${runId}.pod.ndjson`);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

const SUPPORTED_PENSTOCK_PROVIDERS = new Set(["anthropic", "openai"]);
const PONYTAIL_MODES = new Set(["off", "lite", "full", "ultra"]);

export function validatePenstockProvider(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("PENSTOCK_PROVIDER must be anthropic or openai");
  }
  const value = raw.trim().toLowerCase();
  if (!SUPPORTED_PENSTOCK_PROVIDERS.has(value)) {
    throw new Error("PENSTOCK_PROVIDER must be anthropic or openai");
  }
  return value;
}

/** Validate a launcher executable; this field is never a shell fragment. */
export function validateAgentCommand(raw: unknown, fallback = "opencode"): string {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") throw new Error("agentCommand must name one executable");
  const value = raw.trim();
  if (!value || !/^[A-Za-z0-9._/-]+$/.test(value)) {
    throw new Error("agentCommand must name one executable without arguments or shell metacharacters");
  }
  return value;
}

export function validatePonytailPluginPath(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw new Error("ponytailPluginPath must be an absolute .mjs file path");
  const value = raw.trim();
  if (
    !value ||
    !path.posix.isAbsolute(value) ||
    !value.endsWith(".mjs") ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error("ponytailPluginPath must be an absolute .mjs file path without control characters");
  }
  return value;
}

export function validatePonytailDefaultMode(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw new Error("ponytailDefaultMode must be off, lite, full, or ultra");
  const value = raw.trim().toLowerCase();
  if (!PONYTAIL_MODES.has(value)) throw new Error("ponytailDefaultMode must be off, lite, full, or ultra");
  return value;
}

function hasExplicitEnvName(
  name: string,
  envConfig: Record<string, unknown>,
  inheritedEnv: Record<string, string>,
  inheritedEnvValueFrom: k8s.V1EnvVar[],
): boolean {
  return Object.prototype.hasOwnProperty.call(envConfig, name) ||
    Object.prototype.hasOwnProperty.call(inheritedEnv, name) ||
    inheritedEnvValueFrom.some((entry) => entry.name === name);
}

export interface JobBuildInput {
  ctx: AdapterExecutionContext;
  selfPod: SelfPodInfo;
  /** Content of the agent's instructions file (e.g. AGENTS.md), prepended to the prompt. */
  instructionsContent?: string;
  /** Concatenated content of desired skill markdown files, prepended after instructions. */
  skillsBundleContent?: string;
  /**
   * When set, the prompt is stored in this K8s Secret (already created by the caller)
   * and the init container mounts and decompresses it instead of using an env var.
   * Used for prompts above LARGE_PROMPT_THRESHOLD_BYTES on older hosts.
   */
  promptSecretName?: string;
  /** Private run prompt staged by the Paperclip host. */
  runtimePromptPath?: string;
  /** Read the gzip-encoded Secret key instead of the plain prompt key. */
  promptSecretGzip?: boolean;
  /**
   * Claim name of the dedicated agent DB PVC (dedicated_pvc mode) or null for ephemeral emptyDir.
   * When provided (string or null), mounts /opencode-db and sets OPENCODE_DB=/opencode-db.
   * When undefined, no opencode-db volume is added.
   *
   * Mutually exclusive with `agentDbWorkspaceSubPath` — pass at most one.
   */
  agentDbClaimName?: string | null;
  /**
   * workspace_subpath mode: mount /opencode-db on the existing workspace
   * (`data`) PVC at this subPath. Caller supplies the full relative path
   * (e.g. `.opencode-db/<companyId>/<agentId>/<sanitized-taskKey>`); the
   * kubelet creates the directory lazily on first write.
   *
   * Use a per-(agent, taskKey) path so concurrent runs of the same agent on
   * different tasks each get their own SQLite file — the heartbeat scheduler
   * already serializes runs per (agent, task), so this gives single-writer
   * semantics on each opencode.db without needing RWX storage.
   *
   * Mutually exclusive with `agentDbClaimName`. When both are undefined, no
   * opencode-db volume is added (legacy behavior).
   */
  agentDbWorkspaceSubPath?: string;
  /**
   * Phase E.2: workspace PVC claim name supplied by a paperclip k8s execution
   * target's environment config. When set, overrides `selfPod.pvcClaimName`
   * for the workspace `data` volume. When unset, falls back to selfPod.
   */
  workspaceVolumeClaim?: string;
  /**
   * Phase E.2: workspace mount path supplied by a paperclip k8s execution
   * target's environment config. Defaults to `/paperclip` when unset.
   */
  workspaceMountPath?: string;
  /** The Job's claim is the volume the server itself mounts. Defaults to comparing claim names. */
  serverHoldsDataVolume?: boolean;
  /** The located external instructions bundle. Defaults to the path in the config. */
  externalBundle?: ExternalBundle | null;
  isolation?: RunIsolationDescriptor;
}

export interface JobBuildResult {
  job: k8s.V1Job;
  jobName: string;
  namespace: string;
  prompt: string;
  opencodeArgs: string[];
  promptMetrics: Record<string, number>;
  podLogPath: string;
  /** Pinned OpenCode version the Job bootstraps onto the data PVC, or ""
   *  when adapterConfig.opencodeVersion is "image" (use the bundled binary). */
  opencodeVersion: string;
  /** Sensitive literal env values staged in a per-run Secret. */
  envSecret: EnvSecret | null;
  /** MCP-bearing OpenCode config staged in a per-run Secret. */
  mcpConfigSecret: McpConfigSecret | null;
  /** Shared-doc bodies staged as a Secret volume; same lifecycle as the others. */
  sharedDocsSecret: SharedDocsSecret | null;
  /** The parts of the data volume this run may see. Mounted when there is a claim. */
  dataMounts: DataMount[];
}

export interface EnvSecret {
  name: string;
  namespace: string;
  data: Record<string, string>;
}

/**
 * OpenCode's merged config can contain remote MCP authorization headers and
 * local-server environment values. Keep that entire override out of the Job
 * manifest and deliver it through a short-lived Secret-backed volume.
 */
export interface McpConfigSecret {
  name: string;
  namespace: string;
  data: Record<string, string>;
}

/** Non-null whenever the server carried shared-doc bodies for this run.
 *  The documents an agent's AGENTS.md tells it to read cannot reach a
 *  run-isolated pod as a path — the execution workspace is deliberately not
 *  in that pod's mount set — so the bodies are staged as a Secret volume and
 *  projected back to their repo-relative layout (PEN-3329). Not credential
 *  material; a Secret is used for the same reason mcp.json is, namely that it
 *  is the one delivery channel here that is bounded, cleaned up with the run,
 *  and independent of which host paths the pod happens to mount. Same
 *  lifecycle as promptSecret: the caller creates it before the Job and cleans
 *  it up after. */
export interface SharedDocsSecret {
  name: string;
  namespace: string;
  data: Record<string, string>;
}

const SENSITIVE_ENV_NAME_RE = /(TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL|AUTH)/i;

export function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_ENV_NAME_RE.test(name);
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

  // AGENT_HOME resolution.
  //
  // The agent's instructions (AGENTS.md) point at companion files via
  // `$AGENT_HOME/HEARTBEAT.md`, `$AGENT_HOME/SOUL.md`, `$AGENT_HOME/TOOLS.md`,
  // and `$AGENT_HOME/skills/*.md`. For an "external" instructions bundle the
  // server materializes that whole tree into `instructionsRootPath` (a stable
  // per-agent dir), NOT into the per-task workspace. If AGENT_HOME stays
  // pointed at the workspace (which only ever holds repo checkouts), every
  // `Read $AGENT_HOME/HEARTBEAT.md` the agent performs hits "File not found"
  // and the run dies before doing useful work — the failure mode that kept
  // opencode_k8s agents with an external bundle at 100% failure while
  // claude_k8s agents (whose AGENT_HOME already IS the bundle dir) worked.
  // Point AGENT_HOME at the bundle root so the companions resolve, mirroring
  // claude_k8s. Falls back to the server-provided workspace agentHome when no
  // external bundle is configured (single-file / legacy agents — unchanged).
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

  // Build/package/temp state is always disposable writable cache. OpenCode's
  // config/data/state carry resumable session metadata, so durable workspace
  // descriptors route those XDG roots to sessionRoot while run/shared modes
  // retain writable ephemeral paths.
  const cacheMountPath = isolation.cacheRoot ?? RUNTIME_CACHE_MOUNT_PATH;
  for (const [key, leaf] of Object.entries(AGENT_CACHE_ENV_LEAVES)) {
    merged[key] = `${cacheMountPath}/${leaf}`;
  }
  const sessionMountPath = isolation.sessionRoot ?? cacheMountPath;
  for (const [key, leaf] of Object.entries(AGENT_SESSION_ENV_LEAVES)) {
    merged[key] = `${sessionMountPath}/${leaf}`;
  }

  // OpenCode-specific: prevent project config pollution, always set after user overrides
  merged.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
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


  // PEN-3713/PEN-2527/PEN-3732: keep the root-owned GitHub egress wrappers
  // ahead of the image CLIs on the agent's PATH, whatever PATH it ended up
  // with. This mirrors the identical block in the claude_k8s adapter; the two
  // adapters are the only K8s execution targets, so a fix in one leaves the
  // other resolving the agent-writable PVC wrappers.
  //
  // The chart validates this invariant at render time ("paperclip.runtimePath"
  // fails the render if a wrapper directory is missing or lands after
  // /usr/bin), but that guard only reaches the long-lived server and api
  // containers. An agent Job's PATH is whatever layer 3 inherited or layer 4
  // (`adapterConfig.env.PATH`, an operator-set database value) overwrote — see
  // the merge above, which applies no shape check to any key. Measured
  // 2026-10-02 on a live agent pod: PATH began with an agent-writable PVC
  // directory and did not contain the wrapper directory at all, so `git`
  // resolved straight to /usr/bin/git and PEN-3156's wrapper was off the
  // traffic path entirely while the chart's render guard reported healthy.
  //
  // Prepending rather than rejecting: a bad PATH here is an operator
  // misconfiguration that would otherwise fail a Job that has nothing to do
  // with GitHub, and the thing worth guaranteeing is the ordering, not the
  // rest of the value. Idempotent, so a PATH that already leads with the
  // directory is left exactly as it is.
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

  // PEN-4357: making the wrapper directory PATH[0] here is necessary but NOT
  // sufficient, because this process env is not the env the agent's commands
  // resolve under. The PVC shell dotfiles (`$HOME/.bashrc`, `.profile`,
  // `.zshenv` - fleet state, not in this repo) each carry
  //
  //     case ":$PATH:" in
  //       *":$HOME/.local/bin:"*) ;;
  //       *) PATH="$HOME/.local/bin:$PATH" ;;
  //     esac
  //
  // and the same shape for `$HOME/bin`. This manifest points BASH_ENV (and
  // ZDOTDIR) at stubs that chain them on EVERY non-interactive shell, not only
  // login shells - so the stanza runs after the prepend above, in the Job's own
  // shell, and is the later writer.
  //
  // The guard is on PRESENCE, so the stanza is a no-op when the directory is
  // already on PATH and a FRONT prepend when it is not. Dropping the directory
  // therefore does not take it out of the lookup; it promotes it past the
  // root-owned wrappers. That is the whole defect: an `adapterConfig.env.PATH`
  // that merely OMITS `<home>/.local/bin` - the live layer-4 value, which swaps
  // it for `/paperclip/opencode-api-key-bin` - makes every `bash -c` resolve
  // `gh`/`git`/`github-mcp-server` out of an agent-writable directory on a PVC
  // shared across companies. Measured in an agent pod 2026-10-19: with the
  // entry absent all three resolved to `/paperclip/.local/bin` (node:node, uid
  // 1000-writable); with it present all three resolved to the image directory.
  //
  // So backfill the two tooling directories BEHIND the lead, which makes the
  // stanza a no-op by construction. Behind the lead they cannot shadow a
  // wrapper, which is the property that matters; they are agent-writable and
  // nothing security-relevant may live in them. Keyed off `merged.HOME`, set
  // above, because that is the variable the stanza itself expands - deriving it
  // from the data mount instead would miss an isolated per-run home.
  //
  // This is the adapter-layer mirror of `paperclip.toolingBinDirs` in the
  // chart, which fixes the same shape for the StatefulSet and api Deployment.
  // Fixing the N operator-set PATH values instead is not equivalent: the
  // omission originated in configuration, and configuration is not a security
  // control.
  //
  // NOT covered, and deliberately out of scope here: the same dotfiles also
  // carry UNCONDITIONAL `export PATH="$BUN_INSTALL/bin:$PATH"` lines, which
  // prepend whether or not the entry is present. No presence invariant can
  // neutralise those. They are harmless today only because those directories
  // carry no `gh`/`git`/`github-mcp-server` - which is an observation about
  // current PVC contents, not a control. Closing that needs the dotfiles to
  // stop being agent-writable; see PEN-4367.
  const homeRoot = (merged.HOME ?? "").replace(/\/+$/, "");
  const missingToolingDirs = homeRoot
    ? [`${homeRoot}/.local/bin`, `${homeRoot}/bin`].filter((dir) => !leadOrdered.includes(dir))
    : [];
  merged.PATH = [leadOrdered[0], ...missingToolingDirs, ...leadOrdered.slice(1)].join(":");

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
      isAgentInheritableEnvName(envVar.name)
    ) {
      envVars.push({ name: envVar.name, valueFrom: envVar.valueFrom });
    }
  }

  return { envVars, sensitiveEnvData };
}

/**
 * Build the OpenCode runtime config JSON written to ~/.config/opencode/opencode.json.
 *
 * Two responsibilities:
 *  1. `permission.external_directory: "allow"` — preserves the original behavior
 *     of bypassing opencode's per-directory permission prompt (Job pods have no
 *     stdin).
 *  2. Force opencode away from the default `opencode.ai/zen` provider, which
 *     anonymously returns `FreeUsageLimitError` 429 within seconds and then
 *     wedges the pod (the AI SDK marks the error retryable but never retries).
 *     Instead route to the bundled `openai` provider in chatgpt-OAuth mode,
 *     using the refreshed codex tokens that ccrotate writes to
 *     ~/.codex/auth.json (see buildOpencodeAuthBootstrapShell).
 *
 * `disabled_providers: ["opencode"]` makes the failure loud (opencode exits
 * immediately if no other provider is configured) instead of silently
 * falling through to zen.
 *
 * 3. `snapshot: false` — opencode's turn-zero workspace snapshot runs
 *    `git add --all --sparse` against the whole work tree into a shadow
 *    git store under XDG_DATA_HOME before the first LLM turn starts. Agent
 *    workspace dirs accumulate months of checkouts/build trees, so on a
 *    cold runtime-cache (snapshot store keyed per content hash) this can
 *    peg a core in uninterruptible disk I/O for 20-30+ minutes with zero
 *    opencode output — indistinguishable from a hang from the harness's
 *    point of view. The harness already has its own git/PR discipline for
 *    every task; opencode's in-session revert-via-snapshot UI is unused
 *    here, so the snapshot is pure overhead. See BLO-14758.
 */
// Reasoning models (notably gpt-5.5) routinely pause for long stretches between
// streamed SSE chunks while thinking. OpenCode's default inter-chunk idle guard
// (`provider.options.chunkTimeout`) aborts the request when no chunk arrives
// within its window, surfacing `API Error: Stream idle timeout - partial
// response` and persisting the TRUNCATED assistant turn — e.g. an issue
// description cut mid-sentence, which then mirrors verbatim to Linear and reads
// as a "sync clipped my body" bug. 240_000 ms (240s) sits just under the
// /responses shim's 255s Bun socket idle (onprem-k8s opencode-ccrotate-responses-shim)
// and matches the MCP idleTimeout=240 convention, so opencode tolerates the same
// reasoning gap the upstream socket does instead of aborting first. Applied to
// BOTH config paths because opencode does not merge config sources — whichever
// of ~/.config/opencode/opencode.json (no-MCP) or OPENCODE_CONFIG (MCP) wins
// must carry it.
const OPENAI_PROVIDER_CHUNK_TIMEOUT_MS = 240_000;

/**
 * Per-agent client-session header for the Penstock gateway (org_penstock
 * #accounts attribution). Every agent Job shares the one org API key, so
 * without this the whole fleet melts into a single UNTAGGED bucket on the
 * consumption dashboard. Penstock's client-session extraction gives
 * `x-penstock-session` top precedence, so each agent's traffic groups under
 * `agent:<name>` — one live entry per agent while it is actually flowing.
 *
 * Value hygiene mirrors the host's claude_local X-Anthropic-Agent-Id stamp:
 * strip CR/LF (header injection) and bound the length.
 */
function penstockSessionHeaders(agent: { id: string; name?: string | null }): Record<string, string> {
  const name = String(agent.name ?? "").replace(/[\r\n]/g, "").trim();
  const id = String(agent.id ?? "").replace(/[\r\n]/g, "").trim();
  const label = (name || id).slice(0, 128);
  return { "x-penstock-session": `agent:${label}` };
}

// BLO-68088. The picker ids opencode 1.19.6 does not bundle. Exact ids, so a mistyped one is never
// declared: an `openai` 404 retries for minutes with no output.
const UNBUNDLED_OPENAI_MODELS = new Set(["openai/gpt-6.2-sol", "openai/gpt-6.2-astra", "openai/gpt-6.3-astra"]);
// What models.dev lists for the gpt-6 models, for a pod that cannot fetch it. A bare `{}` would leave
// context 0 (no compaction), text-only input, and no reasoning efforts.
const GPT_6_MODEL = {
  limit: { context: 1_050_000, input: 922_000, output: 128_000 },
  reasoning: true,
  attachment: true,
  modalities: { input: ["text", "image", "pdf"], output: ["text"] },
  variants: Object.fromEntries(
    ["low", "medium", "high", "xhigh", "max"].map((effort) => [
      effort,
      { reasoningEffort: effort, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] },
    ]),
  ),
};

// `run` does not wait for models.dev and a Job pod has no cached copy, so fetch it first. Declare the model only if the catalog still lacks it: a declared model loses the >272K price tiers.
function buildModelFallbackShell(model: string): string {
  if (!UNBUNDLED_OPENAI_MODELS.has(model)) return "";
  const content = JSON.stringify({ provider: { openai: { models: { [model.slice("openai/".length)]: GPT_6_MODEL } } } });
  const notice = `[paperclip] ${model} is not in the opencode catalog; declaring it without >272K price tiers`;
  // Listing needs a key but not a real one (an external launcher may own auth). Grouped, so that the
  // `||` cannot swallow a failed config write earlier in the command's `&&` chain. `|| :` lets grep alone
  // decide under pipefail: a listing that prints the model and then fails must not declare it.
  return `{ ( OPENAI_API_KEY="\${OPENAI_API_KEY:-catalog-probe}" timeout -s KILL 30 opencode models openai --refresh 2>/dev/null || : ) | grep -xF ${shellQuote(model)} >/dev/null || [ -n "\${OPENCODE_CONFIG_CONTENT:-}" ] || { echo ${shellQuote(notice)} >&2; export OPENCODE_CONFIG_CONTENT=${shellQuote(content)}; }; } && `;
}

/**
 * Provider options for BOTH opencode config paths (opencode does not merge
 * config sources, so whichever file wins must carry the full set):
 *  - openai.chunkTimeout: generous inter-chunk idle window for reasoning models
 *  - per-provider headers: per-agent Penstock session identity (see
 *    penstockSessionHeaders) — opencode passes `options` to the AI SDK's
 *    provider factory, which merges `headers` into every request.
 */
function providerConfig(agent: { id: string; name?: string | null }): Record<string, unknown> {
  const headers = penstockSessionHeaders(agent);
  return {
    anthropic: { options: { headers } },
    openai: { options: { chunkTimeout: OPENAI_PROVIDER_CHUNK_TIMEOUT_MS, headers } },
    [PENSTOCK_KIMI_PROVIDER_ID]: penstockKimiProvider(headers),
  };
}

/**
 * Kimi Code subscription (kimi.ai) served THROUGH Penstock, selected with a
 * `penstock-kimi/<model>` agent model (e.g. `penstock-kimi/kimi-for-coding`).
 *
 * Penstock relays any vault-held custom provider at
 * `/v1/providers/<id>/<upstream path>` with the org key as bearer, so this block
 * points the openai-compatible SDK at `${OPENAI_BASE_URL}/providers/kimi/coding/v1`
 * (OPENAI_BASE_URL is `https://api.penstock.run/v1` on this fleet). The Kimi
 * credential lives only in the vault node; the Job holds the Penstock org key it
 * already holds for the `openai` provider, so nothing new is exposed to agents.
 *
 * Deliberately NOT configurable per agent: a baseURL taken from adapterConfig
 * would let anyone who can edit an agent aim `{env:OPENAI_API_KEY}` (the org key)
 * at an arbitrary host. Both values are `{env:...}` placeholders that opencode
 * resolves inside the pod. An agent never selects this provider unless its model
 * says so, so the block is inert for every other agent; if the vault has no `kimi`
 * custom provider the request fails with a Penstock 4xx, it does not fall back.
 *
 * Model ids come from the `kimi-code-plan-global` entry on models.dev. The upstream HOST is
 * owned by the vault node's custom-provider config, not by this block (kimi.ai and kimi.com
 * accounts use different hosts and keys).
 */
const PENSTOCK_KIMI_PROVIDER_ID = "penstock-kimi";
const PENSTOCK_KIMI_MODELS: ReadonlyArray<{ id: string; name: string; context: number; output: number }> = [
  // Context windows are the `context_length` values the live Kimi Code `/models` returned for a
  // global (kimi.ai) subscription on 2026-11-26 (opencode-kimi-subscription's model cache);
  // output limits stay conservative because `/models` does not report them. Every model is
  // thinking-only. The two `highspeed` variants cost 2x usage on the same shared quota
  // (K3.1 Pro Highspeed is labelled "2x Usage Cost" upstream), so prefer the plain ids.
  { id: "kimi-for-coding", name: "Kimi For Coding", context: 1_048_576, output: 32_768 },
  { id: "kimi-for-coding-highspeed", name: "Kimi For Coding HighSpeed", context: 262_144, output: 32_768 },
  { id: "k3", name: "Kimi K3", context: 1_048_576, output: 65_536 },
  { id: "k3-256k", name: "Kimi K3-256K", context: 262_144, output: 65_536 },
  { id: "k3.1-pro", name: "Kimi K3.1 Pro", context: 1_048_576, output: 65_536 },
  { id: "k3.1-pro-highspeed", name: "Kimi K3.1 Pro Highspeed (2x usage cost)", context: 1_048_576, output: 65_536 },
];

function penstockKimiProvider(headers: Record<string, string>): Record<string, unknown> {
  return {
    name: "Kimi Code (via Penstock)",
    npm: "@ai-sdk/openai-compatible",
    options: {
      baseURL: "{env:OPENAI_BASE_URL}/providers/kimi/coding/v1",
      apiKey: "{env:OPENAI_API_KEY}",
      chunkTimeout: OPENAI_PROVIDER_CHUNK_TIMEOUT_MS,
      headers,
    },
    models: Object.fromEntries(
      PENSTOCK_KIMI_MODELS.map((m) => [
        m.id,
        {
          name: m.name,
          tool_call: true,
          reasoning: true,
          // These models reject any temperature other than 1, so hide the knob (as
          // opencode-kimi-subscription does) and opencode never sends a default.
          temperature: false,
          limit: { context: m.context, output: m.output },
        },
      ]),
    ),
  };
}

/**
 * PEN-1305 Layer 1 (config arm) — deny full-environment dump commands at the
 * opencode `permission.bash` layer so agents cannot dump live secret-bearing
 * runtime variables into the run transcript.
 *
 * Patterns are scoped to the *dump* forms only; legitimate uses of the same
 * binaries must NOT be blocked:
 *   - `env` / `printenv` bare = dump → deny; `env FOO=bar cmd` (set-and-run)
 *     and `printenv PATH` (single named var) carry args, so the bare-token
 *     globs below never match them.
 *   - `set` bare = dump → deny; `set -euo pipefail` carries args → not matched.
 *   - `export -p` / `declare -x` = dump → deny (with trailing-arg variants).
 *   - `cat /proc/<pid>/environ` = dump → deny.
 *
 * This is the stable, config-only arm. A `tool.execute.before` plugin arm
 * (robust regex + shell-wrapper unwrapping, mirroring the claude adapter's
 * PreToolUse guard and server/src/agent-shell-guard.ts) is a canary-gated
 * follow-up. The server-side transcript redaction remains the backstop for any
 * wrapped form (`sh -lc "env"`) that glob matching cannot catch.
 */
const ENV_DUMP_BASH_DENY: Record<string, "deny"> = {
  env: "deny",
  printenv: "deny",
  set: "deny",
  "export -p": "deny",
  "export -p *": "deny",
  "declare -x": "deny",
  "declare -x *": "deny",
  "cat /proc/*/environ": "deny",
};

function buildRuntimeConfigJson(
  config: Record<string, unknown>,
  agent: { id: string; name?: string | null },
  options: {
    ponytailPluginPath?: string | null;
    mcp?: Record<string, unknown>;
    includeSchema?: boolean;
  } = {},
): string {
  const skipPermissions = asBoolean(config.dangerouslySkipPermissions, true);
  const runtime: Record<string, unknown> = {
    ...(options.includeSchema ? { $schema: "https://opencode.ai/config.json" } : {}),
    disabled_providers: ["opencode"],
    provider: providerConfig(agent),
    snapshot: false,
    ...(options.ponytailPluginPath ? { plugin: [options.ponytailPluginPath] } : {}),
    ...(options.mcp && Object.keys(options.mcp).length > 0 ? { mcp: options.mcp } : {}),
  };
  // Always deny env-dump commands. Under skipPermissions (the unattended Job
  // default) everything else stays "allow" so no command prompts; otherwise the
  // specific denies are added without changing opencode's default prompt
  // behaviour for unmatched commands.
  if (skipPermissions) {
    runtime.permission = {
      external_directory: "allow",
      bash: { "*": "allow", ...ENV_DUMP_BASH_DENY },
    };
  } else {
    runtime.permission = { bash: { ...ENV_DUMP_BASH_DENY } };
  }
  return JSON.stringify(runtime, null, 2);
}

/**
 * Shell snippet that translates ccrotate's codex auth file
 * (`~/.codex/auth.json`, chatgpt-OAuth shape) into opencode's auth store
 * (`~/.local/share/opencode/auth.json`, openai-OAuth shape) so opencode's
 * built-in `openai` provider authenticates against ChatGPT instead of
 * falling through to the anonymous zen free tier.
 *
 * Runs after `ccrotate next --target codex` so the codex auth file is fresh.
 * Best-effort: failures (missing codex auth, parse errors) leave the pod
 * to fail loud at the opencode invocation rather than masking the issue.
 *
 * Expiry is read from the id_token's `exp` claim; opencode's openai provider
 * will refresh through its codex device-flow refresh endpoint when the access
 * token expires.
 */
function buildOpencodeAuthBootstrapShell(): string {
  return `mkdir -p "\${XDG_DATA_HOME:-$HOME/.local/share}/opencode" && node -e 'const fs=require("fs"),p=require("path"),H=process.env.HOME||".",D=process.env.XDG_DATA_HOME||p.join(H,".local","share");try{const c=JSON.parse(fs.readFileSync(p.join(H,".codex","auth.json"),"utf8"));if(c.auth_mode!=="chatgpt"||!c.tokens||!c.tokens.access_token||!c.tokens.refresh_token)process.exit(0);let exp=Date.now()+30*60*1000;try{const part=c.tokens.id_token.split(".")[1];const pad="=".repeat((4-part.length%4)%4);const payload=JSON.parse(Buffer.from((part+pad).replace(/-/g,"+").replace(/_/g,"/"),"base64").toString());if(payload.exp)exp=payload.exp*1000;}catch(e){}const out={openai:{type:"oauth",access:c.tokens.access_token,refresh:c.tokens.refresh_token,expires:exp,accountId:c.tokens.account_id||null}};fs.writeFileSync(p.join(D,"opencode","auth.json"),JSON.stringify(out));}catch(e){console.error("[opencode-auth-bootstrap] skipped:",e.message,"- without OPENAI_API_KEY, HOME needs a .codex/auth.json, or agentCommand has to supply the model credentials");}' || true`;
}

function buildOpencodeApiKeyAuthCleanupShell(): string {
  return `rm -f "\${XDG_DATA_HOME:-$HOME/.local/share}/opencode/auth.json" "\${XDG_DATA_HOME:-$HOME/.local/share}/opencode/account.json" 2>/dev/null || true`;
}

function hasEnvVarValue(envVars: k8s.V1EnvVar[], name: string): boolean {
  return envVars.some((envVar) => {
    if (envVar.name !== name) return false;
    if (typeof envVar.value === "string" && envVar.value.length > 0) return true;
    return Boolean(envVar.valueFrom);
  });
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
 * A shallow copy of a wake payload with `executionWorkspace.warnings` removed.
 *
 * PEN-5336: used ONLY for the resume-delta gate, never for the prompt text.
 * Rendering the stripped payload reproduces, by construction, what
 * `renderPaperclipWakePrompt(...).length > 0` returned before workspace
 * warnings existed -- so a warning can be delivered to the prompt without
 * costing a resumed run its heartbeat prompt.
 *
 * Written as a strip-and-render rather than a hand-rolled predicate on
 * purpose: this package uses the SHARED renderer, whose non-emptiness depends
 * on sixteen payload fields (issue, blockers, tree holds, checkbox selections,
 * annotation deltas, ...). A local reason/comments predicate -- which is what
 * the claude_k8s adapter can get away with, because it has its own minimal
 * renderer -- would silently change this adapter's gate for all of them.
 */
export function wakePayloadWithoutWorkspaceWarnings(wake: unknown): unknown {
  if (!wake || typeof wake !== "object" || Array.isArray(wake)) return wake;
  const payload = wake as Record<string, unknown>;
  const workspace = payload.executionWorkspace;
  if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) return wake;
  const { warnings: _strippedWarnings, ...workspaceWithoutWarnings } = workspace as Record<string, unknown>;
  return { ...payload, executionWorkspace: workspaceWithoutWarnings };
}

/**
 * Operator-controlled allowlist of ServiceAccount names an agent Job pod may
 * run as. Comma- or whitespace-separated, set on the paperclip Deployment
 * beside PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME.
 *
 * PEN-6275. The `claude_k8s` sibling carries the same constant, the same
 * parser and the same env var name; this is a deliberate COPY and not an
 * import. The two vendored adapters are independent packages with no
 * dependency edge in either direction — neither `package.json` names the
 * other — and adding one so that a security gate in THIS package is defined in
 * THAT one would make an `opencode_k8s` dispatch depend on the claude tree
 * being present. What the two must agree on is the string an operator types
 * into one Deployment, so the coupling that matters is to the deployment, not
 * to the sibling's source.
 *
 * UNSET MEANS NOT ENFORCED — see `resolveServiceAccountName` for why.
 */
export const SERVICE_ACCOUNT_ALLOWLIST_ENV = "PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES";

/**
 * The identity a pod runs as when its spec names none. This is not "no
 * identity": Kubernetes assigns the namespace's `default` ServiceAccount, and
 * in ns `paperclip` that account is not empty — measured 2026-11-09,
 * `RoleBinding/benchmark-h4-runner` binds `paperclip/default` to a Role
 * granting `pods/portforward: create` with NO `resourceNames` restriction,
 * i.e. port-forward to any pod in the namespace.
 */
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

/**
 * Resolve the ServiceAccount name for this Job pod, refusing a name an
 * operator-controlled allowlist does not admit.
 *
 * PEN-6275. Until this landed, `buildJobManifest` rendered
 * `config.serviceAccountName` VERBATIM — no allowlist, no pattern, no
 * validation. This adapter sets `automountServiceAccountToken` nowhere, so the
 * pod inherits that setting from the ServiceAccount the config NAMES: naming a
 * sibling account in the namespace does not relabel the pod, it mounts that
 * account's RBAC at /var/run/secrets/kubernetes.io/serviceaccount/token.
 *
 * WHY HERE rather than upstream at the config merge. Three scopes can write
 * this key and no single upstream point sees all three: the agent row, the
 * issue-scope `assigneeAdapterOverrides.adapterConfig` overlay, and
 * `mergeEnvironmentConfig` (`execute.ts`), which copies an execution target's
 * config over the adapter config for every non-null key. PEN-6247 pinned the
 * key into the server's AGENT_SCOPE_ONLY_CONFIG_KEYS, which closes the overlay
 * and leaves the other two.
 *
 * WHY THIS PACKAGE AND NOT ONLY THE CLAUDE SIBLING. From Ally's review of
 * [#3606](https://github.com/Blockcast/paperclip/pull/3606). That PR gated
 * `claude_k8s` and described the gate as the chokepoint downstream of all three
 * scopes — true of that adapter and NOT of the fleet, because this adapter is
 * vendored into the same image, renders the same
 * `app.kubernetes.io/component: agent-job` label, and read the name verbatim.
 * An operator who set the env var would have gated every `claude_k8s` run and
 * believed the boundary held fleet-wide. Measured 2026-11-09T12:4xZ: all 25
 * live agent-job pods in ns `paperclip` are `claude_k8s`, so the gap was latent
 * rather than realised — which bounds the severity and does not close it, since
 * an `opencode_k8s` agent is dispatchable from the same image today.
 *
 * WHY UNSET MEANS NOT ENFORCED. A fleet is already running on whatever names it
 * has; refusing on an unset list would fail every dispatch on the deploy that
 * carried it. The value of this gate is forcing somebody to enumerate which
 * identities are appropriate for an agent run, so it ships inert and an
 * operator turns it on.
 *
 * WHY THE IMPLICIT `default` IS CHECKED TOO. Unlike the claude sibling — which
 * throws when nothing resolves, so the question cannot arise there — this
 * adapter has no fleet-wide default and omitting the name is legal: the pod
 * then runs as the namespace's `default` ServiceAccount, which holds real
 * grants (see `IMPLICIT_SERVICE_ACCOUNT_NAME`). Gating only the NAMED case
 * would leave an identity outside the set the operator enumerated, reachable by
 * deleting a config key. So when an allowlist is configured, the effective
 * identity is checked under that name, and an operator who means to allow it
 * lists `default` explicitly.
 *
 * WHEN UNSET, THE RENDERED VALUE IS BYTE-IDENTICAL to what this function
 * replaced, including for a padded or empty string: `.trim()` is applied to the
 * value COMPARED against the allowlist, never to the value returned.
 */
export function resolveServiceAccountName(config: Record<string, unknown>): string | undefined {
  const raw = asString(config.serviceAccountName, "");
  const rendered = raw || undefined;
  const allowlist = parseServiceAccountAllowlist(process.env[SERVICE_ACCOUNT_ALLOWLIST_ENV]);
  if (!allowlist) return rendered;
  const effective = raw.trim() || IMPLICIT_SERVICE_ACCOUNT_NAME;
  if (!allowlist.has(effective)) {
    throw new Error(
      `opencode_k8s: refusing to build a Job pod running as ServiceAccount "${effective}" — it is not in ${SERVICE_ACCOUNT_ALLOWLIST_ENV} (${[...allowlist].sort().join(", ")}). `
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
export const ALLOW_DOCKER_ENV = "PAPERCLIP_OPENCODE_K8S_ALLOW_DOCKER";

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
  // Throws on anything but an exact version or "image" — the value is shell-interpolated.
  const opencodeVersion = resolveOpencodeVersion(config.opencodeVersion);
  const enableDocker = asBoolean(config.enableDocker, false);
  if (enableDocker && process.env[ALLOW_DOCKER_ENV] !== "true") {
    throw new Error(
      `opencode_k8s: refusing enableDocker. Its privileged sidecar can reach the node, and through it data the pod does not mount. ` +
        `An operator can allow it by setting ${ALLOW_DOCKER_ENV}=true on the Paperclip server.`,
    );
  }
  const dockerImage = asString(config.dockerImage, "docker:28-dind");
  const dockerCpuLimit = asString(config.dockerCpuLimit, "4");
  const dockerMemoryLimit = asString(config.dockerMemoryLimit, "8Gi");
  const model = asString(config.model, "").trim();
  const variant = asString(config.variant, "").trim();
  const extraArgs = asStringArray(config.extraArgs);
  const agentCommand = validateAgentCommand(config.agentCommand, "opencode");
  const usesExternalLauncher = agentCommand !== "opencode";
  const ponytailPluginPath = validatePonytailPluginPath(config.ponytailPluginPath);
  const ponytailDefaultMode = validatePonytailDefaultMode(config.ponytailDefaultMode);
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const ttlSeconds = asNumber(config.ttlSecondsAfterFinished, 300);
  const resources = parseObject(config.resources);
  const hasConfigKey = (key: string) => Object.prototype.hasOwnProperty.call(config, key);
  const configuredNodeSelector = parseKeyValueOrObject(config.nodeSelector);
  const nodeSelector = hasConfigKey("nodeSelector") ? configuredNodeSelector : selfPod.nodeSelector;
  const configuredTolerations = Array.isArray(config.tolerations) ? config.tolerations : [];
  const tolerations = hasConfigKey("tolerations") ? configuredTolerations : selfPod.tolerations;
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
  // The run works in its own clone and only reads the source checkout.
  const clonesWorkspace = isolation.mode === "run" && Boolean(workspaceCwd) && workspaceCwd !== isolation.workspaceRoot;

  // Phase E.2: workspace PVC/mount can be overridden by env config.
  // workspaceVolumeClaim wins over selfPod.pvcClaimName when set.
  // workspaceMountPath defaults to /paperclip when unset.
  const workspaceClaim = input.workspaceVolumeClaim ?? selfPod.pvcClaimName;
  const serverHoldsDataVolume = input.serverHoldsDataVolume ?? workspaceClaim === selfPod.pvcClaimName;
  const workspaceMountPath = input.workspaceMountPath ?? SERVER_DATA_ROOT;
  // Not the data root: that is pod-local, so files there would not outlive the run.
  const agentWorkspace = workspaceClaim
    ? path.posix.join(workspaceMountPath, "instances", dataInstanceId(), "workspaces", agentId)
    : SERVER_DATA_ROOT;
  const workingDir = runCwd || agentWorkspace;
  const ownTrees = {
    companyId,
    agentId,
    instanceId: dataInstanceId(),
    mountRoot: workspaceMountPath,
    managedRuntime: Boolean(opencodeVersion),
    instructionsRoot: bundleRoot(config),
    bundle: input.externalBundle !== undefined || !workspaceClaim
      ? input.externalBundle
      : resolveExternalBundle({
          config,
          agentConfig: agent.adapterConfig,
          companyId,
          agentId,
          instanceId: dataInstanceId(),
          mountRoot: workspaceMountPath,
        }),
  };
  const dataPlan = workspaceClaim
    ? resolveDataMounts({ ...ownTrees, isolation, cwd: runCwd, cwdReadOnly: clonesWorkspace })
    : null;

  // Without a data claim nothing is mounted, and this is only what the server may
  // read on the run's behalf. A workspace that is not the run's own is left out
  // of it instead of stopping the run.
  const readableWithoutVolume = () => {
    try {
      return resolveDataMounts({ ...ownTrees, isolation, cwd: runCwd }).mounts;
    } catch {
      return resolveDataMounts({ ...ownTrees, isolation: SHARED_RUN_ISOLATION }).mounts;
    }
  };

  // Job naming: slug + 6-char hash for collision resistance; strip trailing hyphens
  const agentSlug = sanitizeForK8sName(agent.id);
  const runSlug = sanitizeForK8sName(runId);
  const hash = nameHash(agent.id, runId);
  const jobName = `agent-opencode-${agentSlug}-${runSlug}-${hash}`.replace(/-+$/, "");

  // Build prompt
  const promptTemplate = asString(
    config.promptTemplate,
    "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work.",
  );
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  // resumeLastSession defaults to true (preserve existing behaviour); set to false to start fresh.
  // A run "is resuming" only when there's a tracked session ID AND the agent
  // hasn't been configured to start fresh. Prompt-rendering paths below must
  // use this unified flag — using `Boolean(runtimeSessionId)` alone causes a
  // skew where `--session` is not passed to opencode (line ~540) but the
  // prompt is still rendered as a resume-delta, so opencode starts a brand-
  // new session with a wake-only prompt and no bootstrap/heartbeat context.
  const resumeLastSession = asBoolean(config.resumeLastSession, true);
  const isResuming = Boolean(runtimeSessionId) && resumeLastSession;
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
  // Server's heartbeat composes `context.paperclipTaskMarkdown` for wakes
  // that carry first-class task context (PR-review wakes, issue wakes,
  // wake-comment wakes). renderPaperclipWakePrompt only covers the
  // issue/comment path via paperclipWake, so without this slot a
  // github_pr_* wake reaches the pod with NO PR number / repo in the
  // prompt and the reviewer agent has nothing to act on.
  const taskMarkdown = asString(context.paperclipTaskMarkdown, "").trim();
  // PEN-5336: the gate must NOT see execution-workspace warnings.
  //
  // Warnings now ride the wake payload so they reach the agent's prompt, and
  // they are frequently the ONLY thing in it. Left keyed on the rendered
  // string, a resumed run whose only news was "you are sharing a checkout"
  // would have had its entire heartbeat prompt replaced by the warning --
  // delivering a warning would cost the run its instructions.
  //
  // ⚠️ This package cannot use the shared `paperclipWakeHasResumeDeltaContent`
  // the ten in-repo adapters switched to: `package.json` pins a PUBLISHED
  // `@paperclipai/adapter-utils` (`^2026.428.0`) that has no such export, and
  // importing it fails this package's own `tsc --noEmit` CI job.
  //
  // ⛔ That published pin is NOT, however, what the production image resolves,
  // and assuming it was is the bug this comment replaces. `Dockerfile:490`
  // runs `npm install --no-save /vendor/adapter-utils.tgz` right after
  // `npm ci`, and that tarball is packed from the IN-REPO
  // `packages/adapter-utils` (`Dockerfile:436-463`); `Dockerfile:756` installs
  // the same tarball beside the adapter at runtime. So the shipped adapter
  // runs the new renderer even though CI typechecks against the old one.
  // "Our package.json pins the published version" says nothing about what
  // ships.
  //
  // So the gate strips `executionWorkspace.warnings` and renders what is left.
  // That is correct under BOTH libraries by construction -- under the
  // published one the field is not read anyway, and under the in-repo one the
  // stripped payload is exactly the pre-PEN-5336 input -- and it compiles
  // against the published types because it uses only `renderPaperclipWakePrompt`.
  const shouldUseResumeDeltaPrompt =
    isResuming &&
    renderPaperclipWakePrompt(wakePayloadWithoutWorkspaceWarnings(context.paperclipWake), {
      resumedSession: isResuming,
    }).length > 0;
  const renderedPrompt = shouldUseResumeDeltaPrompt ? "" : renderTemplate(promptTemplate, templateData);
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const instructionsContent = input.instructionsContent?.trim() ?? "";
  const skillsBundleContent = input.skillsBundleContent?.trim() ?? "";
  const prompt = joinPromptSections([
    instructionsContent,
    skillsBundleContent,
    renderedBootstrapPrompt,
    wakePrompt,
    taskMarkdown,
    sessionHandoffNote,
    renderedPrompt,
  ]);
  const promptMetrics = {
    promptChars: prompt.length,
    instructionsChars: instructionsContent.length,
    skillsBundleChars: skillsBundleContent.length,
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    wakePromptChars: wakePrompt.length,
    taskMarkdownChars: taskMarkdown.length,
    sessionHandoffChars: sessionHandoffNote.length,
    heartbeatPromptChars: renderedPrompt.length,
  };

  // Build opencode CLI args
  const opencodeArgs = ["run", "--format", "json"];
  if (isResuming) opencodeArgs.push("--session", runtimeSessionId);
  if (model) opencodeArgs.push("--model", model);
  if (variant) opencodeArgs.push("--variant", variant);
  if (extraArgs.length > 0) opencodeArgs.push(...extraArgs);

  // Build env vars. Sensitive literal values are returned separately so the
  // executor can create the Secret before creating the Job.
  const envSecretName = `${jobName}-env`;
  const builtEnv = buildEnvVars(
    ctx,
    selfPod,
    config,
    isolation,
    envSecretName,
    agentWorkspace,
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
  const envSecret: EnvSecret | null = Object.keys(builtEnv.sensitiveEnvData).length > 0
    ? { name: envSecretName, namespace, data: builtEnv.sensitiveEnvData }
    : null;
  const envConfig = parseObject(config.env);
  const hasExplicitEnv = (name: string) => hasExplicitEnvName(
    name,
    envConfig,
    selfPod.inheritedEnv,
    selfPod.inheritedEnvValueFrom,
  );
  if (usesExternalLauncher) {
    const addEnv = (name: string, value: string) => {
      if (!hasExplicitEnv(name) && !envVars.some((entry) => entry.name === name)) {
        envVars.push({ name, value });
      }
    };
    addEnv("PENSTOCK_AGENT_COMMAND", "opencode");
    if (!hasExplicitEnv("PENSTOCK_PROVIDER")) {
      addEnv("PENSTOCK_PROVIDER", "openai");
    } else {
      const providerEntry = envVars.find((entry) => entry.name === "PENSTOCK_PROVIDER");
      if (providerEntry && Object.prototype.hasOwnProperty.call(providerEntry, "value")) {
        providerEntry.value = validatePenstockProvider(providerEntry.value);
      }
    }
  }
  if (
    ponytailDefaultMode &&
    !hasExplicitEnv("PONYTAIL_DEFAULT_MODE") &&
    !envVars.some((entry) => entry.name === "PONYTAIL_DEFAULT_MODE")
  ) {
    envVars.push({ name: "PONYTAIL_DEFAULT_MODE", value: ponytailDefaultMode });
  }

  // OPENCODE_DB: set when a DB volume is present (dedicated PVC, ephemeral
  // emptyDir, or workspace subPath)
  if (input.agentDbClaimName !== undefined && input.agentDbWorkspaceSubPath !== undefined) {
    throw new Error(
      "agentDbClaimName and agentDbWorkspaceSubPath are mutually exclusive — pass at most one",
    );
  }
  const hasAgentDb =
    input.agentDbClaimName !== undefined || input.agentDbWorkspaceSubPath !== undefined;
  if (hasAgentDb) {
    const dbEnvIdx = envVars.findIndex((e) => e.name === "OPENCODE_DB");
    if (dbEnvIdx >= 0) {
      envVars[dbEnvIdx] = { name: "OPENCODE_DB", value: "/opencode-db/opencode.db" };
    } else {
      envVars.push({ name: "OPENCODE_DB", value: "/opencode-db/opencode.db" });
    }
  }

  // MCP fleet for this Job. Reads paperclip's seed-init baseline at
  // /paperclip/.mcp.json (claude schema) and translates to opencode's
  // schema, then spread-merges per-agent overrides from
  // adapterConfig.mcpServers (operator can author in either schema —
  // already-opencode-shaped entries pass through unchanged). The merged
  // result is materialized into /tmp/prompt/opencode.json by the
  // write-prompt init container, and OPENCODE_CONFIG points opencode at
  // it. MCP-bearing configs are delivered through a Secret-backed volume;
  // Ponytail-only configs remain safe to inline because they contain no MCP
  // credentials. When the merged set is empty (no baseline + no overrides)
  // we emit nothing — opencode falls back to ~/.config/opencode/opencode.json
  // exactly as before.
  const perAgentMcpServers = parseObject(config.mcpServers);
  const baselineMcpServers = loadSharedMcpBaseline();
  const mergedMcpServers = { ...baselineMcpServers, ...perAgentMcpServers };
  const opencodeMcpSection = buildOpencodeMcpSection(mergedMcpServers);
  // OpenCode does not merge OPENCODE_CONFIG with the default XDG config. Build
  // both from the same function so permissions, provider routing, and Ponytail
  // stay identical whenever an override file is required.
  const runtimeConfigJson = buildRuntimeConfigJson(config, agent, { ponytailPluginPath });
  const hasMcpConfig = Object.keys(opencodeMcpSection).length > 0;
  const opencodeConfigJson = hasMcpConfig
    ? buildRuntimeConfigJson(config, agent, {
        ponytailPluginPath,
        mcp: opencodeMcpSection,
        includeSchema: true,
      })
    : null;
  const mcpConfigSecret: McpConfigSecret | null = opencodeConfigJson
    ? {
        name: `${jobName}-mcp`,
        namespace,
        data: { "opencode.json": opencodeConfigJson },
      }
    : null;
  if (opencodeConfigJson) {
    envVars.push({ name: "OPENCODE_CONFIG", value: "/tmp/prompt/opencode.json" });
  }

  // Resource defaults
  const resourceRequests = parseObject(resources.requests);
  const resourceLimits = parseObject(resources.limits);
  const containerResources: k8s.V1ResourceRequirements = {
    requests: {
      cpu: asString(resourceRequests.cpu, "1000m"),
      memory: asString(resourceRequests.memory, "2Gi"),
    },
    limits: {
      cpu: asString(resourceLimits.cpu, "4000m"),
      memory: asString(resourceLimits.memory, "8Gi"),
    },
  };

  // Labels: sanitize all values to [a-z0-9._-] max 63 chars (K8s RFC 1123)
  const labels: Record<string, string> = {
    "app.kubernetes.io/managed-by": "paperclip",
    "app.kubernetes.io/component": "agent-job",
    "paperclip.io/agent-id": sanitizeLabelValue(agent.id, warnLabel),
    "paperclip.io/run-id": sanitizeLabelValue(runId, warnLabel),
    "paperclip.io/company-id": sanitizeLabelValue(agent.companyId, warnLabel),
    "paperclip.io/adapter-type": "opencode_k8s",
    "paperclip.io/isolation-mode": isolation.mode,
  };
  if (isolation.keyHash) labels["paperclip.io/isolation-key-hash"] = isolation.keyHash;
  if (isolation.sessionScope) labels["paperclip.io/session-scope"] = sanitizeLabelValue(isolation.sessionScope, warnLabel);
  const taskId = asString(context.taskId ?? context.issueId, "").trim();
  if (taskId) labels["paperclip.io/task-id"] = sanitizeLabelValue(taskId, warnLabel);
  if (runtimeSessionId) labels["paperclip.io/session-id"] = sanitizeLabelValue(runtimeSessionId, warnLabel);
  for (const [key, value] of Object.entries(extraLabels)) {
    if (typeof value === "string") labels[key] = sanitizeLabelValue(value, warnLabel);
  }

  // Volumes
  const volumes: k8s.V1Volume[] = [
    { name: "prompt", emptyDir: {} },
    { name: RUNTIME_CACHE_VOLUME_NAME, emptyDir: { sizeLimit: RUNTIME_CACHE_SIZE_LIMIT } },
  ];
  const volumeMounts: k8s.V1VolumeMount[] = [
    { name: "prompt", mountPath: "/tmp/prompt" },
    { name: RUNTIME_CACHE_VOLUME_NAME, mountPath: RUNTIME_CACHE_MOUNT_PATH },
  ];

  if (input.promptSecretName) {
    volumes.push({ name: "prompt-secret", secret: { secretName: input.promptSecretName } });
  }
  if (mcpConfigSecret) {
    volumes.push({
      name: "mcp-config-secret",
      secret: { secretName: mcpConfigSecret.name, optional: false },
    });
  }

  // These mounts are what separates companies. Only the run's own trees are
  // mounted, for reading as well as writing: see data-mounts.ts. Under a custom
  // mount path they also appear at /paperclip, because git worktree pointers and
  // saved sessions hold server-side paths.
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

  // OpenCode DB volume: dedicated PVC (string claim name), ephemeral emptyDir
  // (null), or workspace subPath (reuses the data volume).
  if (input.agentDbClaimName !== undefined) {
    volumes.push(
      input.agentDbClaimName !== null
        ? { name: "opencode-db", persistentVolumeClaim: { claimName: input.agentDbClaimName } }
        : { name: "opencode-db", emptyDir: {} },
    );
    volumeMounts.push({ name: "opencode-db", mountPath: "/opencode-db" });
  } else if (input.agentDbWorkspaceSubPath !== undefined) {
    // Reuse the workspace `data` volume; mount at /opencode-db on the given
    // subPath. No new volume entry needed.
    if (!workspaceClaim) {
      throw new Error(
        "agentDbWorkspaceSubPath requires a workspace data volume (workspaceVolumeClaim or selfPod.pvcClaimName must be set)",
      );
    }
    volumeMounts.push({
      name: "data",
      mountPath: "/opencode-db",
      subPath: input.agentDbWorkspaceSubPath,
    });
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
  const ownedSubPaths = dataPlan
    ? [
        ...dataPlan.mounts.map((mount) => mount.subPath),
        ...(input.agentDbWorkspaceSubPath !== undefined ? [input.agentDbWorkspaceSubPath] : []),
      ]
    : [];
  const ownDataDirs: k8s.V1Container[] = ownedSubPaths.length > 0
    ? [{
        name: "own-data-dirs",
        image: "busybox:1.36",
        imagePullPolicy: "IfNotPresent",
        command: [
          "sh",
          "-c",
          `for dir in ${ownedSubPaths.map((_, index) => `/data/${index}`).join(" ")}; do ` +
            `[ "$(stat -c %u "$dir")" != 0 ] || chown 1000:1000 "$dir" || exit 1; done`,
        ],
        volumeMounts: ownedSubPaths.map((subPath, index) => ({
          name: DATA_VOLUME_NAME,
          mountPath: `/data/${index}`,
          subPath,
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

  // Build the main container command
  // 1. Refresh OAuth credentials via ccrotate so opencode reads fresh codex auth
  // 2. Optionally write opencode runtime config for permission bypass
  // 3. Pipe prompt into opencode, tee stdout to the shared PVC log file
  //
  // The codex auth file on the shared PVC may contain an expired access token
  // (codex tokens expire ~30-60 min after issue and the paperclip pod doesn't
  // refresh them automatically). Without a per-Job refresh, opencode in the
  // Job pod fails authentication whenever the cached token is past expiry.
  //
  // Just `next --yes` — no pre-snap. The codex CLI's Stop-equivalent
  // already snaps the active account's just-refreshed tokens at session
  // end, so the previous Job's exit handles the normal save path. Doing
  // an extra `snap --force` here under multiple-concurrent-Jobs raced
  // with another Job's `next` mid-write of the active codex auth file;
  // a pre-snap reading partial state then committed mismatched creds
  // into a profile labeled with the previous account, clobbering tokens
  // across unrelated profiles. Edge case lost: if a prior agent crashed
  // without firing its snap path, its just-refreshed access token isn't
  // saved — recoverable on the next switchTo via the refresh-token,
  // costing one extra OAuth refresh.
  // `--yes` is still required because Job pods have no stdin, so without
  // it ccrotate prompts and hangs/exits when all accounts are at extra
  // usage. Failure is non-fatal: if ccrotate isn't on PATH or all
  // accounts are exhausted, we still try opencode with whatever
  // credentials are on disk. Bound the preflight so a stuck Codex probe inside
  // ccrotate cannot block the Job before opencode starts.
  const podLogPath = buildIsolatedPodLogPath(isolation, runId) ?? buildPodLogPath(companyId, agentId, runId);
  const opencodeArgsEscaped = opencodeArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
  // Phase G.5: per-env credential pool. When `providers.openai.accounts`
  // is a non-empty string array (sourced from the resolved k8s execution
  // target's environment config), pass it through as `--accounts <csv>` so
  // ccrotate rotates only within the env's pool. Absent/empty preserves the
  // existing global-rotation behavior bit-for-bit.
  const openaiAccounts = Array.isArray(
    (config.providers as { openai?: { accounts?: unknown } } | undefined)?.openai?.accounts,
  )
    ? ((config.providers as { openai: { accounts: unknown[] } }).openai.accounts as ReadonlyArray<unknown>).filter(
        (s): s is string => typeof s === "string" && s.length > 0,
      )
    : [];
  const accountsArg = openaiAccounts.length > 0 ? ` --accounts ${openaiAccounts.join(",")}` : "";
  const ccrotateRefresh = usesExternalLauncher
    ? ""
    : `(command -v ccrotate >/dev/null 2>&1 && timeout 30s ccrotate next --yes --target codex${accountsArg} >/dev/null 2>&1) || true`;
  // The external launcher owns provider authentication. Do not mutate
  // OpenCode's persistent auth files in this mode: the launcher may use its
  // own credential store, and deleting it would make the adapter unexpectedly
  // destructive. Native OpenCode mode keeps the existing cleanup/bootstrap
  // behavior.
  const authBootstrap = usesExternalLauncher
    ? ""
    : hasEnvVarValue(envVars, "OPENAI_API_KEY")
      ? buildOpencodeApiKeyAuthCleanupShell()
      : buildOpencodeAuthBootstrapShell();
  const configSetup =
    `mkdir -p "\${XDG_CONFIG_HOME:-$HOME/.config}/opencode" && echo '${runtimeConfigJson.replace(/'/g, "'\\''")}' > "\${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json" && `;
  // PEN-1305 Layer 1 (plugin arm) — canary-gated per-agent via adapter config.
  // Installs the tool.execute.before guard plugin into the global opencode
  // config plugin dir (auto-discovered by opencode's {plugin,plugins}/*.{ts,js}
  // glob). Catches the shell-wrapper/chain forms the permission.bash deny globs
  // in buildRuntimeConfigJson cannot. Default OFF until the fleet canary
  // validates a live run; see env-guard-plugin.ts.
  const envGuardPluginSetup = asBoolean(config.envGuardPlugin, false)
    ? `${buildEnvGuardPluginSetupShell()}; `
    : `${buildEnvGuardPluginCleanupShell()}; `;
  // `set -o pipefail` so an opencode binary crash surfaces as a non-zero
  // shell exit code instead of being masked by tee's exit code. Mirrors
  // the claude_k8s adapter's fix.
  //
  // `tee -a` keeps a forensic copy of stdout at podLogPath (the live transcript
  // comes from the log API). Its directory and an empty file are made first.
  // Context-overflow auto-remediation: when the prior run set
  // sessionParams.needsCompactBeforeNextRun (overflow detected, or
  // proactive token-budget gate tripped — see execute.ts), prefix the
  // pipeline with a best-effort `/compact` invocation. `/compact` is an
  // opencode slash command that summarizes the session's accumulated
  // history; this preserves the agent's working context (vs. session
  // rotation, which discards it) while making sure the next real prompt
  // fits inside the model's window.
  //
  // Best-effort: any failure here (`/compact` unknown to the opencode
  // version in the image, model unavailable, session already empty)
  // shouldn't block the main run, so we suppress with `|| true`. The next
  // run's overflow detector will catch it again if the compact didn't
  // help. The flag is consumed by the time the main run completes —
  // execute.ts clears it from the returned sessionParams (and re-sets it
  // only if the proactive threshold trips again).
  const needsCompactBeforeNextRun =
    runtimeSessionId && Boolean((runtimeSessionParams as Record<string, unknown>).needsCompactBeforeNextRun);
  const compactArgsEscaped = ["run", "--session", runtimeSessionId, "--format", "json"]
    .map((a) => `'${a.replace(/'/g, "'\\''")}'`)
    .join(" ");
  const launcherCommand = usesExternalLauncher ? shellQuote(agentCommand) : "opencode";
  const compactPrefix = needsCompactBeforeNextRun
    ? `echo "[paperclip] running /compact on session ${runtimeSessionId} before main prompt"; echo '/compact' | ${launcherCommand} ${compactArgsEscaped} >/dev/null 2>&1 || echo "[paperclip] /compact returned non-zero; continuing"; `
    : "";
  // Shared-docs bridge (BLO-10315). For an external instructions bundle, the
  // agent's AGENTS.md "## Shared Documentation" section tells it to `Read
  // docs/<x>.md` — resolved relative to the run's working dir. But those
  // company doc-templates are materialized one level above the per-agent
  // bundle (`<instructionsRootPath>/../../docs`, i.e. companies/<co>/docs/),
  // NOT in the per-run workspace, so every such read 404s and the run exits 1.
  // AGENT_HOME already points at the bundle root (the external-bundle fix), so
  // derive the company docs dir from it and symlink it into the working dir as
  // `docs/`. Guarded: skip when a `docs/` already exists (e.g. the project
  // repo's own), only link when the source dir is present, and never fail the
  // run on error.
  const sharedDocsBridge =
    asString(config.instructionsBundleMode, "").trim() === "external" &&
    asString(config.instructionsRootPath, "").trim()
      ? `( [ -e docs ] || { __pcd="$(dirname "$(dirname "\${AGENT_HOME:-/nonexistent}")")/docs"; [ -n "$(ls -A "$__pcd" 2>/dev/null)" ] && ln -sfn "$__pcd" docs; } ) 2>/dev/null || true; `
      : "";
  const isolatedRuntimePrep = isIsolatedRunMode(isolation.mode)
    ? `mkdir -p ${[isolation.homeRoot, isolation.sessionRoot, isolation.cacheRoot, isolation.tmpRoot, isolation.workspaceRoot, path.posix.dirname(podLogPath)]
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
  // PEN-3329. Both branches of `workspaceSetup` above lose the shared docs the server
  // materialized into the execution workspace: the clone carries tracked objects only,
  // and the fallback branch hands the run an empty directory. This runs after either one
  // and copies the declared set across. Gated on the same condition as `workspaceSetup`
  // because every other isolation mode mounts that workspace directly and already has
  // them.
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
  const sharedDocOverlay = workspaceSetup ? parseSharedDocOverlay(context.paperclipSharedDocs) : null;
  // The bodies travel with the Job. `sourceCwd` is the server's execution workspace and a
  // run-isolated pod does not mount it, so a copy from there reports every doc absent —
  // measured on a live pod, 2026-10-29. Staging a Secret makes delivery depend on the Job
  // alone rather than on the pod's mount set. The path copy stays as the fallback for a
  // server too old to send bodies; `buildSharedDocOverlayShell` picks whichever applies.
  const sharedDocProjection = sharedDocOverlay ? buildSharedDocSecretProjection(sharedDocOverlay) : null;
  let sharedDocsSecret: SharedDocsSecret | null = null;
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
        workspaceRoot: isolation.workspaceRoot!,
        quote: shellQuote,
        ...(sharedDocProjection ? { sourceDir: SHARED_DOC_SECRET_MOUNT_PATH } : {}),
      })}; `
    : "";
  // opencode-db schema-compat guard (root-caused 2026-06-21, BLO follow-up).
  // The persistent opencode.db is keyed per (company, agent, taskKey) and reused
  // across runs (workspace_subpath mode). When the vendored opencode binary is
  // upgraded, an opencode.db created by the OLD version can carry a schema the
  // NEW insert path violates — observed live: `NOT NULL constraint failed:
  // session_message.seq` at SessionPrompt.createUserMessage — which bricks
  // EVERY run with a generic "Unexpected server error / UnknownError" thrown
  // before any model call (so the model endpoint looks healthy while the agent
  // crashloops). A DB built fresh by the current binary is self-consistent, so
  // reset opencode.db (+ -wal/-shm) when the opencode version that built it
  // differs from the current binary, stamping the version next to the DB.
  // If the version is unchanged, cap DB growth by resetting when the DB + WAL
  // + SHM files exceed 500 MiB. Best-effort and idempotent: never fails the
  // run. Gated on hasAgentDb (only meaningful when /opencode-db is mounted).
  const dbResetGuard = hasAgentDb
    ? `__ocdb=/opencode-db/opencode.db; __ocdir="$(dirname "$__ocdb")"; __ocver="$(opencode --version 2>/dev/null | head -n1)"; __ocprev="$(cat "$__ocdir/.opencode-version" 2>/dev/null || true)"; if [ -n "$__ocver" ] && [ -f "$__ocdb" ] && [ "$__ocver" != "$__ocprev" ]; then echo "[paperclip] opencode upgraded ('$__ocprev' -> '$__ocver'); resetting $__ocdb to avoid stale-schema crash" >&2; rm -f "$__ocdb" "$__ocdb-shm" "$__ocdb-wal" 2>/dev/null || true; else __ocbytes=0; for __ocf in "$__ocdb" "$__ocdb-wal" "$__ocdb-shm"; do if [ -f "$__ocf" ]; then __ocsz="$(wc -c < "$__ocf" 2>/dev/null || echo 0)"; __ocsz="\${__ocsz##* }"; __ocbytes=$((__ocbytes + \${__ocsz:-0})); fi; done; if [ -f "$__ocdb" ] && [ "$__ocbytes" -gt 524288000 ]; then echo "[paperclip] opencode DB $__ocbytes bytes exceeds 524288000; resetting $__ocdb to cap growth" >&2; rm -f "$__ocdb" "$__ocdb-shm" "$__ocdb-wal" 2>/dev/null || true; fi; fi; if [ -n "$__ocver" ]; then mkdir -p "$__ocdir" 2>/dev/null || true; printf '%s' "$__ocver" > "$__ocdir/.opencode-version" 2>/dev/null || true; fi; `
    : "";
  const credentialSetup = [ccrotateRefresh, authBootstrap]
    .filter((snippet) => snippet.length > 0)
    .map((snippet) => `${snippet}; `)
    .join("");
  // Adapter-managed OpenCode runtime (see runtime-pin.ts). Must precede every
  // `opencode` call in the pipeline: the launchers, the db-reset guard's
  // `opencode --version` stamp, `/compact` and the main run all resolve the
  // binary through PATH. Empty when opencodeVersion is "image", which keeps
  // the command byte-identical to the pre-pin pipeline.
  const opencodeRuntime = opencodeVersion
    ? `${buildOpencodeRuntimeShell({ version: opencodeVersion, dataMountPath: workspaceMountPath, companyId })}; `
    : "";
  // PEN-4446: state, in this pod's own log, whether this image carries the
  // root-owned GitHub egress wrappers and whether they win resolution. Placed
  // ahead of `workspaceSetup` because that stage already runs `git` against
  // origin, so a verdict emitted after it would describe a pod that had
  // already made unscrubbed egress. Unconditional by design: it must cover the
  // `opencodeVersion: "image"` runs too, where `opencodeRuntime` is empty.
  const imageWrapperPreflight = buildImageWrapperPreflightShell();
  // PEN-4518: state, in this pod's own log, whether the pre-push publish guard
  // is reachable FROM HERE. The seed writes it to the PVC and a narrowed Job
  // pod sees an overlay, so the seed's success log cannot answer this and the
  // three source-string suites that cover the path were all green while the
  // fleet could not push. Placed beside the wrapper preflight and ahead of
  // `workspaceSetup` for the same reason: that stage runs `git` against origin,
  // so a verdict after it would describe a pod that had already reached GitHub.
  // Advisory — the push path already fails closed; this buys time-to-diagnosis.
  const prePushHookPreflight = buildPrePushHookPreflightShell({ dataMountPath: workspaceMountPath });
  const baseMainCommand = `set -o pipefail; ${imageWrapperPreflight}; ${prePushHookPreflight}; ${isolatedRuntimePrep}${opencodeRuntime}${enterWorkspace}${workspaceSetup}${sharedDocsBridge}${sharedDocOverlaySetup}${credentialSetup}${envGuardPluginSetup}${configSetup}${dbResetGuard}${buildModelFallbackShell(model)}${compactPrefix}mkdir -p $(dirname ${shellQuote(podLogPath)}) && : > ${shellQuote(podLogPath)} && cat /tmp/prompt/prompt.txt | ${launcherCommand} ${opencodeArgsEscaped} | tee -a ${shellQuote(podLogPath)}`;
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
        "paperclip.io/adapter-type": "opencode_k8s",
        "paperclip.io/agent-name": agent.name,
        // The server reads this file's mtime as the run's progress while it cannot attach.
        "paperclip.io/pod-log-path": podLogPath,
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
              // Build the init container command + env. Always writes prompt.txt;
              // when an MCP fleet was assembled (baseline or per-agent override),
              // copies the merged opencode.json from its Secret-backed volume.
              // Ponytail-only configuration stays in the safe XDG config that
              // the main container writes; OPENCODE_CONFIG is only needed when
              // MCP entries replace that config source.
              const cmdParts: string[] = [];
              const initEnv: k8s.V1EnvVar[] = runtimePromptUrl
                ? [
                    { name: "PAPERCLIP_RUNTIME_PROMPT_URL", value: runtimePromptUrl },
                    { name: RUNTIME_PROMPT_TOKEN, valueFrom: { secretKeyRef: { name: envSecretName, key: RUNTIME_PROMPT_TOKEN } } },
                  ]
                : input.promptSecretName
                ? []
                : [{ name: "PROMPT_CONTENT", value: prompt }];
              if (!runtimePromptUrl) {
                if (input.promptSecretName) {
                  cmdParts.push(
                    input.promptSecretGzip
                      ? "gzip -dc /tmp/prompt-secret/prompt.gz > /tmp/prompt/prompt.txt"
                      : "cp /tmp/prompt-secret/prompt /tmp/prompt/prompt.txt",
                  );
                } else {
                  cmdParts.push(`printf '%s' \"$PROMPT_CONTENT\" > /tmp/prompt/prompt.txt`);
                }
              }
              if (mcpConfigSecret && !runtimePromptUrl) {
                cmdParts.push("cp /tmp/mcp-secret/opencode.json /tmp/prompt/opencode.json");
              }
              const initVolumeMounts: k8s.V1VolumeMount[] = [
                { name: "prompt", mountPath: "/tmp/prompt" },
              ];
              if (input.promptSecretName) {
                initVolumeMounts.push({ name: "prompt-secret", mountPath: "/tmp/prompt-secret", readOnly: true });
              }
              if (mcpConfigSecret) {
                initVolumeMounts.push({ name: "mcp-config-secret", mountPath: "/tmp/mcp-secret", readOnly: true });
              }
              const initContainer: k8s.V1Container = {
                name: "write-prompt",
                image: runtimePromptUrl ? selfPod.image : "busybox:1.36",
                imagePullPolicy: "IfNotPresent",
                command: runtimePromptUrl
                  ? ["node", "-e", DOWNLOAD_RUNTIME_PROMPT, ...(mcpConfigSecret ? ["copy-mcp"] : [])]
                  : ["sh", "-c", cmdParts.join(" && ")],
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
              name: "opencode",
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
  if (!podSpec) throw new Error("opencode_k8s: generated Job is missing a pod spec");
  const literalSensitiveNames = findLiteralSensitiveEnvVarsInPodSpec(podSpec);
  if (literalSensitiveNames.length > 0) {
    throw new Error(
      `opencode_k8s: refusing to build Job manifest - sensitive-named env var(s) would be injected as a literal value instead of secretKeyRef: ${literalSensitiveNames.join(", ")}`,
    );
  }
  const serverOnlyNames = findServerOnlyEnvVarsInPodSpec(podSpec);
  if (serverOnlyNames.length > 0) {
    throw new Error(
      `opencode_k8s: refusing to build Job manifest - server-only credential env var(s) would be propagated to the agent pod: ${serverOnlyNames.join(", ")}`,
    );
  }

  return {
    job,
    jobName,
    namespace,
    prompt,
    opencodeArgs,
    promptMetrics,
    podLogPath,
    opencodeVersion,
    envSecret,
    mcpConfigSecret,
    sharedDocsSecret,
    dataMounts: dataPlan?.mounts ?? readableWithoutVolume(),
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
