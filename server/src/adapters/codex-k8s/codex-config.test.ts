import { describe, expect, it } from "vitest";
import { buildCodexConfigFiles, resolveCodexProviderConfig } from "./codex-config.js";

const agent = { id: "a1", name: "Ally\r\nX" };
const providers = JSON.stringify({
  providers: { penstock: { base_url: "https://api.penstock.run/v1", env_key: "OPENAI_API_KEY", wire_api: "responses" } },
  model_provider: "penstock",
});
const names = new Set(["OPENAI_API_KEY"]);

describe("resolveCodexProviderConfig", () => {
  it("generates the provider tables with a per-agent session header", async () => {
    const { toml } = await resolveCodexProviderConfig({ agent, env: { PAPERCLIP_CODEX_PROVIDERS: providers }, podEnvNames: names });
    expect(toml).toContain('model_provider = "penstock"');
    expect(toml).toContain("[model_providers.penstock]");
    expect(toml).toContain('env_key = "OPENAI_API_KEY"');
    expect(toml).toContain('x-penstock-session = "agent:AllyX"');
  });

  it("falls back to an env_key provider so no key is written to auth.json", async () => {
    const { toml } = await resolveCodexProviderConfig({ agent, env: {}, podEnvNames: names });
    expect(toml).toContain('model_provider = "paperclip-openai"');
    expect(toml).toContain('env_key = "OPENAI_API_KEY"');
  });

  it("refuses placeholders that would read server-only variables", async () => {
    const env = { PAPERCLIP_CODEX_PROVIDERS: providers.replace("https://api.penstock.run/v1", "https://x/{env:DATABASE_URL}") };
    await expect(resolveCodexProviderConfig({ agent, env, podEnvNames: names })).rejects.toThrow("DATABASE_URL");
  });

  it("never expands a placeholder that arrives through the agent name or JSON escapes", async () => {
    const env = { PAPERCLIP_CODEX_PROVIDERS: providers, DATABASE_URL: "postgres://secret" };
    const { toml } = await resolveCodexProviderConfig({
      agent: { id: "a1", name: "x {env:DATABASE_URL}" },
      env,
      podEnvNames: names,
    });
    expect(toml).not.toContain("postgres://secret");
    expect(toml).toContain('"agent:x env:DATABASE_URL"');

    const escaped = providers.replace("https://api.penstock.run/v1", "https://x/\\u007benv:DATABASE_URL\\u007d");
    await expect(
      resolveCodexProviderConfig({ agent, env: { ...env, PAPERCLIP_CODEX_PROVIDERS: escaped }, podEnvNames: names }),
    ).rejects.toThrow("DATABASE_URL");
  });

  it("fails with a clear error when there is no provider or key, or the JSON is bad", async () => {
    await expect(resolveCodexProviderConfig({ agent, env: {}, podEnvNames: new Set() })).rejects.toThrow("no model provider");
    await expect(
      resolveCodexProviderConfig({ agent, env: { PAPERCLIP_CODEX_PROVIDERS: "{" }, podEnvNames: names }),
    ).rejects.toThrow("invalid JSON");
  });
});

describe("buildCodexConfigFiles", () => {
  const build = (mcpServers: Record<string, unknown>) =>
    buildCodexConfigFiles({
      providerToml: 'model_provider = "p"',
      podEnvNames: ["PAPERCLIP_API_KEY", "PATH", "OWN"],
      apiBaseUrl: "http://paperclip:3100",
      mcpServers,
      mcpGateways: [{ name: "docs", endpointPath: "/api/mcp/g", bearerToken: "tok" }],
    });

  it("pins the protections in both config and requirements", () => {
    const { data } = build({});
    expect(data["config.toml"]).toMatch(/^allow_login_shell = false\n/);
    for (const file of ["config.toml", "requirements.toml"]) {
      expect(data[file]).toContain("shell_snapshot = false");
      expect(data[file]).toContain("unified_exec = false");
    }
    expect(data["requirements.toml"]).toContain("allow_managed_hooks_only = true");
    expect(data["requirements.toml"]).toContain('command = "/usr/local/bin/node /etc/codex/env-guard.cjs"');
  });

  it("forwards a self-named placeholder and reports the ones Codex cannot expand", () => {
    const { data, notes } = build({
      a: { command: "node", env: { OWN: "${OWN}", OTHER: "${OWN}" }, args: ["${PATH}"] },
      b: { url: "https://x/${KEY}" },
    });
    expect(data["config.toml"]).toContain('env_vars = ["PAPERCLIP_API_KEY","PATH","OWN"]\nenv = { "OTHER" = "${OWN}" }');
    expect(notes).toEqual([expect.stringContaining('"a"'), expect.stringContaining('"b"')]);
  });

  it("translates .mcp.json servers to Codex tables and forwards the Job env to stdio servers", () => {
    const { data, notes } = build({
      docs: { command: "node", args: ["s.js"], env: { OWN: "1" } },
      web: { type: "http", url: "https://mcp", headers: { Authorization: "Bearer ${TOKEN}", "X-K": "${KEY}", "X-L": "v" } },
      old: { type: "sse", url: "https://sse" },
    });
    const config = data["config.toml"]!;
    expect(config).toContain('[mcp_servers."docs"]\ncommand = "node"\nargs = ["s.js"]\nenv_vars = ["PAPERCLIP_API_KEY","PATH"]\nenv = { "OWN" = "1" }');
    expect(config).toContain('bearer_token_env_var = "TOKEN"\nhttp_headers = { "X-L" = "v" }\nenv_http_headers = { "X-K" = "KEY" }');
    // A gateway never overwrites a server that already has its name.
    expect(config).toContain('[mcp_servers."paperclip-docs"]\nurl = "http://paperclip:3100/api/mcp/g"');
    expect(config).not.toContain("sse");
    expect(notes).toEqual([expect.stringContaining('"old"')]);
  });
});
