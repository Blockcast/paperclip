import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ManagedCodexMcpGateway } from "./codex-home.js";

/**
 * Shared-home mode: Codex on a remote host runs with that host user's own
 * CODEX_HOME (login, config.toml, sessions). Paperclip writes nothing into it,
 * so everything the managed home would normally carry travels another way.
 */

/**
 * The agent's own setting wins over the server-wide one in both directions, so
 * a single agent can opt out of a fleet-wide `true`.
 */
export function resolveUseHostCodexHome(agentValue: unknown, serverValue: unknown): boolean {
  const read = (value: unknown): boolean | null => {
    if (typeof value === "boolean") return value;
    if (typeof value !== "string" || !value.trim()) return null;
    return value.trim().toLowerCase() === "true";
  };
  return read(agentValue) ?? read(serverValue) ?? false;
}

/**
 * Managed MCP gateways as `-c` overrides. Tokens go in env vars so they appear
 * neither in the user's config.toml nor in the Codex command line.
 */
export function buildSharedHomeMcpOverrides(input: {
  gateways: ManagedCodexMcpGateway[];
  apiBaseUrl: string;
}): { overrides: string[]; env: Record<string, string> } {
  const overrides: string[] = [];
  const env: Record<string, string> = {};
  const used = new Set<string>();
  input.gateways.forEach((gateway, index) => {
    const base = gateway.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
    // Always prefixed: a `-c` table merges into a same-named table from the
    // user's config.toml, which would mix their transport with our URL.
    let name = `paperclip-${base || index + 1}`;
    while (used.has(name)) name = `${name}-${index + 1}`;
    used.add(name);
    const tokenEnv = `PAPERCLIP_MCP_TOKEN_${index + 1}`;
    env[tokenEnv] = gateway.bearerToken;
    overrides.push(
      `mcp_servers.${name}.url=${JSON.stringify(new URL(gateway.endpointPath, input.apiBaseUrl).toString())}`,
      `mcp_servers.${name}.bearer_token_env_var=${JSON.stringify(tokenEnv)}`,
    );
  });
  return { overrides, env };
}

/** Local staging dir of the desired skills, shipped as a remote runtime asset. */
export async function stageSharedHomeSkills(
  entries: Array<{ runtimeName: string; source: string }>,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-codex-skills-"));
  for (const entry of entries) {
    await fs.symlink(entry.source, path.join(dir, entry.runtimeName));
  }
  return dir;
}

export function buildSharedHomeSkillsNote(remoteSkillsDir: string, names: string[]): string {
  if (names.length === 0) return "";
  return [
    `Paperclip skills for this run are in ${remoteSkillsDir}. They are not registered with Codex;`,
    "when one applies to your task, read its SKILL.md and follow it:",
    ...names.map((name) => `- ${remoteSkillsDir}/${name}/SKILL.md`),
  ].join("\n");
}

/**
 * Env vars that route or authenticate Codex for Paperclip's own gateway. In
 * shared-home mode the user's config.toml picks the provider, so sending these
 * would override it or put the server's org key on their machine.
 */
const SHARED_HOME_DROPPED_ENV = [
  "CODEX_HOME",
  "OPENAI_API_KEY",
  "OPENAI_API_BASE",
  "OPENAI_API_BASE_URL",
  "OPENAI_BASE_URL",
  "PAPERCLIP_CODEX_PROVIDERS",
  "PENSTOCK_SERVE_TOKEN",
] as const;

export function stripSharedHomeEnv(env: Record<string, string>): void {
  for (const key of SHARED_HOME_DROPPED_ENV) delete env[key];
}

// Bash, not sh: the file may define functions with names POSIX sh rejects.
const SOURCE_HOST_PENSTOCK_ENV =
  'f="$HOME/.config/penstock/env"; if [ -f "$f" ]; then set -a; . "$f" >/dev/null 2>&1; set +a; fi; exec "$0" "$@"';

/**
 * Loads the host user's Penstock env on the host, right before Codex, so their
 * provider token (e.g. PENSTOCK_SERVE_TOKEN) never passes through Paperclip. A
 * non-interactive SSH shell does not reliably load it on its own.
 */
export function wrapWithHostPenstockEnv(command: string, args: string[]): { command: string; args: string[] } {
  return { command: "bash", args: ["-c", SOURCE_HOST_PENSTOCK_ENV, command, ...args] };
}
