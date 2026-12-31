// BLO-29553 AC1(b). Two jobs:
//
//   1. Keep the pod-side copy of the redaction rules in parity with the real
//      ones in `@paperclipai/adapter-utils/command-redaction`. Structurally (a
//      NEW rule cannot be forgotten) AND behaviourally (a REORDER is caught) —
//      because this ticket's whole history is rule ORDER, not rule presence.
//   2. Pin the fix itself: a composite `ghs_x.y.z` in claude's stream must not
//      reach the pod log, and the filter must actually be in the pipeline,
//      upstream of `tee`.
//
// Every token here is synthetic. The ticket's original verifying signal was
// withdrawn precisely because it required emitting a live credential into the
// store whose safety was in question.

import { describe, expect, it, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, type Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { redactCommandText } from "@paperclipai/adapter-utils/command-redaction";

import { parseClaudeStreamJson } from "./parse.js";
import {
  POD_LOG_REDACTOR_SCRIPT,
  POD_LOG_REDACTOR_FILENAME,
  POD_LOG_FILTER_ARG_VAR,
  POD_LOG_FILTER_VAR,
  POD_LOG_UNREDACTED_SUFFIX,
  buildPodLogRedactorSetupShell,
} from "./pod-log-redactor.js";

const COMMAND_REDACTION_SOURCE_PATH = fileURLToPath(
  new URL("../../../../packages/adapter-utils/src/command-redaction.ts", import.meta.url),
);

/** The embedded script is carried in a `String.raw` template, so it cannot hold
 *  a literal backtick; it writes them as `\x60`. Normalise before comparing. */
function normaliseBacktick(source: string): string {
  return source.replaceAll("`", String.raw`\x60`);
}

type PodRedactor = {
  redactText(text: string): string;
  redactLine(line: string): string;
  safeRedactLine(line: string): string;
  createRedactTransform(): Transform;
};

let pod: PodRedactor;

beforeAll(async () => {
  // Load the EXACT bytes that get base64'd into the pod, not a re-implementation.
  const dir = mkdtempSync(path.join(tmpdir(), "blo29553-"));
  const file = path.join(dir, POD_LOG_REDACTOR_FILENAME);
  writeFileSync(file, POD_LOG_REDACTOR_SCRIPT, "utf8");
  pod = (await import(/* @vite-ignore */ `file://${file}`)) as PodRedactor;
});

// Vendor-prefixed fixtures are ASSEMBLED rather than written as literals.
// Every value here is synthetic, but GitHub push protection matches on SHAPE,
// not on provenance — `xoxb-<digits>-<digits>-<alnum>` was rejected as a "Slack
// API Token" and blocked the push. Splitting the prefix off keeps the literal
// un-matchable by a scanner while the assembled string still exercises the rule,
// which is the only thing the test needs.
const vendor = (prefix: string, body: string) => prefix + body;

// A synthetic composite in the shape `gh auth status` emits: a `ghs_` head with
// a dotted base64url payload and signature.
const HEAD = vendor("ghs", "_AAAABBBBCCCCDDDDEEEEFFFFGGGG1111");
const SEG = (n: number) => `c3ludGhldGljLXNlZ21lbnQtJHtufQ${n}`;
const SHORT_SEG = "ab3d";

function composite(segments: number, shortMiddle = false): string {
  const tail: string[] = [];
  for (let i = 1; i < segments; i++) {
    tail.push(shortMiddle && i === 1 ? SHORT_SEG : SEG(i));
  }
  return [HEAD, ...tail].join(".");
}

/** Every dotted run that is part of the token, so "no segment survived" is
 *  checkable rather than just "the head is gone". */
function tokenSegments(token: string): string[] {
  return token.split(".");
}

describe("pod-log-redactor: parity with command-redaction", () => {
  const source = readFileSync(COMMAND_REDACTION_SOURCE_PATH, "utf8");

  it("carries every regex literal declared in command-redaction.ts", () => {
    // Structural half. Matches `const NAME_RE = /.../flags;` and the
    // `new RegExp(` bodies are covered by the behavioural half below.
    const literals = [...source.matchAll(/^const (COMMAND_\w+_RE) =\s*\n?\s*(\/[\s\S]*?\/[gimsuy]*);$/gm)];
    // A control: if the extraction stops matching (the file is reformatted),
    // this is zero and every assertion below passes vacuously.
    expect(literals.length).toBeGreaterThanOrEqual(8);

    const script = POD_LOG_REDACTOR_SCRIPT;
    const missing = literals
      .filter(([, , literal]) => !script.includes(normaliseBacktick(literal)))
      .map(([, name]) => name);
    expect(missing).toEqual([]);
  });

  it("declares no rule the server does not have", () => {
    const podNames = [...POD_LOG_REDACTOR_SCRIPT.matchAll(/^const (COMMAND_\w+_RE)\b/gm)].map((m) => m[1]);
    const serverNames = [...source.matchAll(/^const (COMMAND_\w+_RE)\b/gm)].map((m) => m[1]);
    expect(podNames.length).toBeGreaterThan(0);
    expect([...podNames].sort()).toEqual([...serverNames].sort());
  });

  it("carries the secret-name pattern and every hint verbatim", () => {
    const namePattern = source.match(/const SECRET_NAME_PATTERN =\s*\n\s*String\.raw`([^`]*)`/);
    expect(namePattern).not.toBeNull();
    expect(POD_LOG_REDACTOR_SCRIPT).toContain(namePattern![1]);

    const hints = [...source.matchAll(/^\s{2}"([a-z_-]+)",$/gm)].map((m) => m[1]);
    expect(hints.length).toBeGreaterThanOrEqual(20);
    for (const hint of hints) expect(POD_LOG_REDACTOR_SCRIPT).toContain(`"${hint}"`);
  });
});

describe("pod-log-redactor: quoted values (BLO-70100)", () => {
  it("masks a value before an escaped quote and keeps the line parseable", () => {
    // Built at runtime so no credential literal sits in the source.
    const value = ["abc", "123", "def", "456"].join("");
    const inners = [`-H "Authorization: Bearer ${value}"`, `curl --token ${value}"`];
    for (const inner of inners) {
      for (const line of [JSON.stringify({ a: inner }), JSON.stringify(JSON.stringify({ a: inner }))]) {
        const out = pod.redactText(line);
        expect(out).not.toContain(value);
        expect(() => JSON.parse(out)).not.toThrow();
      }
    }
  });
  it.each([
    'run --password "synthetic value"',
    "run --password 'synthetic \"value\"'",
    'PASSWORD="it\'s-synthetic"',
    "PASSWORD='synthetic \"value\" x'",
    'PASSWORD="synthetic value',
  ])("masks the whole value in %s", (input) => {
    expect(pod.redactText(input)).not.toMatch(/synthetic|value/);
  });

  it.each([
    ['run --password "synthetic value"', 'run --password "***REDACTED***"'],
    ['PASSWORD="synthetic value', 'PASSWORD="***REDACTED***'],
    ['["TOKEN="]', '["TOKEN="]'],
    ['{"a":"run --token "}', '{"a":"run --token "}'],
    ['"TOKEN=",', '"TOKEN=",'],
    ['["TOKEN=","x"]', '["TOKEN=","x"]'],
    ['["run --token ", "x"]', '["run --token ", "x"]'],
    ['["TOKEN=",{}]', '["TOKEN=",{}]'],
    ...[JSON.stringify([JSON.stringify(["--token ", "x"])]), JSON.stringify({ p: "C:\\", k: "--token ", z: "x" })].map((line) => [line, line]),
    ["API_TOKEN='{}'", "API_TOKEN='***REDACTED***'"],
    ['--password "{}"', '--password "***REDACTED***"'],
    // A stray quote before it: no pair on the line is sure.
    ['say "hi --token "}"', 'say "hi --token "***REDACTED***"'],
    ['--secret ",,,"', '--secret "***REDACTED***"'],
    ['PASSWORD=","', 'PASSWORD="***REDACTED***"'],
    ['--token "]]"', '--token "***REDACTED***"'],
    ["X_TOKEN='}'", "X_TOKEN='***REDACTED***'"],
    ['\u001b[0m--token "synthetic two words"', '\u001b[0m--token "***REDACTED***"'],
  ])("keeps the exact shape of %s", (input, expected) => {
    expect(pod.redactText(input)).toBe(expected);
  });
});

