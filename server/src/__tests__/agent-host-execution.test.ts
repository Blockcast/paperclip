import { describe, expect, it } from "vitest";
import { listServerAdapters } from "../adapters/index.js";
import { mayRunOnServer, pickServerEnv } from "../services/agent-host-execution.js";

describe("adapter types that can run on the server", () => {
  it("counts every built-in type except those known to run elsewhere", () => {
    const elsewhere = listServerAdapters().map((adapter) => adapter.type).filter((type) => !mayRunOnServer(type));
    // Add a type here only if nothing in its adapter starts a program in this container.
    expect(elsewhere.sort()).toEqual(["cursor_cloud", "openclaw_gateway"]);
    for (const type of ["claude_k8s", "opencode_k8s", "hermes_gateway"]) expect(mayRunOnServer(type)).toBe(false);
    for (const type of ["process", "openrouter_local", "http", "", "claude_k8s ", "CLAUDE_K8S"]) expect(mayRunOnServer(type)).toBe(true);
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
