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
 * What an agent may still change on a type that can run on the server. An allowlist, because the rest
 * reaches a program there: `extraArgs`, `env` (`PATH`, `NODE_OPTIONS`, `CODEX_HOME`, a model endpoint),
 * `mcpServers`, `stateDir`, `provider`, and the switches for sandboxing and permission prompts.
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

/** An empty object means the same as a missing one, which is what restoring a masked `env` can leave. */
const settled = (value: unknown) => (isDeepStrictEqual(value, {}) ? null : value ?? null);

function changesProgram(key: string, stored: unknown, next: unknown): boolean {
  if (key === "workspaceStrategy") {
    const [before, after] = [record(stored), record(next)];
    return ["provisionCommand", "teardownCommand"].some((name) => after[name] != null && after[name] !== before[name]);
  }
  // Dropping a program key only restores the adapter's default.
  return PROGRAM_KEYS.has(key) && next != null;
}

function changedKeys(stored: unknown, next: unknown, prefix: string, onServer: boolean): string[] {
  const before = record(stored);
  const after = record(next);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => !isDeepStrictEqual(settled(before[key]), settled(after[key])))
    .filter((key) => (onServer && key !== "workspaceStrategy"
      ? !SETTINGS_WITHOUT_A_PROGRAM.has(key)
      : changesProgram(key, before[key], after[key])))
    .sort()
    .map((key) => `${prefix}.${key}`);
}

/**
 * The fields that change what runs on the server when `next` replaces `stored`. Pass null for a new
 * agent. Values that stay as they are never count, so an agent whose config already holds one of these
 * keys can still edit the others.
 */
function collectHostExecutionChanges(stored: AgentExecutionConfig | null, next: AgentExecutionConfig): string[] {
  const onServer = mayRunOnServer(next.adapterType);
  if (onServer && stored?.adapterType !== next.adapterType) return ["adapterType"];

  const profiles = (config: AgentExecutionConfig | null) => record(record(config?.runtimeConfig).modelProfiles);
  const before = profiles(stored);
  const after = profiles(next);
  return [
    ...(onServer && (stored?.defaultEnvironmentId ?? null) !== (next.defaultEnvironmentId ?? null)
      ? ["defaultEnvironmentId"]
      : []),
    ...changedKeys(stored?.adapterConfig, next.adapterConfig, "adapterConfig", onServer),
    ...[...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
      const path = `runtimeConfig.modelProfiles.${key}.adapterConfig`;
      const from = record(record(before[key]).adapterConfig);
      const to = record(record(after[key]).adapterConfig);
      return [
        ...changedKeys(from, to, path, onServer),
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
): string | null {
  const changes = collectHostExecutionChanges(stored, next);
  return changes.length > 0 ? hostExecutionRefusal(who, changes, next.adapterType) : null;
}

function hostExecutionRefusal(who: string, changes: readonly string[], adapterType: string): string {
  return changes[0] === "adapterType"
    ? `${who} cannot choose adapter type "${adapterType}", because it can run programs on the Paperclip server. `
      + `Use one of ${[...TYPES_THAT_NEVER_RUN_ON_THE_SERVER].join(", ")}, or ask a board user.`
    : `${who} cannot change which program an agent runs, or where (${changes.join(", ")}). Ask a board user.`;
}
