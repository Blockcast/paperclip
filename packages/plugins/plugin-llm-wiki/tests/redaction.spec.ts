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

  it("masks a token of any number of parts, with a key beside it (BLO-67904)", () => {
    for (const parts of [3, 4, 5, 6]) {
      const token = Array.from({ length: parts }, (_, i) => `synthpart${i}`).join(".");
      expect(redactDistillationSensitiveText(`token ${token} end`)).toBe("token ***REDACTED*** end");
    }
  });
});
