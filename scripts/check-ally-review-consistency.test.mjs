import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  hasActionablePrReviewFeedback,
  extractAllyPriorFindingDispositions,
  extractAllyReportedFindingRefs,
} from "../server/src/services/ally-review-detection.ts";
import {
  ALLY_APP_REVIEWER_ID,
  ALLY_APP_REVIEWER_LOGIN,
  ALLY_USER_REVIEWER_ID,
  ALLY_USER_REVIEWER_LOGIN,
  allyReviewLane,
  applyBaseline,
  assertHeadSha,
  assertLiveScopeNonVacuous,
  assertMergeStateFetched,
  assertPrListComplete,
  attestedHead,
  canonicalReviewHead,
  countedFindingKeys,
  duplicateBodyAcrossIdentities,
  findPrNotices,
  findPrViolations,
  findViolations,
  hasBlockingFindings,
  hasBlockingVerdict,
  hasDeferredDisposition,
  hasStillPresentDisposition,
  idleDays,
  isAllyAppLogin,
  isAllyAppReviewer,
  isAllyLogin,
  isAllySeatLogin,
  isAllySeatReviewer,
  isMainModule,
  MAX_IDLE_DAYS,
  parseMaxIdleDays,
  operativeAllyReviews,
  main,
  parseBaseline,
  partitionByMergeEligibility,
  PR_LIST_FIELDS,
  prDormancy,
  retiredFindingKeys,
  sameLaneBodyRelation,
  scopeSummary,
  supersedingAttestation,
  violationFingerprint,
  gh,
  attestedHeadsDuring,
  earliestCheckSuiteCreatedAt,
  fetchHeadClock,
  findStrands,
  formatStrand,
  partitionStrandsByDormancy,
  formatUnclocked,
  isAttestedAtHead,
  listedFollowUpCount,
  parseStrandThresholdMinutes,
  reportedSuggestionCount,
} from "./check-ally-review-consistency.mjs";

const HEAD = "ff1c72dbfd18014c838cf1373b1640dd17378f3e";
const OTHER = "b3a240ec8c0108eab7e60c36a5a328c00b3a984d";

function review(overrides = {}) {
  return {
    id: 1,
    state: "APPROVED",
    commit_id: HEAD,
    user: { login: "allyblockcast[bot]", id: ALLY_APP_REVIEWER_ID, type: "Bot" },
    body: canonicalBody(),
    ...overrides,
  };
}

function canonicalBody(head = HEAD, extra = "") {
  return `## Ally — Consolidated PR Review\nReviewed head: ${head}\n${extra}`;
}

/**
 * A body in the shape the live producer actually emits: canonical heading, the
 * prose attestation, then the structured block. `findings` is passed verbatim
 * so a test can state a partial payload.
 */
function verdictBody(findings, extra = "", dispositions = [], head = HEAD) {
  const payload = JSON.stringify({ head, findings, dispositions }, null, 2);
  return `## Ally — Consolidated PR Review\nReviewed head: ${head}\n\n<!-- ally-verdict:1\n${payload}\n-->\n${extra}`;
}

function appReview(overrides = {}) {
  return review({ user: { login: "allyblockcast[bot]", id: ALLY_APP_REVIEWER_ID, type: "Bot" }, ...overrides });
}

function seatReview(overrides = {}) {
  return review({ user: { login: "allyblockcast", id: ALLY_USER_REVIEWER_ID, type: "User" }, ...overrides });
}

describe("isAllyLogin", () => {
  for (const login of ["allyblockcast", "allyblockcast[bot]", "app/allyblockcast"]) {
    it(`recognises ${login}`, () => assert.equal(isAllyLogin(login), true));
  }

  for (const login of [
    "kkroo",
    "dependabot[bot]",
    "blockcast-ally",
    "ally-bot[bot]",
    "blockcast-ci-packages",
    "",
    undefined,
    "notallyblockcast",
  ]) {
    it(`rejects ${String(login)}`, () => assert.equal(isAllyLogin(login), false));
  }
});

describe("Ally review lanes", () => {
  it("keeps the App and User seat identities distinct", () => {
    assert.equal(isAllyAppLogin("allyblockcast[bot]"), true);
    assert.equal(isAllyAppLogin("app/allyblockcast"), true);
    assert.equal(isAllyAppLogin("allyblockcast"), false);
    assert.equal(isAllySeatLogin("allyblockcast"), true);
    assert.equal(isAllySeatLogin("allyblockcast[bot]"), false);
    assert.equal(isAllyAppReviewer({ login: "allyblockcast[bot]", id: ALLY_APP_REVIEWER_ID, type: "Bot" }), true);
    assert.equal(isAllySeatReviewer({ login: "allyblockcast", id: ALLY_USER_REVIEWER_ID, type: "User" }), true);
    assert.equal(allyReviewLane({ login: "allyblockcast[bot]", id: ALLY_APP_REVIEWER_ID, type: "Bot" }), "app");
    assert.equal(allyReviewLane({ login: "allyblockcast", id: ALLY_USER_REVIEWER_ID, type: "User" }), "seat");
  });

  it("rejects opposite GitHub account types even when the login matches", () => {
    assert.equal(isAllyAppReviewer({ login: "allyblockcast[bot]", id: ALLY_APP_REVIEWER_ID, type: "User" }), false);
    assert.equal(isAllySeatReviewer({ login: "allyblockcast", id: ALLY_USER_REVIEWER_ID, type: "Bot" }), false);
    assert.equal(allyReviewLane({ login: "allyblockcast[bot]", id: ALLY_APP_REVIEWER_ID, type: "User" }), null);
    assert.equal(allyReviewLane({ login: "allyblockcast", id: ALLY_USER_REVIEWER_ID, type: "Bot" }), null);
    assert.equal(allyReviewLane({ login: "allyblockcast[bot]" }), null);
  });

  it("requires the immutable REST ID for each canonical reviewer", () => {
    assert.equal(isAllyAppReviewer({ login: "allyblockcast[bot]", id: 42, type: "Bot" }), false);
    assert.equal(isAllySeatReviewer({ login: "allyblockcast", id: 42, type: "User" }), false);
    assert.equal(allyReviewLane({ login: "allyblockcast[bot]", id: 42, type: "Bot" }), null);
    assert.equal(allyReviewLane({ login: "allyblockcast", id: 42, type: "User" }), null);
  });
});

describe("hasBlockingFindings", () => {
  it("fires on a non-zero Important section", () => {
    assert.equal(hasBlockingFindings("### Important Issues (1)"), true);
  });

  it("fires on a non-zero Critical section", () => {
    assert.equal(hasBlockingFindings("### Critical Issues (3)"), true);
  });

  it("fires on a two-digit count", () => {
    assert.equal(hasBlockingFindings("### Important Issues (10)"), true);
  });

  it("does NOT fire on an explicitly empty section", () => {
    assert.equal(
      hasBlockingFindings("### Critical Issues (0)\n### Important Issues (0)"),
      false,
    );
  });

  it("fires when only one of the two sections is non-empty", () => {
    assert.equal(
      hasBlockingFindings("### Critical Issues (0)\n### Important Issues (1)"),
      true,
    );
  });

  it("does NOT fire on Suggestions, however many", () => {
    assert.equal(hasBlockingFindings("### Suggestions (4)"), false);
  });

  it("does NOT fire on the word 'important' in prose", () => {
    assert.equal(
      hasBlockingFindings("This is an important consideration (0) worth noting"),
      false,
    );
  });
});

