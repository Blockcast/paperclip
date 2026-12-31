import { CREDENTIAL_VALUE_RES } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { sanitizeRunLogChunkForStorage } from "../services/heartbeat.js";
import { createFeedbackRedactionState, sanitizeFeedbackText } from "../services/feedback-redaction.js";

/**
 * PEN-3139 — run-log transcripts retained vendor credential shapes that the
 * free-text scrub missed.
 *
 * Every fixture below is INVENTED. None is a real credential, and none was
 * copied out of a transcript, a log, or a cluster.
 *
 * Why the existing `heartbeat-run-log.test.ts` fixtures did not catch this:
 * each of them pairs its secret with a secret-*named* carrier
 * (`PAPERCLIP_API_KEY=`, `"refresh_token":`, `--paperclip-api-key=`,
 * `Authorization: Bearer`). The scrub is overwhelmingly name-anchored, so those
 * fixtures exercise the name patterns and assert the pass-through as correct —
 * the same near-miss the PEN-2747 note in `redaction.ts` describes. The carrier
 * that actually leaks is a bare value in prose, which is what an adapter
 * tool-result summary looks like.
 */

const REDACTED = "***REDACTED***";

/** Redaction of the current OS user is a separate control; disable it so these assertions isolate the credential scrub. */
const NO_CURRENT_USER_REDACTION = { enabled: false } as const;

type Shape = {
  readonly label: string;
  /** Invented value carrying the vendor's shape. */
  readonly value: string;
  /**
   * The substring that must not survive. Defaults to `value`. The PEM fixture
   * overrides it: carriers that JSON-escape the value rewrite its newlines, so
   * asserting on the raw multi-line string would pass vacuously while the key
   * body sat in the output untouched.
   */
  readonly probe?: string;
};

const PEM_BODY = "MIIEEXAMPLEfakebody0000000000000000";

const VENDOR_SHAPES: readonly Shape[] = [
  { label: "AWS access key id (AKIA)", value: "AKIAZZZZ0000EXAMPLE9" },
  { label: "AWS STS session key id (ASIA)", value: "ASIAZZZZ0000EXAMPLE9" },
  { label: "Google API key (AIza)", value: "AIzaSyEXAMPLE0000000000000000000000000" },
  {
    label: "Slack bot token (xoxb)",
    // Deliberately NOT Slack's canonical `xoxb-<digits>-<digits>-<alnum>`
    // layout: GitHub push protection matches that structure and rejected the
    // push outright (Slack API Token, this file). Requesting an unblock would
    // file a bypass for a fixture, so the fixture changed instead.
    //
    // This costs the test nothing. `COMMAND_SLACK_TOKEN_RE` keys on the
    // `xox[baprs]-` prefix plus length, not on the digit grouping, so this
    // value exercises exactly the same branch. It is a weaker *visual* likeness
    // of a real Slack token and an identical *discriminator* for the rule under
    // test — and it still contains none of the hint words, so it also keeps
    // proving the prefilter admits on the `xox` hint alone.
    value: "xoxb-EXAMPLE-NOT-REAL-FIXTURE-0000",
  },
  {
    label: "GitHub fine-grained PAT (github_pat_)",
    value: "github_pat_00EXAMPLE0000000000_0000000000000000000000000000EXAMPLE",
  },
  { label: "OpenAI key (sk-)", value: "sk-EXAMPLE0000000000000000000000" },
  { label: "GitHub classic token (ghp_)", value: "ghp_EXAMPLE00000000000000000000000000" },
  {
    label: "JWT",
    value: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJFWEFNUExFIn0.EXAMPLEEXAMPLEsignature",
  },
  {
    label: "PEM private key block",
    value: `-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`,
    probe: PEM_BODY,
  },
];

const probeOf = (shape: Shape) => shape.probe ?? shape.value;

/**
 * Carriers are the shapes a run-log chunk actually takes. None of them puts a
 * secret-shaped *name* next to the value — that is the whole point.
 */
