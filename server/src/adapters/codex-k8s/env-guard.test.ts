import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ENV_GUARD_HOOK_SCRIPT } from "./env-guard.js";

/** Run the hook exactly as Codex does: event JSON on stdin, exit 2 blocks. */
const run = (input: string) => spawnSync(process.execPath, ["-e", ENV_GUARD_HOOK_SCRIPT], { input, encoding: "utf8" });
const event = (command: unknown) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });

describe("codex env guard hook", () => {
  it.each([
    "env",
    "printenv",
    "set",
    "export -p",
    "declare -x",
    "ls && printenv",
    "ls\nenv",
    'bash -lc "env"',
    "/bin/sh -c 'env | sort'",
    "cat /proc/self/environ",
    "tr '\\0' '\\n' < /proc/1/environ",
  ])("blocks %j", (command) => {
    const result = run(event(command));
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("env-guard");
  });

  it.each(["env FOO=1 make", "printenv PATH", "set -euo pipefail", "git status", "node /etc/codex/safe-env-inspect.mjs"])(
    "allows %j",
    (command) => expect(run(event(command)).status).toBe(0),
  );

  it("allows input it cannot read rather than wedging the run", () => {
    expect(run("not json").status).toBe(0);
    expect(run(event(undefined)).status).toBe(0);
  });
});