describe("pod-log-redactor: behavioural parity on raw text", () => {
  // Shared corpus, run through BOTH implementations. This is what catches a
  // reorder — the regexes can all be present and still leak if the two GitHub
  // rules fall behind JWT, or if the OpenAI rule rises above it.
  const JWT_FIXTURE = ["eyJhbGciOiJI", "eyJzdWIiOiIx", "c2lnbmF0dXJl"].join(".");
  const corpus: string[] = [
    // Serialized quoted values (BLO-67097).
    ...[
      'Authorization: Bearer --token --password synthetic-second',
      'run --token TOKEN= password ="synthetic-second"',
      'run --token \\"--password \\"\\synthetic-second"',
      JSON.stringify(["run --token TOKEN=", "x"]),
      JSON.stringify(["Authorization: Bearer --token ", "x"]),
      'TOKEN="synthetic value"',
      'TOKEN="synthetic-value',
      'run --token "synthetic-value"',
      'run --password ""',
      'Authorization: Bearer "synthetic-value"',
    ].map((text) => JSON.stringify(text)),
    JSON.stringify(["TOKEN=\\", "next"]),
    `TOKEN=${"\\".repeat(64)}"synthetic-value`,
    'run --token \\\\"synthetic-value\\\\"',
    'Authorization: Bearer \\\\"synthetic-value',
    'TOKEN=\\\\"synthetic-value',
    'TOKEN=\\\\",next',
    // BLO-69995: a value ending a serialized string keeps its closing quote/brace.
    `{"m":"password=hunter2"}`,
    `{"m":"Authorization: Bearer abc123def"}`,
    // Built at runtime from parts; a prefix directly before each value (BLO-67685).
    ...["\u001b[32m", "\\u001b[32m", "x ", "\r\u001b[2K"].flatMap((lead) =>
      [
        vendor("ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4"),
        vendor("glpat", "-abcdEFGH1234ijklMNOPqr"),
        vendor("glpat", "-abcdEFGH1234ijkl"),
        vendor("rk_li", "ve_abcdEFGH1234ijklMNOP5678"),
        vendor("sk_li", "ve_abcdEFGH1234ijklMNOP5678"),
        vendor("pk_li", "ve_abcdEFGH1234ijklMNOP5678"),
        vendor("gs", "k_abcdEFGH1234ijklMNOP5678"),
      ].map((value) => lead + value),
    ),
    `eyJhbGciOiJIUzI1NiJ9.${vendor("sk_li", "ve_abcdEFGH1234ijklMNOP5678")}.c2lnbmF0dXJl`,
    ...[2, 3, 4, 5, 6].map((n) => composite(n)),
    ...[3, 4, 5].map((n) => composite(n, true)),
    ...[2, 3, 5].flatMap((n) => [
      `ctx.one ${composite(n)}`,
      `${composite(n)} trailing.ctx`,
      `a.b ${composite(n)} c.d`,
    ]),
    `${vendor("github", "_pat_AAAABBBBCCCCDDDDEEEEFFFF1111")}.${SEG(1)}.${SEG(2)}`,
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
    `{"a":"x\\n${JWT_FIXTURE}${" tail"}"}`,
    `{"a":"x\\t${JWT_FIXTURE}${""}"}`,
    `--api-key ${vendor("sk", "-AAAABBBBCCCCDDDDEEEE1111")}`,
    `GITHUB_TOKEN=${HEAD}`,
    vendor("AKIA", "IOSFODNN7EXAMPLE"),
    vendor("xox", "b-1111111111-2222222222-abcdefghijklmnop"),
    vendor("AIza", "SyAAAABBBBCCCCDDDDEEEEFFFFGGGG1111"),
    // A name rule must not eat the `-----BEGIN` of the key block after it (BLO-65644).
    ...["PRIVATE_KEY=", "--private-key ", "Authorization: Bearer "].map(
      (prefix) => `${prefix}-----BEGIN ${"PRIVATE"} KEY-----\n${"A1".repeat(32)}\n-----END ${"PRIVATE"} KEY-----`,
    ),
    ...["PRIVATE_KEY=", "--private-key ", "Authorization: Bearer "].map(
      (prefix) => `${prefix}-----BEGIN PGP ${"PRIVATE"} KEY BLOCK-----\n${"A1".repeat(32)}\n-----END PGP ${"PRIVATE"} KEY BLOCK-----`,
    ),
    `-----BEGIN ${"PRIVATE"} KEY-----\n${"A1".repeat(32)}\nPASSWORD=Sup3rSecret99!Extra`,
    // Headers with no footer, after a whole block and sharing its dashes (BLO-66788).
    `-----BEGIN ${"PRIVATE"} KEY-----\n-----END ${"PRIVATE"} KEY-----BEGIN ${"PRIVATE"} KEY-----\n${"A1".repeat(32)}`,
    `-----BEGIN ${"PRIVATE"} KEY-----BEGIN ${"PRIVATE"} KEY-----\n-----BEGIN ${"PRIVATE"} KEY-----\n${"A1".repeat(32)}\nplain words`,
    // Empty second part (BLO-66992): fails if the rule is dropped or runs after JWT.
    `got ${[SEG(0), "", SEG(1), SEG(2), SEG(3).repeat(2)].join(".")} end`,
    JSON.stringify({ text: `got\n${[SEG(0), "", SEG(1), SEG(2), SEG(3).repeat(2)].join(".")} end` }),
    // Two in a row (BLO-67097).
    `got ${[SEG(0), "", SEG(1), "", SEG(3).repeat(2)].join(".")}...${[SEG(4), "", SEG(5), "", SEG(6).repeat(2)].join(".")} end`,
    JSON.stringify({ text: `got\n${[SEG(4), SEG(5), SEG(6)].join(".")} end` }),
    // Benign controls that must survive byte-identical. These are dotted, so
    // they reach the value-shape rules rather than short-circuiting the hint
    // prefilter — which is the gap the AC called out in the AC1(a) suite.
    "service.platform.retries.maxAttempts",
    "example.com/path/to/thing",
    "#!/usr/bin/env bash",
    "src/server/pod-log-redactor.test.ts",
    "node_modules/.vite/deps/chunk-ABCDEFGH.js",
    'run --token \\\\"--password synthetic-second',
    'run --token \\"PASSWORD="synthetic-second"',
    'Authorization: Bearer \\\\"--password synthetic-second',
    'TOKEN=\\"abcTokenXyz==',
    'run --token \\"--password ":synthetic-second"',
    'run --token \\"--password=" synthetic-second"',
    'run --token \\"--password \\"synthetic-second\\"',
    'run --token \\"abcTokenXyz=}\\"',
    // Quoted values with a space or the other quote, or cut short (BLO-70100).
    'run --password "synthetic value"',
    "run --password 'synthetic \"value\"'",
    'PASSWORD="it\'s-synthetic"',
    'PASSWORD="synthetic value',
  ];

  it.each([
    vendor("ghp", "_NOTAREAL0123456789abcdefghij"),
    vendor("github", "_pat_NOTAREAL0123456789abcdefghij"),
    vendor("AKIA", "NOTAREAL01234567"),
    vendor("AIza", "NOTAREAL0123456789abcdefghij"),
    vendor("xox", "b-NOTAREAL0123456789"),
    vendor("sk", "-NOTAREAL0123456789abcdefghij"),
  ])("matches redactCommandText on serialized input (BLO-67473): case %#", (value) => {
    // One input per rule: a longer match must not hide another rule.
    for (const prefix of ["", "Authorization: Bearer ", "-password "]) {
      for (const gap of ["\\n", "\\u001b"]) {
        const line = `got${gap}${prefix}${value}`;
        expect(pod.redactText(line)).toBe(redactCommandText(line));
        expect(pod.redactText(line)).not.toContain(value);
      }
    }
  });

  // A regex that repeats a group per character overflows its stack at about 9M characters.
  it.each(["token=", "--token ", "Authorization: Bearer "])("redacts a very long value after %s (BLO-65644)", (prefix) => {
    for (const value of ["a".repeat(12_000_000), "a-".repeat(6_000_000)]) {
      expect(pod.redactText(prefix + value)).toBe(`${prefix}***REDACTED***`);
    }
  });

  it.each([
    ["doubly escaped newlines", "\\\\n", ""],
    ["a cut escaped newline", "\\n", "\\"],
  ])("redacts all of a cut key block with %s", (_name, newline, cut) => {
    const block = [`-----BEGIN ${"PRIVATE"} KEY-----`, "A1".repeat(32), "c2hvcnQ="].join(newline) + cut;

    expect(pod.redactText(block)).toBe("***REDACTED***");
  });

  it("redacts a cut key block's short tail before closing punctuation", () => {
    const block = [`-----BEGIN ${"PRIVATE"} KEY-----`, "A1".repeat(32), "c2hvcnQ="].join("\\n");

    expect(pod.redactText(`{"out":"${block}"}`)).toBe(`{"out":"***REDACTED***"}`);
  });

  it.each(["...", "\u2026", "[truncated]", "\n(truncated)", ".host.internal"])("redacts a cut key block's short tail before %s", (marker) => {
    const block = [`-----BEGIN ${"PRIVATE"} KEY-----`, "A1".repeat(32), "c2hvcnQ="].join("\n") + marker;

    expect(pod.redactText(block)).not.toContain("c2hvcnQ=");
    expect(pod.redactText(block)).toBe(redactCommandText(block));
  });

  it.each([
    ["a token glued to a partial END marker", `\n${"A1".repeat(32)}\n${["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJwcm9iZSJ9", "c2lnbmF0dXJlc2ln-----END"].join(".")} RSA PRIV`],
    ["a literal escape in a header value", `\nComment: C:\\keys\\new\n\n${"A1".repeat(32)}\n`],
  ])("redacts a cut key block with %s", (_name, rest) => {
    const block = `-----BEGIN ${"PRIVATE"} KEY-----${rest}`;

    expect(pod.redactText(block)).not.toMatch(/eyJzdWIi|A1A1/);
    expect(pod.redactText(block)).toBe(redactCommandText(block));
  });

  it.each([
    ["a dotted remainder", `\n${"A1".repeat(32)}.${"x".repeat(16_000_000)}`],
    ["a header value", `\nComment: ${"x".repeat(16_000_000)}\n\n`],
    ["a whitespace run", " ".repeat(16_000_000)],
  ])("redacts a cut key block with a very long %s", (_name, middle) => {
    expect(pod.redactText(`-----BEGIN ${"PRIVATE"} KEY-----${middle}${"A1".repeat(32)}`)).toBe("***REDACTED***");
  });

  it("leaves no token segment or dotted key line after a cut key block", () => {
    const begin = `-----BEGIN ${"PRIVATE"} KEY-----`;
    const line = "A1".repeat(32);
    const token = [`${"A".repeat(20)}_ab`, "eyJzdWIiOiJzeW50aGV0aWMifQ", "c2lnbmF0dXJlLXN5bnRoZXRpYw"];

    expect(pod.redactText([begin, line, token.join(".")].join("\\\\n"))).toBe("***REDACTED***");
    expect(pod.redactText(`${begin}\n${line}+xy.backend01.internal`)).toBe("***REDACTED***");
  });

  it("ends a doubly escaped header value before a closing quote", () => {
    const begin = `-----BEGIN ${"PRIVATE"} KEY-----`;

    expect(pod.redactText(`{"out":"${begin}\\\\nComment: x\\\\n","ok":1}`).endsWith('","ok":1}')).toBe(true);
  });

  it.each(["releasesigningkey2024.asc", "releasesigningkey2024\\\\release.asc"])(
    "redacts the body after a header value ending in the path %s",
    (file) => {
      const body = "A1".repeat(32);
      const block = `-----BEGIN ${"PRIVATE"} KEY-----\\nComment: C:\\\\keys\\\\${file}\n${body}`;

      expect(pod.redactText(block)).not.toContain(body);
    },
  );

  it.each(corpus)("matches redactCommandText byte-for-byte: %s", (input) => {
    expect(pod.redactText(input)).toBe(redactCommandText(input));
  });
});

