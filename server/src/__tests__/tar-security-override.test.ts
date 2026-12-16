import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const rootPackageJson = JSON.parse(
  await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
);

describe("tar security override", () => {
  it("keeps tar above the vulnerable ranges (GHSA-25mm-r35j-6hgm)", () => {
    expect(rootPackageJson.pnpm.overrides.tar).toBe("^8.0.5");
  });
});
