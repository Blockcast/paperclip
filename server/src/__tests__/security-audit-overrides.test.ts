import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = new URL("../../../", import.meta.url);
const repoRootPath = fileURLToPath(repoRoot);

const rootPackageJson = JSON.parse(
  await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
);
const serverPackageJson = JSON.parse(
  await readFile(new URL("../../package.json", import.meta.url), "utf8"),
);

function isVulnerableNanoidVersion([major, minor, patch]: number[]) {
  return (
    major === 4 ||
    (major === 5 && (minor === 0 || (minor === 1 && patch <= 15)))
  );
}

async function copyLockfileFixture(fixtureRoot: string) {
  const { stdout } = await execFileAsync(
    "git",
    [
      "ls-files",
      "--",
      "package.json",
      "**/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      "pnpmfile.cjs",
      "pnpmfile.js",
      "pnpmfile.mjs",
      "patches",
    ],
    { cwd: repoRootPath },
  );

  for (const sourceRelativePath of stdout.split("\n").filter(Boolean)) {
    const source = join(repoRootPath, sourceRelativePath);
    const destination = join(fixtureRoot, sourceRelativePath);

    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination, { recursive: true });
  }
}

describe("securityAuditRemediations ledger", () => {
  // BLO-40334 decision: the per-package readers below stay hardcoded rather
  // than becoming one generic loop. A package entry's value is the *set of
  // advisory IDs* its floor rests on, which is semantic and belongs beside
  // that remediation's own reasoning — a generic shape test can assert that
  // `advisories` is a non-empty array of strings, which is exactly the part
  // that never regresses. BLO-39519's entry is already asserted in full by
  // `scripts/http-cache-semantics-security-override.test.js`.
  //
  // The real gap a generic test would have closed is an entry landing with no
  // guard at all. This pins the key set instead — at BOTH levels, because the
  // ledger nests ticket -> package and entries accumulate at the *package*
  // level. A ticket-level pin alone does not see a new package added inside an
  // existing ticket, which is the common case: a 7th entry under PEN-1198
  // leaves the ticket key set unchanged.
  //
  // BLO-40936: both levels are driven from this ONE literal, so a new ticket
  // bucket cannot be silenced WITHOUT NAMING ITS PACKAGES. Listing the ticket
  // here to clear the ticket-key assertion immediately arms the package-set
  // assertion for it, which compares against `[]` until its packages are
  // listed and their guards named. That empty-array step is what cannot be
  // skipped — not the edit count, since listing a ticket together with its
  // packages is one edit and legitimately passes both assertions.
  //
  // A guard name here is a claim about what that guard ASSERTS, so a guard
  // that covers only part of an entry says which part.
  const GUARDS: Record<string, string[]> = {
    // scripts/http-cache-semantics-security-override.test.js
    "BLO-39519": ["http-cache-semantics"],
    // scripts/proxy-addr-security-override.test.js — patchedRange only; that
    // guard carries no advisories assertion and neither does the
    // "documents the advisories ..." test below, which covers PEN-1198 only.
    // So this entry's `advisories` array is UNGUARDED.
    "BLO-40607": ["proxy-addr"],
    // scripts/hono-node-server-security-override.test.js — asserts the whole
    // entry (patchedRange and the exact advisories array) by deepEqual.
    "BLO-56715": ["@hono/node-server"],
    "PEN-1198": [
      // UNGUARDED: no advisories assertion anywhere in the repo.
      "@babel/core",
      // "documents the advisories ..." below
      "@connectrpc/connect-node>undici",
      // UNGUARDED: no advisories assertion anywhere in the repo.
      "esbuild",
      // "documents the advisories ..." below
      "js-yaml",
      // "documents the advisories ..." below
      "jsdom>undici",
      // "documents the advisories ..." below, plus the narrower single-ID
      // membership check in scripts/multer-security-override.test.js
      "multer",
    ],
    "PEN-5284": [
      // scripts/fast-uri-advisory.test.js, "the securityAuditRemediations
      // floor clears this table exactly" — covers BOTH halves of the entry.
      // patchedRange: asserted equal to the live pnpm override, and pinned to
      // sit exactly on the advisory table's patch boundary (floor accepted,
      // floor-minus-one rejected), so it cannot drift or be set arbitrarily
      // high. advisories: asserted to be exactly the IDs that cover 3.1.7, the
      // resolution this floor supersedes — set equality, not containment.
      "fast-uri",
    ],
  };

  it("has a guard wired for every ticket bucket", () => {
    expect(
      Object.keys(rootPackageJson.securityAuditRemediations).sort(),
    ).toEqual(Object.keys(GUARDS).sort());
  });

  // Adding a package entry fails here until someone lists it and says which
  // guard covers it. Entries whose `advisories` array nothing asserts are
  // knowingly labelled above rather than quietly omitted — the point of this
  // pin is that the unguarded set is explicit and cannot grow silently.
  // Closing those gaps is separate work.
  it("accounts for every package entry inside each ticket bucket", () => {
    const ledger = rootPackageJson.securityAuditRemediations;

    for (const [ticket, packages] of Object.entries(GUARDS)) {
      // Sort BOTH sides: `packages` is read from a literal whose order is a
      // readability choice, so comparing it raw would fail an entry appended
      // in the wrong position on ordering rather than on membership.
      expect(Object.keys(ledger[ticket] ?? {}).sort()).toEqual(
        [...packages].sort(),
      );
    }
  });
});