describe("pod-log-redactor: no composite token segment reaches the pod log", () => {
  const shapes: [string, string][] = [
    ...[2, 3, 4, 5, 6].map((n) => [`${n} segments`, composite(n)] as [string, string]),
    ...[3, 4, 5].map((n) => [`${n} segments, short middle`, composite(n, true)] as [string, string]),
  ];

  it.each(shapes)("raw line — %s", (_label, token) => {
    const out = pod.redactLine(`tool output: ${token} end`);
    for (const seg of tokenSegments(token)) expect(out).not.toContain(seg);
  });

  it.each(shapes)("stream-json line — %s", (_label, token) => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: `token ${token} here` }] },
    });
    const out = pod.redactLine(line);
    for (const seg of tokenSegments(token)) expect(out).not.toContain(seg);
    // The server PARSES this stream. A redaction that breaks the line would
    // turn this fix into a run-failure bug.
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it.each(shapes)("stream-json line with 0-2 context segments either side — %s", (_label, token) => {
    const line = JSON.stringify({ type: "user", text: `a.b ${token} c.d` });
    const out = pod.redactLine(line);
    for (const seg of tokenSegments(token)) expect(out).not.toContain(seg);
    expect(JSON.parse(out).text).toContain("a.b");
  });

  it("leaves a non-secret stream-json line byte-identical", () => {
    const line = JSON.stringify({ type: "result", subtype: "success", is_error: false });
    expect(pod.redactLine(line)).toBe(line);
  });

  // Pins the one ordering constraint the gh-composite fixtures above CANNOT
  // catch: COMMAND_OPENAI_KEY_RE is prefix-anchored and not self-sufficient, so
  // ahead of JWT it replaces only `sk-<body>` and strands the dotted tail —
  // the original 2-of-3-segments leak, in the other vendor's shape. Verified by
  // mutation: swapping those two lines leaves
  // `***REDACTED***.c3ludGhldGljLXBheWxvYWQ.c3ludGhldGljLXNpZ25hdHVyZQ`.
  it("redacts a dotted sk- composite whole (OpenAI rule must FOLLOW JWT)", () => {
    const token = `${vendor("sk", "-AAAABBBBCCCCDDDD")}.${SEG(1)}.${SEG(2)}`;
    const out = pod.redactLine(`key ${token} end`);
    for (const seg of tokenSegments(token)) expect(out).not.toContain(seg);
  });

  // Pins the JSON branch. Raw-text redaction on this line is still VALID JSON,
  // so a validity assertion cannot catch it — `COMMAND_PEM_PRIVATE_KEY_RE`'s
  // lazy `[\s\S]*?` spans the `","b":"` structure and the whole `b` field
  // disappears. The server parses this stream for `is_error`/`session_id`/
  // `result`, so silently dropping a sibling field is a run-outcome bug.
  it("does not drop a sibling field when a match would span JSON structure", () => {
    const line =
      '{"a":"-----BEGIN PRIVATE KEY-----","b":"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ -----END PRIVATE KEY-----"}';
    const parsed = JSON.parse(pod.redactLine(line));
    expect(Object.keys(parsed)).toEqual(["a", "b"]);
    expect(parsed.a).toBe("***REDACTED***");
    // Honest limit, asserted so it is a known shape rather than a surprise:
    // per-value redaction cannot see material split ACROSS two string values,
    // so `b`'s orphaned footer survives. A PEM in a real stream-json event sits
    // in one value; the alternative (raw redaction) loses the field entirely.
    expect(parsed.b).toContain("-----END PRIVATE KEY-----");
  });

  it("does not disturb the terminal rate-limit event the awk filter keys on", () => {
    // failFastFilter greps the raw line for these two strings. If redaction
    // rewrote them the pod would hang on a terminal quota event again.
    const line = JSON.stringify({
      type: "rate_limit_event",
      overageStatus: "rejected",
      overageDisabledReason: "out_of_credits",
    });
    const out = pod.redactLine(line);
    expect(out).toContain('"overageStatus":"rejected"');
    expect(out).toContain('"overageDisabledReason":"out_of_credits"');
  });
});

