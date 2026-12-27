import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants as fsConstants, createReadStream, createWriteStream, promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import type { RunProcessResult } from "./server-utils.js";
import {
  branchFromHeadRef,
  buildRemoteGitOpenCheckScript,
  buildRemoteShallowBoundariesScript,
  fetchGitBundleRecoveringShallow,
  GIT_LISTING_MAX_BUFFER,
  GIT_READ_TIMEOUT_MS,
  gitStateNotRead,
  hostDroppedBaseCommit,
  nullIfGitAnswered,
  deleteImportedGitRef,
  keepUnintegratedRunCommits,
  mergeImportedGitTree,
  overwrittenHostFilesDir,
  readGitHead,
  reportOverwrittenHostFiles,
  withHistoryError,
  restoreFailure,
  runLocalGit,
} from "./git-workspace-sync.js";
import type { DirectorySnapshot } from "./workspace-restore-merge.js";
import {
  isCopyable,
  MAKE_OWNER_READABLE_COMMAND,
  mergeDirectoryWithBaseline,
  removeStagingDir,
} from "./workspace-restore-merge.js";
import {
  createRuntimeProgressReporter,
  type RuntimeProgressDirection,
  type RuntimeProgressPhase,
  type RuntimeProgressSink,
} from "./runtime-progress.js";

export interface SshConnectionConfig {
  host: string;
  port: number;
  username: string;
  remoteWorkspacePath: string;
  privateKey: string | null;
  knownHosts: string | null;
  strictHostKeyChecking: boolean;
}

/**
 * Thrown when the remote tar extract during workspace import hits a path it
 * cannot reconcile (file-vs-dir or symlink conflict that --overwrite cannot
 * resolve). Carries the offending paths so the orchestrator can re-emit as
 * `EnvironmentRunError("workspace_import_conflict", { paths })` for the
 * recovery owner without parsing logs. See BLO-1497.
 */
export class WorkspaceImportConflictError extends Error {
  readonly code = "workspace_import_conflict" as const;
  readonly paths: string[];
  readonly stderr: string;

  constructor(input: { paths: string[]; stderr: string; remoteDir: string }) {
    const preview = input.paths.slice(0, 3).join(", ");
    const suffix = input.paths.length > 3 ? `, +${input.paths.length - 3} more` : "";
    super(
      `Workspace import into ${input.remoteDir} hit ${input.paths.length} unrecoverable path conflict${input.paths.length === 1 ? "" : "s"}: ${preview}${suffix}`,
    );
    this.name = "WorkspaceImportConflictError";
    this.paths = input.paths;
    this.stderr = input.stderr;
  }
}

const TAR_CONFLICT_PATH_PATTERNS: RegExp[] = [
  /tar:\s+(?<path>[^:]+):\s+Cannot open:\s+(?:File exists|Is a directory|Not a directory|Permission denied)\.?/g,
  /tar:\s+(?<path>[^:]+):\s+Cannot mkdir:\s+File exists\.?/g,
  /tar:\s+(?<path>[^:]+):\s+Cannot create symlink to .*:\s+File exists\.?/g,
  /tar:\s+(?<path>[^:]+):\s+Cannot hard link to .*:\s+File exists\.?/g,
  /tar:\s+(?<path>[^:]+):\s+Cannot create directory:\s+(?:Not a directory|File exists)\.?/g,
  /tar:\s+(?<path>[^:]+):\s+Cannot unlink:\s+(?:Is a directory|Permission denied|Directory not empty)\.?/g,
  /tar:\s+(?<path>[^:]+):\s+Cannot rmdir:\s+(?:Directory not empty|Permission denied)\.?/g,
];

export function extractTarConflictPaths(stderr: string): string[] {
  if (!stderr) return [];
  const seen = new Set<string>();
  for (const pattern of TAR_CONFLICT_PATH_PATTERNS) {
    for (const match of stderr.matchAll(pattern)) {
      const raw = match.groups?.path ?? match[1];
      if (!raw) continue;
      const trimmed = raw.trim().replace(/^\.\//, "");
      if (trimmed.length > 0) seen.add(trimmed);
    }
  }
  return [...seen];
}

export interface SshCommandResult {
  stdout: string;
  stderr: string;
}

export interface SshRemoteExecutionSpec extends SshConnectionConfig {
  remoteCwd: string;
}

export function createSshCommandManagedRuntimeRunner(input: {
  spec: SshRemoteExecutionSpec;
  defaultCwd?: string | null;
  maxBufferBytes?: number | null;
}): CommandManagedRuntimeRunner {
  const defaultCwd = input.defaultCwd?.trim() || input.spec.remoteCwd;
  const maxBufferBytes =
    typeof input.maxBufferBytes === "number" && Number.isFinite(input.maxBufferBytes) && input.maxBufferBytes > 0
      ? Math.trunc(input.maxBufferBytes)
      : 1024 * 1024;

  return {
    execute: async (commandInput): Promise<RunProcessResult> => {
      const startedAt = new Date().toISOString();
      const command = commandInput.command.trim();
      const args = commandInput.args ?? [];
      const cwd = commandInput.cwd?.trim() || defaultCwd;
      const envEntries = Object.entries(commandInput.env ?? {})
        .filter((entry): entry is [string, string] => typeof entry[1] === "string");
      const envPrefix = envEntries.length > 0
        ? `env ${envEntries.map(([key, value]) => `${key}=${shellQuote(value)}`).join(" ")} `
        : "";
      const exportPrefix = envEntries.length > 0
        ? envEntries.map(([key, value]) => `export ${key}=${shellQuote(value)};`).join(" ") + " "
        : "";
      const commandScript = command === "sh" || command === "bash"
        ? (args[0] === "-c" || args[0] === "-lc") && typeof args[1] === "string"
          ? `${exportPrefix}${args[1]}`
          : `${envPrefix}exec ${[shellQuote(command), ...args.map((arg) => shellQuote(arg))].join(" ")}`
        : `${envPrefix}exec ${[shellQuote(command), ...args.map((arg) => shellQuote(arg))].join(" ")}`;
      const remoteCommand = `cd ${shellQuote(cwd)} && ${commandScript}`;

      try {
        const result = await runSshCommand(input.spec, remoteCommand, {
          stdin: commandInput.stdin,
          timeoutMs: commandInput.timeoutMs,
          maxBuffer: maxBufferBytes,
        });
        if (result.stdout) await commandInput.onLog?.("stdout", result.stdout);
        if (result.stderr) await commandInput.onLog?.("stderr", result.stderr);
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: result.stdout,
          stderr: result.stderr,
          pid: null,
          startedAt,
        };
      } catch (error) {
        const failure = error as {
          stdout?: unknown;
          stderr?: unknown;
          code?: unknown;
          signal?: unknown;
          killed?: unknown;
        };
        const stdout = typeof failure.stdout === "string" ? failure.stdout : "";
        const stderr = typeof failure.stderr === "string"
          ? failure.stderr
          : error instanceof Error
            ? error.message
            : String(error);
        if (stdout) await commandInput.onLog?.("stdout", stdout);
        if (stderr) await commandInput.onLog?.("stderr", stderr);
        return {
          exitCode: typeof failure.code === "number" ? failure.code : null,
          signal: typeof failure.signal === "string" ? failure.signal : null,
          timedOut: failure.killed === true,
          stdout,
          stderr,
          pid: null,
          startedAt,
        };
      }
    },
  };
}

export interface SshEnvLabSupport {
  supported: boolean;
  reason: string | null;
}

export interface SshEnvLabFixtureState {
  kind: "ssh_openbsd";
  bindHost: string;
  host: string;
  port: number;
  username: string;
  rootDir: string;
  workspaceDir: string;
  statePath: string;
  pid: number;
  createdAt: string;
  clientPrivateKeyPath: string;
  clientPublicKeyPath: string;
  hostPrivateKeyPath: string;
  hostPublicKeyPath: string;
  authorizedKeysPath: string;
  knownHostsPath: string;
  sshdConfigPath: string;
  sshdLogPath: string;
}

interface LocalGitWorkspaceSnapshot {
  headCommit: string;
  branchName: string | null;
  deletedPaths: string[];
}

export function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

// Runs on the remote host before the caller's script, in both branches of
// `encodeRemoteScript`. nvm installs into ~/.bashrc, which a non-interactive
// `bash -l` never reads, so load it explicitly (`command .` keeps a syntax error
// in nvm.sh from killing a POSIX shell; a bare `. file || true` does not).
// Without bash nothing reads a login profile at all, so the POSIX fallback also
// loads .profile/.zprofile (never under bash: .zprofile is zsh syntax). Those
// run in a child `sh` and only their exports are imported (`export -p`), so a
// profile that calls `exit`, or leaks `set -e`/`set -u`/`trap`, cannot skip or
// reshape the caller's command. Anything it exits before exporting is dropped.
const REMOTE_PROFILE_PRELUDE = [
  'if [ -z "${BASH_VERSION:-}" ]; then',
  '  for _pf in "$HOME/.profile" "$HOME/.zprofile"; do',
  '    [ -f "$_pf" ] || continue',
  `    _pe=$(_pf="$_pf" sh -c '. "$_pf" >/dev/null 2>&1; export -p' 2>/dev/null </dev/null) && command eval "$_pe" >/dev/null 2>&1 || true`,
  "  done",
  "  unset _pf _pe",
  "fi",
  'export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"',
  '[ -s "$NVM_DIR/nvm.sh" ] && command . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 </dev/null || true',
].join("\n");

// ssh hands this string to the remote account's login shell, which may be fish
// or csh, so it must be one simple command every shell parses the same way:
// `sh -c '<fixed script>'`. The user's script travels as base64 inside that
// fixed script and never reaches the login shell's parser.
// Exported for ssh-remote-wrapper.test.ts, which runs the result under real shells.
export function encodeRemoteScript(script: string): string {
  const encoded = Buffer.from(`${REMOTE_PROFILE_PRELUDE}\n${script}`, "utf8").toString("base64");
  const wrapper = [
    `e=${encoded}`,
    // `base64 -D` is the older BSD/macOS spelling of `-d`.
    's=$(printf %s "$e" | base64 -d 2>/dev/null || printf %s "$e" | base64 -D 2>/dev/null)',
    // An empty decode would make `bash -lc ""` exit 0 and report success for
    // a command that never ran.
    '[ -n "$s" ] || { echo "paperclip: cannot decode remote script (base64 -d/-D failed)" >&2; exit 127; }',
    // `bash -l` sources /etc/profile and the user's profile before our script
    // starts; their banners would land in remote stdout/stderr. Park the real
    // fds on 3/4, silence startup, and restore them as the script's first act.
    // Stdin is parked on 5 too, so a profile cannot eat the caller's input.
    // A profile that closes 3, 4 or 5 must fail, not run unheard and exit 0.
    "if command -v bash >/dev/null 2>&1; then " +
      'exec bash -lc "exec 0<&5 1>&3 2>&4 3>&- 4>&- 5<&- || exit 127; $s" 5<&0 3>&1 4>&2 </dev/null >/dev/null 2>&1; ' +
      'else exec sh -c "$s"; fi',
  ].join("; ");
  return `sh -c ${shellQuote(wrapper)}`;
}

