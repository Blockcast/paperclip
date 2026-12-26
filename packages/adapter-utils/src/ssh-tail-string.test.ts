import { describe, expect, it } from "vitest";
import { tailString } from "./ssh.js";

describe("tailString", () => {
  it("does not start the kept tail with half of a surrogate pair", () => {
    expect(tailString("a\u{1F600}b", 2)).toBe("…b");
    expect(tailString("a\u{1F600}b", 3)).toBe("…\u{1F600}b");
  });
});