describe("hasStillPresentDisposition", () => {
  it("fires on a prior finding marked still-present", () => {
    assert.equal(
      hasStillPresentDisposition(
        "- **prior:354d5b9 important 1** — still-present — the issue remains",
      ),
      true,
    );
  });

  it("does NOT fire on fixed prior findings or prose", () => {
    assert.equal(
      hasStillPresentDisposition(
        "- **prior:354d5b9 important 1** — fixed — the issue is closed\nstill-present in quoted prose",
      ),
      false,
    );
  });

  // Must agree with the merge gate, which treats still-present as a blocking
  // predicate and so reads it from the raw body as well as the fence-stripped
  // one: a fenced still-present entry blocks there and must fire here.
  const entry = "- **prior:354d5b9 important 1** — still-present — the issue remains";
  for (const [shape, body] of [
    ["a plain entry (control)", entry],
    ["an entry inside a closed backtick fence", `\`\`\`\n${entry}\n\`\`\``],
    ["an entry inside a closed tilde fence", `~~~\n${entry}\n~~~`],
    ["an entry inside an md-tagged fence", `\`\`\`md\n${entry}\n\`\`\``],
    ["an entry after an unclosed fence", `\`\`\`\n${entry}`],
  ]) {
    it(`matches the merge gate on ${shape}`, () => {
      assert.equal(hasActionablePrReviewFeedback(body), true, "gate fixture drifted");
      assert.equal(hasStillPresentDisposition(body), true);
    });
  }

  // The gate (ally-review-detection.ts) and the sweep (sweep-stalled-ally-reviews.py)
  // read the prose ledger with PRIOR_FINDING_DISPOSITION_PATTERN; this auditor
  // must accept exactly the entries they accept, or the gate goes red on
  // `unreadable_verdict` while the auditor reads a cleanly-attesting review.
  // Drive the same ledger strings through all three sources, taken from the
  // committed files rather than retyped.
  it("accepts exactly the ledger entries the gate and the sweep accept", () => {
    const tsSource = readFileSync(
      new URL("../server/src/services/ally-review-detection.ts", import.meta.url),
      "utf8",
    );
    // The interpolated sub-pattern comes out of the same source, not a retyped
    // copy: a retyped copy would keep this test green after an edit to the
    // constant every line-anchored gate pattern shares.
    const tsNotIndented = tsSource.match(/NOT_INDENTED_CODE = String\.raw`([^`]+)`/);
    assert.ok(tsNotIndented, "ally-review-detection.ts still defines NOT_INDENTED_CODE");
    // Bind the constant itself, not only the subset of it this corpus can
    // reach: the ledger pattern's ` {0,3}` already rejects a tab before the
    // `-`, so dropping the tab half from the gate's copy left every row below
    // green, while REVIEWED_HEAD_ATTESTATION_PATTERN (which shares it) would
    // then attest a head from a tab-indented line.
    const mjsNotIndented = readFileSync(
      new URL("./check-ally-review-consistency.mjs", import.meta.url),
      "utf8",
    ).match(/NOT_INDENTED_CODE = String\.raw`([^`]+)`/);
    assert.ok(mjsNotIndented, "check-ally-review-consistency.mjs still defines NOT_INDENTED_CODE");
    assert.equal(
      tsNotIndented[1],
      mjsNotIndented[1],
      "NOT_INDENTED_CODE must not drift between the gate and this auditor",
    );
    const tsRaw = tsSource.match(
      /PRIOR_FINDING_DISPOSITION_PATTERN = new RegExp\(\n\s*String\.raw`([^`]+)`,\n\s*"([dgimsuvy]+)",/,
    );
    assert.ok(tsRaw, "ally-review-detection.ts still defines PRIOR_FINDING_DISPOSITION_PATTERN");
    // Capture the flags; do not pin them. Spelling `"gim"` inline here compared
    // the pattern *source* across the readers while silently supplying the
    // flags itself, so it could not see the axis Important 1 of #1721 at
    // 1bc85198 found diverged -- and the literal then broke the moment the `m`
    // came off, which is how the hole surfaced. The rule it belongs to is
    // pinned at the bottom of this file.
    assert.ok(tsRaw[2].includes("g"), "the ledger pattern must stay global for matchAll");
    assert.ok(!tsRaw[2].includes("m"), "the gate's ledger pattern must not carry `m`");
    // Function replacement, not a string one: a string replacement interprets
    // `$&`/`` $` ``/`$'`/`$$` in the spliced-in source text, so a future
    // NOT_INDENTED_CODE containing `$` would be silently mangled rather than
    // failing loudly. `$&` alone would rebuild the literal `${NOT_INDENTED_CODE}`.
    const gatePattern = new RegExp(
      tsRaw[1].replace("${NOT_INDENTED_CODE}", () => tsNotIndented[1]),
      tsRaw[2],
    );

    const pySource = readFileSync(
      new URL("../.github/scripts/sweep-stalled-ally-reviews.py", import.meta.url),
      "utf8",
    );
    const pyRaw = pySource.match(
      /PRIOR_FINDING_DISPOSITION_PATTERN = re\.compile\(\n\s*r"([^"]+)"\n\s*r"([^"]+)",/,
    );
    assert.ok(pyRaw, "sweep-stalled-ally-reviews.py still defines PRIOR_FINDING_DISPOSITION_PATTERN");
    // The sweep's own source still spells `^` under re.MULTILINE, which is the
    // correct Python reading, so emulating that source in JS legitimately keeps
    // `m` here. Only the JS readers changed: they now spell the anchor out. The
    // corpus below is LF-only, where the two readings coincide.
    const sweepPattern = new RegExp(pyRaw[1] + pyRaw[2], "gim");

    const blocksUnder = (pattern, verbGroup, text) =>
      [...text.matchAll(pattern)].some((m) => m[verbGroup].toLowerCase() === "still-present");

    const corpus = [
      ["canonical", "- **prior:354d5b9 important 1** — still-present — not mirrored", true],
      ["en dash separator", "- **prior:354d5b9 important 1** – still-present – not mirrored", true],
      ["space after the emphasis", "- ** prior:354d5b9 important 1** — still-present — not mirrored", true],
      ["3-space indent", "   - **prior:354d5b9 important 1** — still-present — not mirrored", true],
      // BLO-42492: Ally emits the verb emphasised as well as bare. All three
      // readers widened together; this row is what pins that they did.
      ["bolded verb", "- **prior:354d5b9 important 1** — **still-present** — not mirrored", true],
      ["underscored verb", "- **prior:354d5b9 important 1** — _still-present_ — not mirrored", true],
      ["bolded fixed verb", "- **prior:354d5b9 important 1** — **fixed** — closed", false],
      ["trailing parenthetical after the index", "- **prior:354d5b9 important 1 (see below)** — still-present — not mirrored", false],
      ["fixed verb", "- **prior:354d5b9 important 1** — fixed — closed", false],
      ["verb in prose only", "still-present in quoted prose\n- prior:354d5b9 important 1 still-present", false],
    ];
    for (const [name, text, expected] of corpus) {
      const gate = blocksUnder(gatePattern, 4, text);
      const sweep = blocksUnder(sweepPattern, 1, text);
      assert.equal(gate, expected, `gate reader: ${name}`);
      assert.equal(sweep, expected, `sweep reader: ${name}`);
      assert.equal(hasStillPresentDisposition(text), expected, `auditor: ${name}`);
    }
  });

  // The LOOSE reader's own reachability. It is the second arm of a union
  // (proseStillPresent), so every row in the corpus above is answered by the
  // strict arm before it is consulted — widening it there would have been
  // untestable, and an untested guard is a comment. The shape that reaches it
  // is a bullet whose KEY the strict grammar cannot express: Ally's compound
  // `prior:A sev N / prior:B` form (BLO-31947). Bolded, that is blocking
  // feedback no reader sees at all unless this arm is wide too.
  it("reads an emphasised still-present on a key the strict grammar rejects (BLO-42492)", () => {
    const compound =
      "- **prior:6ac2bd7 important 1 / prior:8843b13c** — **still-present** — the defect stands.";
    assert.equal(hasStillPresentDisposition(compound), false, "strict arm cannot read the key");
    assert.equal(hasBlockingVerdict(compound), true, "loose arm must still block");
  });
  // BLO-36903 AC5. This auditor and the merge gate
  // (server/src/services/ally-review-detection.ts) must agree on every verb, and
  // they model the vocabulary differently: the gate enumerates all four kinds,
  // while this script tests only for the blocking one and treats everything
  // else as non-blocking. Agreement on `tracked` therefore comes for free — but
  // "for free" is exactly the kind of claim that stops being true silently, so
  // it is pinned rather than argued. `classifyPriorDisposition("tracked")` is
  // `defers`, not `blocks`; if someone ever adds a second blocking verb there,
  // this assertion is what fails here instead of the two parsers diverging in
  // production, which is the BLO-31730 failure class.
  it("does NOT treat a tracked disposition as blocking", () => {
    assert.equal(
      hasStillPresentDisposition(
        "- **prior:354d5b9 important 1** — tracked — accepted onto the follow-up issue",
      ),
      false,
    );
  });
});

// Ally, #1721 at 2dfdfafe, Important 1. The sweep decides "Ally already reviewed
// this head" from CONSOLIDATED_HEADING_PATTERN and the gate credits a review
// from ALLY_CONSOLIDATED_REVIEW_HEADING_PATTERN. A heading one credits and the
// other does not is the re-request loop (BLO-22892/BLO-28203), so the sweep's
// copy is held to the gate's source, taken from the committed files.
describe("the sweep's consolidated heading is the gate's", () => {
  const tsSource = readFileSync(
    new URL("../server/src/services/ally-review-detection.ts", import.meta.url),
    "utf8",
  );
  const notIndented = tsSource.match(/NOT_INDENTED_CODE = String\.raw`([^`]+)`/);
  const tsRaw = tsSource.match(
    /ALLY_CONSOLIDATED_REVIEW_HEADING_PATTERN = new RegExp\(\n\s*String\.raw`([^`]+)`,\n\s*"([a-z]*)",/,
  );
  const pyRaw = readFileSync(
    new URL("../.github/scripts/sweep-stalled-ally-reviews.py", import.meta.url),
    "utf8",
  ).match(/CONSOLIDATED_HEADING_PATTERN = re\.compile\(\n\s*r"([^"]+)",\n\s*([^\n]+),\n\)/);

  it("is spelled from the same pieces", () => {
    assert.ok(notIndented, "ally-review-detection.ts still defines NOT_INDENTED_CODE");
    assert.ok(tsRaw, "ally-review-detection.ts still defines ALLY_CONSOLIDATED_REVIEW_HEADING_PATTERN");
    assert.ok(pyRaw, "sweep-stalled-ally-reviews.py still defines CONSOLIDATED_HEADING_PATTERN");
    // The gate anchors with `(?:^|\n)` and no `m`; the sweep with `^` under
    // re.MULTILINE. Over the `\n`-normalised text both read, the two agree.
    assert.equal(
      pyRaw[1],
      tsRaw[1].replace("(?:^|\\n)${NOT_INDENTED_CODE}", () => `^${notIndented[1]}`),
    );
    assert.equal(tsRaw[2], "i");
    assert.match(pyRaw[2], /re\.IGNORECASE/);
    assert.match(pyRaw[2], /re\.MULTILINE/);
  });

  it("credits exactly the headings the gate credits", () => {
    const gate = new RegExp(tsRaw[1].replace("${NOT_INDENTED_CODE}", () => notIndented[1]), tsRaw[2]);
    const sweep = new RegExp(pyRaw[1], "im");
    const corpus = [
      ["## Ally \u2014 Consolidated PR Review", true],
      ["### Ally \u2014 Consolidated PR Review", true],
      ["# Ally \u2014 Consolidated PR Review", true],
      ["**Ally \u2014 Consolidated PR Review**", true],
      ["Ally \u2014 Consolidated PR Review", true],
      ["## Ally \u2014 Consolidated  PR  Review", true],
      ["## Ally: Consolidated PR Review", true],
      ["##Ally \u2014 Consolidated PR Review", false],
      ["## Ally -- Consolidated PR Review", false],
      ["    ## Ally \u2014 Consolidated PR Review", false],
      ["\t## Ally \u2014 Consolidated PR Review", false],
    ];
    for (const [heading, expected] of corpus) {
      assert.equal(gate.test(heading), expected, `gate reader: ${JSON.stringify(heading)}`);
      assert.equal(sweep.test(heading), expected, `sweep reader: ${JSON.stringify(heading)}`);
    }
  });
});

describe("hasDeferredDisposition", () => {
  it("fires on a prior finding marked tracked", () => {
    assert.equal(
      hasDeferredDisposition(
        "- **prior:354d5b9 important 1** \u2014 tracked \u2014 accepted onto the follow-up issue",
      ),
      true,
    );
  });

  // BLO-42492: the gate counts an emphasised verb as a deferral, so this must
  // too. It EXEMPTS, so narrow-here/wide-there is a false I4 violation on a
  // correctly-deferred review: the one direction with no self-clearing path.
  it("fires on an emphasised tracked verb, as the gate does", () => {
    for (const verb of ["**tracked**", "_tracked_"]) {
      assert.equal(
        hasDeferredDisposition(
          `- **prior:354d5b9 important 1** \u2014 ${verb} \u2014 accepted onto the follow-up issue`,
        ),
        true,
        verb,
      );
    }
  });

  it("does NOT fire on other verbs, prose, or an indented-code paste", () => {
    assert.equal(
      hasDeferredDisposition(
        "- **prior:354d5b9 important 1** \u2014 still-present \u2014 the issue remains\n" +
          "tracked in quoted prose\n" +
          "    - **prior:354d5b9 important 1** \u2014 tracked \u2014 quoted, not emitted",
      ),
      false,
    );
  });

  // It exempts, so a ledger entry the gate would not count as a deferral
  // (PRIOR_FINDING_DISPOSITION_PATTERN) must not count here either.
  it("does NOT fire on a tracked entry the gate's grammar rejects", () => {
    for (const ref of ["354d5b9 important", "zzzzzzz important 1", ""]) {
      assert.equal(
        hasDeferredDisposition(`- **prior:${ref}** \u2014 tracked \u2014 accepted onto the follow-up issue`),
        false,
        ref || "<no ref>",
      );
    }
    // The gate exact-matches the whole hyphenated verb, so a longer one is not
    // `tracked` there and must not be here.
    for (const verb of ["tracked-elsewhere", "tracked-on-follow-up", "trackedx"]) {
      assert.equal(
        hasDeferredDisposition(`- **prior:354d5b9 important 1** \u2014 ${verb} \u2014 accepted onto the follow-up issue`),
        false,
        verb,
      );
    }
  });
});

describe("attestedHead", () => {
  it("extracts the standalone attestation line", () => {
    assert.equal(attestedHead(`Reviewed head: ${HEAD}`), HEAD);
  });

  it("tolerates backticks and emphasis", () => {
    assert.equal(attestedHead(`_Reviewed head: \`${HEAD}\`_`), HEAD);
  });

  // This reader was left on the narrow `(?:[_*]+)?` / `` \`? `` form while the
  // gate and the Python sweep were both widened, so the emphasis forms below
  // measured gate 1 / python 1 / mjs 0 on the same bodies. The first is named
  // verbatim in ally-review-detection.ts's own comment as the BLO-31730 shape
  // — the single permitted run is consumed by `**` and cannot then cross the
  // space to reach the backtick.
  //
  // Block-carrying bodies masked it, because attestedHead falls through to the
  // block's head. The harm landed on the whole pre-block population, where
  // operativeAllyReviews dropped a review the gate reads fine — in a script
  // whose stated purpose is reader parity. Found by Ally reviewing #1721 at
  // 8e6e84bd. No block in these fixtures, deliberately: with one they pass
  // whether or not the prose regex works.
  for (const [label, line] of [
    ["emphasis closing after the colon", `**Reviewed head:** \`${HEAD}\``],
    ["underscore emphasis closing after the colon", `_Reviewed head:_ ${HEAD}`],
    ["a bold wrapper around the whole line", `**Reviewed head: ${HEAD}**`],
    ["a backticked SHA with no emphasis", `Reviewed head: \`${HEAD}\``],
  ]) {
    it(`parses ${label}, as the gate and the Python sweep do`, () => {
      assert.equal(attestedHead(line), HEAD);
    });
  }

  it("does not widen past the gate's own indent bound", () => {
    // The converse check: the widening has a direction, and accepting a line
    // the gate rejects is the same divergence one delimiter out. The gate
    // bounds the run between emphasis and the label at `[ \t]{0,3}`, and
    // treats four leading spaces, or a tab, as indented code.
    assert.equal(attestedHead(`**    Reviewed head:** \`${HEAD}\``), null);
    assert.equal(attestedHead(`    Reviewed head: ${HEAD}`), null);
    assert.equal(attestedHead(`\tReviewed head: ${HEAD}`), null);
  });

  it("returns null when no attestation is present", () => {
    assert.equal(attestedHead("## Ally — Consolidated PR Review"), null);
  });

  it("ignores a SHA mentioned mid-sentence", () => {
    assert.equal(attestedHead(`I reviewed head: ${HEAD} earlier today`), null);
  });

  // The structured block is the primary source here exactly as it is in
  // server/src/services/ally-review-detection.ts. Before this, a body carrying
  // a block plus a #1675-shaped prose line read as "no attestation" to this
  // script while the merge gate read it as attesting — the readers disagreed
  // about which tree was reviewed, which is the BLO-32695 finding.
  const block = (head) =>
    `<!-- ally-verdict:1\n{"head":"${head}","findings":{"critical":0,"important":0,"suggestions":0}}\n-->`;

  it("reads the structured block when the prose line is unparseable (#1675)", () => {
    const body = `${block(HEAD)}\n\n## Ally — Consolidated PR Review\nReviewed head: ${HEAD} (unchanged since my last pass — no new commits)\n`;
    assert.equal(attestedHead(body), HEAD);
  });

  it("reads the structured block when no prose line is present", () => {
    assert.equal(attestedHead(block(HEAD)), HEAD);
  });

  it("fails closed when the block and the prose line name different heads", () => {
    const other = "a".repeat(40);
    assert.equal(attestedHead(`${block(HEAD)}\nReviewed head: ${other}`), null);
  });

  // Peer review of #1721 at 8e6e84bd -- shared identically by all three
  // readers, so none of them caught it. `JSON.parse` keeps "critical" and
  // "Critical" as distinct keys; they become one severity only at the
  // `toLowerCase` in severityCountsIn, where an unconditional `set` let the
  // last one win, so a block stating a Critical could read clean. Reachable
  // because the keys differ in CASE -- an exact duplicate is collapsed by the
  // parser first. Both orders, because last-wins made the verdict depend on
  // key order and a guard catching one order leaves the dangerous one live.
  for (const findings of [
    `{"critical":0,"Critical":1,"important":0}`,
    `{"Critical":1,"critical":0,"important":0}`,
  ]) {
    it(`fails closed on two keys normalizing to one severity: ${findings}`, () => {
      assert.equal(
        attestedHead(`<!-- ally-verdict:1\n{"head":"${HEAD}","findings":${findings}}\n-->`),
        null,
      );
    });
  }

  it("still accepts distinct severities", () => {
    // Control: without it the guard would reject every honest verdict.
    assert.equal(
      attestedHead(
        `<!-- ally-verdict:1\n{"head":"${HEAD}","findings":{"critical":0,"important":0,"suggestions":1}}\n-->`,
      ),
      HEAD,
    );
  });

  it("fails closed on two blocks rather than falling back to prose", () => {
    const body = `${block(HEAD)}\n${block(HEAD)}\nReviewed head: ${HEAD}`;
    assert.equal(attestedHead(body), null);
  });

  it("fails closed on an unterminated block rather than falling back to prose", () => {
    const body = `<!-- ally-verdict:1\n{"head":"${HEAD}"}\nReviewed head: ${HEAD}`;
    assert.equal(attestedHead(body), null);
  });

  it("fails closed on an unsupported block version", () => {
    assert.equal(attestedHead(`<!-- ally-verdict:2\n{"head":"${HEAD}"}\n-->`), null);
  });

  it("fails closed on a block whose head is not a complete SHA", () => {
    assert.equal(attestedHead(`<!-- ally-verdict:1\n{"head":"${HEAD.slice(0, 7)}"}\n-->`), null);
  });

  it("ignores a quoted block — that is a body discussing one, not emitting one", () => {
    const body = `> ${block(HEAD).split("\n").join("\n> ")}\nReviewed head: ${HEAD}`;
    assert.equal(attestedHead(body), HEAD);
  });

  // Peer review of #1721, Important 2 — the count rule landed in one reader of
  // three. The merge gate treats a block contradicted by its own emitted
  // buckets as unreadable; this script read the same body as a good
  // attestation, so the two disagreed about the field that decides whether a
  // merge is blocked.
  const counted = (findings, ...prose) =>
    [
      `<!-- ally-verdict:1\n{"head":"${HEAD}","findings":${findings}}\n-->`,
      "",
      "## Ally — Consolidated PR Review",
      ...prose,
    ].join("\n");

  it("fails closed when an emitted bucket contradicts the block's zero", () => {
    assert.equal(attestedHead(counted('{"critical":0,"important":0}', "### Critical Issues (2)")), null);
  });

  it("control: agreeing counts still attest", () => {
    assert.equal(
      attestedHead(counted('{"critical":0,"important":0}', "### Critical Issues (0)")),
      HEAD,
    );
  });

  // Ally, #1721 at 5f4d5302, Important 1 and 2 -- the gate's two count gaps.
  it("fails closed when an unterminated fence hides a bucket the block undercounts", () => {
    const body = counted('{"critical":0,"important":0}', `Reviewed head: ${HEAD}`, "```ts", "### Critical Issues (1)");
    assert.equal(attestedHead(body), null);
  });

  it("fails closed when the block counts fewer than the emitted bucket, not only zero", () => {
    assert.equal(attestedHead(counted('{"critical":1,"important":0}', "### Critical Issues (3)")), null);
    // Controls: agreeing, and a block reporting more, both still attest.
    assert.equal(attestedHead(counted('{"critical":3,"important":0}', "### Critical Issues (3)")), HEAD);
    assert.equal(attestedHead(counted('{"critical":3,"important":0}', "### Critical Issues (1)")), HEAD);
  });

  // Ally, #1721 at 5f4d5302, Important 3: the head rule must compare the bytes
  // the gate reads. A fenced copy of the emitted line made the raw prose
  // ambiguous, so this fell back to the block head the gate refuses.
  it("reads the prose attestation over fence-stripped text", () => {
    const OTHER = "b".repeat(40);
    const line = `Reviewed head: ${OTHER}`;
    assert.equal(attestedHead(counted('{"critical":0,"important":0}', line, "```", line, "```")), null);
  });

  // Ally, #1721 at 5f4d5302, Critical 3 and Important 4.
  it("reads a CRLF body exactly as its LF twin", () => {
    const bodies = [
      counted('{"critical":0,"important":0}', `Reviewed head: ${HEAD}`, "```ts", "x", "```"),
      ["## Ally \u2014 Consolidated PR Review", `Reviewed head: ${HEAD}`, "### Critical Issues (0)"].join("\n"),
      counted('{"critical":0,"important":0}', `Reviewed head: ${HEAD}`, "```ts", "### Critical Issues (2)", "```"),
    ];
    for (const lf of bodies) {
      const crlf = lf.replace(/\n/g, "\r\n");
      assert.equal(attestedHead(crlf), attestedHead(lf), JSON.stringify(crlf));
      assert.equal(canonicalReviewHead(crlf), canonicalReviewHead(lf), JSON.stringify(crlf));
      assert.notEqual(attestedHead(lf), null, JSON.stringify(lf));
    }
  });

  it("anchors the attestation on `\\n` exactly as the gate does", () => {
    // JS's multiline `$` also stops before U+2028, which the gate's
    // `(?=\n|$)` does not, so this credited a line the gate cannot read.
    const body = ["## Ally \u2014 Consolidated PR Review", `Reviewed head: ${HEAD}\u2028trailing`].join("\n");
    assert.equal(attestedHead(body), null);
  });

  // Ally, #1721 at 1bc85198, Important 1. The pass above took `m` off the
  // attestation pattern and left it on the count and ledger patterns -- the two
  // that drive the new cross-checks -- so the same divergence survived where it
  // does the most harm. The loop it opens is the one this row exists to close:
  // over a body whose block states 0 and whose bucket is U+2028-terminated, the
  // gate counts the bucket and reds the head, while the sweep counts nothing,
  // reads the head as attested, and suppresses the re-request that would clear
  // the red. Python's re.MULTILINE recognises only `\n`, and U+2028 is not a
  // CommonMark line ending, so Python was the correct reading throughout.
  it("does not read a U+2028-terminated bucket as an emitted bucket", () => {
    const body = counted('{"critical":0,"important":0}', "### Critical Issues (3)\u2028trailing prose");
    assert.equal(attestedHead(body), HEAD);
  });

  it("does not read a U+2028-introduced ledger entry as a disposition", () => {
    const body = [
      "## Ally \u2014 Consolidated PR Review",
      `Reviewed head: ${HEAD}`,
      "intro\u2028- **prior:abc1234 critical 1** \u2014 still-present \u2014 not mirrored",
    ].join("\n");
    assert.equal(hasStillPresentDisposition(body), false);
  });

  it("control: the same two shapes on `\\n` are still read", () => {
    // Without these, the pair above also passes on a reader that stopped
    // matching altogether -- the other way to make the two readers agree.
    assert.equal(
      attestedHead(counted('{"critical":0,"important":0}', "### Critical Issues (3)")),
      null,
    );
    assert.equal(
      hasStillPresentDisposition(
        [
          "## Ally \u2014 Consolidated PR Review",
          `Reviewed head: ${HEAD}`,
          "intro",
          "- **prior:abc1234 critical 1** \u2014 still-present \u2014 not mirrored",
        ].join("\n"),
      ),
      true,
    );
  });

  it("does not fail closed on a referenced, quoted or fenced bucket", () => {
    // Over-matching here reds a clean review, which is the false red this row
    // retires — so the cross-check reads only the emitted heading form.
    for (const prose of [
      "Both Critical Issues (2) from the previous pass are fixed.",
      "> ### Critical Issues (2)",
      "```\n### Critical Issues (2)\n```",
    ]) {
      assert.equal(attestedHead(counted('{"critical":0,"important":0}', prose)), HEAD, prose);
    }
  });

  // Peer review of #1721, Important at 1d6f3785 — the same rule on the other
  // field. `structuredBlocking(body, "stillPresent") ?? hasStillPresentDisposition(body)`
  // gives the block precedence, so a block retiring everything suppressed a
  // prose ledger entry saying a prior finding stands. Identical fail-open to
  // the gate's, in the reader whose job is to notice the gate's.
  const ledgered = (dispositions, verb) =>
    [
      `<!-- ally-verdict:1\n{"head":"${HEAD}","findings":{"critical":0,"important":0}${dispositions}}\n-->`,
      "",
      "## Ally — Consolidated PR Review",
      "### Critical Issues (0)",
      `- **prior:abc1234 critical 1** — ${verb} — the guard is unchanged.`,
    ].join("\n");

  it("fails closed when a prose ledger still stands against a block retiring everything", () => {
    for (const dispositions of ["", ',"dispositions":[]']) {
      assert.equal(attestedHead(ledgered(dispositions, "still-present")), null, dispositions || "absent");
    }
  });

  it("control: a prose ledger that only retires still attests", () => {
    // Keeps this a fail-closed rule rather than a widening: a `fixed` entry
    // the block omits clears either way, so reddening it buys nothing.
    assert.equal(attestedHead(ledgered(',"dispositions":[]', "fixed")), HEAD);
  });

  it("control: a block that already carries the standing entry still attests", () => {
    // It blocks — but as a structured verdict, not as an unreadable one, or
    // every contract-compliant still-present review reads broken.
    const dispositions = ',"dispositions":[{"head":"abc1234","severity":"critical","index":1,"verb":"still-present"}]';
    assert.equal(attestedHead(ledgered(dispositions, "still-present")), HEAD);
  });

  // BLO-34389 — the third field, and the third instance of this same defect.
  // The gate fails a present-but-unreadable `reviewer` closed; left unmirrored,
  // this reader called the identical body `ok`, so the gate went red on
  // `unreadable_verdict` while the auditor whose whole job is to notice that
  // disagreement reported the disagreement as a violation instead.
  const reviewered = (reviewer) =>
    [
      `<!-- ally-verdict:1\n{"head":"${HEAD}","findings":{"critical":0,"important":0},"reviewer":${reviewer}}\n-->`,
      "",
      "## Ally — Consolidated PR Review",
    ].join("\n");

  it("fails closed on a present-but-malformed reviewer lane, as the gate does", () => {
    // The five shapes the gate enumerates, and the ones a model emits when it
    // is unsure which lane it is — `null` most of all.
    for (const reviewer of ["null", "7", '""', '"   "', '{"lane":"ally"}']) {
      assert.equal(attestedHead(reviewered(reviewer)), null, reviewer);
    }
  });

  it("control: an absent or well-formed reviewer lane still attests", () => {
    // ABSENT is the permissive direction on purpose: every review posted before
    // the field existed declares no lane, so failing those closed would wedge
    // the whole open-PR population red with no route out.
    assert.equal(attestedHead(ledgered(',"dispositions":[]', "fixed")), HEAD);
    for (const reviewer of ['"ally@paperclip.blockcast.net"', '"  Staff-Engineer "']) {
      assert.equal(attestedHead(reviewered(reviewer)), HEAD, reviewer);
    }
  });
});

describe("operativeAllyReviews", () => {
  it("excludes DISMISSED — a dismissed review is disposed, not standing", () => {
    const reviews = [review({ id: 1, state: "DISMISSED" }), review({ id: 2 })];
    assert.deepEqual(
      operativeAllyReviews(reviews, HEAD).map((r) => r.id),
      [2],
    );
  });

  it("excludes reviews attached to a different commit", () => {
    const reviews = [review({ id: 1, commit_id: OTHER }), review({ id: 2 })];
    assert.deepEqual(
      operativeAllyReviews(reviews, HEAD).map((r) => r.id),
      [2],
    );
  });

  it("excludes non-Ally reviewers", () => {
    const reviews = [review({ id: 1, user: { login: "kkroo" } }), review({ id: 2 })];
    assert.deepEqual(
      operativeAllyReviews(reviews, HEAD).map((r) => r.id),
      [2],
    );
  });

  it("filters independent App and User-seat lanes", () => {
    const reviews = [appReview({ id: 1 }), seatReview({ id: 2 })];
    assert.deepEqual(operativeAllyReviews(reviews, HEAD, "app").map((r) => r.id), [1]);
    assert.deepEqual(operativeAllyReviews(reviews, HEAD, "seat").map((r) => r.id), [2]);
  });

  it("does not count matching logins with the opposite GitHub account type", () => {
    const reviews = [
      appReview({ id: 1, user: { login: "allyblockcast[bot]", type: "User" } }),
      seatReview({ id: 2, user: { login: "allyblockcast", type: "Bot" } }),
    ];
    assert.deepEqual(operativeAllyReviews(reviews, HEAD), []);
  });
});

describe("findPrViolations", () => {
  it("accepts a lone canonical App review as the only permitted shape", () => {
    const pr = { number: 1, headSha: HEAD, reviews: [appReview({ id: 1 })] };
    assert.deepEqual(findPrViolations(pr), []);
  });

  // BLO-22916 Defect 2. All five content-free approvals were seat submissions
  // (uid 296676656) carrying no `Reviewed head:` line; #1114's body is
  // reproduced verbatim. The App-only I2d check cannot see this shape, so
  // before I6 the guard returned zero violations for it.
  it("I6: rejects a User-seat APPROVED that makes no Reviewed head attestation", () => {
    const pr = {
      number: 1114,
      headSha: HEAD,
      reviews: [
        appReview({ id: 1 }),
        seatReview({
          id: 4879433972,
          state: "APPROVED",
          body: "Approved the current CI head. The Alertmanager aggregate lifecycle implementation is unchanged; this head only retriggers checks.",
        }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), [
      "I6 PR #1114 @ff1c72db: Ally User seat review 4879433972 is APPROVED — the User seat (uid 296676656) never submits a verdict (R4, BLO-24056); only the App (uid 290875700) may carry one",
    ]);
  });

  it("I6: rejects a User-seat review even when it does attest the exact head", () => {
    const pr = {
      number: 1115,
      headSha: HEAD,
      reviews: [
        appReview({ id: 1 }),
        seatReview({ id: 2, body: `Reviewed head: ${HEAD}\n\nSeat approval, independently written.` }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), [
      "I6 PR #1115 @ff1c72db: Ally User seat review 2 is APPROVED — the User seat (uid 296676656) never submits a verdict (R4, BLO-24056); only the App (uid 290875700) may carry one",
    ]);
  });

  it("rejects duplicate operative reviews in the App lane, and both seat reviews outright", () => {
    const pr = {
      number: 876,
      headSha: HEAD,
      reviews: [
        appReview({ id: 1 }),
        appReview({ id: 2 }),
        seatReview({ id: 3 }),
        seatReview({ id: 4 }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.equal(violations.length, 4);
    assert.match(violations[0], /^I1 PR #876 @ff1c72db: 2 operative Ally App reviews/);
    assert.match(violations[1], /^I1 PR #876 @ff1c72db: 2 operative Ally User seat reviews/);
    assert.match(violations[2], /^I6 PR #876 @ff1c72db: Ally User seat review 3 is APPROVED/);
    assert.match(violations[3], /^I6 PR #876 @ff1c72db: Ally User seat review 4 is APPROVED/);
  });

  it("I2a: catches an APPROVED whose own body reports an Important finding", () => {
    const pr = {
      number: 2,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 7,
          state: "APPROVED",
          body: canonicalBody(HEAD, "\n### Important Issues (2)"),
        }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /^I2a PR #2 @ff1c72db: Ally App review 7 is APPROVED/);
  });

  it("I2c: catches an APPROVED whose prior finding disposition is still-present", () => {
    const pr = {
      number: 5,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 12,
          state: "APPROVED",
          body: canonicalBody(
            HEAD,
            "\n### Prior Findings Dispositioned (1)\n- **prior:354d5b9 important 1** — still-present — not mirrored below",
          ),
        }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /^I2c PR #5 @ff1c72db: Ally App review 12 is APPROVED/);
  });

  // A review may head its buckets `### 🚨 Critical` with no `(N)` -- the form the
  // producer template prescribed until #1721 corrected it to the counted one,
  // and the form every body posted before that correction still carries. Every
  // prose reader here sees such a review as clean, so the structured counts are
  // the only place the finding is actually stated.
  it("I2a: catches a structured blocking verdict whose prose carries no counted headings", () => {
    const pr = {
      number: 1721,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 21,
          state: "APPROVED",
          body: verdictBody({ critical: 0, important: 1 }, "\n### ⚠️ Important\n- **[codex]** something real\n"),
        }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /^I2a PR #1721 @ff1c72db: Ally App review 21 is APPROVED/);
  });

  it("I2c: catches a structured still-present disposition with no prose ledger line", () => {
    const pr = {
      number: 1722,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 22,
          state: "APPROVED",
          body: verdictBody({ critical: 0, important: 0 }, "\n### ✅ Strengths\n- clean\n", [
            { head: "d40c450", severity: "important", index: 1, verb: "still-present" },
          ]),
        }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /^I2c PR #1722 @ff1c72db: Ally App review 22 is APPROVED/);
  });

  // The control for the two above: the same uncounted prose with a verdict that
  // explicitly reports nothing must stay clean, or the fix is just a blanket red.
  it("allows an APPROVED whose structured verdict explicitly reports zero findings", () => {
    const pr = {
      number: 1723,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 23,
          state: "APPROVED",
          body: verdictBody({ critical: 0, important: 0 }, "\n### 🚨 Critical\n### ⚠️ Important\n"),
        }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), []);
  });

  // A block Ally tried and failed to state is not a review that predates the
  // block, so it must not reach the prose path the block exists to replace.
  //
  // Reported as I2e, and as I2e ONLY. It used to raise I2a *and* I2c, whose
  // texts assert two mutually exclusive things -- an open finding, and a prior
  // finding marked still-present -- neither of which was read off a body that
  // could not be read at all (Ally, #1721 at 5f4d5302, Suggestion 1). The
  // negative assertions are the point of the test: dropping them lets the
  // fan-out come back while the positive one still passes.
  it("I2e: fails closed on an APPROVED whose verdict block omits a blocking count", () => {
    const pr = {
      number: 1724,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 24,
          state: "APPROVED",
          body: verdictBody({ suggestions: 0 }, "\n### ✅ Strengths\n- clean\n"),
        }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.ok(violations.some((v) => /^I2e PR #1724 /.test(v)), violations.join("\n"));
    assert.deepEqual(violations.filter((v) => /^I2a |^I2c /.test(v)), []);
  });

  // The other half of the same change, and the half with no natural assertion:
  // the field queries stopped answering for `unreadable`, so `hasBlockingVerdict`
  // has to name it as a term of its own. Drop that term and an unreadable block
  // reads as a *clean* verdict in the roll-up -- I4 then fires on a COMMENTED
  // review that is correctly withholding approval, and `appBlockers` stops
  // counting it. That mutation left the whole suite green before this test
  // existed, which is the only reason it is here rather than being obvious.
  it("I4: an unreadable block still counts as blocking, so a COMMENTED review is not reported", () => {
    const pr = {
      number: 1725,
      // Not App-authored, so the clean-self-review exemption cannot be what
      // suppresses I4 here -- only the blocking roll-up can.
      author: { login: "kkroo", is_bot: false },
      headSha: HEAD,
      reviews: [
        appReview({
          id: 25,
          state: "COMMENTED",
          body: verdictBody({ suggestions: 0 }, "\n### ✅ Strengths\n- clean\n"),
        }),
      ],
    };
    assert.deepEqual(findPrViolations(pr).filter((v) => /^I4 /.test(v)), []);
  });

  it("I4: a COMMENTED review with open Suggestions is not a clean verdict (owner rule 2026-12-06)", () => {
    const pr = (suggestions) => ({
      number: 1726,
      author: { login: "kkroo", is_bot: false },
      headSha: HEAD,
      reviews: [
        appReview({
          id: 26,
          state: "COMMENTED",
          body: verdictBody({ critical: 0, important: 0, suggestions }, "\n### Suggestions (" + suggestions + ")\n"),
        }),
      ],
    });
    assert.deepEqual(findPrViolations(pr(2)).filter((v) => /^I4 /.test(v)), []);
    assert.equal(findPrViolations(pr(0)).filter((v) => /^I4 /.test(v)).length, 1);
  });

  it("I3: catches an App review whose body attests a head other than the recorded commit", () => {
    const pr = {
      number: 870,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 4830097206,
          body: canonicalBody(OTHER),
        }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.equal(violations.length, 1);
    assert.match(
      violations[0],
      /^I3 PR #870 @ff1c72db: Ally App review 4830097206 attests head b3a240ec/,
    );
  });

  it("rejects a clean App COMMENTED pass for an independently authored PR", () => {
    const pr = {
      number: 1146,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 4888334884,
          state: "COMMENTED",
          body: canonicalBody(HEAD, "\nally-verdict: pass"),
        }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.deepEqual(violations, [
      "I4 PR #1146 @ff1c72db: Ally App review 4888334884 is COMMENTED but clean App evidence must be APPROVED",
    ]);
  });

  // BLO-36903: a `tracked` review is the third state I4's binary had no slot
  // for. Its buckets are 0/0 by contract (a tracked item is not mirrored into
  // the counted bucket) and it is not `still-present`, so without the slot I4
  // read it as clean-evidence-not-approved. The PR is independently authored
  // on purpose: `deferred_finding` is only reachable there, which is exactly
  // where isCleanAppSelfReview does not apply. The twin without the ledger
  // entry must still raise I4, so the exemption is the verb, not the shape.
  it("I4: admits a COMMENTED App review whose only residual is a tracked deferral", () => {
    const zeroBuckets = "\n### Critical Issues (0)\n### Important Issues (0)";
    const tracked =
      "\n### Prior Findings Dispositioned (1)\n" +
      "- **prior:354d5b9 important 1** \u2014 tracked \u2014 accepted onto the follow-up issue";
    const pr = (body) => ({
      number: 2076,
      author: { login: "some-human", is_bot: false },
      headSha: HEAD,
      reviews: [appReview({ id: 20761, state: "COMMENTED", body: canonicalBody(HEAD, body) })],
    });

    assert.deepEqual(findPrViolations(pr(tracked + zeroBuckets)), []);
    assert.deepEqual(findPrViolations(pr(zeroBuckets)), [
      "I4 PR #2076 @ff1c72db: Ally App review 20761 is COMMENTED but clean App evidence must be APPROVED",
    ]);
    // A malformed entry the gate counts as zero deferrals is clean to the
    // gate, so I4 must still fire on it.
    for (const ledger of ["354d5b9 important** \u2014 tracked", "zzzzzzz important 1** \u2014 tracked", "** \u2014 tracked", "354d5b9 important 1** \u2014 tracked-elsewhere"]) {
      const malformed =
        "\n### Prior Findings Dispositioned (1)\n" +
        `- **prior:${ledger} \u2014 accepted onto the follow-up issue`;
      assert.deepEqual(findPrViolations(pr(malformed + zeroBuckets)), [
        "I4 PR #2076 @ff1c72db: Ally App review 20761 is COMMENTED but clean App evidence must be APPROVED",
      ], ledger);
    }
  });

  it("allows a clean canonical App COMMENTED self-review for an App-authored PR", () => {
    const pr = {
      number: 984,
      author: { login: "app/allyblockcast", is_bot: true },
      headSha: HEAD,
      reviews: [
        appReview({
          id: 9841,
          state: "COMMENTED",
          body: canonicalBody(HEAD),
        }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), []);
  });

  it("I6: rejects a User-seat approval on an App-authored PR, which R4 removed as a fallback", () => {
    const pr = {
      number: 985,
      author: { login: "app/allyblockcast", is_bot: true },
      headSha: HEAD,
      reviews: [
        appReview({ id: 9851, state: "COMMENTED", body: canonicalBody(HEAD) }),
        seatReview({ id: 9852, body: "Approved after an independent review." }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), [
      "I6 PR #985 @ff1c72db: Ally User seat review 9852 is APPROVED — the User seat (uid 296676656) never submits a verdict (R4, BLO-24056); only the App (uid 290875700) may carry one",
    ]);
  });

  it("I6: a User-seat review is prohibited whatever its state", () => {
    const pr = {
      number: 1147,
      headSha: HEAD,
      reviews: [
        appReview({ id: 1 }),
        seatReview({
          id: 2,
          state: "COMMENTED",
          body: canonicalBody(HEAD, "\n### Important Issues (1)"),
        }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), [
      "I6 PR #1147 @ff1c72db: Ally User seat review 2 is COMMENTED — the User seat (uid 296676656) never submits a verdict (R4, BLO-24056); only the App (uid 290875700) may carry one",
    ]);
  });

  it("does not let a User-seat approval mask a blocking App review", () => {
    const pr = {
      number: 876,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 4829074303,
          state: "COMMENTED",
          body: canonicalBody(HEAD, "\n### Important Issues (1)\n\nClose before merge."),
        }),
        seatReview({ id: 4829069732, body: "Approved after a separate review." }),
      ],
    };
    const violations = findPrViolations(pr);
    assert.deepEqual(violations, [
      "I6 PR #876 @ff1c72db: Ally User seat review 4829069732 is APPROVED — the User seat (uid 296676656) never submits a verdict (R4, BLO-24056); only the App (uid 290875700) may carry one",
      "I2b PR #876 @ff1c72db: User-seat APPROVED (4829069732) coexists with a blocking Ally App review (4829074303) — the User seat cannot mask the App blocker",
    ]);
  });

  it("excludes dismissed stale reviews from both lanes", () => {
    const pr = {
      number: 876,
      headSha: HEAD,
      reviews: [
        appReview({ id: 1, state: "DISMISSED", body: canonicalBody(OTHER) }),
        seatReview({ id: 2, state: "DISMISSED", body: canonicalBody(OTHER) }),
        appReview({ id: 3 }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), []);
  });

  it("keeps an App blocker without a User-seat approval as a non-passing review state", () => {
    const pr = {
      number: 3,
      headSha: HEAD,
      reviews: [
        appReview({
          id: 9,
          state: "COMMENTED",
          body: canonicalBody(HEAD, "\n### Important Issues (1)"),
        }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), []);
  });

  it("does not treat an unrelated human approval as Ally evidence", () => {
    const pr = {
      number: 4,
      headSha: HEAD,
      reviews: [
        review({ id: 10, user: { login: "kkroo" } }),
        appReview({ id: 11, state: "COMMENTED", body: canonicalBody(HEAD, "\n### Important Issues (1)") }),
      ],
    };
    assert.deepEqual(findPrViolations(pr), []);
  });
});

describe("findViolations", () => {
  it("aggregates across PRs and returns empty for a sound fleet", () => {
    const sound = { number: 1, headSha: HEAD, reviews: [review({ id: 1, state: "APPROVED" })] };
    const broken = {
      number: 2,
      headSha: HEAD,
      reviews: [
        appReview({ id: 3, state: "APPROVED", body: canonicalBody(HEAD, "\n### Critical Issues (1)") }),
      ],
    };
    assert.deepEqual(findViolations([sound]), []);
    assert.equal(findViolations([sound, broken]).length, 1);
  });

  it("tolerates an empty PR list", () => {
    assert.deepEqual(findViolations([]), []);
  });
});

describe("isMainModule", () => {
  it("matches file URLs for paths containing spaces", () => {
    const scriptPath = resolve("/tmp/ally space/check-ally-review-consistency.mjs");
    assert.equal(isMainModule(scriptPath, pathToFileURL(scriptPath).href), true);
  });

  it("does not match a different argv path", () => {
    const scriptPath = resolve("/tmp/ally space/check-ally-review-consistency.mjs");
    assert.equal(isMainModule("/tmp/other-script.mjs", pathToFileURL(scriptPath).href), false);
  });
});

describe("assertPrListComplete", () => {
  it("passes a list comfortably under the limit", () => {
    const rows = [{ number: 1 }, { number: 2 }];
    assert.equal(assertPrListComplete(rows, "o/r", 10), rows);
  });

  it("throws when the returned count reaches the limit, rather than passing silently", () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ number: i }));
    assert.throws(() => assertPrListComplete(rows, "o/r", 10), /probably truncated/);
  });

  it("tolerates a nullish list", () => {
    assert.doesNotThrow(() => assertPrListComplete(undefined, "o/r", 10));
  });
});

/**
 * The App+seat two-review shape R4 (BLO-24056) retired. Named for what it
 * builds, not for a policy: nothing requires this pair any more.
 */
function appAndSeatReviews(app = {}, user = {}) {
  return [
    {
      ...review({
        id: 11,
        state: "APPROVED",
        body: `## Ally — Consolidated PR Review\nReviewed head: ${HEAD}\n\nApp artifact.`,
      }),
      user: { login: ALLY_APP_REVIEWER_LOGIN, id: ALLY_APP_REVIEWER_ID, type: "Bot" },
      ...app,
    },
    {
      ...review({
        id: 12,
        state: "APPROVED",
        body: `## Ally — Consolidated PR Review\nReviewed head: ${HEAD}\n\nUser-seat approval.`,
      }),
      user: { login: ALLY_USER_REVIEWER_LOGIN, id: ALLY_USER_REVIEWER_ID, type: "User" },
      ...user,
    },
  ];
}

describe("sameLaneBodyRelation", () => {
  const at = (id, body) => ({ id, user: { id: ALLY_APP_REVIEWER_ID }, body });

  it("reports resubmit when every body is identical", () => {
    assert.equal(sameLaneBodyRelation([at(1, "same"), at(2, "same")]), "resubmit");
  });

  it("treats whitespace-only differences as the same body", () => {
    const body = canonicalBody();
    for (const variant of [`${body}\n`, `${body}  `, `\n${body}`, `\n  ${body}\n\n`]) {
      assert.equal(
        sameLaneBodyRelation([at(1, body), at(2, variant)]),
        "resubmit",
        `expected resubmit for variant ${JSON.stringify(variant)}`,
      );
    }
  });

  it("reports recompute when the bodies differ in substance", () => {
    assert.equal(sameLaneBodyRelation([at(1, "first pass"), at(2, "second pass")]), "recompute");
  });

  it("reports mixed when three reviews carry two identical and one distinct body", () => {
    assert.equal(
      sameLaneBodyRelation([at(1, "same"), at(2, "same"), at(3, "other")]),
      "mixed",
    );
  });

  it("declines to classify when any body is empty", () => {
    // An empty body is an attestation defect (I3). Calling it a resubmit would
    // assert a mechanism the evidence does not carry.
    for (const empty of [null, "", undefined, "   ", "\n\n", "\t "]) {
      assert.equal(
        sameLaneBodyRelation([at(1, empty), at(2, empty)]),
        null,
        `expected no classification for body ${JSON.stringify(empty)}`,
      );
    }
    assert.equal(sameLaneBodyRelation([at(1, "present"), at(2, "")]), null);
  });

  it("declines to classify a non-duplicate set", () => {
    assert.equal(sameLaneBodyRelation([]), null);
    assert.equal(sameLaneBodyRelation(undefined), null);
    assert.equal(sameLaneBodyRelation([at(1, "solo")]), null);
  });
});

describe("I1 names the mechanism a same-lane duplicate implies", () => {
  // The real review IDs from paperclip#1220, so the fingerprint below carries a
  // populated ID list rather than an empty one.
  const DUPLICATE_IDS = [5124949902, 5124950225];

  function duplicatePr(bodies) {
    return {
      number: 1220,
      headSha: HEAD,
      reviews: bodies.map((body, i) => appReview({ id: DUPLICATE_IDS[i] ?? 5124950000 + i, body })),
    };
  }

  it("calls identical bodies a repeated submit", () => {
    const violation = findPrViolations(duplicatePr([canonicalBody(), canonicalBody()])).find((v) =>
      v.startsWith("I1"),
    );
    assert.match(violation, /bodies are identical/);
    assert.match(violation, /submit step is at-least-once/);
  });

  it("exempts differing bodies: a re-review of one head supersedes, it does not duplicate", () => {
    // BLO-25764. paperclip#1220 (10 s apart) and #1972 (33.6 h apart) are the
    // same observable shape, and #1972 is a legitimate re-review after a
    // description-only fix that could not move the head. Measured over every
    // same-head App duplicate pair on the open PRs (n=15) the gap runs
    // 3 s → 33.6 h with no separation, so nothing here distinguishes the race
    // from the re-review. Asserting at-most-1 over it can never pass.
    const violations = findPrViolations(
      duplicatePr([canonicalBody(HEAD, "first pass"), canonicalBody(HEAD, "second pass")]),
    );
    assert.deepEqual(violations.filter((v) => v.startsWith("I1")), []);
  });

  it("still reports the superseded pair as a notice rather than dropping the signal", () => {
    const notices = findPrNotices(
      duplicatePr([canonicalBody(HEAD, "first pass"), canonicalBody(HEAD, "second pass")]),
    );
    assert.equal(notices.length, 1);
    assert.match(notices[0], /2 operative Ally App reviews/);
    assert.match(notices[0], /standing verdict/);
  });

  it("keeps failing when only SOME bodies repeat — a mixed set still contains a repeated submit", () => {
    const violation = findPrViolations(
      duplicatePr([canonicalBody(), canonicalBody(), canonicalBody(HEAD, "third")]),
    ).find((v) => v.startsWith("I1"));
    assert.match(violation, /some bodies are identical and some differ/);
  });

  it("does not exempt the User seat, which may not submit a verdict at all", () => {
    const pr = {
      number: 1193,
      headSha: HEAD,
      reviews: [
        seatReview({ id: 3, body: canonicalBody(HEAD, "a") }),
        seatReview({ id: 4, body: canonicalBody(HEAD, "b") }),
      ],
    };
    assert.match(
      findPrViolations(pr).find((v) => v.startsWith("I1")) ?? "",
      /^I1 PR #1193 @ff1c72db: 2 operative Ally User seat reviews/,
    );
  });

  it("exempts I1 only — a superseded review that approves over a blocker is still fatal", () => {
    // The exemption must not become a hiding place: every review in the set is
    // still carried through I2/I3/I4.
    const violations = findPrViolations(
      duplicatePr([
        canonicalBody(HEAD, "### Important Issues (1)\n- boom"),
        canonicalBody(HEAD, "clean second pass"),
      ]),
    );
    assert.deepEqual(violations.filter((v) => v.startsWith("I1")), []);
    assert.match(violations.find((v) => v.startsWith("I2a")) ?? "", /APPROVED but its body reports a Critical\/Important finding/);
  });

  for (const order of ["approval first", "blocker first"]) {
    it(`fires I2f when a clean App APPROVED coexists with a different blocking App review (${order})`, () => {
      // The BLO-19778 shape across two reviews with DIFFERENT states: the
      // approval's own body is clean, so I2a cannot see the blocker, and the
      // I1 supersession exemption lets both stand.
      const approval = appReview({ id: DUPLICATE_IDS[0], state: "APPROVED", body: canonicalBody(HEAD, "### Critical Issues (0)\n### Important Issues (0)") });
      const blocker = appReview({ id: DUPLICATE_IDS[1], state: "COMMENTED", body: canonicalBody(HEAD, "### Critical Issues (1)\n- boom") });
      const reviews = order === "approval first" ? [approval, blocker] : [blocker, approval];
      const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews });
      assert.deepEqual(violations.filter((v) => v.startsWith("I1")), []);
      assert.deepEqual(violations.filter((v) => v.startsWith("I2a")), []);
      assert.match(
        violations.find((v) => v.startsWith("I2f")) ?? "",
        new RegExp(`^I2f PR #1220 @ff1c72db: Ally App APPROVED \\(${DUPLICATE_IDS[0]}\\) coexists with a different blocking Ally App review \\(${DUPLICATE_IDS[1]}\\)`),
      );
    });
  }

  it("does not fire I2f once the stale approval is dismissed", () => {
    const approval = appReview({ id: DUPLICATE_IDS[0], state: "DISMISSED", body: canonicalBody(HEAD, "clean") });
    const blocker = appReview({ id: DUPLICATE_IDS[1], state: "COMMENTED", body: canonicalBody(HEAD, "### Critical Issues (1)\n- boom") });
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [approval, blocker] });
    assert.deepEqual(violations.filter((v) => v.startsWith("I2f")), []);
  });

  // The other order: a COMMENTED blocker cannot be dismissed, so a clean
  // re-review that supersedes it at an unchanged head needs its own exit.
  const blockerAtHead = () =>
    appReview({ id: DUPLICATE_IDS[0], state: "COMMENTED", submitted_at: "2026-09-23T10:00:00Z", body: canonicalBody(HEAD, "### Critical Issues (0)\n### Important Issues (1)\n- wrong PR description") });
  const approvalWithLedger = (ledger) =>
    appReview({
      id: DUPLICATE_IDS[1],
      state: "APPROVED",
      submitted_at: "2026-09-23T12:00:00Z",
      body: canonicalBody(HEAD, `### Prior Findings Dispositioned (1)\n${ledger}\n### Critical Issues (0)\n### Important Issues (0)`),
    });

  it("does not fire I2f when the approval retires, by name, the finding raised at this head", () => {
    const approval = approvalWithLedger(`- **prior:${HEAD.slice(0, 7)} important 1** — fixed — description corrected`);
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blockerAtHead(), approval] });
    assert.deepEqual(violations, []);
  });

  for (const [why, ledger] of [
    // #876 and #1220: both racing reviews carried a ledger for an earlier head.
    ["retires a finding raised at an earlier head", `- **prior:${OTHER.slice(0, 7)} important 1** — fixed — gone`],
    ["names this head with an unrecognized verb", `- **prior:${HEAD.slice(0, 7)} important 1** — superseded — gone`],
    ["quotes a same-head entry as indented code", `    - **prior:${HEAD.slice(0, 7)} important 1** — fixed — gone`],
  ]) {
    it(`still fires I2f when the approval only ${why}`, () => {
      const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blockerAtHead(), approvalWithLedger(ledger)] });
      assert.match(violations.find((v) => v.startsWith("I2f")) ?? "", new RegExp(`APPROVED \\(${DUPLICATE_IDS[1]}\\)`));
    });
  }

  it("still fires I2f for a blocker submitted after the approval that retired its predecessor", () => {
    // Dismissing the approval is the exit in this order, so the ledger buys nothing.
    const approval = approvalWithLedger(`- **prior:${HEAD.slice(0, 7)} important 1** — fixed — description corrected`);
    const laterBlocker = appReview({ id: 5124950999, state: "COMMENTED", submitted_at: "2026-09-23T13:00:00Z", body: canonicalBody(HEAD, "### Critical Issues (1)\n- new") });
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blockerAtHead(), approval, laterBlocker] });
    assert.match(violations.find((v) => v.startsWith("I2f")) ?? "", new RegExp(`APPROVED \\(${DUPLICATE_IDS[1]}\\)`));
  });

  it("still fires I2f for a later blocker whose findings the approval's ledger happens to name", () => {
    // Coverage alone would exempt this: the approval retired `important 1`
    // against the EARLIER blocker, and the later one raises `important 1` too.
    // An approval cannot have read a blocker submitted after it, so order —
    // not coverage — is what keeps this fatal.
    const approval = approvalWithLedger(`- **prior:${HEAD.slice(0, 7)} important 1** — fixed — description corrected`);
    const laterBlocker = appReview({ id: 5124950999, state: "COMMENTED", submitted_at: "2026-09-23T13:00:00Z", body: canonicalBody(HEAD, "### Critical Issues (0)\n### Important Issues (1)\n- raised after the approval") });
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blockerAtHead(), approval, laterBlocker] });
    assert.match(violations.find((v) => v.startsWith("I2f")) ?? "", new RegExp(`APPROVED \\(${DUPLICATE_IDS[1]}\\)`));
  });

  // The exemption is coverage, not presence: an approval retiring 1 of the N
  // findings its blocker raised would otherwise stand green over the other N-1.
  const multiFindingBlocker = () =>
    appReview({ id: DUPLICATE_IDS[0], state: "COMMENTED", submitted_at: "2026-09-23T10:00:00Z", body: canonicalBody(HEAD, "### Critical Issues (0)\n### Important Issues (2)\n- one\n- two") });

  it("still fires I2f when the approval retires only some of the findings raised at this head", () => {
    const approval = approvalWithLedger(`- **prior:${HEAD.slice(0, 7)} important 1** — fixed — one done`);
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [multiFindingBlocker(), approval] });
    assert.match(violations.find((v) => v.startsWith("I2f")) ?? "", new RegExp(`APPROVED \\(${DUPLICATE_IDS[1]}\\)`));
  });

  it("does not fire I2f when the approval retires every finding raised at this head", () => {
    const approval = approvalWithLedger(
      `- **prior:${HEAD.slice(0, 7)} important 1** — fixed — one done\n- **prior:${HEAD.slice(0, 7)} important 2** — no-longer-applicable — two moot`,
    );
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [multiFindingBlocker(), approval] });
    assert.deepEqual(violations, []);
  });

  it("requires complete structured coverage and rejects prose fallback from a broken ledger", () => {
    const blocker = { ...multiFindingBlocker(), body: verdictBody({ critical: 0, important: 2 }) };
    const ledger = [1, 2].map((index) => ({ head: HEAD, severity: "important", index, verb: "fixed" }));
    for (const [label, body, blocked] of [
      ["complete", verdictBody({ critical: 0, important: 0 }, "", ledger), false],
      ["partial", verdictBody({ critical: 0, important: 0 }, "", ledger.slice(0, 1)), true],
      ["absent", `<!-- ally-verdict:1\n${JSON.stringify({ head: HEAD, findings: { critical: 0, important: 0 } })}\n-->`, true],
      ["malformed", verdictBody({ critical: 0 }, ledger.map(({ index }) => `- **prior:${HEAD} important ${index}** — fixed — done`).join("\n")), true],
    ]) {
      const approval = { ...approvalWithLedger(""), body };
      const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blocker, approval] });
      assert.equal(violations.some((v) => /^I2f /.test(v)), blocked, label);
    }
  });

  it("counts a bucket by the number after its heading, not a later parenthesized one", () => {
    // The merge gate reads the count straight after `Issues`, so this heading
    // raises two findings. A greedy capture would read `(1)` and let one
    // retirement stand as full coverage.
    const blocker = appReview({ id: DUPLICATE_IDS[0], state: "COMMENTED", submitted_at: "2026-09-23T10:00:00Z", body: canonicalBody(HEAD, "### Critical Issues (0)\n### Important Issues (2), was (1)\n- one\n- two") });
    const approval = approvalWithLedger(`- **prior:${HEAD.slice(0, 7)} important 1** - fixed - one done`);
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blocker, approval] });
    assert.match(violations.find((v) => v.startsWith("I2f")) ?? "", new RegExp(`APPROVED \\(${DUPLICATE_IDS[1]}\\)`));
  });

  it("still fires I2f when a second, emphasised bucket raises more than the heading", () => {
    // The merge gate reads `**Important Issues (3)**` as a bucket too and keeps
    // the higher count, so this blocker raised three findings, not one.
    const blocker = appReview({ id: DUPLICATE_IDS[0], state: "COMMENTED", submitted_at: "2026-09-23T10:00:00Z", body: canonicalBody(HEAD, "### Critical Issues (0)\n### Important Issues (1)\n- one\n**Important Issues (3)**\n- two\n- three") });
    const approval = approvalWithLedger(`- **prior:${HEAD.slice(0, 7)} important 1** — fixed — one done`);
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blocker, approval] });
    assert.match(violations.find((v) => v.startsWith("I2f")) ?? "", new RegExp(`APPROVED \\(${DUPLICATE_IDS[1]}\\)`));
  });

  it("still fires I2f when the blocker blocks only on a still-present entry", () => {
    // No counted bucket at this head, so no (severity, index) a ledger can name.
    const blocker = appReview({ id: DUPLICATE_IDS[0], state: "COMMENTED", submitted_at: "2026-09-23T10:00:00Z", body: canonicalBody(HEAD, `- **prior:${OTHER.slice(0, 7)} important 1** — still-present — stands`) });
    const approval = approvalWithLedger(`- **prior:${HEAD.slice(0, 7)} important 1** — fixed — done`);
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blocker, approval] });
    assert.match(violations.find((v) => v.startsWith("I2f")) ?? "", new RegExp(`APPROVED \\(${DUPLICATE_IDS[1]}\\)`));
  });

  // The contract mirrors a still-standing finding into the counted bucket under
  // its ORIGINAL id. Keying that slot on the earlier head's name would reopen the
  // #876 / #1220 race, since both racing runs can name an earlier head's finding,
  // so the slot keeps its position at this head: retiring it by the earlier name
  // alone stays fatal (a known false red), and a this-head name still clears it.
  const mirroredBlocker = () =>
    appReview({
      id: DUPLICATE_IDS[0],
      state: "COMMENTED",
      submitted_at: "2026-09-23T10:00:00Z",
      body: canonicalBody(
        HEAD,
        `### Prior Findings Dispositioned (1)\n- **prior:${OTHER.slice(0, 7)} important 1** — still-present — stands\n### Critical Issues (0)\n### Important Issues (1)\n- **prior:${OTHER.slice(0, 7)} important 1** — stands`,
      ),
    });

  it("still fires I2f when the approval retires a mirrored finding only by its earlier-head name", () => {
    const approval = approvalWithLedger(`- **prior:${OTHER.slice(0, 7)} important 1** — fixed — gone`);
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [mirroredBlocker(), approval] });
    assert.match(violations.find((v) => v.startsWith("I2f")) ?? "", new RegExp(`APPROVED \\(${DUPLICATE_IDS[1]}\\)`));
  });

  it("does not fire I2f when the approval retires a mirrored finding by its position at this head", () => {
    const approval = approvalWithLedger(`- **prior:${HEAD.slice(0, 7)} important 1** — fixed — gone`);
    const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [mirroredBlocker(), approval] });
    assert.deepEqual(violations.filter((v) => v.startsWith("I2f")), []);
  });

  // Shapes the merge gate's PRIOR_FINDING_DISPOSITION_PATTERN accepts. Reading
  // either as non-retiring here would fail a supersession the gate allows.
  for (const [shape, ledger] of [
    ["an en dash separator", `- **prior:${HEAD.slice(0, 7)} important 1** – fixed – description corrected`],
    ["a space after the opening `**`", `- **  prior:${HEAD.slice(0, 7)} important 1** — fixed — description corrected`],
  ]) {
    it(`does not fire I2f when the retiring entry uses ${shape}`, () => {
      const violations = findPrViolations({ number: 1220, headSha: HEAD, reviews: [blockerAtHead(), approvalWithLedger(ledger)] });
      assert.deepEqual(violations, []);
    });
  }

  it("names the latest by id when two reviews share a submitted_at second", () => {
    const at = (id) => appReview({ id, state: "COMMENTED", submitted_at: "2026-09-06T09:35:17Z", body: canonicalBody(HEAD, `pass ${id}`) });
    for (const reviews of [[at(DUPLICATE_IDS[0]), at(DUPLICATE_IDS[1])], [at(DUPLICATE_IDS[1]), at(DUPLICATE_IDS[0])]]) {
      assert.match(findPrNotices({ number: 1220, headSha: HEAD, reviews })[0], new RegExp(`the latest \\(${DUPLICATE_IDS[1]},`));
    }
  });

  it("omits the clause rather than guessing when a body is empty", () => {
    const violation = findPrViolations(duplicatePr(["", ""])).find((v) => v.startsWith("I1"));
    assert.doesNotMatch(violation, /bodies are identical|bodies differ/);
  });

  it("does not perturb the I1 fingerprint the baseline suppresses on", () => {
    // violationFingerprint harvests every 6+ digit token out of the message, so
    // a count or account id in the classification clause would change an I1
    // fingerprint and silently void its baseline entry.
    const identical = findPrViolations(duplicatePr([canonicalBody(), canonicalBody()])).find((v) =>
      v.startsWith("I1"),
    );
    const bodiless = findPrViolations(duplicatePr(["", ""])).find((v) => v.startsWith("I1"));

    assert.equal(violationFingerprint(identical), "I1:1220:ff1c72db:5124949902,5124950225");
    assert.equal(violationFingerprint(identical), violationFingerprint(bodiless));
  });
});

