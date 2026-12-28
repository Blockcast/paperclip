import { formatTimeoutMessage } from "@paperclipai/adapter-utils/server-utils";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inferOpenAiCompatibleBiller, type AdapterExecutionContext, type AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  overrideAdapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  adapterExecutionTargetUsesManagedHome,
  adapterExecutionTargetUsesPaperclipBridge,
  describeAdapterExecutionTarget,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  prepareAdapterExecutionTargetRuntime,
  readAdapterExecutionTarget,
  readAdapterExecutionTargetHomeDir,
  resolveAdapterExecutionTargetTimeoutSec,
  resolveAdapterExecutionTargetCommandForLogs,
  runAdapterExecutionTargetProcess,
  runAdapterExecutionTargetShellCommand,
  startAdapterExecutionTargetPaperclipBridge,
} from "@paperclipai/adapter-utils/execution-target";
import {
  asString,
  asNumber,
  asStringArray,
  parseObject,
  buildPaperclipEnv,
  joinPromptSections,
  buildInvocationEnvForLogs,
  ensureAbsoluteDirectory,
  ensurePaperclipSkillSymlink,
  ensurePathInEnv,
  refreshPaperclipWorkspaceEnvForExecution,
  renderTemplate,
  paperclipWakeHasResumeDeltaContent,
  renderPaperclipWakePrompt,
  isPaperclipRecoveryWakePayload,
  stringifyPaperclipWakePayload,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  runChildProcess,
  readPaperclipRuntimeSkillEntries,
  readPaperclipIssueWorkModeFromContext,
  resolvePaperclipDesiredSkillNames,
} from "@paperclipai/adapter-utils/server-utils";
import { isOpenCodeUnknownSessionError, parseOpenCodeJsonl } from "./parse.js";
import { classifyCostSource, computeOpenAICompatibleCost } from "./pricing.js";
import {
  ensureOpenCodeModelConfiguredAndAvailable,
  isTruthyEnvFlag,
  parseOpenCodeModelsOutput,
  requireOpenCodeModelId,
} from "./models.js";
import { removeMaintainerOnlySkillSymlinks } from "@paperclipai/adapter-utils/server-utils";
import { prepareOpenCodeRuntimeConfig } from "./runtime-config.js";
import { SANDBOX_INSTALL_COMMAND } from "../index.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

