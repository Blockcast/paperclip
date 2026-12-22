/**
 * The Codex configuration a Job gets, mounted read-only from a per-run Secret at
 * /etc/codex: `config.toml` (provider, MCP), `requirements.toml` (pins Codex
 * enforces over any user config or CLI flag) and the env-guard hook.
 *
 * Behaviour here was checked against codex-cli 0.167.0, the version
 * Dockerfile.runtime installs.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareCodexRuntimeConfig } from "@paperclipai/adapter-codex-local/server";
import { ENV_GUARD_HOOK_SCRIPT, SAFE_ENV_INSPECT_SCRIPT } from "./env-guard.js";
import { isAgentInheritableEnvName } from "./inherit-allowlist.js";

export const CODEX_CONFIG_DIR = "/etc/codex";
export const CODEX_SECRET_VOLUME_NAME = "codex-config-secret";
export const CODEX_HOOK_NODE = "/usr/local/bin/node";

/**
 * Appended after `extraArgs` so they win. `allow_login_shell=false` is load
 * bearing: Codex defaults to `bash -lc`, and Debian's /etc/profile then resets
 * PATH, taking the GitHub egress wrappers out of command resolution.
 */
export const CODEX_PROTECTED_OVERRIDES = ["-c", "allow_login_shell=false"];

/**
 * `shell_snapshot` replays the user's shell startup files (PATH again).
 * `unified_exec` offers `write_stdin`, which feeds a running shell without
 * passing the PreToolUse hook.
 */
const PINNED_FEATURES = "[features]\nshell_snapshot = false\nunified_exec = false\n";

const REQUIREMENTS_TOML = `allow_managed_hooks_only = true

${PINNED_FEATURES}hooks = true

[hooks]
managed_dir = "${CODEX_CONFIG_DIR}"

[[hooks.PreToolUse]]
matcher = "*"

[[hooks.PreToolUse.hooks]]
type = "command"
command = "${CODEX_HOOK_NODE} ${CODEX_CONFIG_DIR}/env-guard.cjs"
`;

export interface CodexMcpGateway {
  name: string;
  endpointPath: string;
  bearerToken: string;
}

const toml = (value: unknown): string => JSON.stringify(value);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function inlineTable(entries: Record<string, string>): string {
  return `{ ${Object.entries(entries).map(([key, value]) => `${toml(key)} = ${toml(value)}`).join(", ")} }`;
}

