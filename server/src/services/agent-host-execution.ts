/**
 * Which parts of an agent's configuration decide what runs on the Paperclip server. Only a board user
 * may change those.
 */
import { isDeepStrictEqual } from "node:util";
import { AGENT_INSTRUCTIONS_CONFIG_KEYS } from "./agent-config-key-pins.js";

/**
 * Adapter types that never start a program on the server: they create a Kubernetes Job, or call a
 * service that runs elsewhere. Every other type may, so a new one is refused until it is added here.
 *
 * `claude_local`, `codex_local` and the other local CLIs are left out even though an SSH or sandbox
 * environment moves them off the server. That is a separate field with instance-wide fallbacks, so
 * the type alone does not say where they run. `http` starts nothing either, but agent imports refuse
 * it already.
 */
const TYPES_THAT_NEVER_RUN_ON_THE_SERVER: ReadonlySet<string> = new Set([
  "claude_k8s",
  "opencode_k8s",
  "cursor_cloud",
  "hermes_gateway",
  "openclaw_gateway",
]);

/**
 * Keys that name a program, its arguments or its directory, or hold ones that do. A board decision for
 * every type, because the keys stay when a board user changes the type.
 */
const PROGRAM_KEYS: ReadonlySet<string> = new Set([
  "command",
  "args",
  "cwd",
  "shell",
  "agentCommand",
  "acpAgentCommand",
  "hermesCommand",
  "filesystemSandboxCommand",
  "workspaceRuntime",
]);

/**
 * Board decisions on every type, because a board user who switches the agent to a local type carries
 * them over. Unlike program keys, an agent may not remove them either: they can hold board-set values.
 */
const BOARD_ONLY_ON_EVERY_TYPE: ReadonlySet<string> = new Set(["env", "extraArgs", "stateDir", "mcpServers"]);

/**
 * What an agent may still change on a type that can run on the server. The rest is a board decision:
 * `extraArgs`, `env`, `mcpServers`, `stateDir`, `provider`, and the sandbox and permission switches.
 * Adapters pass some of these as arguments, so a value may not start like an option.
 */
const SETTINGS_WITHOUT_A_PROGRAM: ReadonlySet<string> = new Set([
  "model",
  "variant",
  "effort",
  "modelReasoningEffort",
  "reasoningEffort",
  "thinkingEffort",
  "thinking",
  "fastMode",
  "search",
  "promptTemplate",
  "bootstrapPromptTemplate",
  "paperclipSkillSync",
  "maxTurns",
  "maxTurnsPerRun",
  "timeoutSec",
  "graceSec",
  "helloProbeTimeoutSec",
  "versionProbeTimeoutSec",
  "outputInactivityTimeoutMs",
  "warmHandleIdleMs",
  "acpWarmHandleIdleMs",
]);