describe("countedFindingKeys", () => {
  // Must agree with the merge gate on what a review raised, or supersedesBlocker
  // can exempt an approval the gate would still hold (BLO-25764). Each shape is
  // one where the two used to disagree, plus controls on either side.
  const gateKeys = (body) =>
    new Set((extractAllyReportedFindingRefs(body) ?? []).map(({ severity, index }) => `${severity} ${index}`));
  const upTo = (n) => new Set(Array.from({ length: n }, (_, i) => `important ${i + 1}`));

  for (const [shape, body, expected] of [
    ["a bold bucket beside a smaller heading bucket", "### Important Issues (1)\n**Important Issues (3)**", 3],
    ["a blockquoted bucket beside a smaller heading bucket", "### Important Issues (1)\n> Important Issues (4)", 4],
    ["a list-marker bucket beside a smaller heading bucket", "### Important Issues (1)\n- Important Issues (5)", 5],
    ["a heading without the word Issues", "### Important findings (2)", 0],
    ["a bucket heading indented one space", " ### Important Issues (2)", 2],
    ["a bucket heading indented three spaces", "   ### Important Issues (2)", 2],
    ["a bucket heading indented four spaces (code)", "    ### Important Issues (2)", 0],
    ["a bucket inside a closed fence", "```\n### Important Issues (2)\n```", 2],
    ["a bucket after an unclosed fence", "```\n### Important Issues (2)", 2],
    ["a structured verdict bucket", verdictBody({ critical: 0, important: 2, suggestions: 0 }), 2],
    ["a bounded prose count", "### Important Issues (9999999999999)", 1000],
  ]) {
    it(`matches the merge gate on ${shape}`, () => {
      assert.deepEqual(gateKeys(body), upTo(expected), "gate fixture drifted");
      assert.deepEqual(countedFindingKeys(body), upTo(expected));
    });
  }
});

