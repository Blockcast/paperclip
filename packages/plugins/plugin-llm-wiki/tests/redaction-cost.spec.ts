import { describe, expect, it } from "vitest";
import { redactDistillationSensitiveText } from "../src/wiki/core.js";

describe("redactDistillationSensitiveText cost on long runs (BLO-66950)", () => {
  it.each([
    ["JWT", "a-"],
    ["env assignment", "TOKEN"],
  ])("is linear over 1 MiB for the %s rule", (_rule, unit) => {
    const input = unit.repeat(Math.ceil(2 ** 20 / unit.length));
    const started = performance.now();
    expect(redactDistillationSensitiveText(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 600_000);

  it("still redacts a token and an assignment among words that are neither", () => {
    const token = ["aaaaaaaa", "bbbbbbbb", "cccccccc"].join(".");
    expect(redactDistillationSensitiveText(`well-known x.y-z ${token}. MY_TOKEN_KEY=abc`)).toBe(
      "well-known x.y-z ***REDACTED***. MY_TOKEN_KEY=***REDACTED***",
    );
  });
});
