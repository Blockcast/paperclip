import { describe, expect, it } from "vitest";
import { hasCutDistillationKey, redactDistillationSensitiveText } from "../src/wiki/core.js";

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

describe("hasCutDistillationKey (BLO-66856)", () => {
  const header = ["-----BEGIN PRIVATE", "KEY-----"].join(" ");
  const material = "c3ludGhldGljLWN1dC1ib2R5";

  it.each([`${header}\nComment: `, `Comment: ${header}\n`, `${header}\\nHash: `])(
    "is linear over 1 MiB of %j",
    (unit) => {
      const input = unit.repeat(Math.ceil(2 ** 20 / unit.length));
      const started = performance.now();
      expect(hasCutDistillationKey(input)).toBe(false);
      expect(performance.now() - started).toBeLessThan(5_000);
    },
    600_000,
  );

  it.each([" ", ">"])("does not overflow on a long run of %j under a header", (unit) => {
    expect(hasCutDistillationKey(header + unit.repeat(9_000_000))).toBe(false);
  }, 600_000);

  it.each([
    ["\n", ""],
    ["\r\n", ""],
    [" \n", ""],
    ["\\n", ""],
    ["\\x", "\nComment: "],
  ])("does not overflow on 9M characters of %j under a header", (unit, field) => {
    const input = header + field + unit.repeat(Math.ceil(9_000_000 / unit.length));
    expect(hasCutDistillationKey(input)).toBe(false);
    if (!field) expect(hasCutDistillationKey(input + material)).toBe(true);
  }, 600_000);

  it.each([
    `${header}\\N\\R${material}`,
    `${header}\\\\nHash: x\\n> \\n> ${material}`,
    `${header}BEGIN PRIVATE KEY-----\n${material}`,
    `${header}-BEGIN PRIVATE KEY-----\\n${material}`,
    `${header}\nComment: ${header} ${material}`,
    `${header}\r\nVersion:\t\n\nComment:\t${material}>>`,
    `${header}\nComment: x ${material}`,
  ])("finds key material within the field lines of %j", (input) => {
    expect(hasCutDistillationKey(input)).toBe(true);
  });
});