describe("retiredFindingKeys", () => {
  // Must agree with the merge gate on which ledger entries retire a finding, or
  // supersedesBlocker can exempt an approval the gate would still hold
  // (BLO-25764). A hyphenated verb that only begins with a retiring one is the
  // shape the two used to disagree on.
  const PRIOR = "e3e84e2644aacaf68a0ad61eeb513882b7ee35b3";
  const gateKeys = (body) =>
    new Set(
      extractAllyPriorFindingDispositions(body)
        .filter(({ shortSha, kind }) => kind === "retires" && PRIOR.startsWith(shortSha))
        .map(({ severity, index }) => `${severity} ${index}`),
    );
  const entry = (verb, separator = "—") =>
    `### Prior Findings Dispositioned (1)\n- **prior:e3e84e2 important 1** ${separator} ${verb} ${separator} reason`;

  it("reads a structured retirement ledger like the merge gate", () => {
    const body = verdictBody(
      { critical: 0, important: 0, suggestions: 0 },
      "",
      [{ head: PRIOR, severity: "important", index: 1, verb: "fixed" }],
    );
    const expected = new Set(["important 1"]);
    assert.deepEqual(
      new Set(
        extractAllyPriorFindingDispositions(body)
          .filter(({ shortSha, kind }) => kind === "retires" && PRIOR.startsWith(shortSha))
          .map(({ severity, index }) => `${severity} ${index}`),
      ),
      expected,
    );
    assert.deepEqual(retiredFindingKeys(body, PRIOR), expected);
  });

  const line = entry("fixed").split("\n")[1];
  for (const [shape, body, retires] of [
    ["a plain entry (control)", entry("fixed"), true],
    ["an entry inside a closed backtick fence", `\`\`\`\n${line}\n\`\`\``, false],
    ["an entry inside a closed tilde fence", `~~~\n${line}\n~~~`, false],
    ["an entry inside an md-tagged fence", `\`\`\`md\n${line}\n\`\`\``, false],
    ["an entry after an unclosed fence", `\`\`\`\n${line}`, false],
    ["an entry after a closed fence (control)", `\`\`\`\nx\n\`\`\`\n${line}`, true],
  ]) {
    it(`matches the merge gate on ${shape}`, () => {
      const expected = retires ? new Set(["important 1"]) : new Set();
      assert.deepEqual(gateKeys(body), expected, "gate fixture drifted");
      assert.deepEqual(retiredFindingKeys(body, PRIOR), expected);
    });
  }

  for (const separator of ["—", "–", "-"]) {
    for (const [verb, retires] of [
      ["fixed", true],
      ["no-longer-applicable", true],
      ["fixed-upstream", false],
      ["no-longer-applicable-here", false],
      ["still-present", false],
      ["deferred", false],
      ["partially-fixed", false],
      ["fixedx", false],
    ]) {
      it(`matches the merge gate on \`${verb}\` with a ${JSON.stringify(separator)} separator`, () => {
        const expected = retires ? new Set(["important 1"]) : new Set();
        const body = entry(verb, separator);
        assert.deepEqual(gateKeys(body), expected, "gate fixture drifted");
        assert.deepEqual(retiredFindingKeys(body, PRIOR), expected);
      });
    }
  }
});

describe("duplicateBodyAcrossIdentities", () => {
  const at = (id, uid, body) => ({ id, user: { id: uid }, body });

  it("fires on one body under two user IDs", () => {
    assert.equal(
      duplicateBodyAcrossIdentities([at(1, 290875700, "same"), at(2, 296676656, "same")]),
      true,
    );
  });

  it("fires when the two bodies differ only in surrounding whitespace", () => {
    const body = `## Ally — Consolidated PR Review\nReviewed head: ${"a".repeat(40)}`;
    for (const variant of [`${body}\n`, `${body}  `, `\n${body}`, `\n  ${body}\n\n`]) {
      assert.equal(
        duplicateBodyAcrossIdentities([at(1, 290875700, body), at(2, 296676656, variant)]),
        true,
        `expected a duplicate-submission finding for variant ${JSON.stringify(variant)}`,
      );
    }
  });

  it("does not fire when the bodies differ in substance", () => {
    assert.equal(
      duplicateBodyAcrossIdentities([at(1, 290875700, "app"), at(2, 296676656, "user")]),
      false,
    );
  });

  it("does not fire when the same identity repeats a body", () => {
    assert.equal(
      duplicateBodyAcrossIdentities([at(1, 290875700, "same"), at(2, 290875700, "same")]),
      false,
    );
  });

  it("tolerates empty and single-element sets", () => {
    assert.equal(duplicateBodyAcrossIdentities([]), false);
    assert.equal(duplicateBodyAcrossIdentities(undefined), false);
    assert.equal(duplicateBodyAcrossIdentities([at(1, 290875700, "solo")]), false);
  });

  it("does not classify bodiless reviews as a duplicate verdict", () => {
    for (const empty of [null, "", undefined, "   ", "\n\n", "\t "]) {
      assert.equal(
        duplicateBodyAcrossIdentities([
          at(1, 290875700, empty),
          at(2, 296676656, empty),
        ]),
        false,
        `expected no duplicate-submission finding for body ${JSON.stringify(empty)}`,
      );
    }
  });
});

// The App+seat two-review shape R4 (BLO-24056) retired. Every test below
// builds from it, so every case here is a prohibited submission: the question
// each asks is only *which* violations the guard reports for it, and whether
// the App-lane checks still land when a seat review is also present.
//
// This block used to assert the pair as the required protected-merge shape,
// and its passing tests were titled as acceptance of it ("keeps genuinely
// different App/User write-ups valid"). Those titles were the readable
// statement of BLO-22916's root cause — they are what a future run would grep
// and re-derive "submit under both to be safe" from — so they are deleted
// rather than kept green behind a filter that hid the I6 the guard now emits.
describe("submissions carrying both an App review and a User seat review", () => {
  it("rejects a byte-identical body submitted under both credentials", () => {
    const body = `## Ally — Consolidated PR Review\nReviewed head: ${HEAD}\n\n### Critical Issues (0)\n### Important Issues (0)\n`;
    const reviews = appAndSeatReviews({ body }, { body });
    const violations = findPrViolations({ number: 1176, headSha: HEAD, reviews });

    assert.equal(reviews[0].body, reviews[1].body);
    assert.notEqual(reviews[0].user.id, reviews[1].user.id);
    assert.match(
      violations.find((v) => v.startsWith("I1")) ?? "",
      /the same body submitted under two credentials/,
    );
  });

  it("rejects bodies differing only in surrounding whitespace under both credentials", () => {
    const body = `## Ally — Consolidated PR Review\nReviewed head: ${HEAD}\n\n### Critical Issues (0)\n### Important Issues (0)\n`;

    for (const variant of [`${body}\n`, `${body}  `, `\n${body}`, `\n  ${body}\n\n`]) {
      const reviews = appAndSeatReviews({ body }, { body: variant });
      const context = `variant ${JSON.stringify(variant)}`;

      assert.notEqual(reviews[0].body, reviews[1].body, `${context} must not be byte-identical`);
      assert.match(
        findPrViolations({ number: 1176, headSha: HEAD, reviews }).find((v) =>
          v.startsWith("I1"),
        ) ?? "",
        /one verdict, posted twice/,
        context,
      );
    }
  });

  // Was "does not require an App-style attestation in the User-seat body",
  // asserting this exact shape produced no violation. That is BLO-22916
  // Defect 2 stated as a requirement, and it is why the five content-free
  // seat approvals passed the guard. R4 retired the seat verdict, so the
  // shape is now rejected outright.
  it("rejects a User-seat body carrying no attestation", () => {
    const reviews = appAndSeatReviews({}, { body: "Approved after reviewing this change." });

    assert.deepEqual(
      findPrViolations({ number: 1131, headSha: HEAD, reviews }).filter((v) => v.startsWith("I6")),
      [
        "I6 PR #1131 @ff1c72db: Ally User seat review 12 is APPROVED — the User seat (uid 296676656) never submits a verdict (R4, BLO-24056); only the App (uid 290875700) may carry one",
      ],
    );
  });

  it("rejects an extra operative retry instead of collapsing it", () => {
    const [app, user] = appAndSeatReviews();
    const reviews = [app, user, { ...user, id: 13 }];
    const violations = findPrViolations({ number: 1193, headSha: HEAD, reviews });

    assert.match(
      violations.find((v) => v.startsWith("I1")) ?? "",
      /^I1 PR #1193 @ff1c72db: 2 operative Ally User seat reviews/,
    );
  });

  it("rejects a lookalike identity even when it carries the User-seat ID", () => {
    const [app, user] = appAndSeatReviews();
    const reviews = [app, { ...user, user: { login: "blockcast-ally", id: ALLY_USER_REVIEWER_ID } }];
    const violations = findPrViolations({ number: 1194, headSha: HEAD, reviews });

    assert.deepEqual(operativeAllyReviews(reviews, HEAD, "seat"), []);
    assert.equal(violations.filter((v) => v.startsWith("I1")).length, 0);
  });

  it("rejects a canonical login with an unexpected immutable ID", () => {
    const [app, user] = appAndSeatReviews();
    const reviews = [
      app,
      { ...user, user: { login: ALLY_USER_REVIEWER_LOGIN, id: 42, type: "User" } },
    ];
    const violations = findPrViolations({ number: 1195, headSha: HEAD, reviews });

    assert.equal(violations.filter((v) => v.startsWith("I1")).length, 0);
    assert.equal(violations.filter((v) => v.startsWith("I5")).length, 1);
  });

  it("reports an unexpected immutable App ID at the runtime guard", () => {
    const [app, user] = appAndSeatReviews();
    const reviews = [
      { ...app, user: { login: ALLY_APP_REVIEWER_LOGIN, id: 42, type: "Bot" } },
      user,
    ];
    const violations = findPrViolations({ number: 1199, headSha: HEAD, reviews });

    assert.equal(violations.filter((v) => v.startsWith("I5")).length, 1);
    assert.match(violations.find((v) => v.startsWith("I5")) ?? "", /Ally App review 11 uses the canonical login\/type/);
  });

  it("reports an unexpected immutable User-seat ID at the runtime guard", () => {
    const [app, user] = appAndSeatReviews();
    const reviews = [
      app,
      { ...user, user: { login: ALLY_USER_REVIEWER_LOGIN, id: 42, type: "User" } },
    ];
    const violations = findPrViolations({ number: 1200, headSha: HEAD, reviews });

    assert.equal(violations.filter((v) => v.startsWith("I5")).length, 1);
    assert.match(violations.find((v) => v.startsWith("I5")) ?? "", /Ally User seat review 12 uses the canonical login\/type/);
  });

  it("rejects a seat submission regardless of the state it carries", () => {
    const [app, user] = appAndSeatReviews({}, { state: "COMMENTED" });
    const reviews = [app, user];
    const violations = findPrViolations({ number: 1196, headSha: HEAD, reviews });

    assert.deepEqual(violations, [
      "I6 PR #1196 @ff1c72db: Ally User seat review 12 is COMMENTED — the User seat (uid 296676656) never submits a verdict (R4, BLO-24056); only the App (uid 290875700) may carry one",
    ]);
  });

  it("still reports the App attestation defects when a seat review is present", () => {
    const [app, user] = appAndSeatReviews({ body: "Approved without an attestation." });
    const reviews = [app, user];
    const violations = findPrViolations({ number: 1197, headSha: HEAD, reviews });

    assert.equal(violations.filter((v) => v.startsWith("I1")).length, 0);
    assert.equal(violations.filter((v) => v.startsWith("I2d")).length, 1);
    assert.equal(violations.filter((v) => v.startsWith("I3")).length, 1);
  });

  it("still reports a stale App attestation when a seat review is present", () => {
    const [app, user] = appAndSeatReviews({ body: `## Ally — Consolidated PR Review\nReviewed head: ${OTHER}` });
    const reviews = [app, user];
    const violations = findPrViolations({ number: 1198, headSha: HEAD, reviews });

    assert.equal(violations.filter((v) => v.startsWith("I1")).length, 0);
    assert.equal(violations.filter((v) => v.startsWith("I3")).length, 1);
  });
});

