import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// BLO-34510 / PEN-3916. The release-namespace Role grants Secrets
// `create`, `get`, `patch`, `delete` — and NOT `update`. `@kubernetes/client-node`'s
// `replaceNamespacedSecret` issues an HTTP PUT, which the RBAC authorizer maps
// to `secrets: update`, so a single call site anywhere in production source is
// a 403 at runtime in the one code path that adopts a pre-existing Secret.
//
// Port of the opencode_k8s source scan, over this adapter's own directory.
const SECRET_PUT_SYMBOL = "replaceNamespacedSecret";

const SRC_DIR = fileURLToPath(new URL(".", import.meta.url));

// Every extension this package can execute, NOT just the ones it happens to
// contain today. The retired script enumerated with `git ls-tree -r -- src` and
// grepped the lot, with no extension filter at all; its CLI suite pinned that
// with a "JS sources count as searched" case. A TS-only pattern here would be a
// silent narrowing relative to the guard being retired — and one the positive
// control below could not catch, since the .ts files it asserts on would still
// be found while a .js call site went unscanned. Keep `[jt]`.
const EXECUTABLE_SOURCE = /\.[cm]?[jt]sx?$/;

/** Conventional test/spec files and __tests__/__mocks__ directories. Their
 * stubs can legitimately name the symbol while asserting it is never called. */
function isTestPath(relPath: string): boolean {
  return /(?:^|\/)__(?:tests|mocks)__\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relPath);
}

function productionSources(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...productionSources(join(dir, entry.name), rel));
    } else if (EXECUTABLE_SOURCE.test(entry.name) && !isTestPath(rel)) {
      out.push(rel);
    }
  }
  return out;
}

describe("RBAC Secret verbs (BLO-34510)", () => {
  const sources = productionSources(SRC_DIR);

  // Positive control: an empty scan would otherwise read as a clean one.
  it("actually reads this adapter's production sources", () => {
    expect(sources.length).toBeGreaterThan(5);
    expect(sources).toContain("execute.ts");
    expect(sources).toContain("job-manifest.ts");
    // The scan must be capable of producing a hit: a filter that excluded
    // everything interesting would pass the count check above and still be
    // blind. `createNamespacedSecret` is the sibling verb this adapter DOES
    // use, so finding it proves the reader reaches real Secret call sites.
    const bodies = sources.map((rel) => readFileSync(join(SRC_DIR, rel), "utf8"));
    expect(bodies.some((body) => body.includes("createNamespacedSecret"))).toBe(true);
  });

  it("scans every executable source kind, not only TypeScript", () => {
    for (const name of [
      "execute.ts",
      "execute.tsx",
      "execute.mts",
      "execute.cts",
      "execute.js",
      "execute.jsx",
      "execute.mjs",
      "execute.cjs",
    ]) {
      expect(EXECUTABLE_SOURCE.test(name), name).toBe(true);
    }
    for (const name of ["role.yaml", "fixture.json", "README.md", "notes.txt"]) {
      expect(EXECUTABLE_SOURCE.test(name), name).toBe(false);
    }
    // Test/spec exclusion must track the same widening, or a .test.js stub
    // naming the symbol would be read as a production call site.
    expect(isTestPath("execute.test.js")).toBe(true);
    expect(isTestPath("execute.spec.mjs")).toBe(true);
    expect(isTestPath("execute.ts")).toBe(false);
  });

  it("names no PUT-verb Secret call site in production source", () => {
    const offenders = sources.filter((rel) =>
      readFileSync(join(SRC_DIR, rel), "utf8").includes(SECRET_PUT_SYMBOL),
    );
    expect(offenders).toEqual([]);
  });
});