export type AgentExecutionConfig = {
  adapterType: string;
  adapterConfig?: unknown;
  runtimeConfig?: unknown;
  defaultEnvironmentId?: unknown;
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export const mayRunOnServer = (adapterType: string) => !TYPES_THAT_NEVER_RUN_ON_THE_SERVER.has(adapterType);

const oneOf = (...allowed: string[]) => (value: unknown) => value == null || allowed.includes(value as string);

/**
 * What an agent may set in a `workspaceStrategy`, by key, and the values it may use. The server creates
 * the worktree itself, for every adapter type, so its commands (`provisionCommand`, `teardownCommand`)
 * and its path (`worktreeParentDir`, `branchTemplate`) are board decisions.
 */
const AGENT_STRATEGY_VALUES: ReadonlyMap<string, (value: unknown) => boolean> = new Map([
  ["type", oneOf("project_primary", "git_worktree", "adapter_managed", "cloud_sandbox")],
  ["runScope", oneOf("per_issue", "per_run")],
  // A branch, tag or commit, not an option or an expression.
  ["baseRef", (value: unknown) =>
    value == null || (typeof value === "string" && /^(?!-)(?!.*(?:\.\.|@\{))[^\x00-\x20\x7f~^:?*[\\]+$/.test(value))],
]);

/** The keys of a workspace strategy that an agent may not write. A value equal to the stored one is not a change. */
export function refusedStrategyKeys(next: unknown, stored: unknown): string[] {
  const before = record(stored);
  return Object.entries(record(next))
    .filter(([key, value]) => !(Object.hasOwn(before, key) && isDeepStrictEqual(value, before[key])))
    .filter(([key, value]) => !AGENT_STRATEGY_VALUES.get(key)?.(value))
    .map(([key]) => key);
}

/** An empty object means the same as a missing one, which is what restoring a masked `env` can leave. */
const settled = (value: unknown) => (isDeepStrictEqual(value, {}) ? null : value ?? null);

const looksLikeAnOption = (value: unknown) =>
  typeof value === "string" && /^\s*--?[a-z]/i.test(value.replace(/\{\{[^}]*\}\}/g, ""));

/** Env names a caller may change on a type that never runs on the server, when it passes this option. */
type HostExecutionOptions = { envNameAllowed?: (name: string) => boolean };

function changedKeys(
  stored: unknown,
  next: unknown,
  prefix: string,
  onServer: boolean,
  options: HostExecutionOptions = {},
): string[] {
  const before = record(stored);
  const after = record(next);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => !isDeepStrictEqual(settled(before[key]), settled(after[key])))
    .flatMap((key) => {
      if (key === "workspaceStrategy") return refusedStrategyKeys(after[key], before[key]).map((name) => `${key}.${name}`);
      if (key === "env" && !onServer && options.envNameAllowed) {
        // A non-map env would read as empty below and pass the name check vacuously.
        if (after.env != null && (typeof after.env !== "object" || Array.isArray(after.env))) return [key];
        const [was, now] = [record(before.env), record(after.env)];
        const names = new Set([...Object.keys(was), ...Object.keys(now)]);
        const changed = [...names].filter((name) => !isDeepStrictEqual(settled(was[name]), settled(now[name])));
        return changed.every(options.envNameAllowed) ? [] : [key];
      }
      // On other types, dropping a program key only restores the adapter's default.
      const refused = onServer
        ? !SETTINGS_WITHOUT_A_PROGRAM.has(key) || looksLikeAnOption(after[key])
        : (PROGRAM_KEYS.has(key) && after[key] != null) || BOARD_ONLY_ON_EVERY_TYPE.has(key);
      return refused ? [key] : [];
    })
    .sort()
    .map((key) => `${prefix}.${key}`);
}

/**
 * The fields that change what runs on the server when `next` replaces `stored`. Pass null for a new
 * agent. Values that stay as they are never count, so an agent whose config already holds one of these
 * keys can still edit the others.
 */
function collectHostExecutionChanges(
  stored: AgentExecutionConfig | null,
  next: AgentExecutionConfig,
  options: HostExecutionOptions = {},
): string[] {
  const onServer = mayRunOnServer(next.adapterType);
  if (onServer && stored?.adapterType !== next.adapterType) return ["adapterType"];

  const profiles = (config: AgentExecutionConfig | null) => record(record(config?.runtimeConfig).modelProfiles);
  const before = profiles(stored);
  const after = profiles(next);
  return [
    ...(onServer && (stored?.defaultEnvironmentId ?? null) !== (next.defaultEnvironmentId ?? null)
      ? ["defaultEnvironmentId"]
      : []),
    ...changedKeys(stored?.adapterConfig, next.adapterConfig, "adapterConfig", onServer, options),
    ...[...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
      const path = `runtimeConfig.modelProfiles.${key}.adapterConfig`;
      const from = record(record(before[key]).adapterConfig);
      const to = record(record(after[key]).adapterConfig);
      return [
        ...changedKeys(from, to, path, onServer, options),
        // A profile overlays the agent's config. The callers check these keys in the config itself.
        ...AGENT_INSTRUCTIONS_CONFIG_KEYS
          .filter((name) => !onServer && to[name] != null && !isDeepStrictEqual(from[name], to[name]))
          .map((name) => `${path}.${name}`),
      ];
    }),
  ];
}

/**
 * Environment names that a program on the server takes from project and routine env, and a workspace
 * service from the agent's env: credentials and accounts, then plain settings. Upper case only. The
 * agent CLIs' own accounts and regions are set on the agent or its environment instead.
 */
const SERVER_ENV_NAME =
  /^(?:(?!(?:ANTHROPIC|CLAUDE|OPENAI|CODEX|GEMINI|GOOGLE|CURSOR|XAI|GROK)_)(?:[A-Z][A-Z0-9]*_)+(?:TOKEN|SECRET|PASSWORD|KEY|KEY_ID|USER|USERNAME|EMAIL|BUCKET)|DATABASE_URL|REDIS_URL|NODE_ENV|LOG_LEVEL|PORT|TZ|CI|NO_COLOR|FORCE_COLOR|PYTHONUNBUFFERED|GIT_(?:AUTHOR|COMMITTER)_NAME|CLAUDE_CODE_MAX_OUTPUT_TOKENS)$/;

/** `env` from such a source, as a program on the server sees it. */
export function pickServerEnv<T>(env: Record<string, T>): { env: Record<string, T>; dropped: string[] } {
  const names = Object.keys(env);
  return {
    env: Object.fromEntries(Object.entries(env).filter(([name]) => SERVER_ENV_NAME.test(name))),
    dropped: names.filter((name) => !SERVER_ENV_NAME.test(name)),
  };
}

/** Why the change is refused, or null when it may go ahead. `who` starts the sentence. */
export function refuseHostExecutionChange(
  who: string,
  stored: AgentExecutionConfig | null,
  next: AgentExecutionConfig,
  options: HostExecutionOptions = {},
): string | null {
  const changes = collectHostExecutionChanges(stored, next, options);
  return changes.length > 0 ? hostExecutionRefusal(who, changes, next.adapterType) : null;
}

function hostExecutionRefusal(who: string, changes: readonly string[], adapterType: string): string {
  return changes[0] === "adapterType"
    ? `${who} cannot choose adapter type "${adapterType}", because it can run programs on the Paperclip server. `
      + `Use one of ${[...TYPES_THAT_NEVER_RUN_ON_THE_SERVER].join(", ")}, or ask a board user.`
    : `${who} cannot change which program an agent runs, or where, or the settings a board user's later type change would carry over (${changes.join(", ")}). Ask a board user.`;
}
