import { describe, expect, it } from "vitest";
import { redactDistillationSensitiveText } from "../src/wiki/core.js";

describe("distillation redaction", () => {
  it("masks another compact token form (BLO-67097)", () => {
    const part = (value: string) => Buffer.from(value).toString("base64url");
    const head = [part('{"alg":"dir","enc":"A256GCM"}'), "", part("synthetic-iv")];
    for (const body of [part("synthetic ciphertext"), ""]) {
      const token = [...head, body, part("synthetic-tag-16")].join(".");
      expect(redactDistillationSensitiveText(`got ${token}. done`)).toBe("got ***REDACTED***. done");
    }
  });
});

describe("distillation redaction of dotted values", () => {
  it("takes every part of a long dotted value (BLO-67904)", () => {
    const token = ["header01", "keypart1", "ivpart01", "bodypart", "tagpart1"].join(".");
    expect(redactDistillationSensitiveText(`got ${token}. done`)).toBe("got ***REDACTED***. done");
  });
});