function isValidShellEnvKey(value: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

export function parseSshRemoteExecutionSpec(value: unknown): SshRemoteExecutionSpec | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const parsed = value as Record<string, unknown>;
  const host = typeof parsed.host === "string" ? parsed.host.trim() : "";
  const username = typeof parsed.username === "string" ? parsed.username.trim() : "";
  const remoteCwd = typeof parsed.remoteCwd === "string" ? parsed.remoteCwd.trim() : "";
  const portValue = typeof parsed.port === "number" ? parsed.port : Number(parsed.port);
  if (!host || !username || !remoteCwd || !Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
    return null;
  }

  return {
    host,
    port: portValue,
    username,
    remoteCwd,
    remoteWorkspacePath:
      typeof parsed.remoteWorkspacePath === "string" && parsed.remoteWorkspacePath.trim().length > 0
        ? parsed.remoteWorkspacePath.trim()
        : remoteCwd,
    privateKey: typeof parsed.privateKey === "string" && parsed.privateKey.length > 0 ? parsed.privateKey : null,
    knownHosts: typeof parsed.knownHosts === "string" && parsed.knownHosts.length > 0 ? parsed.knownHosts : null,
    strictHostKeyChecking:
      typeof parsed.strictHostKeyChecking === "boolean" ? parsed.strictHostKeyChecking : true,
  };
}

function normalizeHttpUrlCandidate(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

const DEFAULT_PAPERCLIP_API_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PAPERCLIP_API_PROBE_ATTEMPTS = 3;
const MAX_PAPERCLIP_API_PROBE_ATTEMPTS = 10;
const DEFAULT_PAPERCLIP_API_PROBE_TOTAL_BUDGET_MS = 30_000;
// Per BLO-1490: 300 ms base, sampled uniform from [250, 750] ms per attempt.
// Short-and-jittered absorbs the sub-second SSH-handshake stalls observed on
// the worker host without pathologically inflating lease-acquire latency.
const PROBE_BACKOFF_JITTER_MIN_MS = 250;
const PROBE_BACKOFF_JITTER_MAX_MS = 750;
const PROBE_STDERR_TAIL_BYTES = 512;

function resolveProbeTimeoutMs(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const raw = process.env.PAPERCLIP_RUNTIME_API_PROBE_TIMEOUT_MS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_PAPERCLIP_API_PROBE_TIMEOUT_MS;
}

function resolveProbeAttempts(explicit?: number): number {
  // Cap at MAX_PAPERCLIP_API_PROBE_ATTEMPTS so a fat-fingered "9999" can't
  // strand a heartbeat looping over a flapping upstream.
  const clamp = (value: number): number =>
    Math.min(MAX_PAPERCLIP_API_PROBE_ATTEMPTS, Math.max(1, Math.floor(value)));
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 1) {
    return clamp(explicit);
  }
  const raw = process.env.PAPERCLIP_RUNTIME_API_PROBE_ATTEMPTS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 1) return clamp(parsed);
  }
  return DEFAULT_PAPERCLIP_API_PROBE_ATTEMPTS;
}

function resolveProbeTotalBudgetMs(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const raw = process.env.PAPERCLIP_RUNTIME_API_PROBE_TOTAL_BUDGET_MS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_PAPERCLIP_API_PROBE_TOTAL_BUDGET_MS;
}

/**
 * Backoff is either an explicit array of sleep durations (one per attempt
 * boundary) or a function that samples per-attempt with optional jitter.
 * Tests inject deterministic arrays; production defaults to jittered.
 */
type ProbeBackoffSource =
  | readonly number[]
  | ((attemptIndex: number, randomMs: () => number) => number);

function defaultJitteredBackoff(_attemptIndex: number, randomMs: () => number): number {
  return randomMs();
}

function defaultRandomBackoffMs(): number {
  // Uniform inclusive [PROBE_BACKOFF_JITTER_MIN_MS, PROBE_BACKOFF_JITTER_MAX_MS].
  const span = PROBE_BACKOFF_JITTER_MAX_MS - PROBE_BACKOFF_JITTER_MIN_MS;
  return PROBE_BACKOFF_JITTER_MIN_MS + Math.floor(Math.random() * (span + 1));
}

function resolveProbeBackoff(explicit?: readonly number[]): ProbeBackoffSource {
  const sanitize = (values: unknown): number[] | null => {
    if (!Array.isArray(values)) return null;
    const cleaned = values
      .map((entry) => (typeof entry === "number" ? entry : Number(entry)))
      .filter((entry): entry is number => Number.isFinite(entry) && entry >= 0)
      // Cap each sleep at 30s so a fat-fingered config can never strand a heartbeat.
      .map((entry) => Math.min(entry, 30_000));
    return cleaned.length > 0 ? cleaned : null;
  };
  if (explicit) {
    const cleaned = sanitize(explicit);
    if (cleaned) return cleaned;
  }
  const raw = process.env.PAPERCLIP_RUNTIME_API_PROBE_BACKOFF_MS_JSON;
  if (raw) {
    try {
      const cleaned = sanitize(JSON.parse(raw));
      if (cleaned) return cleaned;
    } catch {
      // Fall through to the default. A malformed knob must never crash acquireRunLease.
    }
  }
  return defaultJitteredBackoff;
}

function resolveBackoffMs(
  source: ProbeBackoffSource,
  attemptIndex: number,
  randomMs: () => number,
): number {
  if (typeof source === "function") return source(attemptIndex, randomMs);
  return source[Math.min(attemptIndex, source.length - 1)] ?? 0;
}

/**
 * Per-attempt detail captured during a Paperclip API probe over SSH. Surfaced
 * via {@link ProbeResult.attempts} so callers can attach the full failure
 * trail to their thrown error / structured log instead of swallowing it.
 */
export interface PaperclipApiProbeAttempt {
  candidate: string;
  attempt: number; // 1-indexed within this candidate
  ok: boolean;
  exitCode: number | null;
  httpStatus: number | null;
  durationMs: number;
  stderrTail: string | null;
  classification: "ok" | "transient" | "permanent";
  error: string | null;
}

export interface PaperclipApiProbeResult {
  url: string | null;
  attempts: PaperclipApiProbeAttempt[];
}

const TRANSIENT_HTTP_STATUSES = new Set<number>([408, 425, 429]);

function classifyHttpStatus(status: number | null): "ok" | "transient" | "permanent" {
  if (status === null) return "transient";
  if (status >= 200 && status < 300) return "ok";
  if (status >= 500 && status < 600) return "transient";
  if (TRANSIENT_HTTP_STATUSES.has(status)) return "transient";
  return "permanent";
}

const PROBE_STATUS_SENTINEL = "__PAPERCLIP_PROBE_HTTP_CODE__:";

/**
 * Test seam: the probe runner. Production code uses {@link runSingleProbe}
 * which executes curl over SSH; tests can pass a fake to avoid spinning up
 * a real sshd + http server per case.
 */
export type SingleProbeRunner = (input: {
  config: SshConnectionConfig;
  healthUrl: string;
  curlSeconds: number;
  timeoutMs: number;
}) => Promise<SingleProbeAttempt>;

export interface SingleProbeAttempt {
  exitCode: number | null;
  httpStatus: number | null;
  durationMs: number;
  stderrTail: string | null;
  sshError: string | null;
}

