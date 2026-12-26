import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: vi.fn(),
}));

const { instanceSettingsService } = await import("../services/instance-settings.js");
const { runLifecycleHook } = await import("../services/lifecycle-hook.js");
const { runQuotaExhaustedHook, __resetQuotaExhaustedHookStateForTesting } = await import(
  "../services/quota-exhausted-hook.js"
);

const input = {
  db: {} as unknown as Db,
  agentId: "a1",
  companyId: "c1",
  runId: "r1",
  adapterType: "test",
};

async function runHooks(command: string) {
  __resetQuotaExhaustedHookStateForTesting();
  vi.mocked(instanceSettingsService).mockReturnValue({
    getGeneral: vi.fn().mockResolvedValue({ preRunCmd: command, quotaExhaustedCmd: command }),
  } as any);
  const lifecycle = await runLifecycleHook({ ...input, kind: "preRun" });
  const quota = await runQuotaExhaustedHook({ ...input, errorCode: "provider_quota_exhausted" });
  return [lifecycle.result, quota.result];
}

describe.skipIf(process.platform === "win32")("hook output decoding", () => {
  it("keeps a multibyte character split across pipe chunks", async () => {
    // "€" is e2 82 ac: write one byte, wait, then write the rest.
    const command = "printf '\\342'; printf '\\342' >&2; sleep 0.2; printf '\\202\\254'; printf '\\202\\254' >&2";

    for (const result of await runHooks(command)) {
      expect({ stdout: result?.stdout, stderr: result?.stderr }).toEqual({ stdout: "€", stderr: "€" });
    }
  });

  it("does not end the capped head with half of a surrogate pair", async () => {
    // 16383 "a" then a 4-byte emoji: the 16384 cap lands between its two UTF-16 halves.
    const emit = "{ head -c 16383 /dev/zero | tr '\\0' a; printf '\\360\\237\\230\\200'; }";

    for (const result of await runHooks(`${emit}; ${emit} >&2`)) {
      expect(result?.stdout).toBe("a".repeat(16383));
      expect(result?.stderr).toBe("a".repeat(16383));
    }
  });
});