const CARRIERS: ReadonlyArray<{ label: string; build: (value: string) => string }> = [
  {
    // The periodless case. `redactSensitiveText` and `redactCommandText` both
    // short-circuit on a hint gate whose broadest term is `includes(".")`, so a
    // line with no period reaches the matchers only if a hint names the shape.
    // This carrier is what proves BOTH gates admit, not just the pattern list.
    label: "bare in prose, no period",
    build: (value) => `tool result: the configured value is ${value} and that is all`,
  },
  {
    label: "bare in prose, with a period",
    build: (value) => `tool result: the cluster is reachable. the value is ${value} here`,
  },
  {
    // Shape of what the acpx engine forwards: `"<title> (<status>): <summary>"`.
    label: "acpx tool-call summary envelope",
    build: (value) => `Read (completed): file contents were ${value} truncated`,
  },
  {
    // A non-secret-shaped JSON key. The JSON patterns key off the *field name*,
    // so an innocuous name passes the value straight through.
    label: "JSON under a non-secret key",
    build: (value) => `{"detail":"${value.replaceAll("\n", "\\n")}"}`,
  },
];

describe("PEN-3139: run-log storage sanitizer masks vendor credential shapes with no secret-shaped name", () => {
  for (const shape of VENDOR_SHAPES) {
    for (const carrier of CARRIERS) {
      it(`masks ${shape.label} — ${carrier.label}`, () => {
        const chunk = carrier.build(shape.value);
        const probe = probeOf(shape);
        // Guard against a vacuous assertion: the carrier must actually still
        // contain the probe before sanitizing, or `not.toContain` proves nothing.
        expect(chunk).toContain(probe);

        const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

        expect(sanitized).not.toContain(probe);
        expect(sanitized).toContain(REDACTED);
      });
    }
  }

  it("masks the PEM body when the chunk is truncated before the -----END----- footer", () => {
    // `compactRunLogChunk` truncates, so a key body genuinely can be split
    // mid-block. A footer-requiring pattern would pass this leading half through.
    const body = "MIIEEXAMPLEfakebody0000000000000000";
    const chunk = `-----BEGIN RSA PRIVATE KEY-----\n${body}`;

    const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

    expect(sanitized).not.toContain(body);
  });

  /**
   * Ally review finding on PR #1736. The fixture above is a single 35-character
   * body line, which no real key has: PEM bodies wrap at 64 characters, so the
   * final line is a short remainder unless the body is an exact multiple. The
   * old pattern required 16+ chars of every segment, so that remainder — and the
   * `-----END-----` footer after it — stayed in the clear. The single-line
   * fixture is precisely why the suite did not catch it.
   */
  describe("a real key's short final body line", () => {
    const FULL_LINE = "MIIEEXAMPLEfakebodyAAAA0000000000000000000000000000000000000000aa";
    const SHORT_FINAL_LINE = "QUJD=";

    it("masks the short final line and the footer, on real newlines", () => {
      const chunk = `-----BEGIN RSA PRIVATE KEY-----\n${FULL_LINE}\n${SHORT_FINAL_LINE}\n-----END RSA PRIVATE KEY-----`;

      const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

      expect(sanitized).not.toContain(SHORT_FINAL_LINE);
      expect(sanitized).not.toContain(FULL_LINE);
      expect(sanitized).not.toContain("-----END RSA PRIVATE KEY-----");
      expect(sanitized).toContain(REDACTED);
    });

    it("masks the short final line when the block arrives escaped inside a JSON tool result", () => {
      const chunk = `-----BEGIN RSA PRIVATE KEY-----\\n${FULL_LINE}\\n${SHORT_FINAL_LINE}\\n-----END RSA PRIVATE KEY-----`;

      const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

      expect(sanitized).not.toContain(SHORT_FINAL_LINE);
      expect(sanitized).not.toContain("-----END RSA PRIVATE KEY-----");
    });

    it("masks a body whose only line is shorter than the old 16-character floor", () => {
      const chunk = `-----BEGIN PRIVATE KEY-----\n${SHORT_FINAL_LINE}\n-----END PRIVATE KEY-----`;

      const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

      expect(sanitized).not.toContain(SHORT_FINAL_LINE);
    });

    it("masks a truncated key whose final fragment is shorter than the old floor", () => {
      // Ally's second case: `compactRunLogChunk` can cut mid-fragment, leaving a
      // sub-16-character tail that the segment walk used to pass through.
      const fragment = "QUJ";
      const chunk = `-----BEGIN RSA PRIVATE KEY-----\n${FULL_LINE}\n${fragment}`;

      const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

      expect(sanitized).not.toContain(fragment);
    });

    it("masks a truncated short final fragment arriving with escaped newlines", () => {
      const fragment = "QUJ";
      const chunk = `-----BEGIN RSA PRIVATE KEY-----\\n${FULL_LINE}\\n${fragment}`;

      const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

      expect(sanitized).not.toContain(fragment);
    });

    /**
     * The 16+ floor is still load-bearing for the truncated case: with no footer
     * to bound the scan, a body matcher that accepts any base64-ish run would
     * swallow the prose after the block. Widening branch 1 must not cost this.
     */
    it("still stops at ordinary prose after an unterminated block", () => {
      const prose = "the deploy then failed because the node was cordoned";
      const chunk = `-----BEGIN RSA PRIVATE KEY-----\n${FULL_LINE}\n${prose}`;

      const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

      expect(sanitized).not.toContain(FULL_LINE);
      expect(sanitized).toContain(prose);
    });

    it("masks both keys in a chunk carrying two blocks, keeping the prose between them", () => {
      const prose = "and then the second handshake was attempted";
      const chunk =
        `-----BEGIN PRIVATE KEY-----\n${FULL_LINE}\n${SHORT_FINAL_LINE}\n-----END PRIVATE KEY-----\n` +
        `${prose}\n` +
        `-----BEGIN EC PRIVATE KEY-----\n${FULL_LINE}\nZZ=\n-----END EC PRIVATE KEY-----`;

      const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

      expect(sanitized).not.toContain(SHORT_FINAL_LINE);
      expect(sanitized).not.toContain("ZZ=");
      expect(sanitized).not.toContain("-----END EC PRIVATE KEY-----");
      expect(sanitized).toContain(prose);
    });
  });
});