async function runSingleProbe(input: {
  config: SshConnectionConfig;
  healthUrl: string;
  curlSeconds: number;
  timeoutMs: number;
}): Promise<SingleProbeAttempt> {
  // Capture %{http_code} explicitly. We deliberately drop curl's `-f` so a 5xx
  // returns exit 0 with the actual status code in stdout — letting us
  // distinguish transient (5xx) from permanent (4xx) without parsing stderr.
  // Connection errors keep their non-zero curl exit and surface as null status.
  const remote = `curl -sS -m ${input.curlSeconds} -o /dev/null -w '${PROBE_STATUS_SENTINEL}%{http_code}\\n' ${shellQuote(input.healthUrl)}`;
  const startedAt = Date.now();
  try {
    const result = await runSshCommand(
      input.config,
      remote,
      { timeoutMs: input.timeoutMs },
    );
    const durationMs = Date.now() - startedAt;
    const httpStatus = parseProbeHttpStatus(result.stdout);
    return {
      exitCode: 0,
      httpStatus,
      durationMs,
      stderrTail: tailString(result.stderr, PROBE_STDERR_TAIL_BYTES),
      sshError: null,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const e = err as NodeJS.ErrnoException & { code?: string | number; stdout?: string; stderr?: string };
    const stdout = typeof e?.stdout === "string" ? e.stdout : "";
    const stderr = typeof e?.stderr === "string" ? e.stderr : "";
    const exitCodeRaw = (e as { code?: unknown })?.code;
    const exitCode =
      typeof exitCodeRaw === "number"
        ? exitCodeRaw
        : typeof exitCodeRaw === "string" && /^\d+$/.test(exitCodeRaw)
          ? Number(exitCodeRaw)
          : null;
    return {
      exitCode,
      httpStatus: parseProbeHttpStatus(stdout),
      durationMs,
      stderrTail: tailString(stderr, PROBE_STDERR_TAIL_BYTES),
      sshError: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseProbeHttpStatus(stdout: string): number | null {
  const idx = stdout.lastIndexOf(PROBE_STATUS_SENTINEL);
  if (idx < 0) return null;
  const tail = stdout.slice(idx + PROBE_STATUS_SENTINEL.length).trim();
  const match = tail.match(/^(\d{3})/);
  if (!match) return null;
  const status = Number.parseInt(match[1], 10);
  // curl writes 000 when no HTTP response was received (DNS/TCP/TLS failure).
  return status === 0 ? null : status;
}

export function tailString(value: string | null | undefined, bytes: number): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length <= bytes) return trimmed;
  // The cut must not leave the low half of a surrogate pair.
  return `…${trimmed.slice(-bytes).replace(/^[\uDC00-\uDFFF]/, "")}`;
}

function dedupeCandidates(...sources: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const source of sources) {
    for (const candidate of source) {
      const normalized = normalizeHttpUrlCandidate(candidate);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      ordered.push(normalized);
    }
  }
  return ordered;
}

export async function findReachablePaperclipApiUrlOverSsh(input: {
  config: SshConnectionConfig;
  candidates: string[];
  /** If provided, this candidate is probed first (cache short-circuit). */
  preferredCandidate?: string | null;
  timeoutMs?: number;
  /** Per-candidate attempt count. Env: PAPERCLIP_RUNTIME_API_PROBE_ATTEMPTS. */
  attempts?: number;
  /**
   * Wall-clock cap across the whole candidate sweep. Prevents pathological
   * lease-acquire latency when every candidate is flapping. Env:
   * PAPERCLIP_RUNTIME_API_PROBE_TOTAL_BUDGET_MS.
   */
  totalBudgetMs?: number;
  /** Sleep between retries in ms; index N is the wait BEFORE attempt N+2. */
  backoffMs?: readonly number[];
  /** Test-only seam to skip real sleeps in unit tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Test-only seam: fake the curl-over-SSH runner. */
  runProbe?: SingleProbeRunner;
  /** Test-only seam: deterministic clock for total-budget enforcement. */
  now?: () => number;
  /** Test-only seam: deterministic jitter sample. */
  randomBackoffMs?: () => number;
}): Promise<PaperclipApiProbeResult> {
  const orderedCandidates = dedupeCandidates(
    input.preferredCandidate ? [input.preferredCandidate] : [],
    input.candidates,
  );

  const timeoutMs = resolveProbeTimeoutMs(input.timeoutMs);
  const curlSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const probeAttempts = resolveProbeAttempts(input.attempts);
  const totalBudgetMs = resolveProbeTotalBudgetMs(input.totalBudgetMs);
  const backoffSource = resolveProbeBackoff(input.backoffMs);
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const runProbe: SingleProbeRunner = input.runProbe ?? runSingleProbe;
  const now = input.now ?? (() => Date.now());
  const randomBackoffMs = input.randomBackoffMs ?? defaultRandomBackoffMs;

  const startedAt = now();
  const elapsedMs = (): number => now() - startedAt;
  const isBudgetExhausted = (): boolean => elapsedMs() >= totalBudgetMs;

  const attemptsLog: PaperclipApiProbeAttempt[] = [];

  outer: for (const candidate of orderedCandidates) {
    const healthUrl = new URL("/api/health", candidate).toString();
    for (let attemptIndex = 0; attemptIndex < probeAttempts; attemptIndex++) {
      // Budget check BEFORE issuing a probe — we don't want to start a curl
      // we can't afford. The check is intentionally on entry to each attempt,
      // not just before sleep, so a slow probe + tight budget can't sneak in
      // an extra request after the budget elapsed.
      if (isBudgetExhausted()) break outer;

      const probe = await runProbe({ config: input.config, healthUrl, curlSeconds, timeoutMs });
      // Classification rules:
      //  - ok: HTTP 2xx with curl exit 0
      //  - permanent: HTTP 3xx/4xx (except 408/425/429) — retrying won't help
      //  - transient: anything else (5xx, 408/425/429, curl exit != 0, ssh
      //    timeout / network blip). Default to transient on uncertainty so a
      //    misclassified failure still gets the retry budget rather than
      //    falling through to "all candidates dead" on the first hiccup.
      const classification: PaperclipApiProbeAttempt["classification"] = (() => {
        if (probe.exitCode === 0 && probe.httpStatus !== null) {
          return classifyHttpStatus(probe.httpStatus);
        }
        return "transient";
      })();

      const ok = classification === "ok";
      const errorMessage = ok
        ? null
        : probe.sshError ??
          (probe.httpStatus !== null ? `HTTP ${probe.httpStatus}` : `curl exit ${probe.exitCode ?? "?"}`);
      const recorded: PaperclipApiProbeAttempt = {
        candidate,
        attempt: attemptIndex + 1,
        ok,
        exitCode: probe.exitCode,
        httpStatus: probe.httpStatus,
        durationMs: probe.durationMs,
        stderrTail: probe.stderrTail,
        classification,
        error: errorMessage,
      };
      attemptsLog.push(recorded);

      if (ok) {
        return { url: candidate, attempts: attemptsLog };
      }

      // Spec (BLO-1490): "Log (at info) each failed attempt with: candidate
      // URL, attempt index, error class, elapsed ms." Emit here so the line
      // shape is identical regardless of caller. Caller can attach further
      // context (env id, host) but cannot drop these fields.
      logFailedProbeAttempt(recorded);

      // Permanent failures — don't burn the retry budget on this candidate.
      if (classification === "permanent") {
        break;
      }

      const isLastAttempt = attemptIndex === probeAttempts - 1;
      if (isLastAttempt) break;

      const waitMs = resolveBackoffMs(backoffSource, attemptIndex, randomBackoffMs);
      // Cap the sleep so we don't sit idle past the total budget. If there's
      // no budget left for *any* sleep, drop straight into the next attempt
      // — but the budget check at the top of the next iteration will catch
      // an exhausted budget and exit the sweep cleanly.
      const remainingBudget = totalBudgetMs - elapsedMs();
      if (remainingBudget <= 0) break outer;
      const cappedWait = Math.min(Math.max(0, waitMs), remainingBudget);
      if (cappedWait > 0) {
        await sleep(cappedWait);
      }
    }
  }

  return { url: null, attempts: attemptsLog };
}

function logFailedProbeAttempt(attempt: PaperclipApiProbeAttempt): void {
  // Structured single-line log. Keep field order stable so log-scrapers
  // (Loki / journalctl greps) can parse without a schema bump.
  // eslint-disable-next-line no-console
  console.info(
    `[ssh-probe] ` +
      `candidate=${attempt.candidate} ` +
      `attempt=${attempt.attempt} ` +
      `class=${attempt.classification} ` +
      `status=${attempt.httpStatus ?? "none"} ` +
      `exit=${attempt.exitCode ?? "none"} ` +
      `durationMs=${attempt.durationMs}` +
      (attempt.error ? ` error="${attempt.error.replace(/"/g, "'")}"` : ""),
  );
}

async function execFileText(
  file: string,
  args: string[],
  options: {
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await new Promise<SshCommandResult>((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: options.timeout ?? 15_000,
        maxBuffer: options.maxBuffer ?? 1024 * 128,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout: stdout ?? "", stderr: stderr ?? "" }));
          return;
        }
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
  });
}

async function spawnText(
  file: string,
  args: string[],
  options: {
    stdin?: string;
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await new Promise<SshCommandResult>((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: [options.stdin != null ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const maxBuffer = options.maxBuffer ?? 1024 * 128;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finishReject = (error: Error & { stdout?: string; stderr?: string; code?: number | null; killed?: boolean }) => {
      if (settled) return;
      settled = true;
      error.stdout = stdout;
      error.stderr = stderr;
      error.killed = timedOut;
      reject(error);
    };

    const append = (
      streamName: "stdout" | "stderr",
      chunk: unknown,
    ) => {
      const text = String(chunk);
      if (streamName === "stdout") {
        stdout += text;
      } else {
        stderr += text;
      }
      if (Buffer.byteLength(stdout, "utf8") > maxBuffer || Buffer.byteLength(stderr, "utf8") > maxBuffer) {
        child.kill("SIGTERM");
        finishReject(Object.assign(new Error(`Process output exceeded maxBuffer of ${maxBuffer} bytes.`), {
          code: null,
        }));
      }
    };

    let killEscalation: NodeJS.Timeout | null = null;
    const timeout = options.timeout && options.timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          // Escalate to SIGKILL after a 5s grace window so a hung remote
          // command that ignores SIGTERM cannot keep the child alive
          // indefinitely.
          killEscalation = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // child may have already exited between the SIGTERM and the
              // escalation — that's fine.
            }
          }, 5_000);
          killEscalation.unref?.();
        }, options.timeout)
      : null;

    const clearTimers = () => {
      if (timeout) clearTimeout(timeout);
      if (killEscalation) clearTimeout(killEscalation);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      append("stdout", chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      append("stderr", chunk);
    });

    child.on("error", (error) => {
      clearTimers();
      finishReject(Object.assign(error, { code: null }));
    });

    let stdinError: Error | undefined;

    child.on("close", (code, signal) => {
      clearTimers();
      if (settled) return;
      settled = true;
      // Another child's exit can reap this one before its EPIPE is raised.
      if (code === 0 && options.stdin != null && child.stdin && !child.stdin.writableFinished) {
        stdinError ??= new Error("process exited before reading it all");
      }
      if (code === 0 && !stdinError) {
        resolve({ stdout, stderr });
        return;
      }
      const message = code === 0 && stdinError
        ? `Input was not fully delivered: ${stdinError.message}`
        : stderr.trim() || stdout.trim() || `Process exited with code ${code ?? -1}`;
      reject(Object.assign(new Error(message), {
        stdout,
        stderr,
        code,
        signal,
        killed: timedOut,
      }));
    });

    if (options.stdin != null && child.stdin) {
      child.stdin.on("error", (error) => { stdinError = error; }); // EPIPE: the close handler reports it
      child.stdin.end(options.stdin);
    }
  });
}

async function commandExists(command: string): Promise<boolean> {
  return (await resolveCommandPath(command)) !== null;
}

async function resolveCommandPath(command: string): Promise<string | null> {
  try {
    const result = await execFileText("sh", ["-c", `command -v ${shellQuote(command)}`], {
      timeout: 5_000,
      maxBuffer: 8 * 1024,
    });
    const resolved = result.stdout.trim().split("\n")[0]?.trim() ?? "";
    return resolved.length > 0 ? resolved : null;
  } catch {
    return null;
  }
}

async function withTempFile(
  prefix: string,
  contents: string,
  mode: number,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const filePath = path.join(dir, "payload");
  const normalizedContents = contents.endsWith("\n") ? contents : `${contents}\n`;
  await fs.writeFile(filePath, normalizedContents, { mode, encoding: "utf8" });
  return {
    path: filePath,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

async function createSshAuthArgs(
  config: Pick<SshConnectionConfig, "privateKey" | "knownHosts" | "strictHostKeyChecking">,
): Promise<{ args: string[]; cleanup: () => Promise<void> }> {
  const tempFiles: Array<() => Promise<void>> = [];
  const sshArgs = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    `StrictHostKeyChecking=${config.strictHostKeyChecking ? "yes" : "no"}`,
  ];

  if (config.strictHostKeyChecking) {
    if (config.knownHosts) {
      const knownHosts = await withTempFile("paperclip-ssh-known-hosts-", config.knownHosts, 0o600);
      tempFiles.push(knownHosts.cleanup);
      sshArgs.push("-o", `UserKnownHostsFile=${knownHosts.path}`);
    }
  } else {
    sshArgs.push("-o", "UserKnownHostsFile=/dev/null");
  }

  if (config.privateKey) {
    const privateKey = await withTempFile("paperclip-ssh-key-", config.privateKey, 0o600);
    tempFiles.push(privateKey.cleanup);
    sshArgs.push("-i", privateKey.path);
  }

  return {
    args: sshArgs,
    cleanup: async () => {
      await Promise.all(tempFiles.map((cleanup) => cleanup()));
    },
  };
}

function tarExcludeArgs(exclude: string[] | undefined): string[] {
  const combined = ["._*", ...(exclude ?? [])];
  return combined.flatMap((entry) => ["--exclude", entry]);
}

function tarSpawnEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Prevent macOS bsdtar from emitting AppleDouble metadata files like ._README.md.
    COPYFILE_DISABLE: "1",
  };
}

// Converts a tar `--exclude` pattern into a regexp for the local-size estimate.
// We only need approximate fidelity here (the estimate feeds a clamped percent),
// so we support the literal names and `*`/`?` globs used in practice.
function tarPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