describe("I2d — APPROVED with no attestation line", () => {
  it("fires on the #1114 shape: a short APPROVED that attests nothing", () => {
    const reviews = [
      review({
        id: 4879433972,
        state: "APPROVED",
        body: "Approved the current CI head. The implementation is unchanged; this head only retriggers checks.",
      }),
    ];
    const violations = findPrViolations({ number: 1114, headSha: HEAD, reviews });
    assert.equal(violations.filter((v) => v.startsWith("I2d")).length, 1);
  });

  it("does not fire on an APPROVED that does attest the head", () => {
    const reviews = [review({ id: 1, state: "APPROVED" })];
    assert.deepEqual(
      findPrViolations({ number: 1, headSha: HEAD, reviews }).filter((v) => v.startsWith("I2d")),
      [],
    );
  });

  it("does not fire on a COMMENTED review with no attestation — only an approval claims soundness", () => {
    const reviews = [review({ id: 1, state: "COMMENTED", body: "no attestation here" })];
    assert.deepEqual(
      findPrViolations({ number: 1, headSha: HEAD, reviews }).filter((v) => v.startsWith("I2d")),
      [],
    );
  });
});

describe("I3 — a re-anchored review superseded at the current head", () => {
  // paperclip#2734: 5522968987 approved 3c07bb4d; a push re-anchored it onto
  // b588cce8, and Ally then approved b588cce8 as 5527537503. GitHub reads the
  // reviewer's latest review, so the first one backs nothing — yet it held the
  // guard red, as #2388 and #2698 had until they merged.
  const STALE_ID = 5522968987;
  const FRESH_ID = 5527537503;
  const THIRD = "c".repeat(40);
  const human = { login: "kkroo", is_bot: false };
  const stale = (overrides = {}) =>
    appReview({ id: STALE_ID, submitted_at: "2026-10-14T18:46:10Z", body: canonicalBody(OTHER, "first pass"), ...overrides });
  const fresh = (overrides = {}) =>
    appReview({ id: FRESH_ID, submitted_at: "2026-10-15T03:01:33Z", body: canonicalBody(HEAD, "re-review"), ...overrides });
  const i3 = (violations) => violations.filter((v) => v.startsWith("I3"));

  it("reports it as a notice, not a violation, once a later App approval attests the head", () => {
    const pr = { number: 2734, headSha: HEAD, author: human, reviews: [stale(), fresh()] };
    assert.deepEqual(findPrViolations(pr), []);
    assert.equal(supersedingAttestation(pr.reviews[0], pr.reviews, HEAD)?.id, FRESH_ID);
    assert.ok(
      findPrNotices(pr).some((n) =>
        n.startsWith(
          `PR #2734 @ff1c72db: Ally App review ${STALE_ID} attests head b3a240ec but GitHub re-anchored it onto ff1c72db; the later review ${FRESH_ID} (APPROVED)`,
        ),
      ),
    );
  });

  it("control: without the later review the same stale approval is fatal", () => {
    const pr = { number: 2734, headSha: HEAD, author: human, reviews: [stale()] };
    assert.match(i3(findPrViolations(pr))[0] ?? "", new RegExp(`review ${STALE_ID} attests head b3a240ec`));
  });

  it("stays fatal when the stale review is the latest submission", () => {
    // Read later than the attesting review, it is what GitHub reads.
    const pr = {
      number: 2734,
      headSha: HEAD,
      author: human,
      reviews: [fresh({ submitted_at: "2026-10-14T18:46:10Z" }), stale({ submitted_at: "2026-10-15T03:01:33Z" })],
    };
    assert.equal(i3(findPrViolations(pr)).length, 1);
  });

  it("stays fatal when the later review attests some other head", () => {
    const pr = { number: 2734, headSha: HEAD, author: human, reviews: [stale(), fresh({ body: canonicalBody(THIRD, "re-review") })] };
    assert.equal(i3(findPrViolations(pr)).length, 2);
  });

  it("stays fatal when the only later pass is COMMENTED, which leaves the stale approval standing", () => {
    const pr = { number: 2734, headSha: HEAD, author: human, reviews: [stale(), fresh({ state: "COMMENTED" })] };
    assert.match(i3(findPrViolations(pr))[0] ?? "", new RegExp(`review ${STALE_ID} attests head`));
  });

  it("is superseded by a later CHANGES_REQUESTED, which GitHub reads instead", () => {
    // I2f judges this pair on its own terms; only I3 is in question here.
    const pr = {
      number: 2734,
      headSha: HEAD,
      author: human,
      reviews: [stale(), fresh({ state: "CHANGES_REQUESTED", body: canonicalBody(HEAD, "### Critical Issues (1)\n- boom") })],
    };
    assert.deepEqual(i3(findPrViolations(pr)), []);
  });

  it("lets a later COMMENTED pass supersede a stale COMMENTED one, which carries no decision", () => {
    // App-authored, so a clean COMMENTED self-review is the only verdict
    // available and I4 exempts both.
    const pr = {
      number: 2734,
      headSha: HEAD,
      author: { login: "allyblockcast[bot]", is_bot: true },
      reviews: [stale({ state: "COMMENTED" }), fresh({ state: "COMMENTED" })],
    };
    assert.deepEqual(findPrViolations(pr), []);
  });

  for (const [why, later] of [
    ["is not canonical", () => fresh({ body: `${canonicalBody(HEAD, "re-review")}\n## Ally — Consolidated PR Review\n` })],
    ["was dismissed", () => fresh({ state: "DISMISSED" })],
    ["came from the User seat", () => seatReview({ id: FRESH_ID, submitted_at: "2026-10-15T03:01:33Z", body: canonicalBody(HEAD, "re-review") })],
  ]) {
    it(`does not let a later review supersede it when that review ${why}`, () => {
      const pr = { number: 2734, headSha: HEAD, author: human, reviews: [stale(), later()] };
      assert.ok(i3(findPrViolations(pr)).some((v) => v.includes(`review ${STALE_ID} attests head b3a240ec`)));
    });
  }

  // A stale review that carries no decision accepts any later state, so these
  // two isolate the operative-at-this-head filter from the decision rule.
  for (const [why, later] of [
    ["was dismissed", () => fresh({ state: "DISMISSED" })],
    ["is recorded against another commit", () => fresh({ commit_id: THIRD })],
  ]) {
    it(`does not let a later review supersede a COMMENTED stale review when that review ${why}`, () => {
      const pr = { number: 2734, headSha: HEAD, author: human, reviews: [stale({ state: "COMMENTED" }), later()] };
      assert.ok(i3(findPrViolations(pr)).some((v) => v.includes(`review ${STALE_ID} attests head b3a240ec`)));
    });
  }

  it("never excuses a non-canonical stale body", () => {
    const pr = {
      number: 2734,
      headSha: HEAD,
      author: human,
      reviews: [stale({ body: `${canonicalBody(OTHER, "first pass")}\n## Ally — Consolidated PR Review\n` }), fresh()],
    };
    assert.deepEqual(i3(findPrViolations(pr)), [
      `I3 PR #2734 @ff1c72db: Ally App review ${STALE_ID} is not canonical — expected one consolidated-review heading and one Reviewed head attestation`,
    ]);
  });
});