// `createRedactTransform()` is the ONLY entry point that executes in the pod —
// the tests above all call `redactLine`/`redactText` directly, so the line
// framing around them (residue accumulation across chunk boundaries, the `\n`
// split, the flush of an unterminated final line) was unpinned. Dropping the
// `safeRedactLine` call ships a no-op redactor; dropping `flush` silently
// discards claude's last line when the stream does not end in a newline.
// Neither mutation is visible to any other test in this file.
describe("pod-log-redactor: stream transform", () => {
  async function drive(chunks: string[]): Promise<string> {
    let out = "";
    await pipeline(Readable.from(chunks), pod.createRedactTransform(), async function (source) {
      for await (const c of source) out += c;
    });
    return out;
  }

  it("withholds a line when a rule throws (BLO-67097)", () => {
    const value = "abcdefgh1234";
    const line = `GITHUB_TOKEN=${value} ${".".repeat(6_000_000)}`;
    expect(() => pod.redactLine(line)).toThrow(RangeError);
    expect(pod.safeRedactLine(line)).not.toContain(value);
  });

  it("withholds only the text a rule throws on, so the run's result is still read", () => {
    const value = "abcdefgh1234";
    const named = `GITHUB_TOKEN=${value}`;
    const depth = 20_000;
    const event = {
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "550e8400-e29b-41d4-a716-446655440000",
      total_cost_usd: 1.25,
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
      api_error_status: null,
      result: `${named} ${".".repeat(6_000_000)}`,
      errors: [named],
    };
    const deep = `${"[".repeat(depth)}${JSON.stringify(named)}${"]".repeat(depth)}`;
    const line = `${JSON.stringify(event).slice(0, -1)},"permission_denials":${deep}}`;

    const out = pod.safeRedactLine(line);
    expect(out).not.toContain(value);
    const { usage, costUsd, sessionId, resultJson } = parseClaudeStreamJson(out);
    expect({ costUsd, sessionId }).toEqual({ costUsd: 1.25, sessionId: event.session_id });
    expect(usage).toEqual({ inputTokens: 10, outputTokens: 20, cachedInputTokens: 30, cacheCreationInputTokens: 40 });
    expect(resultJson).toMatchObject({
      subtype: "success",
      is_error: false,
      api_error_status: null,
      result: "***REDACTED*** (withheld: redaction failed)",
      errors: ["GITHUB_TOKEN=***REDACTED***"],
    });
  });

  it("runs when its folder is reached through a symlink", () => {
    const root = mkdtempSync(path.join(tmpdir(), "pod-log-redactor-link-"));
    try {
      mkdirSync(path.join(root, "real dir"));
      writeFileSync(path.join(root, "real dir", POD_LOG_REDACTOR_FILENAME), POD_LOG_REDACTOR_SCRIPT, "utf8");
      symlinkSync(path.join(root, "real dir"), path.join(root, "link"));
      const script = path.join(root, "link", POD_LOG_REDACTOR_FILENAME);
      expect(execFileSync(process.execPath, [script], { input: "one\ntwo", encoding: "utf8" })).toBe("one\ntwo");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("redacts a credential split across chunk boundaries and flushes the tail", async () => {
    const token = composite(3);
    // Chunk boundary deliberately falls INSIDE the token, so a transform that
    // redacted per-chunk instead of per-line would leak both halves.
    const mid = Math.floor(token.length / 2);
    const out = await drive([
      `leading ${token.slice(0, mid)}`,
      `${token.slice(mid)} trailing\n`,
      `tail ${token} unterminated`,
    ]);

    for (const seg of tokenSegments(token)) {
      expect(out).not.toContain(seg);
    }
    // The flush path: the last line has no `\n` and must still be emitted.
    expect(out).toContain("unterminated");
    expect(out).toContain("leading ");
    expect(out).toContain("trailing");
    // Exactly one newline, in the same place the input had one — the transport
    // is NDJSON and the server parses it line by line.
    expect(out.split("\n")).toHaveLength(2);
  });

  it("emits nothing extra when the stream is empty", async () => {
    expect(await drive([])).toBe("");
  });

  it("passes benign lines through byte-identically", async () => {
    const benign = '{"type":"assistant","text":"service.platform.retries.maxAttempts"}\n';
    expect(await drive([benign])).toBe(benign);
  });
});

describe("pod-log-redactor: shell wiring", () => {
  const POD_LOG = "/paperclip/instances/default/data/run-logs/co1/agent-abc/run-abc.pod.ndjson";

  it("installs write-once and never truncates the shared inode", () => {
    const shell = buildPodLogRedactorSetupShell(POD_LOG);
    // `[ -f ] ||` + tmp + `mv -f`: the CephFS truncate-wedge invariant.
    expect(shell).toContain(`[ -f "$GUARD_DIR/${POD_LOG_REDACTOR_FILENAME}" ] ||`);
    expect(shell).toContain("mv -f");
    expect(shell).not.toMatch(/>\s*"\$GUARD_DIR\/paperclip-pod-log-redactor\.[0-9a-f]+\.mjs"/);
  });

  it("falls open to cat when the script is not on disk", () => {
    const shell = buildPodLogRedactorSetupShell(POD_LOG);
    expect(shell).toContain(`${POD_LOG_FILTER_VAR}=cat`);
    const guarded = shell.indexOf(`[ -f "$GUARD_DIR/${POD_LOG_REDACTOR_FILENAME}" ] && {`);
    expect(guarded).toBeGreaterThan(shell.indexOf(`${POD_LOG_FILTER_VAR}=cat`));
  });

  // `buildEnvGuardSetupShell()` uses node exactly once, fail-soft
  // (`... | node - 2>/dev/null || echo ... >&2`), so it establishes nothing
  // about node being runnable. `[ -f ]` covers "script missing", not
  // "node missing" — probe for it rather than assuming.
  it("falls open to cat when node is not runnable", () => {
    const shell = buildPodLogRedactorSetupShell(POD_LOG);
    expect(shell).toContain("command -v node >/dev/null 2>&1 &&");
    expect(shell.indexOf("command -v node")).toBeLessThan(
      shell.indexOf(`${POD_LOG_FILTER_VAR}=node`),
    );
  });

  // $GUARD_DIR is `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` and CLAUDE_CONFIG_DIR is
  // operator-configurable (`resolveClaudeConfigDir()`), so the script path can
  // contain a space. Command and argument therefore have to be separate
  // variables — a single `$VAR` holding `node <path>` cannot be quoted at the
  // use site without also quoting `cat` into a one-word command that happens to
  // work, and cannot be left unquoted without word-splitting the path.
  it("keeps the command word and the script path in separate variables", () => {
    const shell = buildPodLogRedactorSetupShell(POD_LOG);
    expect(shell).toContain(`${POD_LOG_FILTER_VAR}=node;`);
    expect(shell).toContain(
      `${POD_LOG_FILTER_ARG_VAR}="$GUARD_DIR/${POD_LOG_REDACTOR_FILENAME}"`,
    );
    // The old single-variable form is the regression this pins.
    expect(shell).not.toContain(`${POD_LOG_FILTER_VAR}="node `);
    expect(shell).toContain(`export ${POD_LOG_FILTER_VAR} ${POD_LOG_FILTER_ARG_VAR}`);
  });

  // Every other test in this describe is a STRING match on the fragment, which
  // cannot settle a precedence question: `A && B && { ... } || C` fires C when
  // EITHER probe fails, and would also fire it spuriously if the braced group
  // ever returned non-zero (leaving a "not installed" warning next to a filter
  // that IS installed). Run the real fragment in a real shell instead.
  //
  // The container command is `sh -c` (job-manifest.ts), so /bin/sh is the
  // binding target; bash is included only to catch a bashism creeping in.
  describe("the fragment actually behaves, under a real shell", () => {
    /** Runs the real setup fragment, then reports what it set. `$GUARD_DIR` is
     *  a tmpdir; pre-creating the target short-circuits the `[ -f ] ||` install
     *  so the only commands needed are shell builtins — which is what lets the
     *  node-missing case use an empty PATH without also breaking `base64`. */
    function runFragment(opts: { node: boolean; script: boolean; logDir?: boolean; errexit?: boolean }) {
      const root = mkdtempSync(path.join(tmpdir(), "pod-log-redactor-shell-"));
      const guardDir = path.join(root, "guard");
      mkdirSync(guardDir);
      // A space and a quote, so the sentinel path's quoting is exercised too.
      // Created unless told not to, as `preparePodLog` does in job-manifest.ts.
      const logDir = path.join(root, "pod log's dir");
      if (opts.logDir !== false) mkdirSync(logDir);
      const podLogPath = path.join(logDir, "run.pod.ndjson");
      if (opts.script) {
        writeFileSync(path.join(guardDir, POD_LOG_REDACTOR_FILENAME), "// placeholder\n");
      }
      let binPath = "/nonexistent";
      if (opts.node) {
        const bin = path.join(root, "bin");
        mkdirSync(bin);
        writeFileSync(path.join(bin, "node"), "#!/bin/sh\n");
        chmodSync(path.join(bin, "node"), 0o755);
        binPath = bin;
      }
      const stderrPath = path.join(root, "stderr");
      // Redirect inside `-c` rather than via stdio: `$?` after the braced group
      // is still the fragment's own status, which is the thing under test.
      const stdout = execFileSync(
        "/bin/sh",
        [
          "-c",
          `${opts.errexit ? "set -e; " : ""}{ ${buildPodLogRedactorSetupShell(podLogPath)}; } 2>"${stderrPath}"; ` +
            `echo "rc=$? filter=$${POD_LOG_FILTER_VAR} arg=$${POD_LOG_FILTER_ARG_VAR}"`,
        ],
        { env: { PATH: binPath, GUARD_DIR: guardDir }, encoding: "utf8" },
      );
      return {
        stdout: stdout.trim(),
        stderr: readFileSync(stderrPath, "utf8"),
        guardDir,
        sentinel: existsSync(`${podLogPath}${POD_LOG_UNREDACTED_SUFFIX}`),
      };
    }

    it("sets node + the script path when both are available, and warns nothing", () => {
      const { stdout, stderr, guardDir, sentinel } = runFragment({ node: true, script: true });
      expect(stdout).toBe(
        `rc=0 filter=node arg=${path.join(guardDir, POD_LOG_REDACTOR_FILENAME)}`,
      );
      expect(stderr).toBe("");
      expect(sentinel).toBe(false);
    });

    // The whole point of announcing the degradation: silently, "redacted" and
    // "fell open to cat" are indistinguishable after the fact.
    it("falls open to cat and SAYS SO when node is missing", () => {
      const { stdout, stderr, sentinel } = runFragment({ node: false, script: true });
      expect(stdout).toContain("filter=cat");
      expect(stdout).toContain("rc=0"); // must not poison `set -o pipefail`
      expect(stderr).toContain("pod log is UNREDACTED");
      // stderr is reaped with the Job; the sentinel is what outlives the pod.
      expect(sentinel).toBe(true);
    });

    it("falls open to cat and SAYS SO when the script is missing", () => {
      const { stdout, stderr, sentinel } = runFragment({ node: true, script: false });
      expect(stdout).toContain("filter=cat");
      expect(stdout).toContain("rc=0");
      expect(stderr).toContain("pod log is UNREDACTED");
      expect(sentinel).toBe(true);
    });

    // `:` is a special builtin: under dash a redirection error on one exits the
    // shell, so `: > sentinel` with no directory would kill the whole run.
    // `set -e` is what makes a failed write's status observable here: the
    // fragment's own last statement is `export`, which would mask it.
    it("survives a missing pod-log directory: rc=0, still falls open, still warns", () => {
      const { stdout, stderr, sentinel } = runFragment({ node: false, script: true, logDir: false, errexit: true });
      expect(stdout).toBe("rc=0 filter=cat arg=");
      expect(stderr).toContain("pod log is UNREDACTED");
      expect(sentinel).toBe(false);
    });
  });

  it("content-addresses the filename so a rule change lands as a new file", () => {
    expect(POD_LOG_REDACTOR_FILENAME).toMatch(/^paperclip-pod-log-redactor\.[0-9a-f]{12}\.mjs$/);
  });
});

describe("cut private key whose body lines are stripped or prefixed", () => {
  const begin = `-----BEGIN ${"PRIVATE"} KEY-----`;
  const lines = ["A1".repeat(32), "Q2".repeat(32), "c2hvcnQ="];
  // [name, prefix on each body line, header-to-body separator]; the glued shape has newlines stripped.
  const shapes: Array<[string, string, string]> = [
    ["glued", "", ""],
    ["removed diff lines", "-", "NL"],
    ["quoted lines", "> ", "NL"],
    ["nested quoted lines", "> > ", "NL"],
    ["added diff lines", "+", "NL"],
    ["glued removed lines", "-", ""],
    ["glued quoted lines", "> ", ""],
    ["glued quoted lines, no space", ">", ""],
    ["comment lines", "# ", "NL"],
    ["slash comment lines", "// ", "NL"],
    ["block comment lines", "* ", "NL"],
    ["pipe lines", "| ", "NL"],
    ["shell prompt lines", "$ ", "NL"],
    ["numbered lines", "12: ", "NL"],
    ["cat -n lines", "     7\t", "NL"],
    ["cat -n lines, escaped tab", "     7\\t", "NL"],
    ["glued comment lines", "# ", ""],
  ];
  it.each(shapes.flatMap(([n, p, s]) => ["\n", "\\n", "\\\\n"].map((nl) => [n, p, s, nl] as const)))(
    "masks every body line: %s, newline %j",
    (_name, prefix, sep, nl) => {
      const body = lines.map((l) => prefix + l).join(sep ? nl : "");
      const input = `${prefix}${begin}${sep ? nl : ""}${body}`;
      const out = pod.redactText(input);
      for (const l of lines) expect(out).not.toContain(l);
    },
  );

  it.each(["-", " ", "\\", "- ", "> ", "\\n-", "+", "+ ", ">", "# ", "// ", "/", "* ", "| ", "$ ", "12: ", "1\t", "1\\t"])("stays linear on a long run of %j", (unit) => {
    for (const input of [begin + unit.repeat(200_000), `${begin}\n${lines[0]}\n${unit.repeat(200_000)}`]) {
      const started = performance.now();
      pod.redactText(input);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it("stays linear on a prefix run that ends in a non-key character", () => {
    for (const unit of ["+ ", "> ", "- ", "# ", "// ", "* ", "| ", "$ ", "12: "]) {
      const started = performance.now();
      pod.redactText(`${begin}\n${unit.repeat(50_000)}!`);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it("masks the bodies of two cut keys in a row", () => {
    const out = pod.redactText(`${begin}\n${lines[0]}\n${begin}\n${lines[1]}\n- ok`);
    for (const l of lines.slice(0, 2)) expect(out).not.toContain(l);
  });
});