// Walks `localDir` summing regular-file sizes, mirroring tar's `--exclude`
// handling (plus the implicit `._*`) and `followSymlinks` so the to-ssh upload
// can report an estimated total before tar finishes producing the stream.
async function estimateLocalDirSize(input: {
  localDir: string;
  exclude?: string[];
  followSymlinks?: boolean;
}): Promise<number> {
  const regexes = ["._*", ...(input.exclude ?? [])].map(tarPatternToRegExp);
  const isExcluded = (relPath: string, base: string) =>
    regexes.some((regex) => regex.test(relPath) || regex.test(base));

  let total = 0;
  const walk = async (dir: string, relative: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (isExcluded(entryRelative, entry.name)) continue;
      const full = path.join(dir, entry.name);
      const stats = await (input.followSymlinks ? fs.stat(full) : fs.lstat(full)).catch(() => null);
      if (!stats) continue;
      if (stats.isDirectory()) {
        await walk(full, entryRelative);
      } else if (stats.isFile()) {
        total += stats.size;
      }
    }
  };
  await walk(input.localDir, "");
  return total;
}

// Best-effort remote size probe for the from-ssh restore. `du -sk` is POSIX and
// available on the BSD/Linux remotes we target; it over-counts (block-rounded,
// includes excluded dirs) which keeps the reported percent safely below 100
// until the stream actually closes. Returns null when unavailable so the caller
// falls back to MB-received mode.
async function probeRemoteDirSize(input: {
  spec: SshConnectionConfig;
  remoteDir: string;
}): Promise<number | null> {
  try {
    const result = await runSshScript(
      input.spec,
      `du -sk ${shellQuote(input.remoteDir)} 2>/dev/null | cut -f1`,
      { timeoutMs: 15_000, maxBuffer: 16 * 1024 },
    );
    const kilobytes = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(kilobytes) && kilobytes > 0 ? kilobytes * 1024 : null;
  } catch {
    return null;
  }
}

interface TransferProgress {
  // Backpressure-respecting counter to splice into a transport pipe.
  counter: Transform;
  // Last cumulative byte count observed by the counter.
  transferred: () => number;
  // Emit the terminal completion line. Idempotent.
  finish: () => Promise<void>;
  // Emit a terminal failure marker instead of a completion line. Idempotent.
  fail: () => Promise<void>;
}

// Wraps a throttled progress reporter behind a counting Transform so transports
// can `source.pipe(progress.counter).pipe(dest)`. When `totalBytes` is a known
// exact size (e.g. a git bundle) the reporter emits an exact percentage. When it
// is an estimate (tar upload / remote probe) we clamp the reported bytes to 99%
// of the estimate so an inaccurate total never shows a premature 100%; `finish`
// then emits the terminal 100% (or, in MB-only mode, the final MB) line.
//
// `totalBytes` may be a promise so an expensive size estimate (a local dir walk
// or a remote `du` probe) runs concurrently with the transfer instead of
// blocking the pipe from opening. Until it resolves the counter reports bytes in
// MB-only mode, then adopts the percentage once the total is known; `finish`
// awaits the estimate so the terminal 100% line is still guaranteed.
function createTransferProgress(input: {
  onProgress: RuntimeProgressSink;
  phase: RuntimeProgressPhase;
  direction: RuntimeProgressDirection;
  label?: string;
  totalBytes: number | null | Promise<number | null>;
  estimated: boolean;
}): TransferProgress {
  const reporter = createRuntimeProgressReporter({
    sink: input.onProgress,
    phase: input.phase,
    direction: input.direction,
    label: input.label,
    target: "ssh",
  });

  let total: number | null = null;
  let cap: number | null = null;
  const applyTotal = (value: number | null) => {
    total = value != null && value > 0 ? value : null;
    cap = total != null && input.estimated ? Math.floor(total * 0.99) : null;
  };
  const totalReady: Promise<void> =
    input.totalBytes != null && typeof (input.totalBytes as Promise<number | null>).then === "function"
      ? (input.totalBytes as Promise<number | null>).then(applyTotal, () => applyTotal(null))
      : (applyTotal(input.totalBytes as number | null), Promise.resolve());

  let transferred = 0;
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    chain = chain.then(work).catch(() => undefined);
  };

  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      transferred += chunk.length;
      const reported = cap != null ? Math.min(transferred, cap) : transferred;
      const totalSnapshot = total;
      enqueue(() => reporter.report(reported, totalSnapshot));
      callback(null, chunk);
    },
  });

  return {
    counter,
    transferred: () => transferred,
    finish: async () => {
      await chain.catch(() => undefined);
      await totalReady.catch(() => undefined);
      await reporter.complete(total != null ? total : transferred, total).catch(() => undefined);
    },
    fail: async () => {
      await chain.catch(() => undefined);
      await reporter.fail(transferred, total).catch(() => undefined);
    },
  };
}