describe("assertHeadSha", () => {
  it("passes a well-formed 40-hex head", () => {
    const row = { number: 1, headRefOid: HEAD };
    assert.equal(assertHeadSha(row, "o/r"), row);
  });

  for (const bad of [undefined, null, "", "not-a-sha", HEAD.slice(0, 39), HEAD.toUpperCase()]) {
    it(`throws on ${JSON.stringify(bad)} rather than asserting nothing`, () => {
      assert.throws(() => assertHeadSha({ number: 7, headRefOid: bad }, "o/r"), /no usable headRefOid/);
    });
  }

  it("names the PR so the failure is actionable", () => {
    assert.throws(() => assertHeadSha({ number: 42, headRefOid: null }, "o/r"), /o\/r#42/);
  });
});

describe("assertMergeStateFetched", () => {
  // An absent key reaches prDormancy as unresolved and, on an idle PR, defers
  // its findings: the fail-OPEN direction. The values GitHub actually returns
  // for "not computed yet" must still pass through to tier 3.
  for (const state of ["", null, "UNKNOWN", "CLEAN"]) {
    it(`passes a fetched ${JSON.stringify(state)}`, () => {
      const row = { number: 1, mergeStateStatus: state };
      assert.equal(assertMergeStateFetched(row, "o/r"), row);
    });
  }

  it("throws on a row that lost the key, naming the PR", () => {
    assert.throws(() => assertMergeStateFetched({ number: 42, headRefOid: HEAD }, "o/r"), /no mergeStateStatus key for o\/r#42/);
  });
});

describe("a falsy head would otherwise silently pass a maximal violation", () => {
  it("finds every invariant broken at the real head", () => {
    const reviews = [
      review({ id: 1, state: "APPROVED", body: `Reviewed head: ${OTHER}\n### Critical Issues (3)\n- boom` }),
      review({ id: 2, state: "COMMENTED", body: `Reviewed head: ${HEAD}\n### Important Issues (1)\n- boom` }),
    ];
    assert.ok(findPrViolations({ number: 9, headSha: HEAD, reviews }).length >= 4);
  });

  it("finds nothing at all when the head is falsy — which is why assertHeadSha exists", () => {
    const reviews = [
      review({ id: 1, state: "APPROVED", body: `Reviewed head: ${OTHER}\n### Critical Issues (3)\n- boom` }),
      review({ id: 2, state: "COMMENTED", body: `Reviewed head: ${HEAD}\n### Important Issues (1)\n- boom` }),
    ];
    for (const head of [undefined, null, ""]) {
      assert.deepEqual(findPrViolations({ number: 9, headSha: head, reviews }), []);
    }
  });
});

const REAL_I1_1525 =
  "I1 PR #1525 @05325ee7: 2 operative Ally App reviews (COMMENTED/5043498525, COMMENTED/5059936287) — expected at most 1 in the app lane";
const REAL_I3_1525 =
  "I3 PR #1525 @05325ee7: Ally App review 5059936287 is not canonical — expected one consolidated-review heading and one Reviewed head attestation";

function entry(overrides = {}) {
  return {
    fingerprint: "I1:1525:05325ee7:5043498525,5059936287",
    pr: 1525,
    issue: "PEN-2847",
    note: "known",
    ...overrides,
  };
}

describe("violationFingerprint", () => {
  it("pins code, PR, head and review IDs", () => {
    assert.equal(violationFingerprint(REAL_I1_1525), "I1:1525:05325ee7:5043498525,5059936287");
    assert.equal(violationFingerprint(REAL_I3_1525), "I3:1525:05325ee7:5059936287");
  });

  it("ignores the prose, so rewording a message does not move it out from under its baseline", () => {
    const reworded = REAL_I1_1525.replace(
      "— expected at most 1 in the app lane",
      "— only one operative review is permitted per lane, see BLO-19778",
    );
    assert.equal(violationFingerprint(reworded), violationFingerprint(REAL_I1_1525));
  });

  it("changes when the PR is pushed to, so a baselined PR coming back to life is re-audited", () => {
    const pushed = REAL_I1_1525.replace("@05325ee7", "@deadbeef");
    assert.notEqual(violationFingerprint(pushed), violationFingerprint(REAL_I1_1525));
  });

  it("changes when a third review joins the same head, so an escalation is not suppressed", () => {
    const escalated = REAL_I1_1525.replace(
      "2 operative Ally App reviews (COMMENTED/5043498525, COMMENTED/5059936287)",
      "3 operative Ally App reviews (COMMENTED/5043498525, COMMENTED/5059936287, COMMENTED/5099999999)",
    );
    assert.notEqual(violationFingerprint(escalated), violationFingerprint(REAL_I1_1525));
  });

  it("distinguishes invariants and PRs that otherwise share a head", () => {
    assert.notEqual(violationFingerprint(REAL_I1_1525), violationFingerprint(REAL_I3_1525));
    assert.notEqual(
      violationFingerprint(REAL_I1_1525),
      violationFingerprint(REAL_I1_1525.replace("PR #1525", "PR #1526")),
    );
  });

  it("is stable across the real violation shapes this guard emits", () => {
    const reviews = [
      appReview({ id: 4911401804, state: "COMMENTED", body: canonicalBody() }),
      appReview({ id: 4913256943, state: "COMMENTED", body: "no heading, no attestation" }),
    ];
    const fingerprints = findPrViolations({ number: 1316, headSha: HEAD, reviews }).map(
      violationFingerprint,
    );
    assert.equal(new Set(fingerprints).size, fingerprints.length, "every violation gets a distinct key");
    for (const fingerprint of fingerprints) {
      assert.match(fingerprint, /^I[0-9a-z]+:1316:[0-9a-f]{8}:[\d,]+$/);
    }
  });
});

describe("parseBaseline", () => {
  it("accepts a well-formed document", () => {
    assert.deepEqual(parseBaseline(JSON.stringify({ entries: [entry()] })), [entry()]);
  });

  it("accepts an empty baseline — the state this guard should converge to", () => {
    assert.deepEqual(parseBaseline({ entries: [] }), []);
  });

  it("rejects a document with no entries array rather than treating it as empty", () => {
    for (const doc of [{}, { entries: null }, { entries: {} }]) {
      assert.throws(() => parseBaseline(doc), /must contain an "entries" array/);
    }
  });

  it("rejects invalid JSON", () => {
    assert.throws(() => parseBaseline("{nope"), /is not valid JSON/);
  });

  for (const field of ["fingerprint", "note", "issue"]) {
    it(`requires a non-empty ${field} so every suppression is attributable`, () => {
      assert.throws(
        () => parseBaseline({ entries: [entry({ [field]: "  " })] }),
        new RegExp(`needs a non-empty "${field}"`),
      );
      assert.throws(
        () => parseBaseline({ entries: [entry({ [field]: undefined })] }),
        new RegExp(`needs a non-empty "${field}"`),
      );
    });
  }

  it("requires an integer pr", () => {
    assert.throws(() => parseBaseline({ entries: [entry({ pr: "1525" })] }), /needs an integer "pr"/);
  });

  it("rejects a malformed fingerprint instead of letting it match nothing forever", () => {
    for (const fingerprint of ["I1:1525", "nonsense", "I1:1525:zzzz:1", "I1::05325ee7:1"]) {
      assert.throws(
        () => parseBaseline({ entries: [entry({ fingerprint })] }),
        /malformed "fingerprint"/,
      );
    }
  });

  it("rejects an entry whose pr disagrees with its fingerprint", () => {
    assert.throws(
      () => parseBaseline({ entries: [entry({ pr: 1304 })] }),
      /fingerprint names PR #1525 but "pr" says 1304/,
    );
  });

  it("rejects duplicate fingerprints", () => {
    assert.throws(() => parseBaseline({ entries: [entry(), entry()] }), /repeats fingerprint/);
  });
});

describe("applyBaseline", () => {
  it("suppresses a baselined violation", () => {
    const { failing, suppressed } = applyBaseline([REAL_I1_1525], [entry()]);
    assert.deepEqual(failing, []);
    assert.equal(suppressed.length, 1);
    assert.equal(suppressed[0].entry.issue, "PEN-2847");
  });

  it("fails a violation that is not baselined — the whole point of the ratchet", () => {
    const { failing } = applyBaseline([REAL_I1_1525, REAL_I3_1525], [entry()]);
    assert.equal(failing.length, 1);
    assert.equal(failing[0].violation, REAL_I3_1525);
    assert.equal(failing[0].fingerprint, "I3:1525:05325ee7:5059936287");
  });

  it("does not let a baselined PR suppress a different violation on itself", () => {
    const newFinding =
      "I2a PR #1525 @05325ee7: Ally App review 5043498525 is APPROVED but its body reports a Critical/Important finding";
    assert.equal(applyBaseline([newFinding], [entry()]).failing.length, 1);
  });

  it("does not let a baselined PR suppress the same violation on another PR", () => {
    const elsewhere = REAL_I1_1525.replace("PR #1525", "PR #1600");
    assert.equal(applyBaseline([elsewhere], [entry()]).failing.length, 1);
  });

  it("re-fails a baselined violation once the PR is pushed to", () => {
    const pushed = REAL_I1_1525.replace("@05325ee7", "@0a1b2c3d");
    assert.equal(applyBaseline([pushed], [entry()]).failing.length, 1);
  });

  it("with an empty baseline every violation fails, exactly as before the ratchet", () => {
    const { failing } = applyBaseline([REAL_I1_1525, REAL_I3_1525], []);
    assert.equal(failing.length, 2);
  });

  it("reports an entry that matches nothing without failing the run", () => {
    const { failing, staleEntries } = applyBaseline([], [entry()]);
    assert.deepEqual(failing, []);
    assert.equal(staleEntries.length, 1);
    assert.equal(staleEntries[0].pr, 1525);
  });

  it("treats a clean repo with a clean baseline as a pass", () => {
    assert.deepEqual(applyBaseline([], []), { failing: [], suppressed: [], staleEntries: [] });
  });
});

describe("the committed baseline", () => {
  const raw = readFileSync(
    new URL("./ally-review-consistency-baseline.json", import.meta.url),
    "utf8",
  );

  it("parses under the same validation the guard applies at runtime", () => {
    assert.ok(Array.isArray(parseBaseline(raw)));
  });

  it("is empty, and an empty baseline suppresses nothing", () => {
    // The six founding entries self-expired by head movement and were pruned in
    // PEN-2847. The property that matters is that emptying the file did not turn
    // the ratchet off: feed it the exact set it used to suppress and every one
    // must now fail. Asserting only `length === 0` would pass just as well if
    // `applyBaseline` had been broken into suppressing everything.
    const measured = [
      REAL_I1_1525,
      REAL_I3_1525,
      "I1 PR #1360 @6a7e86b8: 2 operative Ally App reviews (COMMENTED/5002830694, COMMENTED/5003133252) — expected at most 1 in the app lane",
      "I1 PR #1316 @0110ccd1: 2 operative Ally App reviews (COMMENTED/4911401804, COMMENTED/4913256943) — expected at most 1 in the app lane",
      "I3 PR #1316 @0110ccd1: Ally App review 4913256943 is not canonical — expected one consolidated-review heading and one Reviewed head attestation",
      "I1 PR #1304 @61360b5a: 2 operative Ally App reviews (COMMENTED/5062643059, COMMENTED/5062648138) — expected at most 1 in the app lane",
    ];
    const entries = parseBaseline(raw);
    assert.equal(entries.length, 0);
    const { failing, suppressed, staleEntries } = applyBaseline(measured, entries);
    assert.equal(failing.length, measured.length, "an empty baseline must suppress nothing");
    assert.deepEqual(suppressed, []);
    assert.deepEqual(staleEntries, [], "no entry left to go stale");
  });

  it("still fails on a new violation alongside a baselined set", () => {
    // Pinned to an explicit entry list, not the committed file, so this keeps
    // testing the ratchet after the committed baseline was emptied.
    const withNewFinding = [
      REAL_I1_1525,
      "I1 PR #1601 @abcdef12: 2 operative Ally App reviews (COMMENTED/5111111111, COMMENTED/5222222222) — expected at most 1 in the app lane",
    ];
    const { failing, suppressed } = applyBaseline(withNewFinding, [entry()]);
    assert.equal(suppressed.length, 1, "the baselined one is still suppressed");
    assert.equal(failing.length, 1);
    assert.match(failing[0].violation, /PR #1601/);
  });
});

describe("prDormancy", () => {
  it("defers a conflicting PR — GitHub will not merge from DIRTY", () => {
    assert.equal(prDormancy({ number: 1, mergeStateStatus: "DIRTY" }), "merge state DIRTY");
  });

  it("defers a draft PR", () => {
    assert.equal(prDormancy({ number: 1, isDraft: true, mergeStateStatus: "CLEAN" }), "draft");
  });

  for (const state of ["CLEAN", "BEHIND", "UNSTABLE", "BLOCKED"]) {
    it(`keeps ${state} live — it can still reach master`, () => {
      assert.equal(prDormancy({ number: 1, mergeStateStatus: state }), null);
    });
  }

  // The fail-closed edge. mergeStateStatus is computed lazily server-side and
  // GitHub extends the enum without notice, so anything unrecognised, absent or
  // malformed has to stay in scope. An allow-list would have dropped the 5 of 121
  // PRs sitting at UNKNOWN on 2026-09-20 straight out of the audit.
  for (const [label, pr] of [
    ["UNKNOWN", { number: 1, mergeStateStatus: "UNKNOWN" }],
    ["a state added after this was written", { number: 1, mergeStateStatus: "SOME_NEW_STATE" }],
    ["a missing field", { number: 1 }],
    ["an explicit null", { number: 1, mergeStateStatus: null }],
    ["a non-boolean isDraft", { number: 1, isDraft: "yes", mergeStateStatus: "CLEAN" }],
  ]) {
    it(`treats ${label} as live rather than dropping it from the audit`, () => {
      assert.equal(prDormancy(pr), null);
    });
  }

  // "" is a member of UNRESOLVED_MERGE_STATES on purpose, and membership is what
  // routes an unresolved state into tier 3. Without this case dropping "" from
  // the set passed every test.
  it("reads an idle PR whose state is \"\" as untouched, like UNKNOWN", () => {
    const updatedAt = new Date(Date.now() - (MAX_IDLE_DAYS + 6) * 86_400_000).toISOString();
    assert.match(prDormancy({ number: 1, mergeStateStatus: "", updatedAt }), /^untouched for \d+d, merge state unresolved$/);
  });
});

describe("assertLiveScopeNonVacuous", () => {
  it("throws when every open PR classified unmergeable", () => {
    // "Green because it stopped checking" is the outcome PEN-2847 calls worse
    // than the permanent red it replaced, so this is a throw, not a warning.
    const allDormant = [
      { number: 1, mergeStateStatus: "DIRTY" },
      { number: 2, isDraft: true },
    ];
    assert.throws(() => assertLiveScopeNonVacuous(allDormant, "o/r"), /scoping bug, not a clean repo/);
  });

  it("carries the classification histogram in the throw", () => {
    // `main` asserts before it logs the scope summary, so the vacuous case —
    // the single scenario that summary was added to illuminate — is the one
    // scenario it never reaches. Without the counts in the message the operator
    // is told the scope collapsed but not which clause swallowed the
    // population.
    const allDormant = [
      { number: 1, mergeStateStatus: "DIRTY" },
      { number: 2, isDraft: true },
    ];
    assert.throws(() => assertLiveScopeNonVacuous(allDormant, "o/r"), (e) => {
      assert.match(e.message, /dormant by \[.*merge state DIRTY 1.*\]/);
      assert.match(e.message, /dormant by \[.*draft 1.*\]/);
      assert.match(e.message, /merge states \[.*DIRTY 1.*\]/);
      return true;
    });
  });

  it("names every field the classifier reads in its remediation hint", () => {
    // The hint tells the operator which fetched fields to check. `updatedAt`
    // became a third dormancy input and was missing from it, so the one field
    // most likely to be dropped was the one the message did not mention.
    const allDormant = [{ number: 1, mergeStateStatus: "DIRTY" }];
    assert.throws(() => assertLiveScopeNonVacuous(allDormant, "o/r"), (e) => {
      for (const field of ["isDraft", "mergeStateStatus", "updatedAt"]) {
        assert.ok(e.message.includes(field), `hint must name ${field}`);
      }
      return true;
    });
  });

  it("passes when at least one PR could merge", () => {
    const mixed = [
      { number: 1, mergeStateStatus: "DIRTY" },
      { number: 2, mergeStateStatus: "CLEAN" },
    ];
    assert.doesNotThrow(() => assertLiveScopeNonVacuous(mixed, "o/r"));
  });

  it("does not fire when every open PR is an explicit draft (BLO-48423)", () => {
    const allDrafts = [
      { number: 1, isDraft: true, mergeStateStatus: "CLEAN" },
      { number: 2, isDraft: true, mergeStateStatus: "BEHIND" },
    ];
    assert.doesNotThrow(() => assertLiveScopeNonVacuous(allDrafts, "o/r"));
  });

  it("still fires when isDraft is missing, not true", () => {
    // A dropped field must not read as an all-draft queue.
    const fieldDropped = [{ number: 1, mergeStateStatus: "DIRTY", isDraft: undefined }];
    assert.throws(() => assertLiveScopeNonVacuous(fieldDropped, "o/r"), /scoping bug/);
  });

  it("does not fire on a repo with no open PRs at all", () => {
    assert.doesNotThrow(() => assertLiveScopeNonVacuous([], "o/r"));
    assert.doesNotThrow(() => assertLiveScopeNonVacuous(undefined, "o/r"));
  });
});

describe("partitionByMergeEligibility", () => {
  const finding = (pr) => ({
    violation: `I1 PR #${pr} @abcdef12: 2 operative Ally App reviews (COMMENTED/5111111111, COMMENTED/5222222222)`,
    fingerprint: `I1:${pr}:abcdef12:5111111111,5222222222`,
  });

  it("defers a finding on a conflicting PR and keeps one on a mergeable PR failing", () => {
    const { failing, deferred } = partitionByMergeEligibility(
      [finding(1220), finding(1757)],
      [
        { number: 1220, mergeStateStatus: "DIRTY" },
        { number: 1757, mergeStateStatus: "CLEAN" },
      ],
    );
    assert.equal(failing.length, 1);
    assert.match(failing[0].violation, /PR #1757/);
    assert.equal(deferred.length, 1);
    assert.match(deferred[0].violation, /PR #1220/);
    assert.equal(deferred[0].reason, "merge state DIRTY");
  });

  it("keeps a finding failing when its PR cannot be resolved", () => {
    // Unparseable number, or a PR missing from the fetched set. "I could not tell
    // whether this matters" must not read as "this does not matter".
    const { failing, deferred } = partitionByMergeEligibility(
      [finding(9999), { violation: "mangled", fingerprint: "?:?:?:" }],
      [{ number: 1220, mergeStateStatus: "DIRTY" }],
    );
    assert.equal(failing.length, 2);
    assert.deepEqual(deferred, []);
  });

  it("does not deferral-launder a finding whose PR later becomes mergeable", () => {
    // The bounded-exposure claim: the same finding on the same head returns to
    // failing as soon as GitHub stops blocking the merge, with no push required.
    const prs = [{ number: 1220, mergeStateStatus: "DIRTY" }];
    assert.equal(partitionByMergeEligibility([finding(1220)], prs).deferred.length, 1);
    prs[0].mergeStateStatus = "CLEAN";
    assert.equal(partitionByMergeEligibility([finding(1220)], prs).failing.length, 1);
  });

  it("passes an empty finding set through untouched", () => {
    assert.deepEqual(partitionByMergeEligibility([], []), { failing: [], deferred: [] });
  });
});

/**
 * Peer review of #1721 at 97b4ddd1 — this reader counted verdict blocks over
 * the raw body while the gate counts them over fence-stripped text.
 *
 * Same body, different verdict across two of the four readers the PR's central
 * invariant names. It fires first on a review that quotes the template inside a
 * fence, which is the likeliest shape for a review *of this feature* — the same
 * self-referential trigger the block's own line anchoring exists for.
 */
describe("BLO-32695 — a fenced example of the marker is not a second block", () => {
  const block = (head) =>
    `<!-- ally-verdict:1\n{"head":"${head}","findings":{"critical":0,"important":0}}\n-->`;
  const body = (...rest) =>
    [block(HEAD), "", "## Ally — Consolidated PR Review", `Reviewed head: ${HEAD}`, ...rest].join("\n");

  it("reads the head through a fenced quote of the marker", () => {
    assert.equal(attestedHead(body("As emitted:", "", "```markdown", block(HEAD), "```")), HEAD);
  });

  it("control: a real second block is still unreadable", () => {
    // Without this the test above passes for a reader that stopped counting.
    assert.equal(attestedHead(body("", block(HEAD))), null);
  });

  it("control: a fenced opener alone does not mint a truncated-payload red", () => {
    // openers > blocks is the fail-closed branch; stripping fences has to move
    // both counts together or it trades one divergence for another.
    assert.equal(attestedHead(body("```markdown", "<!-- ally-verdict:1 {", "```")), HEAD);
  });

  it("reads the head through a tilde fence and through a longer backtick run", () => {
    // The case above pinned ``` only, so every other CommonMark fence the gate
    // handles stayed a divergence: this reader saw blocks=2 where the gate saw
    // one quoted example.
    for (const [open, close] of [
      ["~~~", "~~~"],
      ["````markdown", "````"],
    ]) {
      assert.equal(attestedHead(body("As emitted:", "", open, block(HEAD), close)), HEAD, open);
    }
  });

  it("only a same-char run at least as long closes a fence", () => {
    // Fence-length and fence-char matching are the halves a delimiter widening
    // leaves behind: if ``` closed a ```` fence, or ~~~ closed a ``` one, the
    // quoted block after it would re-appear as a second block.
    for (const [open, inner, close] of [
      ["````markdown", "```", "````"],
      ["```markdown", "~~~", "```"],
    ]) {
      assert.equal(
        attestedHead(body("As emitted:", "", open, block(HEAD), inner, block(HEAD), close)),
        HEAD,
        open,
      );
    }
  });

  it("an inline backtick span does not open a phantom fence", () => {
    // CommonMark bars a backtick from a backtick fence's info string. Without
    // that rule this line opens a fence that never closes, blanking the rest of
    // the body — so the second block goes unseen and an unreadable body reads
    // `ok`. Same assertion as the real-second-block control because the harm is
    // masking exactly that.
    assert.equal(attestedHead(body("``` `example` is prose, not a fence opener", block(HEAD))), null);
  });

  // Ally, #1721 at 068806d6, Important 1. JS's `.` excludes U+2028/U+2029 and
  // Python's does not, so with a bare `.` this opener skipped a fence the
  // sweep's FENCE_OPEN_PATTERN opened: the quoted block counted as a second
  // block here, the head went unreadable, and the sweep read it as attested and
  // never re-requested the review that would clear the red. The info string is
  // `[^\n]*` at both JS sites now.
  it("opens a fence whose info string carries U+2028, as the sweep does", () => {
    assert.equal(attestedHead(body("As emitted:", "", "```markdown\u2028x", block(HEAD), "```")), HEAD);
  });

  it("control: the same fence with a plain info string also opens", () => {
    // Pins that the assertion above turns on the character, not the fixture.
    assert.equal(attestedHead(body("As emitted:", "", "```markdown x", block(HEAD), "```")), HEAD);
  });
});

// Ally, #1721 at 1bc85198, Important 1 + Suggestion 1. The rule, not the
// instances.
//
// Every pattern in the two JS readers is a markdown line-structure reader over
// the same review bodies, and U+2028 reaches them through TWO doors:
//
//   flag axis  JS's `m` makes `^`/`$` stop at `\r`, U+2028 and U+2029 as well
//              as `\n`, where Python's re.MULTILINE and CommonMark recognise
//              only `\n`.
//   dot axis   JS's `.` excludes `\r`, U+2028 and U+2029, where Python's
//              excludes only `\n` -- so a bare `.` diverges with no `m`
//              anywhere (Ally, #1721 at 068806d6, Important 1).
//
// `\r` is normalised away at entry by reviewBody/reviewText, so U+2028/U+2029
// are what is left. Either door opens the same deadlock this row exists to
// close, in the silent direction.
//
// Pinned as a rule because the previous pass fixed the attestation pattern
// alone and left thirteen siblings, four of which drive these cross-checks --
// enumerating the instances you have seen guarantees a next round. The dot axis
// is the proof: the flag scan below read green over a live instance of it for a
// whole cycle, because a scan is only a rule over the axis it reads.
//
// Reach, so the next reader does not have to infer it: the flag scan sees a
// quoted flags argument and a regex-literal suffix; the dot scan sees a regex
// literal bound to a name and a String.raw template. Neither sees an inline
// regex passed straight to a call, and neither sees a third axis nobody has
// named yet. Mirrors TestPatternCharacterClassesAreAsciiOnly in
// .github/scripts/test_sweep_stalled_ally_reviews.py, which pins the same kind
// of rule on the Python side for re.ASCII.
describe("BLO-32695 -- no reader pattern may treat U+2028/U+2029 as a line break", () => {
  // Both construction forms: a quoted flags argument to `new RegExp`, and the
  // suffix of a regex literal.
  // Ally, #1721 at 068806d6, Suggestion 1. The literal-form boundary carries
  // `}` and `:` so `{re:/^a$/im}` is seen, not just the space-separated
  // `{ re: /^a$/im }`. Kept as an explicit terminator set rather than
  // `(?![dgimsuvy])`: that negative form also matches inside a path like
  // `server/dist/...`, which costs false clusters for no extra reach.
  const flagClusters = (source) =>
    source.split("\n").flatMap((line, i) =>
      [/"([dgimsuvy]+)"/g, /\/([dgimsuvy]+)(?=[\s;,)\].}:]|$)/g].flatMap((re) => {
        re.lastIndex = 0;
        const out = [];
        let m;
        while ((m = re.exec(line)) !== null) out.push({ line: i + 1, flags: m[1], text: line.trim() });
        return out;
      }),
    );

  // A floor, not an exact count: an exact count churns on every unrelated
  // regex, while a floor still fails if the scan stops matching -- which is the
  // way every source-text guard dies. Real counts at this head are 18 and 11.
  for (const [rel, floor] of [
    ["../server/src/services/ally-review-detection.ts", 12],
    ["./check-ally-review-consistency.mjs", 8],
  ]) {
    it(`carries no \`m\` flag in ${rel}`, () => {
      const clusters = flagClusters(readFileSync(new URL(rel, import.meta.url), "utf8"));
      assert.ok(
        clusters.length >= floor,
        `the flag scan found ${clusters.length} clusters in ${rel}, under the ${floor} floor -- the scan broke rather than the file getting cleaner`,
      );
      assert.deepEqual(
        clusters.filter((c) => c.flags.includes("m")).map((c) => `${rel}:${c.line}: ${c.text}`),
        [],
      );
    });
  }

  it("control: the scan sees an `m` in both construction forms", () => {
    // Without this the assertions above pass on a scan that matches nothing,
    // and so does the whole rule. The third row pins that a flag cluster
    // without `m` is reported but not flagged.
    const injected = [
      'const A = new RegExp(String.raw`^a`, "gim");',
      "const B = /^b$/im;",
      "const C = /^c$/i;",
      "const D = {re:/^d$/im};",
    ].join("\n");
    assert.deepEqual(flagClusters(injected).map((c) => c.flags), ["gim", "im", "i", "im"]);
  });

  // Ally, #1721 at 068806d6, Important 1. The flag scan above is one axis of
  // the rule and cannot reach the other: JS's `.` excludes U+2028/U+2029 where
  // Python's `.` excludes only `\n`, so a bare `.` in a line-structure pattern
  // re-opens the identical gate-red/sweep-satisfied deadlock with no `m`
  // anywhere. The scan above read green over a live instance of it
  // (FENCE_DELIMITER_PATTERN / FENCE_OPEN_RE) while its comment claimed to fail
  // for "a shape nobody has written yet".
  //
  // Reach, stated rather than implied: this scans regex literals bound to a
  // name, including one on the line after its `=`, and String.raw templates,
  // including multi-line ones. That is how every named pattern in both files
  // is declared. It runs over the whole source rather than line by line,
  // because a line split cannot see a literal whose `=` is on the line above
  // (Ally, #1721 at b8322735, Important 2); `\n` is excluded from the literal
  // body instead. An inline regex passed straight to a call -- `.replace(
  // /\r\n?/g, ...)` -- is NOT covered. That is deliberate: those are not line-
  // structure readers, and widening to every `/.../ ` in the source means
  // parsing JS to tell a regex from a division.
  const bareDotSites = (source) => {
    const lines = source.split("\n");
    return [
      /=\s*(\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+\/)/g,
      /String\.raw`((?:[^`\\]|\\.)*)`/g,
    ].flatMap((re) => {
      const out = [];
      for (const m of source.matchAll(re)) {
        // `${...}` first: its body is a JS expression, not regex source, so
        // the dot in `COUNTED_SEVERITIES.join("|")` is not a wildcard. The
        // interpolated constants are themselves String.raw templates and
        // are scanned where they are declared, so dropping the hole here
        // loses no coverage (pinned by the attestation-fragment control
        // below, which fails if one is a quoted string again). Then strip
        // escapes, then character classes:
        // what survives is a wildcard `.`, while `\.` and `[.)]` are
        // literal dots and fine.
        const wildcards = m[1]
          .replace(/\$\{[^}]*\}/g, "")
          .replace(/\\./g, "")
          .replace(/\[(?:[^\]\\]|\\.)*\]/g, "");
        if (!wildcards.includes(".")) continue;
        // The line the pattern itself starts on, not the `=` before it.
        const line = source.slice(0, m.index + m[0].indexOf(m[1])).split("\n").length;
        out.push({ line, text: lines[line - 1].trim() });
      }
      return out;
    });
  };

  for (const rel of [
    "../server/src/services/ally-review-detection.ts",
    "./check-ally-review-consistency.mjs",
  ]) {
    it(`uses no wildcard \`.\` in a named pattern in ${rel}`, () => {
      assert.deepEqual(
        bareDotSites(readFileSync(new URL(rel, import.meta.url), "utf8")).map(
          (c) => `${rel}:${c.line}: ${c.text}`,
        ),
        [],
      );
    });
  }

  // The fence opener is the one pattern that exists in a THIRD JS reader of the
  // same review bodies -- packages/adapter-utils/src/github-review-attestation.ts,
  // whose own comment says it mirrors ally-review-detection.ts. A whole-file dot
  // scan over that file would false-positive on its URL and argv regexes, where
  // `.` is correct, so the mirror is pinned directly instead: all three sources
  // byte-identical. Without this, fixing the two readers this row scopes would
  // silently break the mirror the third one claims.
  it("the fence opener is byte-identical across all three JS readers", () => {
    const sources = [
      ["../server/src/services/ally-review-detection.ts", "FENCE_DELIMITER_PATTERN"],
      ["./check-ally-review-consistency.mjs", "FENCE_OPEN_RE"],
      ["../packages/adapter-utils/src/github-review-attestation.ts", "FENCE_DELIMITER_PATTERN"],
    ].map(([rel, name]) => {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      const m = new RegExp(`const ${name} = (/.*/);`).exec(src);
      assert.ok(m, `${name} not found in ${rel} -- the scan broke, not the file`);
      return `${rel}: ${m[1]}`;
    });
    const [first] = sources;
    for (const s of sources) {
      assert.equal(
        s.replace(/^[^:]*: /, ""),
        first.replace(/^[^:]*: /, ""),
        `fence openers diverged:\n${sources.join("\n")}`,
      );
    }
    // Positive control: the shape this rule asks for, so the assertion above
    // cannot pass on three readers that agreed on a bare `.`.
    assert.match(first, /\(\[\^\\n\]\*\)\$\/$/);
  });

  // Ally, #1721 at b8322735, Important 2. Three named patterns in the two
  // scanned files put the literal on the line after its `=`, and BLOCKING_SECTION_RE
  // is the in-file precedent for `[^\n]*`. A line-split scan cannot see any of
  // them, so the injection runs against the real declarations, not a fixture.
  it("control: the dot scan sees a literal declared on the line after its `=`", () => {
    for (const [rel, name, from, to] of [
      ["./check-ally-review-consistency.mjs", "BLOCKING_SECTION_RE", "[^\\n]*", "."],
      ["../server/src/services/ally-review-detection.ts", "UNCOUNTED_FINDINGS_HEADING_REGEX", "[ \\t]+", ".+"],
    ]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      const decl = new RegExp(`const ${name} =\\n[^\\n]*\\n`).exec(src);
      assert.ok(decl, `${name} is no longer split across two lines in ${rel} -- re-aim this control`);
      const injected = src.replace(decl[0], decl[0].replace(from, to));
      assert.notEqual(injected, src, `${from} not found in ${name} -- the injection is a no-op`);
      const line = src.slice(0, decl.index).split("\n").length + 1;
      assert.deepEqual(
        bareDotSites(injected).map((c) => `${rel}:${c.line}`),
        [`${rel}:${line}`],
        `a wildcard \`.\` injected into ${name} was not reported`,
      );
    }
  });

  // Ally, #1721 at 1aaf72ac, Important 1. The attestation reader is composed
  // from named fragments, and two of them were quoted strings, which neither
  // scan form reaches. A wildcard there is fail-OPEN: an unattested review goes
  // to not_evaluated instead of red. So each fragment, and the pattern that
  // composes them, gets a dot injected into its real declaration.
  it("control: the dot scan sees every fragment of the attestation pattern", () => {
    const rel = "../server/src/services/ally-review-detection.ts";
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    for (const [name, from, to] of [
      ["MARKDOWN_EMPHASIS_RUN", "{0,3}", ".{0,3}"],
      ["ATTESTATION_WRAPPER_RUN", "{0,6}", ".{0,6}"],
      ["REVIEWED_HEAD_ATTESTATION_PATTERN", "reviewed head:", "reviewed.head:"],
    ]) {
      const decl = new RegExp("const " + name + " = (?:new RegExp\\(\\n[ \\t]*)?String\\.raw`[^\\n]*").exec(src);
      assert.ok(decl, `${name} is not declared as a String.raw template in ${rel}, so the dot scan cannot see it`);
      const injected = src.replace(decl[0], decl[0].replace(from, to));
      assert.notEqual(injected, src, `${from} not found in ${name} -- the injection is a no-op`);
      const line = src.slice(0, decl.index + decl[0].lastIndexOf("String.raw")).split("\n").length;
      assert.deepEqual(
        bareDotSites(injected).map((c) => `${rel}:${c.line}`),
        [`${rel}:${line}`],
        `a wildcard \`.\` injected into ${name} was not reported`,
      );
    }
  });

  it("control: the dot scan catches both construction forms and spares literal dots", () => {
    // No floor is possible here -- the correct count is zero -- so the scan's
    // liveness has to be pinned by injection instead. Rows 3-5 are the ways a
    // naive `includes(".")` would fire on a pattern that is already correct.
    const caught = (src) => bareDotSites(src).length;
    assert.equal(caught("const A = /^a.*$/;"), 1, "regex literal");
    assert.equal(caught('const B = new RegExp(String.raw`^b.+$`, "g");'), 1, "String.raw");
    assert.equal(caught("const C = /^c\\.d$/;"), 0, "escaped dot is a literal");
    assert.equal(caught("const D = /^[.]e$/;"), 0, "dot in a character class is a literal");
    assert.equal(caught("const E = /^f[^\\n]*$/;"), 0, "the shape this rule asks for");
    assert.equal(caught("const H =\n  /^h.*$/;"), 1, "a literal on the line after its `=`");
    assert.equal(
      caught("const F = new RegExp(String.raw`^g${SEVERITIES.join(\"|\")}$`);"),
      0,
      "a dot inside `${}` is JS, not regex source",
    );
    assert.equal(
      caught("const G = new RegExp(String.raw`^h${X}.*$`);"),
      1,
      "the `${}` hole does not blind the scan to a wildcard beside it",
    );
  });

  // Moving the scan to the whole source made `\n` load-bearing in the literal
  // body: a JS regex literal cannot carry a raw newline, so without that
  // exclusion a `/` that never closes on its own line runs on until it finds
  // one further down and swallows whatever lies between. Measured: with the
  // exclusion removed, all other assertions in this file -- including the
  // real-source injections above -- still pass, so nothing else pins it.
  //
  // Both directions are asserted because the mutation fails both ways, and the
  // first is the silent one: the runaway match consumes the genuine wildcard
  // below it and the scan reports nothing at all.
  it("control: the literal body stops at a newline, both directions", () => {
    const sites = (src) => bareDotSites(src).map((c) => c.text);

    // Dangerous direction -- a real bare dot goes UNREPORTED.
    assert.deepEqual(
      sites('const A = /a\nconst B = "x";\nconst C = /^c.d$/;'),
      ["const C = /^c.d$/;"],
      "an unclosed `/` above must not swallow the wildcard below it",
    );

    // Noisy direction -- a span that is not a regex literal at all is reported.
    assert.deepEqual(
      sites('const A = /start\nconst B = ".";\nconst C = /end/;'),
      [],
      "a match must not span lines to manufacture a literal",
    );
  });
});