function stringEntries(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record(value) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

/**
 * Resolve `PAPERCLIP_CODEX_PROVIDERS` into TOML with codex_local's own
 * generator. `{env:NAME}` placeholders are expanded in this (server) process, so
 * only names an agent Job may inherit anyway are accepted: the value is writable
 * through adapterConfig and must not be able to read server-only credentials.
 */
export async function resolveCodexProviderConfig(input: {
  agent: { id: string; name?: string | null };
  /** Literal env of the server container overlaid with adapterConfig.env. */
  env: Record<string, string>;
  /** Every variable name the Job will have, including Secret-backed ones. */
  podEnvNames: ReadonlySet<string>;
}): Promise<{ toml: string; notes: string[] }> {
  const { env, podEnvNames } = input;
  let raw = env.PAPERCLIP_CODEX_PROVIDERS?.trim() ?? "";
  if (!raw) {
    if (!podEnvNames.has("OPENAI_API_KEY")) {
      throw new Error("codex_k8s: no model provider. Set PAPERCLIP_CODEX_PROVIDERS, or OPENAI_API_KEY (with optional OPENAI_BASE_URL).");
    }
    // Codex ignores the OPENAI_API_KEY variable unless a provider names it, and
    // this adapter never writes a key into auth.json on the shared volume.
    raw = JSON.stringify({
      providers: {
        "paperclip-openai": {
          name: "OpenAI",
          base_url: env.OPENAI_BASE_URL || "https://api.openai.com/v1",
          env_key: "OPENAI_API_KEY",
          wire_api: "responses",
        },
      },
      model_provider: "paperclip-openai",
    });
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = record(JSON.parse(raw));
  } catch {
    // The generator below reports malformed input in its notes.
  }
  // Per-agent attribution on the gateway: every Job shares one org key.
  // Braces are stripped so a name can never read as an {env:NAME} placeholder.
  const label = String(input.agent.name || input.agent.id).replace(/[\r\n{}]/g, "").trim().slice(0, 128);
  for (const [id, provider] of Object.entries(record(parsed?.providers) ?? {})) {
    const fields = record(provider);
    if (!fields) continue;
    // codex 0.167 refuses to start on a provider without a name.
    fields.name ||= id;
    fields.http_headers = { ...record(fields.http_headers), "x-penstock-session": `agent:${label}` };
  }

  // Checked on exactly what the generator expands: after parsing and labelling.
  const expanded = parsed ? JSON.stringify(parsed) : raw;
  for (const [, name] of expanded.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    if (!isAgentInheritableEnvName(name!)) {
      throw new Error(`codex_k8s: PAPERCLIP_CODEX_PROVIDERS references {env:${name}}, which agent Jobs may not read`);
    }
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-k8s-providers-"));
  try {
    const prepared = await prepareCodexRuntimeConfig({
      env: { ...env, PAPERCLIP_CODEX_PROVIDERS: expanded },
      codexHome: dir,
    });
    const generated = await fs.readFile(path.join(dir, "config.toml"), "utf8").catch(() => null);
    if (generated === null) {
      throw new Error(`codex_k8s: ${prepared.notes.join(" ") || "PAPERCLIP_CODEX_PROVIDERS produced no configuration"}`);
    }
    return { toml: generated, notes: prepared.notes.map((note) => note.replace(dir, CODEX_CONFIG_DIR)) };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** One `[mcp_servers.<name>]` table from a `.mcp.json` entry, or null if Codex cannot use it. */
function mcpTable(name: string, spec: unknown, podEnvNames: string[], notes: string[]): string[] | null {
  const entry = record(spec);
  if (!entry || entry.type === "sse") return null;
  const header = `[mcp_servers.${toml(name)}]`;
  if (typeof entry.command === "string") {
    // `{"KEY":"${KEY}"}` means "forward the Job's KEY", which env_vars does.
    const env = Object.fromEntries(
      Object.entries(stringEntries(entry.env)).filter(
        ([key, value]) => !(value === `\${${key}}` && podEnvNames.includes(key)),
      ),
    );
    const args = Array.isArray(entry.args) ? entry.args.filter((arg) => typeof arg === "string") : [];
    if ([...args, ...Object.values(env)].some((value) => value.includes("${"))) {
      notes.push(`MCP server "${name}": Codex does not expand \${VAR} in env or args; the text is passed as is.`);
    }
    return [
      header,
      `command = ${toml(entry.command)}`,
      `args = ${toml(args)}`,
      // Codex starts stdio servers with only HOME/PATH and friends; claude and
      // opencode pass the whole Job env, so name it all here.
      `env_vars = ${toml(podEnvNames.filter((envName) => !(envName in env)))}`,
      ...(Object.keys(env).length > 0 ? [`env = ${inlineTable(env)}`] : []),
    ];
  }
  if (typeof entry.url !== "string") return null;
  if (entry.url.includes("${")) notes.push(`MCP server "${name}": Codex does not expand \${VAR} in url.`);
  const literal: Record<string, string> = {};
  const fromEnv: Record<string, string> = {};
  let bearerEnv: string | null = null;
  // Codex does not expand `${VAR}` in header values; map it to its own keys.
  for (const [key, value] of Object.entries(stringEntries(entry.headers))) {
    const bearer = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    const whole = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (bearer && key.toLowerCase() === "authorization") bearerEnv = bearer[1]!;
    else if (whole) fromEnv[key] = whole[1]!;
    else literal[key] = value;
  }
  return [
    header,
    `url = ${toml(entry.url)}`,
    ...(bearerEnv ? [`bearer_token_env_var = ${toml(bearerEnv)}`] : []),
    ...(Object.keys(literal).length > 0 ? [`http_headers = ${inlineTable(literal)}`] : []),
    ...(Object.keys(fromEnv).length > 0 ? [`env_http_headers = ${inlineTable(fromEnv)}`] : []),
  ];
}

export function buildCodexConfigFiles(input: {
  providerToml: string;
  podEnvNames: string[];
  apiBaseUrl: string;
  mcpServers: Record<string, unknown>;
  mcpGateways: CodexMcpGateway[];
}): { data: Record<string, string>; notes: string[] } {
  const notes: string[] = [];
  const tables = new Map<string, string[]>();
  const safeName = (name: string) => name.replace(/[^A-Za-z0-9_-]+/g, "-") || "server";
  for (const [rawName, spec] of Object.entries(input.mcpServers)) {
    const name = safeName(rawName);
    const table = mcpTable(name, spec, input.podEnvNames, notes);
    if (table) tables.set(name, table);
    else notes.push(`Skipped MCP server "${rawName}": Codex supports only stdio and streamable HTTP servers.`);
  }
  for (const gateway of input.mcpGateways) {
    let name = safeName(gateway.name);
    while (tables.has(name)) name = `paperclip-${name}`;
    tables.set(name, [
      `[mcp_servers.${toml(name)}]`,
      `url = ${toml(new URL(gateway.endpointPath, input.apiBaseUrl).toString())}`,
      `http_headers = ${inlineTable({ Authorization: `Bearer ${gateway.bearerToken}` })}`,
    ]);
  }
  const config = [
    "allow_login_shell = false\ncheck_for_update_on_startup = false",
    input.providerToml.trim(),
    PINNED_FEATURES.trim(),
    ...[...tables.values()].map((lines) => lines.join("\n")),
  ].join("\n\n");
  return {
    data: {
      "config.toml": `${config}\n`,
      "requirements.toml": REQUIREMENTS_TOML,
      "env-guard.cjs": ENV_GUARD_HOOK_SCRIPT,
      "safe-env-inspect.mjs": SAFE_ENV_INSPECT_SCRIPT,
    },
    notes,
  };
}