async function runSshScript(
  config: SshConnectionConfig,
  script: string,
  options: {
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  return await runSshCommand(
    config,
    script,
    options,
  );
}

async function clearLocalDirectory(
  localDir: string,
  preserveEntries: string[] = [],
): Promise<void> {
  await fs.mkdir(localDir, { recursive: true });
  const preserve = new Set(preserveEntries);
  const entries = await fs.readdir(localDir);
  await Promise.all(
    entries
      .filter((entry) => !preserve.has(entry))
      .map((entry) => fs.rm(path.join(localDir, entry), { recursive: true, force: true })),
  );
}

async function copyDirectoryContents(sourceDir: string, targetDir: string): Promise<void> {
  await fs.mkdir(targetDir, { recursive: true });
  const entries = await fs.readdir(sourceDir);
  // Wait for every copy, so none is still writing when the caller removes the staging directory.
  const results = await Promise.allSettled(entries.map(async (entry) => {
    await fs.cp(path.join(sourceDir, entry), path.join(targetDir, entry), {
      recursive: true,
      // Otherwise relative links come back pointing into `sourceDir`, which the caller removes.
      verbatimSymlinks: true,
      force: true,
      preserveTimestamps: true,
      filter: isCopyable,
    });
  }));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

// `null` means there is no history to send: not a work tree, or no commits yet. Every other
// git failure throws, so a repository is never tarred whole, `.git` included (BLO-68218).
async function readLocalGitWorkspaceSnapshot(localDir: string): Promise<LocalGitWorkspaceSnapshot | null> {
  // Generous: these read a large shared checkout on network storage while other runs write to it.
  const git = (args: string[], maxBuffer = 16 * 1024) =>
    runLocalGit(localDir, args, { timeout: GIT_READ_TIMEOUT_MS, maxBuffer });

  try {
    const insideWorkTree = await git(["rev-parse", "--is-inside-work-tree"]);
    if (insideWorkTree.stdout.trim() !== "true") return null;
  } catch (error) {
    nullIfGitAnswered(error);
    // git also says "not a git repository" for a damaged one, so only a folder without `.git` is plain.
    const dotGit = await fs.lstat(path.join(localDir, ".git")).catch((lstatError: NodeJS.ErrnoException) => {
      if (lstatError.code === "ENOENT") return null;
      throw lstatError;
    });
    if (dotGit) throw error;
    return null;
  }

  let headCommit: string;
  try {
    headCommit = (await git(["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw error;
    // Exit 1 is no commits yet, but also a broken branch ref, which `rev-list --all` rejects.
    await git(["rev-list", "-n1", "--all"]);
    return null;
  }

  const [branchResult, deletedResult] = await Promise.all([
    git(["rev-parse", "--symbolic-full-name", "HEAD"]),
    git(["ls-files", "--deleted", "-z"], GIT_LISTING_MAX_BUFFER),
  ]);

  return {
    headCommit,
    branchName: branchFromHeadRef(branchResult.stdout),
    deletedPaths: deletedResult.stdout.split("\0").filter(Boolean),
  };
}

// Cap stderr accumulation. spawn() has no maxBuffer, and a misconfigured
// remote shell or pathological tar output could otherwise grow these strings
// until OOM. 512 KiB is well above what a real conflict report produces; past
// the cap we keep the head (where conflict signatures start) and the tail (where
// the fatal line is) and drop the middle. The marker's colon stops the `[^:]+`
// conflict patterns from matching across the cut. Keeping 256 KiB of head and
// 128 KiB of tail rebuilds once per 128 KiB of output, not once per chunk.
const STDERR_CAP_BYTES = 512 * 1024;
const STDERR_CUT = "\n[stderr truncated: middle omitted]\n";
export function appendCapped(current: string, chunk: unknown): string {
  const next = current + String(chunk);
  if (next.length <= STDERR_CAP_BYTES) return next;
  // Neither cut may leave half of a surrogate pair.
  const head = next.slice(0, STDERR_CAP_BYTES / 2).replace(/[\uD800-\uDBFF]$/, "");
  const tail = next.slice(STDERR_CUT.length - STDERR_CAP_BYTES / 4).replace(/^[\uDC00-\uDFFF]/, "");
  return head + STDERR_CUT + tail;
}

async function streamLocalFileToSsh(input: {
  spec: SshConnectionConfig;
  localFile: string;
  remoteScript: string;
  progress?: TransferProgress;
}): Promise<void> {
  const auth = await createSshAuthArgs(input.spec);
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(input.remoteScript)}`,
  ];

  await new Promise<void>((resolve, reject) => {
    const source = createReadStream(input.localFile);
    const ssh = spawn("ssh", sshArgs, {
      stdio: ["pipe", "ignore", "pipe"],
    });

    let sshStderr = "";
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      source.destroy();
      ssh.kill("SIGTERM");
      reject(error);
    };

    ssh.stderr?.setEncoding("utf8");
    ssh.stderr?.on("data", (chunk) => {
      sshStderr = appendCapped(sshStderr, chunk);
    });
    source.on("error", fail);
    ssh.on("error", fail);
    ssh.stdin?.on("error", () => {}); // EPIPE: the close handler reports the failure
    if (input.progress) {
      input.progress.counter.on("error", fail);
      source.pipe(input.progress.counter).pipe(ssh.stdin ?? null);
    } else {
      source.pipe(ssh.stdin ?? null);
    }
    ssh.on("close", (code) => {
      source.destroy();
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new Error(sshStderr.trim() || `ssh exited with code ${code ?? -1}`));
        return;
      }
      resolve();
    });
  }).finally(auth.cleanup);
}

async function streamSshToLocalFile(input: {
  spec: SshConnectionConfig;
  remoteScript: string;
  localFile: string;
  progress?: TransferProgress;
}): Promise<void> {
  const auth = await createSshAuthArgs(input.spec);
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(input.remoteScript)}`,
  ];

  await new Promise<void>((resolve, reject) => {
    const ssh = spawn("ssh", sshArgs, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const sink = createWriteStream(input.localFile, { mode: 0o600 });

    let sshStderr = "";
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      ssh.kill("SIGTERM");
      sink.destroy();
      reject(error);
    };

    if (input.progress) {
      input.progress.counter.on("error", fail);
      ssh.stdout?.pipe(input.progress.counter).pipe(sink);
    } else {
      ssh.stdout?.pipe(sink);
    }
    ssh.stderr?.setEncoding("utf8");
    ssh.stderr?.on("data", (chunk) => {
      sshStderr = appendCapped(sshStderr, chunk);
    });
    ssh.on("error", fail);
    sink.on("error", fail);
    ssh.on("close", (code) => {
      sink.end(() => {
        if (settled) return;
        settled = true;
        if (code !== 0) {
          reject(new Error(sshStderr.trim() || `ssh exited with code ${code ?? -1}`));
          return;
        }
        resolve();
      });
    });
  }).finally(auth.cleanup);
}

async function importGitWorkspaceToSsh(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  snapshot: LocalGitWorkspaceSnapshot;
  onProgress?: RuntimeProgressSink;
}): Promise<void> {
  const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-bundle-"));
  const bundlePath = path.join(bundleDir, "workspace.bundle");
  // Per-import unique ref so concurrent imports against the same local repo
  // can't race on `update-ref` between this run's update and bundle create.
  const tempRef = `refs/paperclip/ssh-sync/import/${randomUUID()}`;

  try {
    await runLocalGit(input.localDir, ["update-ref", tempRef, input.snapshot.headCommit], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    // About 10 s for a fresh trafficcontrol clone (251 MB bundle); a busy shared checkout overran 60 s.
    await runLocalGit(input.localDir, ["bundle", "create", bundlePath, tempRef], {
      timeout: 600_000,
      maxBuffer: 1024 * 1024,
    });

    // A bundle from a shallow repo omits the boundary commits' parents, so the
    // remote needs the same boundary or the fetch below fails (BLO-64388).
    const shallowPath = await runLocalGit(input.localDir, ["rev-parse", "--git-path", "shallow"], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    const shallow = await fs
      .readFile(path.resolve(input.localDir, shallowPath.stdout.trim()), "utf8")
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });

    const remoteSetupScript = [
      "set -e",
      `mkdir -p ${shellQuote(path.posix.join(input.remoteDir, ".paperclip-runtime"))}`,
      `tmp_bundle=$(mktemp ${shellQuote(path.posix.join(input.remoteDir, ".paperclip-runtime", "import-XXXXXX.bundle"))})`,
      'trap \'rm -f "$tmp_bundle"\' EXIT',
      'cat > "$tmp_bundle"',
      // Without this, git rewrites an enclosing checkout when `.git` is not a usable repository.
      `export GIT_DIR=${shellQuote(path.posix.join(input.remoteDir, ".git"))}`,
      // Also repairs an emptied or HEAD-less `.git`.
      `git init ${shellQuote(input.remoteDir)} >/dev/null`,
      `git -C ${shellQuote(input.remoteDir)} fetch --force "$tmp_bundle" '${tempRef}:${tempRef}' >/dev/null`,
      input.snapshot.branchName
        ? `git -C ${shellQuote(input.remoteDir)} checkout --force -B ${shellQuote(input.snapshot.branchName)} ${shellQuote(input.snapshot.headCommit)} >/dev/null`
        : `git -C ${shellQuote(input.remoteDir)} -c advice.detachedHead=false checkout --force --detach ${shellQuote(input.snapshot.headCommit)} >/dev/null`,
      `git -C ${shellQuote(input.remoteDir)} reset --hard ${shellQuote(input.snapshot.headCommit)} >/dev/null`,
      `git -C ${shellQuote(input.remoteDir)} clean -fdx -e .paperclip-runtime >/dev/null`,
      // Drop the per-import ref on the remote side too so it can't accumulate.
      `git -C ${shellQuote(input.remoteDir)} update-ref -d ${shellQuote(tempRef)} >/dev/null 2>&1 || true`,
    ].join("\n");

    // The git bundle is a real local file of known size, so report an exact
    // percentage. No `workspace` label: the "Importing git history" phase is
    // already self-describing in the log line.
    const progress = input.onProgress
      ? createTransferProgress({
        onProgress: input.onProgress,
        phase: "Importing git history",
        direction: "to",
        totalBytes: (await fs.stat(bundlePath)).size,
        estimated: false,
      })
      : null;

    try {
      if (shallow) {
        // Over stdin: inside the script it is one argv string, which Linux caps at 128 KiB.
        await runSshCommand(
          input.spec,
          `{ [ -d ${shellQuote(path.posix.join(input.remoteDir, ".git"))} ] || git init ${shellQuote(input.remoteDir)} >/dev/null; } && cat > ${shellQuote(path.posix.join(input.remoteDir, ".git", "shallow"))}`,
          { stdin: shallow, timeoutMs: 60_000 },
        );
      }
      await streamLocalFileToSsh({
        spec: input.spec,
        localFile: bundlePath,
        remoteScript: remoteSetupScript,
        progress: progress ?? undefined,
      });
      await progress?.finish();
    } catch (error) {
      await progress?.fail();
      throw error;
    }
  } finally {
    await runLocalGit(input.localDir, ["update-ref", "-d", tempRef], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    }).catch(() => undefined);
    await fs.rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function exportGitWorkspaceFromSsh(input: {
  spec: SshRemoteExecutionSpec;
  remoteDir: string;
  localDir: string;
  importedRef?: string;
  resetLocalWorkspace?: boolean;
  onProgress?: RuntimeProgressSink;
}): Promise<string> {
  const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-bundle-"));
  const bundlePath = path.join(bundleDir, "workspace.bundle");
  const importedRef = input.importedRef ?? `refs/paperclip/ssh-sync/imported/${randomUUID()}`;

  try {
    const exportScript = [
      "set -e",
      // Without this, git exports an enclosing checkout when the workspace has lost its own repository.
      `export GIT_DIR=${shellQuote(path.posix.join(input.remoteDir, ".git"))}`,
      `git -C ${shellQuote(input.remoteDir)} update-ref refs/paperclip/ssh-sync/export HEAD`,
      `mkdir -p ${shellQuote(path.posix.join(input.remoteDir, ".paperclip-runtime"))}`,
      `tmp_bundle=$(mktemp ${shellQuote(path.posix.join(input.remoteDir, ".paperclip-runtime", "export-XXXXXX.bundle"))})`,
      'cleanup() { rm -f "$tmp_bundle"; git -C ' + shellQuote(input.remoteDir) + ' update-ref -d refs/paperclip/ssh-sync/export >/dev/null 2>&1 || true; }',
      'trap cleanup EXIT',
      `git -C ${shellQuote(input.remoteDir)} bundle create "$tmp_bundle" refs/paperclip/ssh-sync/export >/dev/null`,
      'cat "$tmp_bundle"',
    ].join("\n");

    // The remote bundle size isn't known before streaming, so report bytes
    // received (MB mode) with a terminal completion line.
    const progress = input.onProgress
      ? createTransferProgress({
        onProgress: input.onProgress,
        phase: "Exporting git history",
        direction: "from",
        totalBytes: null,
        estimated: false,
      })
      : null;

    try {
      await streamSshToLocalFile({
        spec: input.spec,
        remoteScript: exportScript,
        localFile: bundlePath,
        progress: progress ?? undefined,
      });
      await progress?.finish();
    } catch (error) {
      await progress?.fail();
      throw error;
    }

    await fetchGitBundleRecoveringShallow({
      localDir: input.localDir,
      bundlePath,
      refspec: `refs/paperclip/ssh-sync/export:${importedRef}`,
      listRemoteShallowBoundaries: async () =>
        (await runSshScript(input.spec, `${buildRemoteShallowBoundariesScript(input.remoteDir)} || true`, {
          timeoutMs: 30_000,
          maxBuffer: 1024 * 1024,
        })).stdout,
    });
    if (input.resetLocalWorkspace !== false) {
      await runLocalGit(input.localDir, ["reset", "--hard", importedRef], {
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      });
    }
    const importedHead = await runLocalGit(input.localDir, ["rev-parse", importedRef], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    return importedHead.stdout.trim();
  } finally {
    if (input.resetLocalWorkspace !== false) {
      await runLocalGit(input.localDir, ["update-ref", "-d", importedRef], {
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      }).catch(() => undefined);
    }
    await fs.rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function integrateImportedGitHead(input: {
  localDir: string;
  importedHead: string;
  baseCommit?: string;
}): Promise<Error | undefined> {
  const isConcurrentRefUpdateError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("cannot lock ref") && message.includes("expected");
  };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const snapshot = await readGitHead(input.localDir).catch(gitStateNotRead);
    if (snapshot instanceof Error) return snapshot;
    if (!snapshot) return new Error("The workspace's git state could not be read (HEAD must be on a branch under refs/heads or detached), so the run's commits were not integrated.");

    const currentHead = snapshot.headCommit;
    if (!currentHead || currentHead === input.importedHead) return;

    const headRef = snapshot.branchName ? `refs/heads/${snapshot.branchName}` : "HEAD";
    const mergeBase = await runLocalGit(input.localDir, ["merge-base", currentHead, input.importedHead], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    }).catch(nullIfGitAnswered).catch(gitStateNotRead);
    if (mergeBase instanceof Error) return mergeBase;
    const mergeBaseHead = mergeBase?.stdout.trim() ?? "";

    if (mergeBaseHead === input.importedHead) {
      return;
    }

    const canFastForward = mergeBaseHead === currentHead
      && await hostDroppedBaseCommit(input.localDir, input.baseCommit, currentHead).then((dropped) => !dropped, gitStateNotRead);
    if (canFastForward instanceof Error) return canFastForward;
    if (canFastForward) {
      try {
        await runLocalGit(input.localDir, ["update-ref", headRef, input.importedHead, currentHead], {
          timeout: 10_000,
          maxBuffer: 16 * 1024,
        });
        return;
      } catch (error) {
        if (isConcurrentRefUpdateError(error) && attempt < 4) continue;
        throw error;
      }
    }

    let mergedTreeId;
    try {
      mergedTreeId = await mergeImportedGitTree({ ...input, currentHead });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to merge concurrent SSH git histories for ${currentHead.slice(0, 12)} and ${input.importedHead.slice(0, 12)}: ${reason}`,
      );
    }
    if (mergedTreeId instanceof Error) return mergedTreeId;
    if (!mergedTreeId) {
      throw new Error("Failed to compute a merged git tree for SSH workspace restore.");
    }

    const mergeCommit = await runLocalGit(
      input.localDir,
      [
        "commit-tree",
        mergedTreeId,
        "-p",
        currentHead,
        "-p",
        input.importedHead,
        "-m",
        `Paperclip SSH sync merge ${input.importedHead.slice(0, 12)}`,
      ],
      {
        timeout: 60_000,
        maxBuffer: 64 * 1024,
      },
    );
    try {
      await runLocalGit(input.localDir, ["update-ref", headRef, mergeCommit.stdout.trim(), currentHead], {
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      });
      return;
    } catch (error) {
      if (isConcurrentRefUpdateError(error) && attempt < 4) continue;
      throw error;
    }
  }

  throw new Error(`Failed to integrate concurrent SSH git history for ${input.importedHead.slice(0, 12)} after multiple retries.`);
}

async function clearRemoteDirectory(input: {
  spec: SshConnectionConfig;
  remoteDir: string;
  preserveEntries?: string[];
}): Promise<void> {
  const preservePatterns = (input.preserveEntries ?? [])
    .map((entry) => `! -name ${shellQuote(entry)}`)
    .join(" ");
  const script = [
    "set -e",
    `mkdir -p ${shellQuote(input.remoteDir)}`,
    `find ${shellQuote(input.remoteDir)} -mindepth 1 -maxdepth 1 ${preservePatterns} -exec rm -rf -- {} +`,
  ].join("\n");
  await runSshScript(input.spec, script, {
    timeoutMs: 30_000,
    maxBuffer: 256 * 1024,
  });
}

async function removeDeletedPathsOnSsh(input: {
  spec: SshConnectionConfig;
  remoteDir: string;
  deletedPaths: string[];
}): Promise<void> {
  if (input.deletedPaths.length === 0) return;
  // Over stdin: as one argv string the list is capped at 128 KiB by Linux.
  await runSshCommand(input.spec, `cd ${shellQuote(input.remoteDir)} && xargs -0 rm -rf --`, {
    stdin: input.deletedPaths.join("\0"),
    timeoutMs: 30_000,
    maxBuffer: 256 * 1024,
  });
}

async function allocateLoopbackPort(host: string): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate a loopback port.")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function waitForCondition(
  fn: () => Promise<void>,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
  } = {},
): Promise<void> {
  const timeoutAt = Date.now() + (options.timeoutMs ?? 10_000);
  const intervalMs = options.intervalMs ?? 200;
  let lastError: unknown = null;
  while (Date.now() < timeoutAt) {
    try {
      await fn();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Timed out waiting for SSH fixture readiness.");
}

async function isPidRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readProcessCommand(pid: number): Promise<string | null> {
  for (const format of ["command=", "args="]) {
    try {
      const result = await execFileText("ps", ["-o", format, "-p", String(pid)], {
        timeout: 5_000,
        maxBuffer: 16 * 1024,
      });
      const command = result.stdout.trim();
      if (command.length > 0) {
        return command;
      }
    } catch {
      continue;
    }
  }

  return null;
}

async function isSshEnvLabFixtureProcess(state: Pick<SshEnvLabFixtureState, "pid" | "sshdConfigPath">): Promise<boolean> {
  if (!(await isPidRunning(state.pid))) {
    return false;
  }

  const command = await readProcessCommand(state.pid);
  if (!command) {
    return false;
  }

  return command.includes(state.sshdConfigPath);
}

export async function getSshEnvLabSupport(): Promise<SshEnvLabSupport> {
  if (process.platform === "darwin" && process.env.PAPERCLIP_ENABLE_DARWIN_SSH_ENV_LAB !== "1") {
    return {
      supported: false,
      reason: "SSH env-lab fixture is disabled on macOS; set PAPERCLIP_ENABLE_DARWIN_SSH_ENV_LAB=1 to opt in.",
    };
  }

  for (const command of ["ssh", "sshd", "ssh-keygen"]) {
    if (!(await commandExists(command))) {
      return {
        supported: false,
        reason: `Missing required command: ${command}`,
      };
    }
  }

  return {
    supported: true,
    reason: null,
  };
}

export function buildKnownHostsEntry(input: {
  host: string;
  port: number;
  publicKey: string;
}): string {
  return `[${input.host}]:${input.port} ${input.publicKey.trim()}`;
}

export async function runSshCommand(
  config: SshConnectionConfig,
  remoteCommand: string,
  options: {
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
    maxBuffer?: number;
  } = {},
): Promise<SshCommandResult> {
  let cleanup: () => Promise<void> = () => Promise.resolve();
  try {
    const auth = await createSshAuthArgs(config);
    cleanup = auth.cleanup;
    const sshArgs = [...auth.args];
    const envEntries = Object.entries(options.env ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string");
    for (const [key] of envEntries) {
      if (!isValidShellEnvKey(key)) {
        throw new Error(`Invalid SSH environment variable key: ${key}`);
      }
    }

    // The login shell (and the nvm/profile prelude from `encodeRemoteScript`)
    // loads the remote profile first, then these `export`s run, so
    // user-supplied identity overrides still win over anything a profile
    // re-exports. Without this, a remote profile that resets HOME / NVM_DIR /
    // etc. would silently undo the explicit env passed in here.
    const envArgs = envEntries.map(([key, value]) => `export ${key}=${shellQuote(value)}`);
    const remoteScript = [...envArgs, remoteCommand].join(" && ");

    sshArgs.push(
      "-p",
      String(config.port),
      `${config.username}@${config.host}`,
      encodeRemoteScript(remoteScript),
    );

    return options.stdin != null
      ? await spawnText("ssh", sshArgs, {
          stdin: options.stdin,
          timeout: options.timeoutMs ?? 15_000,
          maxBuffer: options.maxBuffer ?? 1024 * 128,
        })
      : await execFileText("ssh", sshArgs, {
          timeout: options.timeoutMs ?? 15_000,
          maxBuffer: options.maxBuffer ?? 1024 * 128,
        });
  } finally {
    await cleanup();
  }
}

export async function buildSshSpawnTarget(input: {
  spec: SshRemoteExecutionSpec;
  command: string;
  args: string[];
  env: Record<string, string>;
}): Promise<{
  command: string;
  args: string[];
  cleanup: () => Promise<void>;
}> {
  for (const key of Object.keys(input.env)) {
    if (!isValidShellEnvKey(key)) {
      throw new Error(`Invalid SSH environment variable key: ${key}`);
    }
  }
  const auth = await createSshAuthArgs(input.spec);
  const sshArgs = [...auth.args];
  const envArgs = Object.entries(input.env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => {
      if (key === "PATH") {
        // Pod-injected PATH gets prepended so paperclip-specific bins still win
        // for name collisions, but the host's PATH (with NVM bins, ~/.local/bin,
        // etc., loaded by the remote login shell and the nvm prelude in
        // `encodeRemoteScript` before this script runs) is
        // preserved by suffixing $PATH. Without this, `env PATH=…` clobbered
        // the freshly-sourced login-shell PATH and any host-installed binary
        // (claude, codex, opencode) became unreachable — surfaced as
        // `exit 127, env: 'claude': No such file or directory` on the first
        // claude_local-over-SSH heartbeat. The pod's PATH on its own contains
        // none of the user-scoped bins where these CLIs are installed, so
        // an override-style PATH is a category error here regardless of
        // which adapter is calling.
        return `PATH=${shellQuote(value)}:"$PATH"`;
      }
      return `${key}=${shellQuote(value)}`;
    });
  const remoteCommandParts = [shellQuote(input.command), ...input.args.map((arg) => shellQuote(arg))].join(" ");
  const remoteScript = [
    `cd ${shellQuote(input.spec.remoteCwd)}`,
    envArgs.length > 0
      ? `exec env ${envArgs.join(" ")} ${remoteCommandParts}`
      : `exec ${remoteCommandParts}`,
  ].join(" && ");

  sshArgs.push(
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    encodeRemoteScript(remoteScript),
  );

  return {
    command: "ssh",
    args: sshArgs,
    cleanup: auth.cleanup,
  };
}

export async function syncDirectoryToSsh(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  exclude?: string[];
  followSymlinks?: boolean;
  onProgress?: RuntimeProgressSink;
  progressLabel?: string;
}): Promise<void> {
  const auth = await createSshAuthArgs(input.spec);
  // --overwrite keeps the remote extract idempotent when the destination
  // already has files at incoming paths. Without it, leftover scratch from a
  // prior run (e.g. release-eng-tmp/) crashes the extract with "Cannot open:
  // File exists" and strands the next adapter run. See BLO-1497. --overwrite
  // alone resolves the file-over-file case driving the bug; we do not pair
  // --overwrite-dir because no flag will let tar clobber a non-empty
  // directory with a regular file. Those genuine type-mismatch collisions
  // still error and surface through WorkspaceImportConflictError below so
  // the recovery owner sees the offending path. We also force LC_ALL=C on
  // the remote so tar emits English error strings — extractTarConflictPaths
  // matches on those signatures, and a localised host (LANG=de_DE etc.)
  // would otherwise silently fail to surface as workspace_import_conflict.
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(`mkdir -p ${shellQuote(input.remoteDir)} && LC_ALL=C tar --overwrite -xf - -C ${shellQuote(input.remoteDir)}`)}`,
  ];

  // tar's archive size isn't known until tar finishes, so estimate it from the
  // local file sizes and clamp the reported percent to 99% until the pipe closes.
  // The estimate walk runs concurrently with the transfer so it never delays the
  // pipe from opening on large workspaces.
  const progress = input.onProgress
    ? createTransferProgress({
      onProgress: input.onProgress,
      phase: "Syncing",
      direction: "to",
      label: input.progressLabel,
      totalBytes: estimateLocalDirSize({
        localDir: input.localDir,
        exclude: input.exclude,
        followSymlinks: input.followSymlinks,
      }),
      estimated: true,
    })
    : null;

  try {
    await new Promise<void>((resolve, reject) => {
    const tarArgs = [
      ...(input.followSymlinks ? ["-h"] : []),
      "-C",
      input.localDir,
      ...tarExcludeArgs(input.exclude),
      "-cf",
      "-",
      ".",
    ];
    const tar = spawn("tar", tarArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: tarSpawnEnv(),
    });
    const ssh = spawn("ssh", sshArgs, {
      stdio: ["pipe", "ignore", "pipe"],
    });

    let tarStderr = "";
    let sshStderr = "";
    let settled = false;
    let tarExited = false;
    let sshExited = false;
    let tarExitCode: number | null = null;
    let sshExitCode: number | null = null;

    const maybeFinish = () => {
      if (settled || !tarExited || !sshExited) {
        return;
      }
      settled = true;
      if ((tarExitCode ?? 0) !== 0) {
        reject(new Error(tarStderr.trim() || `tar exited with code ${tarExitCode ?? -1}`));
        return;
      }
      if ((sshExitCode ?? 0) !== 0) {
        const conflictPaths = extractTarConflictPaths(sshStderr);
        if (conflictPaths.length > 0) {
          reject(
            new WorkspaceImportConflictError({
              paths: conflictPaths,
              stderr: sshStderr,
              remoteDir: input.remoteDir,
            }),
          );
          return;
        }
        reject(new Error(sshStderr.trim() || `ssh exited with code ${sshExitCode ?? -1}`));
        return;
      }
      resolve();
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      tar.kill("SIGTERM");
      ssh.kill("SIGTERM");
      reject(error);
    };

    ssh.stdin?.on("error", () => {}); // EPIPE: the close handlers report the failure
    if (progress) {
      progress.counter.on("error", fail);
      tar.stdout?.pipe(progress.counter).pipe(ssh.stdin ?? null);
    } else {
      tar.stdout?.pipe(ssh.stdin ?? null);
    }
    tar.stderr?.setEncoding("utf8");
    tar.stderr?.on("data", (chunk) => {
      tarStderr = appendCapped(tarStderr, chunk);
    });
    ssh.stderr?.setEncoding("utf8");
    ssh.stderr?.on("data", (chunk) => {
      sshStderr = appendCapped(sshStderr, chunk);
    });

    tar.on("error", fail);
    ssh.on("error", fail);
    tar.on("close", (code) => {
      tarExited = true;
      // A signal we did not send leaves a null code, which must not read as success.
      tarExitCode = code ?? (tar.killed ? 0 : -1);
      maybeFinish();
    });
    ssh.on("close", (code) => {
      // Without a consumer the pipe stays paused and tar never exits (BLO-58597).
      // After a clean ssh exit, drain instead of killing, so a late tar failure still counts.
      if (code === 0) {
        tar.stdout?.unpipe();
        tar.stdout?.resume();
      } else {
        tar.kill("SIGTERM");
        tar.stdout?.destroy();
      }
      sshExited = true;
      sshExitCode = code ?? -1;
      maybeFinish();
    });
    }).finally(auth.cleanup);
    await progress?.finish();
  } catch (error) {
    await progress?.fail();
    throw error;
  }
}

export async function syncDirectoryFromSsh(input: {
  spec: SshRemoteExecutionSpec;
  remoteDir: string;
  localDir: string;
  exclude?: string[];
  preserveLocalEntries?: string[];
  onProgress?: RuntimeProgressSink;
  progressLabel?: string;
}): Promise<void> {
  const auth = await createSshAuthArgs(input.spec);
  const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-sync-back-"));
  const remoteTarScript = [
    `cd ${shellQuote(input.remoteDir)}`,
    MAKE_OWNER_READABLE_COMMAND,
    `tar ${[...tarExcludeArgs(input.exclude).map(shellQuote), "-cf", "-", "."].join(" ")}`,
  ].join(" && ");
  const sshArgs = [
    ...auth.args,
    "-p",
    String(input.spec.port),
    `${input.spec.username}@${input.spec.host}`,
    `sh -c ${shellQuote(remoteTarScript)}`,
  ];

  // The remote tar size isn't known locally, so probe the remote directory for
  // an estimate (clamped to 99%). The probe runs concurrently with the transfer
  // so its round-trip never delays the restore; when it is unavailable we report
  // bytes received in MB mode with a terminal completion line.
  const progress = input.onProgress
    ? createTransferProgress({
      onProgress: input.onProgress,
      phase: "Restoring",
      direction: "from",
      label: input.progressLabel,
      totalBytes: probeRemoteDirSize({ spec: input.spec, remoteDir: input.remoteDir }),
      estimated: true,
    })
    : null;

  try {
    await new Promise<void>((resolve, reject) => {
      const ssh = spawn("ssh", sshArgs, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const tar = spawn("tar", ["-xf", "-", "-C", stagingDir], {
        stdio: ["pipe", "ignore", "pipe"],
        env: tarSpawnEnv(),
      });

      let sshStderr = "";
      let tarStderr = "";
      let settled = false;
      let sshExited = false;
      let tarExited = false;
      let sshExitCode: number | null = null;
      let tarExitCode: number | null = null;

      const maybeFinish = () => {
        if (settled || !sshExited || !tarExited) return;
        settled = true;
        if ((sshExitCode ?? 0) !== 0) {
          // Either side can be the cause, so keep both; ssh leads only when it said something.
          const sshReason = sshStderr.trim() || `ssh exited with code ${sshExitCode}`;
          const tarReason = tarExitCode !== 0 ? tarStderr.trim() : "";
          const reasons = sshStderr.trim() ? [sshReason, tarReason] : [tarReason, sshReason];
          reject(new Error(reasons.filter(Boolean).join("\n")));
          return;
        }
        if ((tarExitCode ?? 0) !== 0) {
          reject(new Error(tarStderr.trim() || `tar exited with code ${tarExitCode ?? -1}`));
          return;
        }
        resolve();
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        ssh.kill("SIGTERM");
        tar.kill("SIGTERM");
        reject(error);
      };

      tar.stdin?.on("error", () => {}); // EPIPE: the close handlers report the failure
      if (progress) {
        progress.counter.on("error", fail);
        ssh.stdout?.pipe(progress.counter).pipe(tar.stdin ?? null);
      } else {
        ssh.stdout?.pipe(tar.stdin ?? null);
      }
      ssh.stderr?.setEncoding("utf8");
      ssh.stderr?.on("data", (chunk) => {
        sshStderr = appendCapped(sshStderr, chunk);
      });
      tar.stderr?.setEncoding("utf8");
      tar.stderr?.on("data", (chunk) => {
        tarStderr = appendCapped(tarStderr, chunk);
      });

      ssh.on("error", fail);
      tar.on("error", fail);
      ssh.on("close", (code) => {
        sshExited = true;
        // A signal we did not send means a truncated stream; restore must not apply it.
        sshExitCode = code ?? (ssh.killed ? 0 : -1);
        maybeFinish();
      });
      tar.on("close", (code) => {
        // Without a consumer the pipe stays paused and ssh never exits (BLO-58597).
        if (code !== 0) ssh.kill("SIGTERM");
        ssh.stdout?.unpipe();
        ssh.stdout?.resume();
        tarExited = true;
        tarExitCode = code ?? -1;
        maybeFinish();
      });
    });
    await progress?.finish();

    await clearLocalDirectory(input.localDir, input.preserveLocalEntries);
    await copyDirectoryContents(stagingDir, input.localDir);
  } catch (error) {
    await progress?.fail();
    throw error;
  } finally {
    await removeStagingDir(stagingDir);
    await auth.cleanup();
  }
}

// GNU tar's warnings for a source that moved under it. The local folder can be shared
// with another run that is restoring or repairing submodules in it (BLO-65444).
const TAR_SOURCE_CHANGED =
  /: (file changed as we read it|File removed before we read it|File shrank by \d+ bytes?; padding with zeros)$/m;
const WORKSPACE_UPLOAD_ATTEMPTS = 3;

export async function prepareWorkspaceForSshExecution(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir?: string;
  onProgress?: RuntimeProgressSink;
}): Promise<{ gitBacked: boolean; headCommit?: string }> {
  const remoteDir = input.remoteDir ?? input.spec.remoteCwd;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await uploadWorkspaceToSsh({ ...input, remoteDir });
    } catch (error) {
      const changed = error instanceof Error && TAR_SOURCE_CHANGED.test(error.message);
      if (!changed || attempt >= WORKSPACE_UPLOAD_ATTEMPTS) throw error;
      // Start empty: a file deleted locally between attempts would otherwise stay on
      // the remote and be restored as the run's own new file.
      await clearRemoteDirectory({ spec: input.spec, remoteDir, preserveEntries: [".paperclip-runtime"] });
      // Give the other writer time to finish: 2 s, then 4 s.
      await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
    }
  }
}

async function uploadWorkspaceToSsh(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir: string;
  onProgress?: RuntimeProgressSink;
}): Promise<{ gitBacked: boolean; headCommit?: string }> {
  const { remoteDir } = input;
  const gitSnapshot = await readLocalGitWorkspaceSnapshot(input.localDir);

  if (gitSnapshot) {
    await importGitWorkspaceToSsh({
      spec: input.spec,
      localDir: input.localDir,
      remoteDir,
      snapshot: gitSnapshot,
      onProgress: input.onProgress,
    });
    await syncDirectoryToSsh({
      spec: input.spec,
      localDir: input.localDir,
      remoteDir,
      exclude: [".git", ".paperclip", ".paperclip-runtime"],
      onProgress: input.onProgress,
      progressLabel: "workspace",
    });
    await removeDeletedPathsOnSsh({
      spec: input.spec,
      remoteDir,
      deletedPaths: gitSnapshot.deletedPaths,
    });
    return { gitBacked: true, headCommit: gitSnapshot.headCommit };
  }

  await input.onProgress?.("[paperclip] No git history to send (not a git work tree, or no commits yet); uploading the whole folder\n");
  await clearRemoteDirectory({
    spec: input.spec,
    remoteDir,
    preserveEntries: [".paperclip-runtime"],
  });
  await syncDirectoryToSsh({
    spec: input.spec,
    localDir: input.localDir,
    remoteDir,
    exclude: [".paperclip", ".paperclip-runtime"],
    onProgress: input.onProgress,
    progressLabel: "workspace",
  });
  return { gitBacked: false };
}