describe("prDormancy — unresolved merge state falls back to the activity clock", () => {
  // 2026-09-26T23:28:32Z, the last run measured on PEN-2847.
  const NOW = Date.parse("2026-09-26T23:28:32Z");
  const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();

  // The regression this clause exists for. PR #1220 was last touched
  // 2026-09-06 and nothing about it changed for the rest of the month, yet its
  // verdict alternated across ten consecutive hourly runs on 2026-09-26 as
  // mergeStateStatus flipped DIRTY <-> UNKNOWN underneath the guard:
  //   16:31Z defer, 17:29Z fail, 18:34Z defer, 19:27Z fail, 20:29Z defer,
  //   21:28Z defer, 22:29Z fail, 23:28Z defer.
  // The verdict has to follow the PR, not the phase of GitHub's cache.
  it("gives an untouched PR the same verdict in both cache phases", () => {
    const untouched = { number: 1220, updatedAt: "2026-09-06T10:04:38Z" };
    const reported = prDormancy({ ...untouched, mergeStateStatus: "DIRTY" }, NOW);
    const unresolved = prDormancy({ ...untouched, mergeStateStatus: "UNKNOWN" }, NOW);

    assert.ok(reported !== null, "DIRTY phase must defer");
    assert.ok(
      unresolved !== null,
      "UNKNOWN phase must defer too — otherwise the guard oscillates on an unchanged PR",
    );
    assert.equal(reported === null, unresolved === null);
    assert.match(unresolved, /untouched for 20d/);
  });

  // The other half of the same invariant: an unresolved state on a PR someone is
  // still working on stays fatal. All 49 UNKNOWN PRs measured on 2026-09-26 had
  // been touched within 7 days, so this is the common case, and PR #1962 —
  // 4 competing approvals, UNKNOWN, touched the previous day — must keep failing.
  it("keeps a recently-touched PR live even when GitHub reports nothing", () => {
    for (const d of [0, 1, 7, MAX_IDLE_DAYS - 1, MAX_IDLE_DAYS]) {
      assert.equal(
        prDormancy({ number: 1962, mergeStateStatus: "UNKNOWN", updatedAt: daysAgo(d) }, NOW),
        null,
        `a PR touched ${d}d ago must stay in the audit`,
      );
    }
    assert.ok(
      prDormancy({ number: 1962, mergeStateStatus: "UNKNOWN", updatedAt: daysAgo(MAX_IDLE_DAYS + 0.01) }, NOW),
      "strictly beyond the window defers",
    );
  });

  // The no-weakening guarantee. A state GitHub reported is a state we trust, so
  // age can never demote a PR GitHub would merge from. Measured 2026-09-26: of
  // the 15 open PRs idle >14d, 13 were DIRTY but one was BEHIND and one
  // UNSTABLE — both merge-capable, and both must stay fatal however old.
  for (const state of ["CLEAN", "BEHIND", "UNSTABLE", "BLOCKED"]) {
    it(`never demotes a ${state} PR on age alone`, () => {
      assert.equal(
        prDormancy({ number: 1, mergeStateStatus: state, updatedAt: daysAgo(365) }, NOW),
        null,
      );
    });
  }

  // A state added to the enum after this was written is still a state we were
  // told, so it is trusted as live regardless of age — same fail-closed reflex
  // as the deny-list above.
  it("trusts an unrecognised state as live even when the PR is ancient", () => {
    assert.equal(
      prDormancy({ number: 1, mergeStateStatus: "SOME_NEW_STATE", updatedAt: daysAgo(365) }, NOW),
      null,
    );
  });

  // Absence of evidence keeps the finding fatal: the fallback needs a real
  // timestamp before it will defer anything.
  for (const [label, updatedAt] of [
    ["a missing updatedAt", undefined],
    ["an explicit null", null],
    ["an unparseable timestamp", "not-a-date"],
    ["an empty string", ""],
  ]) {
    it(`keeps a PR with ${label} live rather than deferring it`, () => {
      assert.equal(prDormancy({ number: 1, mergeStateStatus: "UNKNOWN", updatedAt }, NOW), null);
      assert.equal(idleDays({ number: 1, updatedAt }, NOW), null);
    });
  }

  it("still defers a draft ahead of every other test", () => {
    assert.equal(
      prDormancy({ number: 1, isDraft: true, mergeStateStatus: "UNKNOWN", updatedAt: daysAgo(99) }, NOW),
      "draft",
    );
  });

  it("partitions a stale unresolved PR into deferred, not failing", () => {
    const finding = {
      violation: "I1 PR #1220 @a9ee094a: 2 operative Ally App reviews",
      fingerprint: "I1:1220:a9ee094a:5124949902,5124950225",
    };
    const prs = [{ number: 1220, mergeStateStatus: "UNKNOWN", updatedAt: daysAgo(20) }];
    const { failing, deferred } = partitionByMergeEligibility([finding], prs, NOW);
    assert.deepEqual(failing, []);
    assert.equal(deferred.length, 1);
    assert.match(deferred[0].reason, /untouched for 20d, merge state unresolved/);

    // And it returns to failing the moment the PR is touched — deferral is a
    // demotion with an expiry, not a suppression.
    prs[0].updatedAt = daysAgo(0);
    assert.equal(partitionByMergeEligibility([finding], prs, NOW).failing.length, 1);
  });
});