interface OpenCodeInstructionsBundle {
  sourceRootPath: string;
  entryFile: string;
  sourceFilePath: string;
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

function parseModelProvider(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed.includes("/")) return null;
  return trimmed.slice(0, trimmed.indexOf("/")).trim() || null;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function resolveSafeRelativePath(root: string, relativePath: string): string | null {
  const normalized = path.posix.normalize(relativePath.replaceAll("\\", "/")).replace(/^\/+/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  const absoluteRoot = path.resolve(root);
  const absolutePath = path.resolve(absoluteRoot, ...normalized.split("/"));
  const relativeToRoot = path.relative(absoluteRoot, absolutePath);
  if (relativeToRoot === ".." || relativeToRoot.startsWith(`..${path.sep}`)) return null;
  return absolutePath;
}

export function extractReferencedSharedDocPaths(instructionsContents: string): string[] {
  const refs = new Set<string>();
  const matcher = /(?:^|[^A-Za-z0-9_./-])(docs\/[A-Za-z0-9][A-Za-z0-9._/-]*\.md)\b/gm;
  for (const match of instructionsContents.matchAll(matcher)) {
    const normalized = path.posix.normalize(match[1]!.replaceAll("\\", "/")).replace(/^\/+/, "");
    if (!normalized.startsWith("docs/") || normalized.includes("../")) continue;
    refs.add(normalized);
  }
  return [...refs].sort((left, right) => left.localeCompare(right));
}

export function missingSharedDocPlaceholderHeading(relativeDocPath: string): string {
  return `# Missing Shared Documentation: ${relativeDocPath}`;
}

/**
 * Shared docs are commonly curated one or more levels *above* the per-agent instructions
 * root — e.g. an external bundle at `<company>/agents/<role>/` referencing
 * `docs/pr-conventions.md`, which lives at `<company>/docs/`. Resolving only against the
 * instructions root misses every one of them and materializes placeholders instead.
 *
 * The upward probe is deliberately not open-ended. Anything it finds is handed to the
 * agent as instructions, so an unbounded walk from a shallow instructions root would
 * reach `/tmp/docs` or `/docs` and let a world-writable directory dictate agent
 * behaviour. Every ancestor probed must therefore stay inside `searchBoundaryPath` — an
 * admin-controlled root supplied by the caller. With no boundary, only the instructions
 * root itself is probed, which is exactly the pre-existing behaviour.
 */
const SHARED_DOC_ANCESTOR_ROOT_DEPTH = 3;

function isWithin(boundaryPath: string, candidatePath: string): boolean {
  const relative = path.relative(path.resolve(boundaryPath), path.resolve(candidatePath));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function sharedDocSourceRoots(
  instructionsRootPath: string,
  searchBoundaryPath?: string | null,
): string[] {
  const roots = [path.resolve(instructionsRootPath)];
  if (!searchBoundaryPath?.trim()) return roots;
  // Only walk up from an instructions root that is itself inside the boundary; an
  // unrelated root (a test temp dir, a hand-configured path elsewhere) gets no ancestors.
  if (!isWithin(searchBoundaryPath, roots[0]!)) return roots;

  let current = roots[0]!;
  for (let depth = 0; depth < SHARED_DOC_ANCESTOR_ROOT_DEPTH; depth += 1) {
    const parent = path.dirname(current);
    if (parent === current || !isWithin(searchBoundaryPath, parent)) break;
    roots.push(parent);
    current = parent;
  }
  return roots;
}

async function resolveSharedDocSourcePath(
  instructionsRootPath: string,
  relativeDocPath: string,
  searchBoundaryPath: string | null | undefined,
): Promise<string | null> {
  for (const root of sharedDocSourceRoots(instructionsRootPath, searchBoundaryPath)) {
    const candidate = resolveSafeRelativePath(root, relativeDocPath);
    if (candidate && await pathExists(candidate)) return candidate;
  }
  return null;
}

/**
 * A placeholder we wrote on an earlier run is indistinguishable from a real doc to the
 * `pathExists` short-circuit below, so without this check a workspace that once missed a
 * shared doc keeps serving the placeholder forever — even after the source becomes
 * resolvable. Only our own placeholder heading qualifies; any other existing file is a
 * workspace doc and is never overwritten.
 *
 * The heading is matched as a *complete first line*, not a prefix. The heading embeds the
 * requested path and carries no terminator of its own, so a prefix test also accepts any
 * same-line continuation of it — a placeholder for a longer path that shares the prefix
 * (`…: docs/x.md.bak`), or a genuine doc whose title quotes the heading. Those are
 * workspace docs, and overwriting one destroys content we never wrote.
 */
async function isOwnPlaceholder(targetPath: string, relativeDocPath: string): Promise<boolean> {
  try {
    const existing = await fs.readFile(targetPath, "utf8");
    return existing.split(/\r?\n/, 1)[0] === missingSharedDocPlaceholderHeading(relativeDocPath);
  } catch {
    return false;
  }
}

/**
 * Returns every referenced shared-doc path that is present in `cwd` once this resolves —
 * whether it was just materialized, refreshed, or already there. PEN-3329 needs that list
 * as data rather than as a side effect: a run-isolated pod bootstraps by `git clone
 * --shared`-ing this workspace, which carries tracked objects only, so these untracked
 * files have to be named explicitly for the pod bootstrap to carry them across. Paths are
 * repo-relative POSIX (`docs/<name>.md`) and are already constrained to that shape by
 * `extractReferencedSharedDocPaths` plus `resolveSafeRelativePath`.
 */
export async function ensureReferencedSharedDocsMaterialized(input: {
  cwd: string;
  instructionsRootPath: string;
  instructionsContents: string;
  onLog: AdapterExecutionContext["onLog"];
  /**
   * Admin-controlled root the ancestor probe may not leave. Omit to resolve shared docs
   * against the instructions root only.
   */
  sharedDocSearchBoundaryPath?: string | null;
}): Promise<string[]> {
  const materializedDocPaths: string[] = [];
  const referencedDocs = extractReferencedSharedDocPaths(input.instructionsContents);
  for (const relativeDocPath of referencedDocs) {
    const targetPath = resolveSafeRelativePath(input.cwd, relativeDocPath);
    if (!targetPath) continue;

    const sourcePath = await resolveSharedDocSourcePath(
      input.instructionsRootPath,
      relativeDocPath,
      input.sharedDocSearchBoundaryPath,
    );
    if (await pathExists(targetPath)) {
      // Present either way, so it belongs in the returned set before any of the
      // refresh short-circuits below can `continue` past it.
      materializedDocPaths.push(relativeDocPath);
      // Refresh a stale placeholder only once a real source exists; otherwise leave the
      // workspace copy — placeholder or genuine doc — exactly as it is.
      const ownPlaceholder = await isOwnPlaceholder(targetPath, relativeDocPath);
      // Heals workspaces whose placeholder predates the exclude below.
      if (ownPlaceholder) await excludeFromGitStatus(input.cwd, relativeDocPath, input.onLog);
      if (!sourcePath || !ownPlaceholder) continue;
      await fs.writeFile(targetPath, await fs.readFile(sourcePath, "utf8"), "utf8");
      await input.onLog(
        "stderr",
        `[paperclip] Replaced stale placeholder for shared doc ${relativeDocPath} with ${sourcePath}\n`,
      );
      continue;
    }

    let content: string;
    if (sourcePath) {
      content = await fs.readFile(sourcePath, "utf8");
      await input.onLog("stderr", `[paperclip] Materialized shared doc ${relativeDocPath} from ${sourcePath}\n`);
    } else {
      content = [
        missingSharedDocPlaceholderHeading(relativeDocPath),
        "",
        "Paperclip materialized this placeholder because AGENTS.md references this shared documentation file, but it was not present in the managed instruction bundle or project workspace.",
        "Continue the run without failing on this missing shared doc, and mention the missing source document in your issue comment if it affects the work.",
        "",
      ].join("\n");
      await input.onLog("stderr", `[paperclip] Warning: materialized placeholder for missing shared doc ${relativeDocPath}\n`);
    }
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, content, "utf8");
    await excludeFromGitStatus(input.cwd, relativeDocPath, input.onLog);
    materializedDocPaths.push(relativeDocPath);
  }
  return materializedDocPaths;
}

/**
 * A materialized doc is an untracked file Paperclip wrote, so without this every
 * workspace reads as dirty forever: the execution-workspace collector refuses it
 * (`retained_dirty`), every clean-tree guard refuses it, and a broad `git add` commits
 * it (BLO-22984). `info/exclude` is shared by all worktrees of the repo, so one entry
 * cleans every existing workspace at once. It never hides a tracked file; it does hide
 * a genuinely new untracked file at this exact path, which by construction is meant to
 * come from the instruction bundle. Best-effort: never fails the run.
 */
async function excludeFromGitStatus(
  cwd: string,
  relativeDocPath: string,
  onLog: AdapterExecutionContext["onLog"],
) {
  try {
    const dotGit = path.join(cwd, ".git");
    let gitDir = dotGit;
    if ((await fs.stat(dotGit)).isFile()) {
      const pointer = (await fs.readFile(dotGit, "utf8")).match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
      if (!pointer) return;
      gitDir = path.resolve(cwd, pointer);
      const commonDir = await fs.readFile(path.join(gitDir, "commondir"), "utf8").catch(() => null);
      if (commonDir) gitDir = path.resolve(gitDir, commonDir.trim());
    }
    const excludePath = path.join(gitDir, "info", "exclude");
    const entry = "/" + relativeDocPath.replace(/([*?[\]\\!#])/g, "\\$1");
    const existing = await fs.readFile(excludePath, "utf8").catch(() => "");
    if (existing.split(/\r?\n/).includes(entry)) return;
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    await fs.appendFile(excludePath, `${existing && !existing.endsWith("\n") ? "\n" : ""}${entry}\n`, "utf8");
  } catch (error) {
    // No `.git` here (not a repo root) is the common case and is not worth a log line.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    await onLog("stderr", `[paperclip] Could not exclude shared doc ${relativeDocPath} from git status: ${String(error)}\n`);
  }
}

function resolveOpenCodeBiller(env: Record<string, string>, provider: string | null): string {
  return inferOpenAiCompatibleBiller(env, null) ?? provider ?? "unknown";
}

export function normalizeInstructionsEntryFile(candidate: string): string {
  const normalized = path.posix.normalize(candidate.replaceAll("\\", "/")).replace(/^\/+/, "");
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return "";
  }
  return normalized;
}

function resolveOpenCodeInstructionsBundle(
  config: Record<string, unknown>,
  cwd: string,
): OpenCodeInstructionsBundle | null {
  const instructionsRootPath = asString(config.instructionsRootPath, "").trim();
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  if (!instructionsRootPath && !instructionsFilePath) return null;

  const sourceRootPath = instructionsRootPath
    ? path.resolve(cwd, instructionsRootPath)
    : path.dirname(path.resolve(cwd, instructionsFilePath));
  const entryFile = normalizeInstructionsEntryFile(
    asString(config.instructionsEntryFile, "").trim() ||
    path.basename(instructionsFilePath) ||
    "AGENTS.md",
  );
  if (!entryFile) return null;

  return {
    sourceRootPath,
    entryFile,
    sourceFilePath: path.resolve(sourceRootPath, entryFile),
  };
}

const REMOTE_OPENCODE_MODELS_PROBE_DEFAULT_TIMEOUT_SEC = 20;
const REMOTE_OPENCODE_MODELS_PROBE_SANDBOX_TIMEOUT_SEC = 120;

export async function ensureRemoteOpenCodeModelConfiguredAndAvailable(input: {
  runId: string;
  executionTarget: NonNullable<AdapterExecutionContext["executionTarget"]>;
  command: string;
  model: string;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}) {
  const model = requireOpenCodeModelId(input.model);

  // When the caller opts into OPENCODE_ALLOW_ALL_MODELS, OpenCode accepts any
  // provider/model at run time (e.g. gateway-routed models that never appear in
  // `opencode models` output). Honour that on the REMOTE path too by skipping the
  // remote availability probe; we still enforce the provider/model format above.
  // Mirrors the local ensureOpenCodeModelConfiguredAndAvailable bypass. Prefer the
  // explicit run env, then the process env.
  if (isTruthyEnvFlag(input.env.OPENCODE_ALLOW_ALL_MODELS ?? process.env.OPENCODE_ALLOW_ALL_MODELS)) {
    return;
  }

  const defaultProbeTimeoutSec =
    input.executionTarget.kind === "remote" && input.executionTarget.transport === "sandbox"
      ? REMOTE_OPENCODE_MODELS_PROBE_SANDBOX_TIMEOUT_SEC
      : REMOTE_OPENCODE_MODELS_PROBE_DEFAULT_TIMEOUT_SEC;
  const probeTimeoutSec = input.timeoutSec > 0
    ? Math.min(input.timeoutSec, defaultProbeTimeoutSec)
    : defaultProbeTimeoutSec;
  const probe = await runAdapterExecutionTargetProcess(
    input.runId,
    input.executionTarget,
    input.command,
    ["models"],
    {
      cwd: input.cwd,
      env: input.env,
      timeoutSec: probeTimeoutSec,
      graceSec: input.graceSec,
      onLog: async () => {},
    },
  );

  if (probe.timedOut) {
    throw new Error(`\`opencode models\` timed out on the remote execution target after ${probeTimeoutSec}s.`);
  }

  if ((probe.exitCode ?? 1) !== 0) {
    const detail = firstNonEmptyLine(probe.stderr) || firstNonEmptyLine(probe.stdout);
    throw new Error(
      detail
        ? `\`opencode models\` failed on the remote execution target: ${detail}`
        : "`opencode models` failed on the remote execution target.",
    );
  }

  const models = parseOpenCodeModelsOutput(probe.stdout);
  if (models.length === 0) {
    throw new Error(
      "OpenCode returned no models on the remote execution target. Run `opencode models` there and verify provider auth.",
    );
  }

  if (!models.some((entry) => entry.id === model)) {
    const sample = models.slice(0, 12).map((entry) => entry.id).join(", ");
    throw new Error(
      `Configured OpenCode model is unavailable on the remote execution target: ${model}. Available models: ${sample}${models.length > 12 ? ", ..." : ""}`,
    );
  }
}

function claudeSkillsHome(): string {
  return path.join(os.homedir(), ".claude", "skills");
}

async function ensureOpenCodeSkillsInjected(
  onLog: AdapterExecutionContext["onLog"],
  skillsEntries: Array<{ key: string; runtimeName: string; source: string }>,
  desiredSkillNames?: string[],
) {
  const skillsHome = claudeSkillsHome();
  await fs.mkdir(skillsHome, { recursive: true });
  const desiredSet = new Set(desiredSkillNames ?? skillsEntries.map((entry) => entry.key));
  const selectedEntries = skillsEntries.filter((entry) => desiredSet.has(entry.key));
  const removedSkills = await removeMaintainerOnlySkillSymlinks(
    skillsHome,
    selectedEntries.map((entry) => entry.runtimeName),
  );
  for (const skillName of removedSkills) {
    await onLog(
      "stderr",
      `[paperclip] Removed maintainer-only OpenCode skill "${skillName}" from ${skillsHome}\n`,
    );
  }
  for (const entry of selectedEntries) {
    const target = path.join(skillsHome, entry.runtimeName);

    try {
      const result = await ensurePaperclipSkillSymlink(entry.source, target);
      if (result === "skipped") continue;
      await onLog(
        "stderr",
        `[paperclip] ${result === "repaired" ? "Repaired" : "Injected"} OpenCode skill "${entry.key}" into ${skillsHome}\n`,
      );
    } catch (err) {
      await onLog(
        "stderr",
        `[paperclip] Failed to inject OpenCode skill "${entry.key}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

async function buildOpenCodeSkillsDir(config: Record<string, unknown>): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-skills-"));
  const target = path.join(tmp, "skills");
  await fs.mkdir(target, { recursive: true });
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredNames = new Set(resolvePaperclipDesiredSkillNames(config, availableEntries));
  for (const entry of availableEntries) {
    if (!desiredNames.has(entry.key)) continue;
    await fs.symlink(entry.source, path.join(target, entry.runtimeName));
  }
  return target;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const promptTemplate = asString(
    config.promptTemplate,
    DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const command = asString(config.command, "opencode");
  const model = asString(config.model, "").trim();
  const variant = asString(config.variant, "").trim();

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  const instructionsBundle = resolveOpenCodeInstructionsBundle(config, cwd);
  const instructionsRootIsReadableDirectory = instructionsBundle
    ? await fs.stat(instructionsBundle.sourceRootPath).then((stat) => stat.isDirectory()).catch(() => false)
    : false;
  if (instructionsBundle) {
    const instructionsContents = await fs.readFile(instructionsBundle.sourceFilePath, "utf8").catch(() => "");
    if (instructionsContents) {
      await ensureReferencedSharedDocsMaterialized({
        cwd,
        instructionsRootPath: instructionsBundle.sourceRootPath,
        instructionsContents,
        onLog,
      });
    }
  }
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  if (!executionTargetIsRemote) {
    await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  }
  const openCodeSkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredOpenCodeSkillNames = resolvePaperclipDesiredSkillNames(config, openCodeSkillEntries);
  if (!executionTargetIsRemote) {
    await ensureOpenCodeSkillsInjected(
      onLog,
      openCodeSkillEntries,
      desiredOpenCodeSkillNames,
    );
  }

  const envConfig = parseObject(config.env);
  const hasExplicitApiKey =
    typeof envConfig.PAPERCLIP_API_KEY === "string" && envConfig.PAPERCLIP_API_KEY.trim().length > 0;
  const env: Record<string, string> = { ...buildPaperclipEnv(agent) };
  env.PAPERCLIP_RUN_ID = runId;
  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake);
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  if (wakePayloadJson) env.PAPERCLIP_WAKE_PAYLOAD_JSON = wakePayloadJson;
  refreshPaperclipWorkspaceEnvForExecution({
    env,
    envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceSource,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceHints,
    agentHome,
    executionTargetIsRemote,
    executionCwd: effectiveExecutionCwd,
  });
  // Prevent OpenCode from writing an opencode.json config file into the
  // project working directory (which would pollute the git repo).  Model
  // selection is already handled via the --model CLI flag.  Set after the
  // envConfig loop so user overrides cannot disable this guard.
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
  if (!hasExplicitApiKey && authToken) {
    env.PAPERCLIP_API_KEY = authToken;
  }
  const preparedRuntimeConfig = await prepareOpenCodeRuntimeConfig({ env, config });
  const localRuntimeConfigHome =
    preparedRuntimeConfig.notes.length > 0 ? preparedRuntimeConfig.env.XDG_CONFIG_HOME : "";
  try {
    const runtimeEnv = Object.fromEntries(
      Object.entries(ensurePathInEnv({ ...process.env, ...preparedRuntimeConfig.env })).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    const timeoutSec = resolveAdapterExecutionTargetTimeoutSec(
      executionTarget,
      asNumber(config.timeoutSec, 0),
    );
    const graceSec = asNumber(config.graceSec, 20);
    await ensureAdapterExecutionTargetRuntimeCommandInstalled({
      runId,
      target: executionTarget,
      installCommand: ctx.runtimeCommandSpec?.installCommand,
    detectCommand: ctx.runtimeCommandSpec?.detectCommand,
      cwd,
      env: runtimeEnv,
      timeoutSec,
      graceSec,
      onLog,
    });
    await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, runtimeEnv, {
      installCommand: SANDBOX_INSTALL_COMMAND,
      timeoutSec,
    });
    const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
    let loggedEnv = buildInvocationEnvForLogs(preparedRuntimeConfig.env, {
      runtimeEnv,
      includeRuntimeKeys: ["HOME"],
      resolvedCommand,
    });
    if (!executionTargetIsRemote) {
      await ensureOpenCodeModelConfiguredAndAvailable({
        model,
        command,
        cwd,
        env: runtimeEnv,
      });
    }

    const extraArgs = (() => {
      const fromExtraArgs = asStringArray(config.extraArgs);
      if (fromExtraArgs.length > 0) return fromExtraArgs;
      return asStringArray(config.args);
    })();
    let restoreRemoteWorkspace: (() => Promise<void>) | null = null;
    let localSkillsDir: string | null = null;
    let remoteRuntimeRootDir: string | null = null;
    let preparedExecutionTargetRuntime: Awaited<ReturnType<typeof prepareAdapterExecutionTargetRuntime>> | null = null;
    let paperclipBridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>> = null;

    if (executionTarget?.kind === "remote") {
      localSkillsDir = await buildOpenCodeSkillsDir(config);
      await onLog(
        "stdout",
        `[paperclip] Syncing workspace and OpenCode runtime assets to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
      );
      const preparedRuntime = await prepareAdapterExecutionTargetRuntime({
        runId,
        target: executionTarget,
        adapterKey: "opencode",
        timeoutSec,
        workspaceLocalDir: cwd,
        installCommand: SANDBOX_INSTALL_COMMAND,
        detectCommand: command,
        onProgress: (line) => onLog("stdout", line),
        onRuntimeProgress: ctx.onRuntimeProgress,
        assets: [
          {
            key: "skills",
            localDir: localSkillsDir,
            followSymlinks: true,
          },
          ...(instructionsBundle && instructionsRootIsReadableDirectory
            ? [{
              key: "instructions",
              localDir: instructionsBundle.sourceRootPath,
              followSymlinks: true,
            }]
            : []),
          ...(localRuntimeConfigHome
            ? [{
              key: "xdgConfig",
              localDir: localRuntimeConfigHome,
            }]
            : []),
        ],
      });
      preparedExecutionTargetRuntime = preparedRuntime;
      restoreRemoteWorkspace = () => preparedRuntime.restoreWorkspace();
      effectiveExecutionCwd = preparedRuntime.workspaceRemoteDir ?? effectiveExecutionCwd;
      refreshPaperclipWorkspaceEnvForExecution({
        env: preparedRuntimeConfig.env,
        envConfig,
        workspaceCwd: effectiveWorkspaceCwd,
        workspaceSource,
        workspaceId,
        workspaceRepoUrl,
        workspaceRepoRef,
        workspaceHints,
        agentHome,
        executionTargetIsRemote,
        executionCwd: effectiveExecutionCwd,
      });
      remoteRuntimeRootDir = preparedRuntime.runtimeRootDir;
      const managedHome = adapterExecutionTargetUsesManagedHome(executionTarget);
      if (managedHome && preparedRuntime.runtimeRootDir) {
        preparedRuntimeConfig.env.HOME = preparedRuntime.runtimeRootDir;
      }
      if (localRuntimeConfigHome && preparedRuntime.assetDirs.xdgConfig) {
        preparedRuntimeConfig.env.XDG_CONFIG_HOME = preparedRuntime.assetDirs.xdgConfig;
      }
      const remoteHomeDir = managedHome && preparedRuntime.runtimeRootDir
        ? preparedRuntime.runtimeRootDir
        : await readAdapterExecutionTargetHomeDir(runId, executionTarget, {
            cwd,
            env: preparedRuntimeConfig.env,
            timeoutSec,
            graceSec,
            onLog,
          });
      if (remoteHomeDir && preparedRuntime.assetDirs.skills) {
        const remoteSkillsDir = path.posix.join(remoteHomeDir, ".claude", "skills");
        await runAdapterExecutionTargetShellCommand(
          runId,
          executionTarget,
          `mkdir -p ${JSON.stringify(path.posix.dirname(remoteSkillsDir))} && rm -rf ${JSON.stringify(remoteSkillsDir)} && cp -a ${JSON.stringify(preparedRuntime.assetDirs.skills)} ${JSON.stringify(remoteSkillsDir)}`,
          { cwd, env: preparedRuntimeConfig.env, timeoutSec, graceSec, onLog },
        );
      }
      await ensureRemoteOpenCodeModelConfiguredAndAvailable({
        runId,
        executionTarget,
        command,
        model,
        cwd,
        env: preparedRuntimeConfig.env,
        timeoutSec,
        graceSec,
      });
    }
    const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
    if (executionTargetIsRemote && adapterExecutionTargetUsesPaperclipBridge(runtimeExecutionTarget)) {
      paperclipBridge = await startAdapterExecutionTargetPaperclipBridge({
        runId,
        target: runtimeExecutionTarget,
        runtimeRootDir: remoteRuntimeRootDir,
        adapterKey: "opencode",
        timeoutSec,
        hostApiToken: preparedRuntimeConfig.env.PAPERCLIP_API_KEY,
        onLog,
      });
      if (paperclipBridge) {
        Object.assign(preparedRuntimeConfig.env, paperclipBridge.env);
        loggedEnv = buildInvocationEnvForLogs(preparedRuntimeConfig.env, {
          runtimeEnv: Object.fromEntries(
            Object.entries(ensurePathInEnv({ ...process.env, ...preparedRuntimeConfig.env })).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ),
          includeRuntimeKeys: ["HOME"],
          resolvedCommand,
        });
      }
    }

    const runtimeSessionParams = parseObject(runtime.sessionParams);
    const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
    const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
    const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
    const canResumeSession =
      runtimeSessionId.length > 0 &&
      (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(effectiveExecutionCwd)) &&
      adapterExecutionTargetSessionMatches(runtimeRemoteExecution, runtimeExecutionTarget);
    const sessionId = canResumeSession ? runtimeSessionId : null;
    if (executionTargetIsRemote && runtimeSessionId && !canResumeSession) {
      await onLog(
        "stdout",
        `[paperclip] OpenCode session "${runtimeSessionId}" does not match the current remote execution identity and will not be resumed in "${effectiveExecutionCwd}". Starting a fresh remote session.\n`,
      );
    } else if (runtimeSessionId && !canResumeSession) {
      await onLog(
        "stdout",
        `[paperclip] OpenCode session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".\n`,
      );
    }
    const effectiveInstructionsFilePath = (() => {
      if (!instructionsBundle) return "";
      if (
        executionTargetIsRemote &&
        instructionsRootIsReadableDirectory &&
        preparedExecutionTargetRuntime?.assetDirs.instructions
      ) {
        return path.posix.join(
          preparedExecutionTargetRuntime.assetDirs.instructions,
          ...instructionsBundle.entryFile.split("/"),
        );
      }
      return instructionsBundle.sourceFilePath;
    })();
    const effectiveInstructionsDir = effectiveInstructionsFilePath
      ? `${path.dirname(effectiveInstructionsFilePath)}/`
      : "";
    let instructionsPrefix = "";
    if (instructionsBundle) {
      try {
        const instructionsContents = await fs.readFile(instructionsBundle.sourceFilePath, "utf8");
        const locationDirective =
          effectiveInstructionsFilePath && effectiveInstructionsFilePath !== instructionsBundle.sourceFilePath
            ? `The above agent instructions were loaded from ${instructionsBundle.sourceFilePath}. ` +
              `For this run, Paperclip materialized the instructions bundle at ${effectiveInstructionsDir}. `
            : `The above agent instructions were loaded from ${instructionsBundle.sourceFilePath}. `;
        instructionsPrefix =
          `${instructionsContents}\n\n` +
          locationDirective +
          `Resolve any relative file references from ${effectiveInstructionsDir}. ` +
          `This base directory is authoritative for sibling instruction files such as ` +
          `./HEARTBEAT.md, ./SOUL.md, ./TOOLS.md, and ./skills/; do not resolve those from the workspace root.\n\n`;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await onLog(
          "stdout",
          `[paperclip] Warning: could not read agent instructions file "${instructionsBundle.sourceFilePath}": ${reason}\n`,
        );
      }
    }

    const commandNotes = (() => {
      const notes = [...preparedRuntimeConfig.notes];
      if (!instructionsBundle) return notes;
      if (instructionsPrefix.length > 0) {
        notes.push(`Loaded agent instructions from ${instructionsBundle.sourceFilePath}`);
        notes.push(
          `Prepended instructions + path directive to stdin prompt (relative references from ${effectiveInstructionsDir}).`,
        );
        return notes;
      }
      notes.push(
        `Configured instructionsFilePath ${instructionsBundle.sourceFilePath}, but file could not be read; continuing without injected instructions.`,
      );
      return notes;
    })();

    const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
    const templateData = {
      agentId: agent.id,
      companyId: agent.companyId,
      runId,
      company: { id: agent.companyId },
      agent,
      run: { id: runId, source: "on_demand" },
      context,
    };
    const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
    // Renders the stdin prompt for a single attempt, keyed on the session id that
    // attempt will actually resume (or null when it starts a fresh session). This
    // must be re-derived per attempt rather than computed once: the session-unavailable
    // fallback (BLO-22301) calls runAttempt(null) after a resume attempt fails, and
    // that retry is a genuinely new session — it needs fresh-session semantics
    // (bootstrap prompt, resumedSession: false, full task-context prompt), not the
    // resume-delta prompt built for the original sessionId.
    const buildAttemptPrompt = (effectiveSessionId: string | null) => {
      const renderedBootstrapPrompt =
        !effectiveSessionId && bootstrapPromptTemplate.trim().length > 0
          ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
          : "";
      const wakePrompt = renderPaperclipWakePrompt(context.paperclipWake, {
        resumedSession: Boolean(effectiveSessionId),
      });
      // PEN-5336: gated on the PAYLOAD, not on the rendered string. Execution
      // workspace warnings now render into that string and can be the only thing
      // in it, and a warning must not suppress the full heartbeat prompt.
      const shouldUseResumeDeltaPrompt =
        Boolean(effectiveSessionId) && paperclipWakeHasResumeDeltaContent(context.paperclipWake);
      const renderedPrompt = shouldUseResumeDeltaPrompt || isPaperclipRecoveryWakePayload(context.paperclipWake)
        ? ""
        : renderTemplate(promptTemplate, templateData);
      const prompt = joinPromptSections([
        instructionsPrefix,
        renderedBootstrapPrompt,
        wakePrompt,
        sessionHandoffNote,
        renderedPrompt,
      ]);
      const promptMetrics = {
        promptChars: prompt.length,
        instructionsChars: instructionsPrefix.length,
        bootstrapPromptChars: renderedBootstrapPrompt.length,
        wakePromptChars: wakePrompt.length,
        sessionHandoffChars: sessionHandoffNote.length,
        heartbeatPromptChars: renderedPrompt.length,
      };
      return { prompt, promptMetrics };
    };

    // Optional diagnostic: surface OpenCode's own logs on stderr (captured into the
    // run result) so failures that OpenCode otherwise wraps as an opaque
    // "Unexpected server error" can be diagnosed in remote/sandbox runs where the
    // log file is unreachable. Toggle via PAPERCLIP_OPENCODE_PRINT_LOGS (run env,
    // then process env).
    const printLogs = isTruthyEnvFlag(
      env.PAPERCLIP_OPENCODE_PRINT_LOGS ?? process.env.PAPERCLIP_OPENCODE_PRINT_LOGS,
    );
    const buildArgs = (resumeSessionId: string | null) => {
      const args = ["run", "--format", "json"];
      if (printLogs) args.push("--print-logs");
      if (resumeSessionId) args.push("--session", resumeSessionId);
      if (model) args.push("--model", model);
      if (variant) args.push("--variant", variant);
      if (extraArgs.length > 0) args.push(...extraArgs);
      return args;
    };

    const runAttempt = async (resumeSessionId: string | null) => {
      const args = buildArgs(resumeSessionId);
      const { prompt, promptMetrics } = buildAttemptPrompt(resumeSessionId);
      if (onMeta) {
        await onMeta({
          adapterType: "opencode_local",
          command: resolvedCommand,
          cwd: effectiveExecutionCwd,
          commandNotes,
          commandArgs: [...args, `<stdin prompt ${prompt.length} chars>`],
          env: loggedEnv,
          prompt,
          promptMetrics,
          context,
        });
      }

      const proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
        cwd,
        env: preparedRuntimeConfig.env,
        stdin: prompt,
        timeoutSec,
        graceSec,
        onSpawn,
        onRuntimeProgress: ctx.onRuntimeProgress,
        onLog,
        runLogTail: paperclipBridge?.runLogTail,
      });
      return {
        proc,
        rawStderr: proc.stderr,
        parsed: parseOpenCodeJsonl(proc.stdout),
      };
    };

    const toResult = (
      attempt: {
        proc: { exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string; startedAt?: string | null };
        rawStderr: string;
        parsed: ReturnType<typeof parseOpenCodeJsonl>;
      },
      clearSessionOnMissingSession = false,
    ): AdapterExecutionResult => {
      const modelId = model || null;

      // BLO-7436: opencode does not populate part.cost for openai-compatible
      // routes via LiteLLM/openai-direct, so attempt.parsed.costUsd lands as 0
      // even though token counts are correct. When that happens, look up the
      // model in our local pricing table and compute cost from tokens.
      // Falls back to the original $0/unknown shape when the model isn't priced.
      const fallbackCost =
        attempt.parsed.costUsd === 0
          ? computeOpenAICompatibleCost(modelId, attempt.parsed.usage, attempt.parsed.longContextUsage)
          : null;
      // BLO-9102: flag whether costUsd is a true meter or a list-price estimate
      // so cost rollups don't compare apples (metered) to oranges (estimate).
      const costSource = classifyCostSource(attempt.parsed.costUsd, fallbackCost);
      const spend = {
        usage: attempt.parsed.usage,
        // opencode's step totals cover this run only; without this the server subtracts the previous run's.
        usageBasis: "per_run" as const,
        provider: parseModelProvider(modelId),
        biller: resolveOpenCodeBiller(runtimeEnv, parseModelProvider(modelId)),
        model: modelId,
        billingType: fallbackCost !== null ? ("metered_api" as const) : ("unknown" as const),
        costUsd: fallbackCost !== null ? fallbackCost : attempt.parsed.costUsd,
        costSource,
      };

      if (attempt.proc.timedOut) {
        // With no step finished, zeros would read on the server as "never reached the model": send no measurement.
        const measured = attempt.parsed.costUsd > 0 || Object.values(attempt.parsed.usage).some((tokens) => tokens > 0);
        return {
          ...spend,
          ...(measured ? {} : { usage: undefined, costUsd: undefined }),
          exitCode: attempt.proc.exitCode,
          signal: attempt.proc.signal,
          timedOut: true,
          errorMessage: formatTimeoutMessage(timeoutSec, attempt.proc.startedAt),
          clearSession: clearSessionOnMissingSession,
        };
      }

      const resolvedSessionId =
        attempt.parsed.sessionId ??
        (clearSessionOnMissingSession ? null : runtimeSessionId ?? runtime.sessionId ?? null);
      const resolvedSessionParams = resolvedSessionId
        ? ({
            sessionId: resolvedSessionId,
            cwd: effectiveExecutionCwd,
            ...(workspaceId ? { workspaceId } : {}),
            ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
            ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
            ...(executionTargetIsRemote
              ? {
                  remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
                }
              : {}),
          } as Record<string, unknown>)
        : null;

      const parsedError = typeof attempt.parsed.errorMessage === "string" ? attempt.parsed.errorMessage.trim() : "";
      const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
      const rawExitCode = attempt.proc.exitCode;
      const synthesizedExitCode = parsedError && (rawExitCode ?? 0) === 0 ? 1 : rawExitCode;
      const sessionUnavailable =
        (synthesizedExitCode ?? 0) !== 0 &&
        isOpenCodeUnknownSessionError(attempt.proc.stdout, attempt.rawStderr);
      const fallbackErrorMessage =
        parsedError ||
        stderrLine ||
        `OpenCode exited with code ${synthesizedExitCode ?? -1}`;
      return {
        exitCode: synthesizedExitCode,
        signal: attempt.proc.signal,
        timedOut: false,
        errorCode: sessionUnavailable ? "session_unavailable" : undefined,
        errorMessage: (synthesizedExitCode ?? 0) === 0 ? null : fallbackErrorMessage,
        ...spend,
        sessionId: resolvedSessionId,
        sessionParams: resolvedSessionParams,
        sessionDisplayId: resolvedSessionId,
        resultJson: {
          stdout: attempt.proc.stdout,
          stderr: attempt.proc.stderr,
        },
        summary: attempt.parsed.summary,
        clearSession: Boolean(clearSessionOnMissingSession && !attempt.parsed.sessionId),
      };
    };

    try {
      const initial = await runAttempt(sessionId);
      const initialFailed =
        !initial.proc.timedOut && ((initial.proc.exitCode ?? 0) !== 0 || Boolean(initial.parsed.errorMessage));
      if (
        sessionId &&
        initialFailed &&
        isOpenCodeUnknownSessionError(initial.proc.stdout, initial.rawStderr)
      ) {
        await onLog(
          "stdout",
          `[paperclip] OpenCode session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
        );
        const retry = await runAttempt(null);
        return toResult(retry, true);
      }

      return toResult(initial);
    } finally {
      await Promise.all([
        paperclipBridge?.stop(),
        restoreRemoteWorkspace?.().catch(ctx.onWorkspaceRestoreFailure ?? ((err) => Promise.reject(err))),
        localSkillsDir ? fs.rm(path.dirname(localSkillsDir), { recursive: true, force: true }).catch(() => undefined) : Promise.resolve(),
      ]);
    }
  } finally {
    await preparedRuntimeConfig.cleanup();
  }
}
