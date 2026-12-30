import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const rootPackageJson = JSON.parse(
  await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
);

describe("tar security override", () => {
  it("keeps tar above the vulnerable ranges (GHSA-qxp6-2fh7-hvwj)", () => {
    expect(rootPackageJson.pnpm.overrides.tar).toBe("^8.1.5");
  });
});