describe("scopeSummary", () => {
  const NOW = Date.parse("2026-09-26T23:28:32Z");
  const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();

  // The instrument. On a red run the classification counts previously reached
  // stdout nowhere at all, so "deferred nothing because nothing qualified" and
  // "never classified anything" were indistinguishable — which is how a working
  // scope was read as a broken one for a full review cycle on PEN-2847.
  it("reports live/dormant counts even when nothing was deferred", () => {
    const { line, live } = scopeSummary(
      [
        { number: 1, mergeStateStatus: "CLEAN", updatedAt: daysAgo(1) },
        { number: 2, mergeStateStatus: "UNKNOWN", updatedAt: daysAgo(1) },
      ],
      [],
      NOW,
    );
    assert.match(line, /2 live \/ 2 open PR\(s\)/);
    assert.match(line, /dormant by \[none\]/);
    assert.match(line, /0 finding\(s\) deferred/);
    assert.match(line, /CLEAN 1/);
    assert.match(line, /UNKNOWN 1/);
    // Returned so `main` reports the same number it printed rather than taking
    // its own pass over the population.
    assert.equal(live, 2);
  });

  it("breaks the dormant population down by reason", () => {
    const { line, live } = scopeSummary(
      [
        { number: 1, mergeStateStatus: "CLEAN", updatedAt: daysAgo(1) },
        { number: 2, mergeStateStatus: "DIRTY", updatedAt: daysAgo(1) },
        { number: 3, isDraft: true, updatedAt: daysAgo(1) },
        { number: 4, mergeStateStatus: "UNKNOWN", updatedAt: daysAgo(40) },
      ],
      [{ fingerprint: "I1:4:aaaaaaaa:1" }],
      NOW,
    );
    assert.match(line, /1 live \/ 4 open PR\(s\)/);
    assert.match(line, /merge state DIRTY 1/);
    assert.match(line, /draft 1/);
    assert.match(line, /untouched, merge state unresolved 1/);
    assert.match(line, /1 finding\(s\) deferred/);
    assert.equal(live, 1);
  });

  it("names an absent merge state rather than dropping it from the histogram", () => {
    assert.match(scopeSummary([{ number: 1, updatedAt: daysAgo(1) }], [], NOW).line, /\(ABSENT\) 1/);
    assert.match(
      scopeSummary([{ number: 1, mergeStateStatus: null, updatedAt: daysAgo(1) }], [], NOW).line,
      /\(ABSENT\) 1/,
    );
  });

  it("labels an empty-string merge state instead of printing a bare count", () => {
    // `""` is a value UNRESOLVED_MERGE_STATES deliberately recognises, so it
    // reaches the histogram. Under `??` it rendered as `merge states [ 1]` — a
    // count with no label, in the one line whose job is telling "classified
    // nothing" from "nothing to classify".
    const { line } = scopeSummary(
      [
        { number: 1, mergeStateStatus: "", updatedAt: daysAgo(1) },
        { number: 2, mergeStateStatus: "CLEAN", updatedAt: daysAgo(1) },
      ],
      [],
      NOW,
    );
    assert.match(line, /merge states \[(?:\(ABSENT\) 1, CLEAN 1|CLEAN 1, \(ABSENT\) 1)\]/);
    assert.doesNotMatch(line, /merge states \[ /);
  });

  it("survives an empty repo", () => {
    assert.match(scopeSummary([], [], NOW).line, /0 live \/ 0 open PR\(s\)/);
    assert.match(scopeSummary(undefined, undefined, NOW).line, /0 finding\(s\) deferred/);
  });
});

describe("main — reporting on the branch that actually runs", () => {
  const NOW = Date.parse("2026-09-26T23:28:32Z");
  const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();

  // Two operative App reviews at one head => a real I1 violation.
  const conflicted = (number, updatedAt, mergeStateStatus) => ({
    number,
    headSha: HEAD,
    updatedAt,
    mergeStateStatus,
    isDraft: false,
    author: { login: "someone" },
    reviews: [
      appReview({ id: 5124949902, state: "COMMENTED", body: canonicalBody(HEAD, "a") }),
      appReview({ id: 5124950225, state: "COMMENTED", body: canonicalBody(HEAD, "b") }),
    ],
  });

  // assertLiveScopeNonVacuous refuses an audit in which *every* PR is dormant,
  // so every fixture carries a clean live PR alongside the subject — which is
  // also what the real population looks like (1 dormant in 139 on 2026-09-26).
  const cleanLive = {
    number: 9001, headSha: HEAD, updatedAt: daysAgo(1), mergeStateStatus: "CLEAN",
    isDraft: false, author: { login: "someone" },
    reviews: [appReview({ id: 9001, state: "APPROVED" })],
  };

  function run(prs) {
    const out = [];
    const errs = [];
    const exits = [];
    main({
      fetchPrs: () => [cleanLive, ...prs],
      baseline: () => [],
      log: (m) => out.push(String(m)),
      err: (m) => errs.push(String(m)),
      exit: (c) => exits.push(c),
      now: NOW,
      repo: "o/r",
    });
    return { out: out.join("\n"), errs: errs.join("\n"), exits };
  }

  it("prints the liveness-scope summary on a FAILING run", () => {
    // The whole point. This guard has been red on effectively every scheduled
    // run, and the classification counts used to be emitted only in the pass
    // message — so the one branch anybody ever read carried no evidence of what
    // the scope had done. A reader seeing `deferred = 0` could not tell a
    // working scope from one that had stopped classifying.
    const { out, errs, exits } = run([conflicted(1962, daysAgo(1), "UNKNOWN")]);
    assert.deepEqual(exits, [1], "a live violation must still exit non-zero");
    assert.match(errs, /guard FAILED/);
    assert.match(out, /Liveness scope: 2 live \/ 2 open PR\(s\)/);
    assert.match(out, /0 finding\(s\) deferred/);
    // `exit` is injected and an injected exit returns, so the failing branch
    // must `return` after it or execution falls through to the pass message.
    // `main` is exported now, which makes a non-terminating exit a supported
    // call shape rather than a test-only artifact — and a failing run that also
    // prints "guard passed" is exactly the untrustworthy output PEN-2847 set
    // out to remove.
    assert.doesNotMatch(out, /guard passed/);
  });

  it("routes the supersession notice through the injected log", () => {
    // It used to go straight to console.log, so `main({ log })` could neither
    // see nor silence it, and every test run leaked real `::notice` workflow
    // commands into the PR CI step that runs this suite.
    const { out } = run([conflicted(1962, daysAgo(1), "UNKNOWN")]);
    assert.match(out, /::notice title=Superseded Ally review at one head::PR #1962 @/);
  });

  it("prints it on a PASSING run too", () => {
    const clean = {
      number: 1, headSha: HEAD, updatedAt: daysAgo(1), mergeStateStatus: "CLEAN",
      isDraft: false, author: { login: "someone" },
      reviews: [appReview({ id: 1, state: "APPROVED" })],
    };
    const { out, exits } = run([clean]);
    assert.deepEqual(exits, []);
    assert.match(out, /Liveness scope: 2 live \/ 2 open PR\(s\)/);
    assert.match(out, /guard passed/);
  });

  // End-to-end form of the oscillation regression: the same untouched PR, the
  // same finding, in both cache phases — the run's exit status must not depend
  // on which phase it sampled.
  it("returns the same verdict for an untouched PR in either cache phase", () => {
    const stale = "2026-09-06T10:04:38Z";
    const dirty = run([conflicted(1220, stale, "DIRTY")]);
    const unknown = run([conflicted(1220, stale, "UNKNOWN")]);

    assert.deepEqual(dirty.exits, [], "DIRTY phase defers");
    assert.deepEqual(
      unknown.exits,
      [],
      "UNKNOWN phase must defer too — a verdict that flips with GitHub's cache is unactionable",
    );
    const deferredCount = (o) => Number(o.match(/(\d+) finding\(s\) deferred/)?.[1]);
    assert.ok(deferredCount(dirty.out) > 0, "the DIRTY phase must actually defer something");
    assert.equal(
      deferredCount(unknown.out),
      deferredCount(dirty.out),
      "both phases must defer the same findings, not merely both exit zero",
    );
  });

  it("still fails a live PR carrying the same conflict", () => {
    // The negative control for the test above: the deferral is about the PR
    // being abandoned, not about the violation being tolerated.
    const { exits, errs } = run([conflicted(1220, daysAgo(1), "UNKNOWN")]);
    assert.deepEqual(exits, [1]);
    assert.match(errs, /PR #1220/);
  });
});

describe("PR_LIST_FIELDS", () => {
  it("fetches every field the classifier reads", () => {
    // prDormancy is fail-closed, so an unfetched field reads as undefined and
    // silently disables a clause instead of erroring. Keep these tied together.
    for (const field of ["isDraft", "mergeStateStatus", "updatedAt", "number", "headRefOid"]) {
      assert.ok(
        PR_LIST_FIELDS.split(",").includes(field),
        `${field} must be fetched or the clause that reads it goes inert`,
      );
    }
  });
});

describe("parseMaxIdleDays", () => {
  it("defaults to 14 only when the variable is unset", () => {
    assert.equal(parseMaxIdleDays(undefined), 14);
    assert.equal(parseMaxIdleDays("7"), 7);
  });

  it("refuses the values that would read every unresolved PR as dormant", () => {
    // "" is what an Actions `env:` bound to an unset variable or input yields.
    for (const raw of ["", "  ", "0", "-1"]) {
      assert.throws(() => parseMaxIdleDays(raw), /ALLY_REVIEW_MAX_IDLE_DAYS/, JSON.stringify(raw));
    }
  });

  it("refuses a non-numeric value rather than silently never deferring", () => {
    assert.throws(() => parseMaxIdleDays("abc"), /ALLY_REVIEW_MAX_IDLE_DAYS/);
  });
});

describe("gh (BLO-48423)", () => {
  it("retries a transient failure instead of failing the run", () => {
    let calls = 0;
    const exec = () => {
      calls += 1;
      if (calls === 1) throw new Error("HTTP 502: Bad Gateway");
      return "ok";
    };
    assert.equal(gh(["pr", "list"], exec, { delayMs: 0 }), "ok");
    assert.equal(calls, 2);
  });

  it("still throws once retries are exhausted", () => {
    let calls = 0;
    const exec = () => {
      calls += 1;
      throw new Error("HTTP 502: Bad Gateway");
    };
    assert.throws(() => gh(["pr", "list"], exec, { delayMs: 0 }), /502/);
    assert.equal(calls, 3);
  });
});

describe("unattested-head strand detector (PEN-5793 done-when #4)", () => {
  // #3452's real numbers: pushed 10:49:39Z, check-suite stamped 10:49:51Z,
  // serviced unaided 14:13:32Z — 3h23m53s later, with this guard green all the
  // way through because the head carried no reviews to audit the shape of.
  const PUSHED = Date.parse("2026-11-06T10:49:51Z");
  const NOW = Date.parse("2026-11-06T14:13:32Z");
  const minutes = (n) => n * 60_000;

  const clockAt = (ms) => () => ({ pushedAtMs: ms });
  const unclockable = (reason = "check-suite read failed: HTTP 403") => () => ({
    pushedAtMs: null,
    reason,
  });

  function openPr(overrides = {}) {
    return {
      number: 3452,
      headSha: HEAD,
      isDraft: false,
      updatedAt: new Date(NOW - minutes(10)).toISOString(),
      mergeStateStatus: "CLEAN",
      author: { login: "someone" },
      reviews: [],
      ...overrides,
    };
  }

  describe("parseStrandThresholdMinutes", () => {
    it("defaults to the measured 30 minutes", () => {
      assert.equal(parseStrandThresholdMinutes(undefined), 30);
      assert.equal(parseStrandThresholdMinutes(""), 30);
      assert.equal(parseStrandThresholdMinutes(null), 30);
    });

    it("honours an explicit override", () => {
      assert.equal(parseStrandThresholdMinutes("45"), 45);
    });

    it("refuses a value that would make the detector never fire", () => {
      for (const bad of ["0", "-5", "soon", "NaN"]) {
        assert.throws(() => parseStrandThresholdMinutes(bad), /positive number of minutes/);
      }
    });
  });

  describe("earliestCheckSuiteCreatedAt", () => {
    it("takes the earliest stamp, not the first line", () => {
      const out = ["2026-11-06T11:20:00Z", "2026-11-06T10:49:51Z", "2026-11-06T12:00:00Z"].join("\n");
      assert.equal(earliestCheckSuiteCreatedAt(out), Date.parse("2026-11-06T10:49:51Z"));
    });

    it("tolerates blank lines and trailing newlines", () => {
      assert.equal(
        earliestCheckSuiteCreatedAt("\n2026-11-06T10:49:51Z\n\n"),
        Date.parse("2026-11-06T10:49:51Z"),
      );
    });

    // Gate polarity: an empty or unparseable read must NOT become "age 0", which
    // would silently place the head under every threshold and report a pass.
    it("returns null rather than a usable instant when nothing parses", () => {
      assert.equal(earliestCheckSuiteCreatedAt(""), null);
      assert.equal(earliestCheckSuiteCreatedAt("not-a-date\nalso-not"), null);
      assert.equal(earliestCheckSuiteCreatedAt(undefined), null);
    });
  });

  describe("isAttestedAtHead", () => {
    it("credits an App review whose BODY attests this head", () => {
      assert.equal(isAttestedAtHead(openPr({ reviews: [appReview({ body: canonicalBody(HEAD) })] })), true);
    });

    // The trap the done-when calls out by name. GitHub re-anchors an APPROVED
    // review's commit_id forward onto the current head on a push, so commit_id
    // is satisfied by a review of a tree that never existed.
    it("does NOT credit a review whose commit_id matches but whose body attests another head", () => {
      const pr = openPr({
        reviews: [appReview({ state: "APPROVED", commit_id: HEAD, body: canonicalBody(OTHER) })],
      });
      assert.equal(pr.reviews[0].commit_id, pr.headSha);
      assert.equal(isAttestedAtHead(pr), false);
    });

    it("does not credit a review carrying no attestation marker at all", () => {
      assert.equal(isAttestedAtHead(openPr({ reviews: [appReview({ body: "lgtm" })] })), false);
    });

    it("does not credit the seat lane", () => {
      assert.equal(isAttestedAtHead(openPr({ reviews: [seatReview({ body: canonicalBody(HEAD) })] })), false);
    });

    it("does not credit an impostor matching the login but not the immutable id", () => {
      const impostor = appReview({ user: { login: "allyblockcast[bot]", id: 1, type: "Bot" } });
      assert.equal(isAttestedAtHead(openPr({ reviews: [impostor] })), false);
    });

    // Fail-closed toward alarming: a head whose only review is unsubmitted has
    // not been reviewed.
    it("does not credit a PENDING review", () => {
      assert.equal(
        isAttestedAtHead(openPr({ reviews: [appReview({ state: "PENDING", body: canonicalBody(HEAD) })] })),
        false,
      );
    });

    // Dismissal retracts the verdict, not the fact that the head was read.
    it("credits a DISMISSED review, which still read this head", () => {
      assert.equal(
        isAttestedAtHead(openPr({ reviews: [appReview({ state: "DISMISSED", body: canonicalBody(HEAD) })] })),
        true,
      );
    });
  });

  describe("attestedHeadsDuring — the K classifier", () => {
    const other = (number, head, at) => ({
      number,
      headSha: head,
      isDraft: false,
      reviews: [appReview({ body: canonicalBody(head), submitted_at: at })],
    });

    it("counts other heads attested inside the window", () => {
      const prs = [
        openPr(),
        other(3454, OTHER, new Date(PUSHED + minutes(30)).toISOString()),
      ];
      assert.equal(attestedHeadsDuring(prs, 3452, PUSHED, NOW), 1);
    });

    it("excludes the stranded PR itself", () => {
      const self = openPr({
        reviews: [appReview({ body: canonicalBody(HEAD), submitted_at: new Date(PUSHED + minutes(5)).toISOString() })],
      });
      assert.equal(attestedHeadsDuring([self], 3452, PUSHED, NOW), 0);
    });

    it("excludes attestations outside the window on either side", () => {
      const prs = [
        other(1, OTHER, new Date(PUSHED - minutes(1)).toISOString()),
        other(2, OTHER, new Date(NOW + minutes(1)).toISOString()),
      ];
      assert.equal(attestedHeadsDuring(prs, 3452, PUSHED, NOW), 0);
    });

    it("counts distinct heads, not reviews", () => {
      const twice = {
        number: 3454,
        headSha: OTHER,
        isDraft: false,
        reviews: [
          appReview({ id: 1, body: canonicalBody(OTHER), submitted_at: new Date(PUSHED + minutes(5)).toISOString() }),
          appReview({ id: 2, body: canonicalBody(OTHER), submitted_at: new Date(PUSHED + minutes(6)).toISOString() }),
        ],
      };
      assert.equal(attestedHeadsDuring([twice], 3452, PUSHED, NOW), 1);
    });

    it("ignores a review with no placeable submitted_at", () => {
      const undated = { number: 3454, headSha: OTHER, isDraft: false, reviews: [appReview({ body: canonicalBody(OTHER) })] };
      assert.equal(attestedHeadsDuring([undated], 3452, PUSHED, NOW), 0);
    });
  });

  describe("findStrands", () => {
    it("reports a non-draft head unattested past the threshold", () => {
      const { strands, unclocked } = findStrands({
        prs: [openPr()],
        clockFor: clockAt(PUSHED),
        now: NOW,
      });
      assert.equal(unclocked.length, 0);
      assert.equal(strands.length, 1);
      assert.equal(strands[0].number, 3452);
      assert.equal(strands[0].ageMs, NOW - PUSHED);
    });

    it("stays silent on a head younger than the threshold", () => {
      const { strands } = findStrands({
        prs: [openPr()],
        clockFor: clockAt(NOW - minutes(29)),
        now: NOW,
      });
      assert.deepEqual(strands, []);
    });

    // Drafts are the ONLY exclusion. In particular a PR carrying no
    // review-request comment is not excluded: at head granularity that would
    // have muted #3452 for its first 71 minutes.
    it("excludes drafts and nothing else", () => {
      const { strands } = findStrands({
        prs: [openPr({ isDraft: true })],
        clockFor: clockAt(PUSHED),
        now: NOW,
      });
      assert.deepEqual(strands, []);
    });

    it("does not clock an attested head at all", () => {
      let clockCalls = 0;
      const { strands } = findStrands({
        prs: [openPr({ reviews: [appReview({ body: canonicalBody(HEAD) })] })],
        clockFor: () => {
          clockCalls += 1;
          return { pushedAtMs: PUSHED };
        },
        now: NOW,
      });
      assert.deepEqual(strands, []);
      assert.equal(clockCalls, 0, "an attested head cannot be a strand, so it needs no clock read");
    });

    // The gate-polarity requirement: an unreadable clock must land on *report*,
    // never on *quiet*. A detector built to catch silence that fails silent
    // reproduces the defect it exists for.
    it("classifies an unclockable head as unclocked rather than passing it", () => {
      const { strands, unclocked } = findStrands({
        prs: [openPr()],
        clockFor: unclockable(),
        now: NOW,
      });
      assert.deepEqual(strands, []);
      assert.equal(unclocked.length, 1);
      assert.equal(unclocked[0].number, 3452);
      assert.match(unclocked[0].reason, /403/);
    });

    it("reports K=0 as a reviewer-wide stall and K>=1 as a single-PR strand", () => {
      const busy = {
        number: 3454,
        headSha: OTHER,
        isDraft: false,
        reviews: [appReview({ body: canonicalBody(OTHER), submitted_at: new Date(PUSHED + minutes(30)).toISOString() })],
      };

      const alone = findStrands({ prs: [openPr()], clockFor: clockAt(PUSHED), now: NOW });
      assert.equal(alone.strands[0].otherHeadsAttested, 0);
      assert.match(formatStrand(alone.strands[0]), /reviewer-wide stall/);

      const skipped = findStrands({ prs: [openPr(), busy], clockFor: clockAt(PUSHED), now: NOW });
      const strand = skipped.strands.find((s) => s.number === 3452);
      assert.equal(strand.otherHeadsAttested, 1);
      assert.match(formatStrand(strand), /single-PR strand/);
    });
  });

  describe("partitionStrandsByDormancy", () => {
    const strand = (number) => ({ number, headSha: OTHER, pushedAtMs: PUSHED, ageMs: NOW - PUSHED });

    it("keeps a strand on a mergeable PR live", () => {
      const { live, dormant } = partitionStrandsByDormancy([strand(3452)], [openPr()], NOW);
      assert.equal(live.length, 1);
      assert.equal(dormant.length, 0);
    });

    it("defers a strand on a conflicting PR and says why", () => {
      const prs = [openPr({ mergeStateStatus: "DIRTY" })];
      const { live, dormant } = partitionStrandsByDormancy([strand(3452)], prs, NOW);
      assert.equal(live.length, 0);
      assert.equal(dormant.length, 1);
      assert.match(dormant[0].reason, /merge state DIRTY/);
      assert.equal(dormant[0].number, 3452, "the strand itself must survive the partition");
    });

    it("defers a strand on a long-idle PR whose merge state GitHub never computed", () => {
      const prs = [
        openPr({
          mergeStateStatus: "UNKNOWN",
          updatedAt: new Date(NOW - (MAX_IDLE_DAYS + 1) * 24 * 60 * minutes(1)).toISOString(),
        }),
      ];
      assert.equal(partitionStrandsByDormancy([strand(3452)], prs, NOW).dormant.length, 1);
    });

    // Polarity control, and the one that matters: a lookup that silently
    // failed must not read as "this one does not matter". Mirrors
    // partitionByMergeEligibility.
    it("keeps a strand LIVE when its PR is not in the list at all", () => {
      const { live, dormant } = partitionStrandsByDormancy([strand(9999)], [openPr()], NOW);
      assert.equal(live.length, 1, "an unresolvable PR must fail loud, not defer");
      assert.equal(dormant.length, 0);
    });

    // Tier 2: the idle window applies ONLY where GitHub reported no usable merge
    // state. A BEHIND/BLOCKED PR is one GitHub would still merge from on a click,
    // with no transition and no run in between, so it stays fatal at any age.
    it("keeps a strand live on a long-idle PR whose merge state GitHub DID compute", () => {
      const ancient = new Date(NOW - (MAX_IDLE_DAYS + 30) * 24 * 60 * minutes(1)).toISOString();
      for (const mergeStateStatus of ["BEHIND", "BLOCKED", "CLEAN", "UNSTABLE"]) {
        const prs = [openPr({ mergeStateStatus, updatedAt: ancient })];
        const { live, dormant } = partitionStrandsByDormancy([strand(3452)], prs, NOW);
        assert.equal(live.length, 1, `${mergeStateStatus} must stay live at any age`);
        assert.equal(dormant.length, 0, `${mergeStateStatus} must not defer`);
      }
    });

    it("handles empty input", () => {
      assert.deepEqual(partitionStrandsByDormancy([], []), { live: [], dormant: [] });
      assert.deepEqual(partitionStrandsByDormancy(undefined, undefined), { live: [], dormant: [] });
    });
  });

  describe("fetchHeadClock", () => {
    it("reads the earliest check-suite stamp", () => {
      const clock = fetchHeadClock("o/r", { headSha: HEAD }, () => "2026-11-06T10:49:51Z\n");
      assert.equal(clock.pushedAtMs, PUSHED);
    });

    it("asks GitHub for the check suites of this exact head", () => {
      const seen = [];
      fetchHeadClock("o/r", { headSha: HEAD }, (args) => {
        seen.push(args);
        return "2026-11-06T10:49:51Z";
      });
      assert.deepEqual(seen[0].slice(0, 2), ["api", `repos/o/r/commits/${HEAD}/check-suites`]);
      assert.ok(seen[0].includes("--paginate"), "must page: a head can carry more suites than one page");
    });

    // A rate-limited 403 is the live failure here: this endpoint sits on a shard
    // this installation measurably exhausted on 2026-11-09.
    it("converts a throwing read into unclocked, never into a pass", () => {
      const clock = fetchHeadClock("o/r", { headSha: HEAD }, () => {
        throw new Error("HTTP 403: API rate limit exceeded\nsecond line");
      });
      assert.equal(clock.pushedAtMs, null);
      assert.match(clock.reason, /check-suite read failed/);
      assert.ok(!clock.reason.includes("second line"), "reason is one line, for an aggregated report");
    });

    it("treats a head with no usable suite stamp as unclocked", () => {
      const clock = fetchHeadClock("o/r", { headSha: HEAD }, () => "");
      assert.equal(clock.pushedAtMs, null);
      assert.match(clock.reason, /no check suite/);
    });
  });

  describe("formatUnclocked", () => {
    // One line for all of them. During a rate-limit window every head reads
    // unclocked at once, and a per-head report emits N findings and no
    // information — the saturated-signal failure done-when #3 is about.
    it("aggregates every unclocked head into a single line with a reason breakdown", () => {
      const line = formatUnclocked([
        { number: 1, headSha: HEAD, reason: "check-suite read failed: HTTP 403" },
        { number: 2, headSha: OTHER, reason: "check-suite read failed: HTTP 403" },
        { number: 3, headSha: OTHER, reason: "no check suite carries a usable created_at" },
      ]);
      assert.equal(line.split("\n").length, 1);
      assert.match(line, /^3 unattested head\(s\) unclocked/);
      assert.match(line, /2x check-suite read failed: HTTP 403/);
      assert.match(line, /1x no check suite carries a usable created_at/);
      assert.match(line, /#1, #2, #3/);
    });
  });

  describe("main — the #3452 regression", () => {
    const cleanLive = {
      number: 9001,
      headSha: HEAD,
      updatedAt: new Date(NOW - 86_400_000).toISOString(),
      mergeStateStatus: "CLEAN",
      isDraft: false,
      author: { login: "someone" },
      reviews: [appReview({ id: 9001, state: "APPROVED" })],
    };

    // An unreviewed head: zero reviews, so the shape audit has nothing to
    // audit. This is exactly #3452 at 13:35Z on 2026-11-06.
    const unreviewed = {
      number: 3452,
      headSha: OTHER,
      updatedAt: new Date(NOW - minutes(60)).toISOString(),
      mergeStateStatus: "CLEAN",
      isDraft: false,
      author: { login: "someone" },
      reviews: [],
    };

    function run(prs, opts = {}) {
      const out = [];
      const errs = [];
      const exits = [];
      main({
        fetchPrs: () => prs,
        fetchClock: () => ({ pushedAtMs: PUSHED }),
        baseline: () => [],
        log: (m) => out.push(String(m)),
        err: (m) => errs.push(String(m)),
        exit: (c) => exits.push(c),
        now: NOW,
        repo: "o/r",
        ...opts,
      });
      return { out: out.join("\n"), errs: errs.join("\n"), exits };
    }

    it("the shape audit alone passes an unreviewed head — the gap this closes", () => {
      assert.deepEqual(findPrViolations(unreviewed), []);
    });

    it("reports the unreviewed head as a strand", () => {
      const { out } = run([cleanLive, unreviewed]);
      assert.match(out, /::warning title=Unattested PR head::#3452/);
      assert.match(out, /unattested for 3h23m/);
    });

    // A strand is a latency condition that resolves itself and carries no
    // fingerprint. Failing on it would turn an hourly auditor into a constant
    // while the dispatch backlog it observes is saturated.
    it("does not fail the run by default", () => {
      const { exits } = run([cleanLive, unreviewed]);
      assert.deepEqual(exits, []);
    });

    it("fails the run when the strand switch is set", () => {
      const { errs, exits } = run([cleanLive, unreviewed], { strandFail: true });
      assert.deepEqual(exits, [1]);
      assert.match(errs, /unattested past 30m/);
    });

    // The dormancy tier is on the FAILING predicate, never on the detector.
    // PEN-5793 measured that a detector-level exclusion (there, the
    // review-request conjunct) would have muted 44-56% of live PRs and the
    // founding incident itself for its first 71 minutes.
    const unreviewedDormant = { ...unreviewed, number: 3453, mergeStateStatus: "DIRTY" };

    it("still REPORTS a strand on a PR GitHub will not merge from", () => {
      const { out } = run([cleanLive, unreviewedDormant]);
      assert.match(out, /::warning title=Unattested PR head on an unmergeable PR::#3453/);
      assert.match(out, /merge state DIRTY/);
      assert.match(out, /1 strand\(s\) \(0 live, 1 dormant\)/);
    });

    it("does not fail on a dormant strand even with the switch set", () => {
      const { exits } = run([cleanLive, unreviewedDormant], { strandFail: true });
      assert.deepEqual(exits, [], "an abandoned never-attested PR must not pin the run red");
    });

    it("fails on the live strand only, and counts only it", () => {
      const { errs, exits } = run([cleanLive, unreviewed, unreviewedDormant], { strandFail: true });
      assert.deepEqual(exits, [1]);
      assert.match(errs, /1 non-draft open head\(s\) unattested past 30m/);
      assert.match(errs, /#3452/);
      assert.doesNotMatch(errs.split("further strand")[0], /#3453/);
      assert.match(errs, /1 further strand\(s\) are reported above/);
    });

    // Suggestion 1 on PR #3816. Promoting the strand arm to failing makes
    // `report` the quiet state, so an unclocked head — the state a lost
    // `checks: read` or a 403 on the shard produces — would silence the arm
    // inside a green run. PEN-5445 gate polarity: no-alarm requires a PRESENT
    // push stamp.
    describe("an unclocked head cannot silence the promoted arm", () => {
      const unclockedRun = (prs, opts = {}) =>
        run(prs, { fetchClock: () => ({ pushedAtMs: null, reason: "check-suite read failed: HTTP 403" }), ...opts });

      it("fails when a LIVE head's age could not be decided", () => {
        const { errs, exits } = unclockedRun([cleanLive, unreviewed], { strandFail: true });
        assert.deepEqual(exits, [1], "an undecidable live head must not read as fine");
        assert.match(errs, /age could not be decided/);
        assert.match(errs, /UNDECIDED, not fine/);
        assert.match(errs, /checks: read/);
      });

      it("reports it as ONE aggregated line, never one per head", () => {
        const second = { ...unreviewed, number: 3455 };
        const { errs } = unclockedRun([cleanLive, unreviewed, second], { strandFail: true });
        assert.equal(errs.match(/unattested head\(s\) unclocked/g).length, 1);
        assert.match(errs, /2 whose age could not be decided/);
      });

      it("does not fail on an unclocked head of a PR GitHub will not merge from", () => {
        const dormantPr = { ...unreviewed, number: 3453, mergeStateStatus: "DIRTY" };
        const { exits } = unclockedRun([cleanLive, dormantPr], { strandFail: true });
        assert.deepEqual(exits, []);
      });

      it("does not print the re-request remedy when nothing is stranded", () => {
        const { errs } = unclockedRun([cleanLive, unreviewed], { strandFail: true });
        assert.doesNotMatch(errs, /re-request a/, "an undecidable head is not a lost trigger");
        assert.doesNotMatch(errs, /NOT baselineable/);
        assert.match(errs, /checks: read/, "the correct remedy must still print");
      });

      it("still does not fail in report mode", () => {
        const { exits } = unclockedRun([cleanLive, unreviewed]);
        assert.deepEqual(exits, []);
      });
    });

    it("tells the reader a strand is not baselineable and names the remedy", () => {
      const { errs } = run([cleanLive, unreviewed], { strandFail: true });
      assert.match(errs, /NOT baselineable/);
      assert.match(errs, /paperclip:review-request/);
    });

    it("prints the detector summary even when nothing is stranded", () => {
      const { out, exits } = run([cleanLive]);
      assert.match(out, /Unattested-head strand detector \(threshold 30m00s\): 0 strand\(s\), 0 unclocked head\(s\)\./);
      assert.deepEqual(exits, []);
    });

    it("reports unclocked heads without failing and without claiming they are fine", () => {
      const { out } = run([cleanLive, unreviewed], {
        fetchClock: () => ({ pushedAtMs: null, reason: "check-suite read failed: HTTP 403" }),
      });
      assert.match(out, /::warning title=Ally strand clock unreadable::1 unattested head\(s\) unclocked/);
      assert.doesNotMatch(out, /::warning title=Unattested PR head/);
    });
  });
});

// The landing routine's 0/0/0 rule (2026-12-06). No gate twin: the gate never
// blocks on Suggestions, so these readers are new rather than mirrored.
describe("reportedSuggestionCount and listedFollowUpCount", () => {
  const zero = { critical: 0, important: 0 };

  it("reads the block's count, and the emitted heading when the block omits it or is absent", () => {
    assert.equal(reportedSuggestionCount(verdictBody({ ...zero, suggestions: 2 })), 2);
    assert.equal(reportedSuggestionCount(verdictBody(zero, "### Suggestions (1)\n")), 1);
    assert.equal(reportedSuggestionCount(canonicalBody(HEAD, "### Suggestions (3)\n")), 3);
    assert.equal(reportedSuggestionCount(canonicalBody(HEAD, "### Suggestions (0)\n")), 0);
  });

  it("takes the larger surface, so a heading the block under-counts still reads open", () => {
    assert.equal(reportedSuggestionCount(verdictBody({ ...zero, suggestions: 0 }, "### Suggestions (2)\n")), 2);
  });

  it("does not count Answered Suggestions, or a quoted, fenced or indented heading", () => {
    for (const extra of [
      "### Answered Suggestions (2)\n",
      "> ### Suggestions (2)\n",
      "```\n### Suggestions (2)\n```\n",
      "    ### Suggestions (2)\n",
    ]) {
      assert.equal(reportedSuggestionCount(verdictBody({ ...zero, suggestions: 0 }, extra)), 0, extra);
    }
  });

  it("returns null for an unreadable block instead of falling back to the prose", () => {
    assert.equal(reportedSuggestionCount(verdictBody({ ...zero, suggestions: "two" }, "### Suggestions (0)\n")), null);
  });

  it("sums Pre-existing Issues and Missed Earlier, and nothing else", () => {
    assert.equal(listedFollowUpCount(canonicalBody(HEAD, "### Pre-existing Issues (2)\n### Missed Earlier (1)\n")), 3);
    assert.equal(listedFollowUpCount(canonicalBody(HEAD, "Pre-existing issues were listed at abc1234.\n")), 0);
    assert.equal(listedFollowUpCount(canonicalBody(HEAD, "### Suggestions (2)\n### Pre-existing Issues (0)\n")), 0);
  });
});
