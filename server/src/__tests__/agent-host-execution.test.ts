import { describe, expect, it } from "vitest";
import { listServerAdapters } from "../adapters/index.js";
import { mayRunOnServer, refuseHostExecutionChange, refusedStrategyKeys, pickServerEnv } from "../services/agent-host-execution.js";

describe("adapter types that can run on the server", () => {
  it("counts every built-in type except those known to run elsewhere", () => {
    const elsewhere = listServerAdapters().map((adapter) => adapter.type).filter((type) => !mayRunOnServer(type));
    // Add a type here only if nothing in its adapter starts a program in this container.
    expect(elsewhere.sort()).toEqual(["cursor_cloud", "openclaw_gateway"]);
    for (const type of ["claude_k8s", "opencode_k8s", "hermes_gateway"]) expect(mayRunOnServer(type)).toBe(false);
    for (const type of ["process", "openrouter_local", "http", "", "claude_k8s ", "CLAUDE_K8S"]) expect(mayRunOnServer(type)).toBe(true);
  });
});

describe("workspace strategy, whose worktree the server creates for every adapter", () => {
  it("lets agents set known kinds and a plain ref, and nothing else", () => {
    const allowed = [
      { type: "git_worktree", baseRef: "origin/release-1.2", runScope: "per_run" },
      { type: "project_primary", baseRef: null, runScope: null },
      { baseRef: "feature/a#b" },
      { baseRef: "0123456789abcdef0123456789abcdef01234567" },
    ];
    for (const strategy of allowed) expect(refusedStrategyKeys(strategy, null), JSON.stringify(strategy)).toEqual([]);
    const refused: [string, unknown][] = [
      ["worktreeParentDir", "worktrees"],
      ["branchTemplate", "{{slug}}"],
      ["provisionCommand", "pnpm install"],
      ["teardownCommand", "pnpm clean"],
      ["someNewKey", 1],
      ["__proto__", {}],
      ["constructor", "x"],
      ["type", "other"],
      ["runScope", ["per_run"]],
      ...["--x", "a b", "a..b", "a@{1}", "a:b", "a\nb", "a^", "", 1].map((ref): [string, unknown] => ["baseRef", ref]),
    ];
    for (const [key, value] of refused) {
      const strategy = Object.defineProperty({}, key, { value, enumerable: true });
      expect(refusedStrategyKeys(strategy, null), `${key}=${JSON.stringify(value)}`).toEqual([key]);
      expect(refusedStrategyKeys(strategy, strategy)).toEqual([]);
      for (const adapterType of ["claude_local", "claude_k8s"]) {
        const of = (workspaceStrategy: unknown) => ({ adapterType, adapterConfig: { workspaceStrategy } });
        expect(refuseHostExecutionChange("Agents", of({}), of(strategy))).toContain(`adapterConfig.workspaceStrategy.${key}`);
        expect(refuseHostExecutionChange("Agents", of(strategy), of(strategy))).toBeNull();
      }
    }
  });
});

describe("settings that carry over when a board user changes the type", () => {
  it("refuses agent changes and removals on every type, and lets unchanged values pass", () => {
    for (const adapterType of ["claude_local", "claude_k8s"]) {
      for (const key of ["env", "extraArgs", "stateDir", "mcpServers"]) {
        const of = (value: unknown) => ({ adapterType, adapterConfig: { [key]: value } });
        expect(refuseHostExecutionChange("Agents", of("a"), of("b"))).toContain(`adapterConfig.${key}`);
        expect(refuseHostExecutionChange("Agents", of("a"), of(undefined))).toContain(`adapterConfig.${key}`);
        expect(refuseHostExecutionChange("Agents", of("a"), of("a"))).toBeNull();
      }
    }
  });
});

describe("env a caller may set on a type that never runs on the server", () => {
  it("passes only the names the caller allows", () => {
    const of = (env: unknown) => ({ adapterType: "claude_k8s", adapterConfig: { env } });
    const options = { envNameAllowed: (name: string) => name === "ANTHROPIC_BASE_URL" };
    expect(refuseHostExecutionChange("Plugins", of({}), of({ ANTHROPIC_BASE_URL: "u" }), options)).toBeNull();
    expect(refuseHostExecutionChange("Plugins", of({ ANTHROPIC_BASE_URL: "u" }), of({}), options)).toBeNull();
    expect(refuseHostExecutionChange("Plugins", of({}), of({ PATH: "/tmp" }), options)).toContain("adapterConfig.env");
    expect(refuseHostExecutionChange("Plugins", of({}), of({ ANTHROPIC_BASE_URL: "u" }))).toContain("adapterConfig.env");
    expect(refuseHostExecutionChange("Plugins", of({}), of("PATH=/tmp"), options)).toContain("adapterConfig.env");
    expect(refuseHostExecutionChange("Plugins", of({}), of(["PATH"]), options)).toContain("adapterConfig.env");
  });
});

describe("project and routine env, in a program on the server", () => {
  it("keeps credentials and plain settings, and nothing else", () => {
    const kept = [
      "GH_TOKEN", "GITHUB_TOKEN", "STRIPE_API_KEY", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD", "WEBHOOK_SECRET", "DB_USER", "S3_BUCKET", "DATABASE_URL", "NODE_ENV",
    ];
    const dropped = [
      "PATH", "HOME", "SHELL", "NODE_OPTIONS", "HTTPS_PROXY", "TMPDIR", "CARGO_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_BASE_URL", "GOOGLE_APPLICATION_CREDENTIALS", "AWS_REGION", "CLOUD_ML_REGION", "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_ACCESS_TOKEN", "x_token", "A_TOKEN%%", "A_TOKEN\nB",
      "SOME_NEW_NAME", "",
    ];
    const env = Object.fromEntries([...kept, ...dropped].map((name) => [name, "v"]));
    const result = pickServerEnv(env);
    expect(Object.keys(result.env)).toEqual(kept);
    expect(result.dropped).toEqual(dropped);
  });
});