describe("PEN-3139: free-text scrub stays in step with the shared whole-value shape list", () => {
  /**
   * The repo owns three credential-shape lists. `CREDENTIAL_VALUE_RES` is the
   * longest; the free-text list in `command-redaction.ts` was the shortest, and
   * that gap is this finding. Nothing structural keeps them together, so this
   * test does: every shape the shared list recognizes must have a fixture here,
   * and that fixture must be masked on the run-log path.
   *
   * Adding a regex to `CREDENTIAL_VALUE_RES` with no matching fixture fails
   * with the index of the uncovered pattern.
   */
  it("has a fixture for every shape in CREDENTIAL_VALUE_RES, and masks each one", () => {
    const uncovered: string[] = [];

    for (const [index, re] of CREDENTIAL_VALUE_RES.entries()) {
      const matching = VENDOR_SHAPES.filter((shape) => re.test(shape.value.trim()));
      if (matching.length === 0) {
        uncovered.push(`#${index} ${re.source}`);
        continue;
      }
      for (const shape of matching) {
        const chunk = `tool result: the configured value is ${shape.value} and that is all`;
        expect(
          sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []),
          `${shape.label} matches CREDENTIAL_VALUE_RES #${index} but survives the run-log scrub`,
        ).not.toContain(probeOf(shape));
      }
    }

    expect(
      uncovered,
      "CREDENTIAL_VALUE_RES gained a shape with no fixture here. Add the fixture AND an unanchored "
        + "counterpart to command-redaction.ts — a shape in the shared list but not the free-text list "
        + "is exactly the PEN-3139 defect.",
    ).toEqual([]);
  });
});