export async function restoreWorkspaceFromSshExecution(input: {
  spec: SshRemoteExecutionSpec;
  localDir: string;
  remoteDir?: string;
  baselineSnapshot?: DirectorySnapshot;
  restoreGitHistory?: boolean;
  baseHeadCommit?: string;
  onProgress?: RuntimeProgressSink;
}): Promise<void> {
  const remoteDir = input.remoteDir ?? input.spec.remoteCwd;
  if (input.baselineSnapshot) {
    const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-sync-back-"));
    const importedRef = input.restoreGitHistory
      ? `refs/paperclip/ssh-sync/imported/${randomUUID()}`
      : null;
    let historyError: unknown;
    let importedHead: string | null = null;
    try {
      importedHead = input.restoreGitHistory
        ? await exportGitWorkspaceFromSsh({
          spec: input.spec,
          remoteDir,
          localDir: input.localDir,
          importedRef: importedRef ?? undefined,
          resetLocalWorkspace: false,
          onProgress: input.onProgress,
        }).catch(async (error: unknown) => {
          // A remote that lost its repository may have lost files too, which would read as deletions.
          await runSshCommand(input.spec, buildRemoteGitOpenCheckScript(remoteDir))
            .catch(() => { throw error; });
          // The remote may be gone after this, so bring the files back before reporting it.
          historyError = error;
          return null;
        })
        : null;
      await syncDirectoryFromSsh({
        spec: input.spec,
        remoteDir,
        localDir: stagingDir,
        exclude: input.baselineSnapshot.exclude,
        onProgress: input.onProgress,
        progressLabel: "workspace",
      });
      const overwritten = await mergeDirectoryWithBaseline({
        baseline: input.baselineSnapshot,
        sourceDir: stagingDir,
        targetDir: input.localDir,
        // A repository that opens can still have lost files. Read before `beforeApply` sets this.
        keepMissing: historyError !== undefined,
        // Git history advances via integrateImportedGitHead; the working tree
        // still comes from the remote file snapshot so dirty remote edits win.
        beforeApply: async () => {
          // No remote commits: merging the base back would undo the host's own changes.
          if (importedHead && importedHead !== input.baseHeadCommit) {
            historyError = await integrateImportedGitHead({
              localDir: input.localDir,
              importedHead,
              baseCommit: input.baseHeadCommit,
            });
          }
          // Set by a failed export too.
          if (historyError) return await overwrittenHostFilesDir(input.localDir);
        },
        replacedBackupDir: input.restoreGitHistory
          ? () => overwrittenHostFilesDir(input.localDir)
          : undefined,
        report: (result) => reportOverwrittenHostFiles(result, input.onProgress),
      });
      const failure = restoreFailure(
        historyError,
        overwritten,
        `still on ${input.spec.username}@${input.spec.host} in ${remoteDir}`,
      );
      if (failure) throw failure;
    } catch (error) {
      throw await keepUnintegratedRunCommits({
        localDir: input.localDir,
        importedHead,
        importedRef,
        baseCommit: input.baseHeadCommit,
        error: withHistoryError(error, historyError),
      });
    } finally {
      // A ref we could not read was never integrated, so it may be all that holds the run's commits.
      if (importedRef && importedHead) {
        await deleteImportedGitRef({
          localDir: input.localDir,
          ref: importedRef,
          importedHead,
          baseCommit: input.baseHeadCommit,
        });
      }
      await removeStagingDir(stagingDir);
    }
    return;
  }
  const gitSnapshot = await readLocalGitWorkspaceSnapshot(input.localDir);

  if (gitSnapshot) {
    await exportGitWorkspaceFromSsh({
      spec: input.spec,
      remoteDir,
      localDir: input.localDir,
      onProgress: input.onProgress,
    });
    await syncDirectoryFromSsh({
      spec: input.spec,
      remoteDir,
      localDir: input.localDir,
      exclude: [".git", ".paperclip", ".paperclip-runtime"],
      preserveLocalEntries: [".git", ".paperclip"],
      onProgress: input.onProgress,
      progressLabel: "workspace",
    });
    return;
  }

  await syncDirectoryFromSsh({
    spec: input.spec,
    remoteDir,
    localDir: input.localDir,
    exclude: [".paperclip", ".paperclip-runtime"],
    onProgress: input.onProgress,
    progressLabel: "workspace",
  });
}