describe("PEN-1198 audit dependency remediation", () => {
  it("keeps high-risk production dependency paths on patched ranges", () => {
    const overrides = rootPackageJson.pnpm.overrides;

    expect(overrides["@connectrpc/connect-node>undici"]).toBe(
      ">=6.29.1 <7",
    );
    expect(overrides["jsdom>undici"]).toBe(">=7.30.1 <8");
    expect(overrides["js-yaml"]).toBe(">=4.3.3 <5");
    expect(overrides.multer).toBe(">=2.5.0 <3");
    expect(serverPackageJson.dependencies.multer).toBe("^2.5.0");
  });

  it("documents the advisories that the patched ranges address", () => {
    const remediations = rootPackageJson.securityAuditRemediations["PEN-1198"];

    expect(remediations["@connectrpc/connect-node>undici"]).toMatchObject({
      patchedRange: ">=6.29.1 <7",
      advisories: expect.arrayContaining([
        // BLO-48925: GHSA-xjj6-f33q-929c (CVE-2026-109869) also has a 6.x
        // arm (>=6.23.0 <6.29.1), raising the floor from 6.28.1 to 6.29.1.
        "GHSA-xjj6-f33q-929c",
        // BLO-38291: GHSA-rfgv-xxqx-mfg5 (CVE-2026-19534) raised the floor
        // from 6.27.0 to 6.28.1. The advisories below are still addressed —
        // their patch versions are lower — so this stays one entry.
        "GHSA-rfgv-xxqx-mfg5",
        "GHSA-vrm6-8vpv-qv8q",
        "GHSA-vxpw-j846-p89q",
      ]),
    });
    expect(remediations["jsdom>undici"]).toMatchObject({
      patchedRange: ">=7.30.1 <8",
      advisories: expect.arrayContaining([
        // BLO-48926: GHSA-xjj6-f33q-929c (CVE-2026-109869) raised the floor
        // from 7.29.1 to 7.30.1.
        "GHSA-xjj6-f33q-929c",
        // BLO-38290: GHSA-w293-vg96-wgc3 (CVE-2026-84961) raised the floor
        // from 7.29.0 to 7.29.1. The advisories below are still addressed —
        // their patch versions are lower — so this stays one entry.
        "GHSA-w293-vg96-wgc3",
        "GHSA-4cwx-7wf7-3272",
        "GHSA-vmh5-mc38-953g",
        "GHSA-hm92-r4w5-c3mj",
        // These three also carry a 7.x arm, so they bind this path too and
        // are recorded under both parents. GHSA-rfgv-xxqx-mfg5 patches at
        // 7.29.1 — the same floor BLO-38290 already set, so it co-sets it
        // rather than raising it; the other two patch at 7.24.0, lower.
        "GHSA-rfgv-xxqx-mfg5",
        "GHSA-vrm6-8vpv-qv8q",
        "GHSA-v9p9-hfj2-hcw8",
      ]),
    });
    expect(remediations.multer).toMatchObject({
      patchedRange: ">=2.5.0 <3",
      advisories: expect.arrayContaining([
        "GHSA-72gw-mp4g-v24j",
        "GHSA-3p4h-7m6x-2hcm",
        // BLO-32910: GHSA-535w-7cp7-47q4 (CVE-2026-82333) raised the floor
        // from 2.2.0 to 2.3.0. The two advisories above are still addressed —
        // 2.3.0 is above their 2.2.0 patch — so this stays one entry.
        "GHSA-535w-7cp7-47q4",
        // BLO-48924: GHSA-q7qp-rjg7-q26m (CVE-2026-113872) raised the floor
        // from 2.3.0 to 2.5.0. Everything above patches lower, so this stays
        // one entry.
        "GHSA-q7qp-rjg7-q26m",
      ]),
    });
    expect(remediations["js-yaml"]).toMatchObject({
      patchedRange: ">=4.3.3 <5",
      advisories: expect.arrayContaining([
        "GHSA-5p4m-2wfm-xmqj",
        "GHSA-2883-xcg3-v3hh",
        "GHSA-2xrw-5p2q-h55j",
      ]),
    });
  });

  it(
    "keeps nanoid outside the GHSA-28wg-ghj8-5hjv vulnerable range",
    async () => {
      const tmpRoot = await mkdtemp(join(tmpdir(), "paperclip-nanoid-"));
      const fixtureRoot = join(tmpRoot, "repo");

      try {
        await copyLockfileFixture(fixtureRoot);

        // Human and agent PRs do not commit lockfile changes. Seed the fixture
        // from the tracked base lockfile, then recreate the policy-job artifact
        // from the current workspace manifests before checking the graph.
        await execFileAsync(
          "pnpm",
          [
            "install",
            "--lockfile-only",
            "--ignore-scripts",
            "--no-frozen-lockfile",
          ],
          { cwd: fixtureRoot, maxBuffer: 1024 * 1024 * 20 },
        );

        const fixturePackageJson = JSON.parse(
          await readFile(join(fixtureRoot, "package.json"), "utf8"),
        );
        const lockfile = await readFile(
          join(fixtureRoot, "pnpm-lock.yaml"),
          "utf8",
        );

        expect(fixturePackageJson.pnpm.overrides.nanoid).toBe(">=5.1.16 <6");
        expect(lockfile).toMatch(
          /^  nanoid@5\.1\.16:\n    resolution: \{integrity: .+\}$/m,
        );

        const vulnerableVersions = Array.from(
          lockfile.matchAll(
            /^  nanoid@(\d+)\.(\d+)\.(\d+)(?=[:(])/gm,
          ),
          ([, major, minor, patch]) => [
            Number(major),
            Number(minor),
            Number(patch),
          ],
        )
          .filter(isVulnerableNanoidVersion)
          .map((version) => version.join("."));

        expect(vulnerableVersions).toEqual([]);
      } finally {
        await rm(tmpRoot, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