describe("PEN-3139: widening the free-text scrub does not blank benign identifiers", () => {
  // The #943 review removed length-only redaction from `redaction.ts` because
  // it blanked evidence identifiers. Named shapes must not reintroduce that.
  const BENIGN: ReadonlyArray<[string, string]> = [
    ["a 40-char commit SHA", "9f2b1c4d5e6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c"],
    ["a canonical UUID", "3f8a1e2b-4c5d-6e7f-8a9b-0c1d2e3f4a5b"],
    ["a status slug", "pending_human_merge_review"],
    ["an ordinary sentence", "the pod is Running and the probe returned 200"],
  ];

  for (const [label, value] of BENIGN) {
    it(`leaves ${label} intact`, () => {
      const chunk = `tool result: the cluster is reachable. the value is ${value} here`;

      const sanitized = sanitizeRunLogChunkForStorage(chunk, NO_CURRENT_USER_REDACTION, []);

      expect(sanitized).toContain(value);
    });
  }
});

describe("BLO-67473: serialized input", () => {
  const body = "NOTAREAL0123456789abcdefghijklmn";

  it("run-log storage", () => {
    const line = JSON.stringify({ text: `got\nAIza${body} \u001bghp_${body}` });
    const stored = sanitizeRunLogChunkForStorage(line, { enabled: false }, []);

    expect(stored).not.toContain(body);
    expect(() => JSON.parse(stored)).not.toThrow();
  });

  it("feedback export text, name and URL rules", () => {
    const url = ["postgres://u", `${body}@h/db`].join(":");
    for (const text of [`got\npassword: ${body}`, `got\n${url}`]) {
      const out = sanitizeFeedbackText(JSON.stringify({ text }), createFeedbackRedactionState(), "log", 10_000);
      expect(out).not.toContain(body);
      expect(() => JSON.parse(out)).not.toThrow();
    }
  });

  it("feedback export text", () => {
    const line = JSON.stringify({ text: `got\nghp_${body} \u001bsk-${body}` });
    const out = sanitizeFeedbackText(line, createFeedbackRedactionState(), "log", 10_000);

    expect(out).not.toContain(body);
    expect(() => JSON.parse(out)).not.toThrow();
  });
});