export async function ensureSshWorkspaceReady(
  config: SshConnectionConfig,
): Promise<{ remoteCwd: string }> {
  const result = await runSshCommand(
    config,
    `mkdir -p ${shellQuote(config.remoteWorkspacePath)} && cd ${shellQuote(config.remoteWorkspacePath)} && pwd`,
  );
  return {
    remoteCwd: result.stdout.trim(),
  };
}

export async function readSshEnvLabFixtureState(
  statePath: string,
): Promise<SshEnvLabFixtureState | null> {
  try {
    const raw = JSON.parse(await fs.readFile(statePath, "utf8")) as SshEnvLabFixtureState;
    if (!raw || raw.kind !== "ssh_openbsd") return null;
    return raw;
  } catch {
    return null;
  }
}

export async function stopSshEnvLabFixture(statePath: string): Promise<boolean> {
  const state = await readSshEnvLabFixtureState(statePath);
  if (!state) return false;

  if (await isSshEnvLabFixtureProcess(state)) {
    process.kill(state.pid, "SIGTERM");
    await waitForCondition(async () => {
      if (await isSshEnvLabFixtureProcess(state)) {
        throw new Error("SSH fixture process is still running.");
      }
    }, { timeoutMs: 5_000, intervalMs: 100 });
  }

  await fs.rm(state.rootDir, { recursive: true, force: true }).catch(() => undefined);
  return true;
}

// The owner's PID is the symlink target, so a lock is never visible without its owner.
async function linkOwnPid(linkPath: string): Promise<boolean> {
  try {
    await fs.symlink(String(process.pid), linkPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

// Unlike isPidRunning, EPERM counts as alive: another user's start still owns its lock.
function isLockOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function claimStartLock(lockPath: string): Promise<void> {
  const busy = (link: string) =>
    new Error(`SSH env-lab fixture is already being started; if it is not, remove ${link}.`);
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  if (await linkOwnPid(lockPath)) return;
  // Only the holder of this second link may remove a dead owner's lock.
  // shortcut: a start killed while holding it leaves it for a person to remove.
  const reclaimPath = `${lockPath}.reclaim`;
  if (!(await linkOwnPid(reclaimPath))) throw busy(reclaimPath);
  try {
    const readOwner = () => fs.readlink(lockPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const owner = await readOwner();
    if (owner !== null) {
      if (isLockOwnerAlive(Number(owner))) throw busy(lockPath);
      // The owner may have released since the read and another start taken the lock.
      // Read again now that it is dead and can no longer change it.
      if (await readOwner() === owner) await fs.rm(lockPath, { force: true });
    }
    if (!(await linkOwnPid(lockPath))) throw busy(lockPath);
  } finally {
    // If a person removed our link, another process's start may hold it now.
    // Warn rather than throw: a throw here would replace the start's own outcome.
    const holder = await fs.readlink(reclaimPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") console.warn(`Left ${reclaimPath} in place: ${error.message}`);
      return null;
    });
    if (holder === String(process.pid)) await fs.rm(reclaimPath, { force: true });
  }
}

export async function startSshEnvLabFixture(input: {
  statePath: string;
  bindHost?: string;
  host?: string;
}): Promise<SshEnvLabFixtureState> {
  // A running fixture needs no lock; the locked path checks again.
  const running = await readSshEnvLabFixtureState(input.statePath);
  if (running && await isSshEnvLabFixtureProcess(running)) return running;
  // One start at a time: a second would replace the keys the first is still polling with.
  // The lock sits beside the fixture directory, which a failed start removes.
  const lockPath = `${path.resolve(path.dirname(input.statePath))}.lock`;
  await claimStartLock(lockPath);
  try {
    return await startSshEnvLabFixtureLocked(input);
  } finally {
    // If a person removed our lock, another process's start may hold it now.
    const owner = await fs.readlink(lockPath).catch(() => null);
    if (owner === String(process.pid)) await fs.rm(lockPath, { force: true });
  }
}

async function startSshEnvLabFixtureLocked(input: {
  statePath: string;
  bindHost?: string;
  host?: string;
}): Promise<SshEnvLabFixtureState> {
  const existing = await readSshEnvLabFixtureState(input.statePath);
  if (existing && await isSshEnvLabFixtureProcess(existing)) {
    return existing;
  }
  if (existing) {
    await fs.rm(existing.rootDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const support = await getSshEnvLabSupport();
  if (!support.supported) {
    throw new Error(`SSH env-lab fixture is unavailable: ${support.reason}`);
  }
  const sshdPath = await resolveCommandPath("sshd");
  if (!sshdPath) {
    throw new Error("SSH env-lab fixture is unavailable: missing required command: sshd");
  }

  const bindHost = input.bindHost ?? "127.0.0.1";
  const host = input.host ?? bindHost;
  const rootDir = path.dirname(input.statePath);
  await fs.mkdir(rootDir, { recursive: true });

  const username = os.userInfo().username;
  const port = await allocateLoopbackPort(bindHost);
  const workspaceDir = path.join(rootDir, "workspace");
  const clientPrivateKeyPath = path.join(rootDir, "client_key");
  const clientPublicKeyPath = `${clientPrivateKeyPath}.pub`;
  const hostPrivateKeyPath = path.join(rootDir, "host_key");
  const hostPublicKeyPath = `${hostPrivateKeyPath}.pub`;
  const authorizedKeysPath = path.join(rootDir, "authorized_keys");
  const knownHostsPath = path.join(rootDir, "known_hosts");
  const sshdConfigPath = path.join(rootDir, "sshd_config");
  const sshdLogPath = path.join(rootDir, "sshd.log");
  const sshdPidPath = path.join(rootDir, "sshd.pid");

  await fs.mkdir(workspaceDir, { recursive: true });
  // An interrupted start leaves these behind, and ssh-keygen would block on its overwrite prompt.
  await Promise.all([clientPrivateKeyPath, hostPrivateKeyPath].map((key) => fs.rm(key, { force: true })));
  await execFileText("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", clientPrivateKeyPath], {
    timeout: 15_000,
  });
  await execFileText("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostPrivateKeyPath], {
    timeout: 15_000,
  });

  await fs.copyFile(clientPublicKeyPath, authorizedKeysPath);
  const hostPublicKey = (await execFileText("ssh-keygen", ["-y", "-f", hostPrivateKeyPath], {
    timeout: 15_000,
  })).stdout.trim();
  await fs.writeFile(
    knownHostsPath,
    `${buildKnownHostsEntry({ host, port, publicKey: hostPublicKey })}\n`,
    { mode: 0o600 },
  );
  await fs.writeFile(
    sshdConfigPath,
    [
      `Port ${port}`,
      `ListenAddress ${bindHost}`,
      `HostKey ${hostPrivateKeyPath}`,
      `PidFile ${sshdPidPath}`,
      `AuthorizedKeysFile ${authorizedKeysPath}`,
      "PasswordAuthentication no",
      "ChallengeResponseAuthentication no",
      "KbdInteractiveAuthentication no",
      "PubkeyAuthentication yes",
      "PermitRootLogin no",
      "UsePAM no",
      "StrictModes no",
      `AllowUsers ${username}`,
      "LogLevel VERBOSE",
      "PrintMotd no",
      "UseDNS no",
      "Subsystem sftp internal-sftp",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  const child = spawn(sshdPath, ["-D", "-f", sshdConfigPath, "-E", sshdLogPath], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const state: SshEnvLabFixtureState = {
    kind: "ssh_openbsd",
    bindHost,
    host,
    port,
    username,
    rootDir,
    workspaceDir,
    statePath: input.statePath,
    pid: child.pid ?? 0,
    createdAt: new Date().toISOString(),
    clientPrivateKeyPath,
    clientPublicKeyPath,
    hostPrivateKeyPath,
    hostPublicKeyPath,
    authorizedKeysPath,
    knownHostsPath,
    sshdConfigPath,
    sshdLogPath,
  };

  if (!state.pid) {
    throw new Error("Failed to start SSH env-lab fixture.");
  }

  // Until state.json exists nothing else can find this detached sshd, so kill it if we die first (stdin hits EOF).
  const startupGuard = spawn("sh", ["-c", 'read _ || kill "$1"', "sh", String(state.pid)], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  // Best effort: an unhandled spawn error would skip the cleanup below and leave sshd behind.
  startupGuard.on("error", () => {});
  // A dead sshd's PID can be reused, so disarm as soon as it exits.
  child.once("exit", () => startupGuard.kill("SIGKILL"));

  try {
    await waitForCondition(async () => {
      if (!(await isPidRunning(state.pid))) {
        const logOutput = await fs.readFile(sshdLogPath, "utf8").catch(() => "");
        throw new Error(logOutput || "SSH env-lab fixture exited before becoming ready.");
      }
      const config = await buildSshEnvLabFixtureConfig(state);
      await ensureSshWorkspaceReady(config);
    }, { timeoutMs: 10_000, intervalMs: 250 });
    await fs.writeFile(input.statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
    return state;
  } catch (error) {
    if (await isPidRunning(state.pid)) {
      process.kill(state.pid, "SIGTERM");
    }
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    startupGuard.kill("SIGKILL");
  }
}

export async function buildSshEnvLabFixtureConfig(
  state: SshEnvLabFixtureState,
): Promise<SshConnectionConfig> {
  const [privateKey, knownHosts] = await Promise.all([
    fs.readFile(state.clientPrivateKeyPath, "utf8"),
    fs.readFile(state.knownHostsPath, "utf8"),
  ]);
  return {
    host: state.host,
    port: state.port,
    username: state.username,
    remoteWorkspacePath: state.workspaceDir,
    privateKey,
    knownHosts,
    strictHostKeyChecking: true,
  };
}

export async function readSshEnvLabFixtureStatus(statePath: string): Promise<{
  running: boolean;
  state: SshEnvLabFixtureState | null;
}> {
  const state = await readSshEnvLabFixtureState(statePath);
  if (!state) {
    return { running: false, state: null };
  }
  return {
    running: await isSshEnvLabFixtureProcess(state),
    state,
  };
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}