describe("BLO-67473: feedback export", () => {
  const body = "NOTAREAL0123456789abcdefghijklmn";
  const sanitize = (text: string) => sanitizeFeedbackText(text, createFeedbackRedactionState(), "log", 10_000);

  it("plain text holding a literal escape", () => {
    for (const value of [`Authorization: Bearer ${body}`, `ghs_${body}.${body}.${body}`]) {
      expect(sanitize(`got\\n${value}`)).not.toContain(body);
    }
  });

  it("JSON lines and documents", () => {
    const pem = (edge: string) => ["-----", edge, " PRIVATE KEY-----"].join("");
    const lines = [{ text: `got\npassword: ${body}` }, { at: 1798310913000 }, { ok: true }];
    const documents = [
      lines.map((line) => JSON.stringify(line)).join("\n"),
      JSON.stringify(lines, null, 2),
    ];
    for (const out of documents.map(sanitize)) {
      expect(out).not.toContain(body);
      expect(out).not.toContain("1798310913000");
      expect(out).toContain('"ok"');
    }
    expect(sanitize(documents[0]!).split("\n").map((line) => JSON.parse(line))).toHaveLength(3);
    expect(() => JSON.parse(sanitize(documents[1]!))).not.toThrow();

    const split = [pem("BEGIN"), body, pem("END")].map((text) => JSON.stringify({ text })).join("\n");
    expect(sanitize(split)).not.toContain(body);
  });

  it("URL values", () => {
    const url = ["postgres://u", `ab;${body}@db:5432/x`].join(":");
    for (const value of [url, `"${url}"`, `jdbc:${url}`]) {
      for (const text of [`got\\npassword: ${value}`, JSON.stringify({ text: `got\npassword: ${value}` })]) {
        expect(sanitize(text)).not.toContain(body);
      }
    }
    const next = JSON.stringify({ text: `got\nconnectionstring: ${url}\npassword: ${body}` });
    expect(sanitize(next)).not.toContain(body);
    for (const tail of [`${url};password: ${body}`, `redis://h;password = ${body}`]) {
      expect(sanitize(`connectionstring: ${tail}`)).not.toContain(body);
    }
  });

  it("overlapping rules", () => {
    const url = ["postgres://u", `ab;cd/${body}@db:5432/x`].join(":");
    for (const text of [
      `got\\npassword: ${url}`,
      JSON.stringify({ text: `got\npassword: ${url}` }),
      `got\\npassword: secret: ${body}`,
      `jdbc:postgresql://u:authorization = x;${body}`,
      `aaa.bbb.ccc.ddd.${body}`,
    ]) {
      expect(sanitize(text)).not.toContain(body);
    }
    // Text without a secret stays as written.
    const plain = `{"a": 1,  "b c": [1, "x  \\" y"]}\n`;
    expect(sanitize(plain)).toBe(plain);
    expect(sanitize(`{"a": "ghp_${body}",  "a": 1}`)).toBe(`{"a": "[REDACTED_GITHUB_TOKEN]",  "a": 1}`);
    // A bare JSON string takes the text rules, and must still parse after them.
    expect(JSON.parse(sanitize(`"got\\naaa.bbb.ccc"`))).toBe("got\n[REDACTED_JWT]");
  });

  it("placeholder boundaries", () => {
    for (const text of ["CORP\\bsmith@corp.com", JSON.stringify({ user: "CORP\\bsmith@corp.com" })]) {
      expect(sanitize(text)).not.toContain("smith");
    }
    // `\\u1234` reads as a JSON escape and stays whole; the address after it is masked (BLO-70127).
    expect(sanitize("CORP\\u1234smith@corp.com")).toBe("CORP\\u1234[REDACTED_EMAIL]");
  });

  it("long inputs", () => {
    const started = performance.now();
    sanitize("-.".repeat(100_000));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("repeated keys", () => {
    const earlier = JSON.stringify(`ghp_${body}`);
    expect(sanitize(`{"a":${earlier},"a":1}`)).not.toContain(body);
  });

  it("clean JSON text", () => {
    const clean = String.raw`{"n": 0.12345670, "e": 1e5, "f": 1.0, "s": "caf\u00e9 \/", "10": 1, "2": 2, "a": 1, "a": 2}`;
    expect(sanitize(clean)).toBe(clean);
    expect(sanitize(`${clean}\n${clean}`)).toBe(`${clean}\n${clean}`);
    // Next to a masked value too, also when it is written with an escape.
    const secret = `"\\u0067hp_${body}"`;
    expect(sanitize(`{"x": ${secret}, "y": ${clean}}`)).toBe(`{"x": "[REDACTED_GITHUB_TOKEN]", "y": ${clean}}`);
  });

  it("numbers are read as written, but without an exponent", () => {
    for (const number of ["4155550123000000000000000", "4.155550123E9"]) {
      expect(sanitize(`{"at": ${number}}`)).toBe(`{"at": "[REDACTED_PHONE]"}`);
    }
  });

  it("lines after a colon", () => {
    const line = JSON.stringify({ text: `password: ${body}` });
    const [, second] = sanitize(`Output:\n${line}`).split("\n");
    expect(second).not.toContain(body);
    expect(() => JSON.parse(second!)).not.toThrow();
  });

  it("object keys", () => {
    const out = JSON.parse(sanitize(JSON.stringify({ "src/a.test.ts": 1, "src/b.test.ts": 2 })));
    expect(Object.values(out)).toEqual([1, 2]);
    // Two keys that mask to one name both keep their value, per object.
    expect(sanitize(`{"a@corp.com": 1, "[REDACTED_EMAIL]": 2, "b@corp.com": 3, "o": {"a@corp.com": 4}}`)).toBe(
      `{"[REDACTED_EMAIL]": 1, "[REDACTED_EMAIL]_2": 2, "[REDACTED_EMAIL]_3": 3, "o": {"[REDACTED_EMAIL]": 4}}`,
    );
  });

  it("nested input", () => {
    const depth = 20_000;
    const text = `${"[".repeat(depth)}"ghp_${body}"${"]".repeat(depth)}`;
    expect(sanitize(text)).not.toContain(body);
  });
});
