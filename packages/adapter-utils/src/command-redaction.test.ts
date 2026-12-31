import { describe, expect, it } from "vitest";
import { redactCommandText, REDACTED_COMMAND_TEXT_VALUE } from "./command-redaction.js";

describe("redactCommandText cost on private-key headers with no end line (BLO-66788)", () => {
  it("scans to the end once", () => {
    const header = ["-----BEGIN PRIVATE", "KEY-----"].join(" ");
    const input = `${header}\n`.repeat(40_000);
    const started = performance.now();
    expect(redactCommandText(input)).not.toContain("BEGIN");
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 600_000);
});

describe("redactCommandText private keys", () => {
  // Markers are assembled so no key-shaped literal sits in the source.
  const label = ["PRIVATE", "KEY-----"].join(" ");
  const begin = `-----BEGIN ${label}`;
  const end = `-----END ${label}`;
  const first = "A1".repeat(32);
  const second = "Q2".repeat(32);

  it.each([
    ["all five dashes", begin.slice(5), `\n${end}`],
    ["three of the dashes", begin.slice(3), `\n${end}`],
    ["all five dashes, cut short", begin.slice(5), ""],
  ])("redacts a key whose BEGIN shares %s with the END before it", (_label, nextBegin, tail) => {
    const redacted = redactCommandText(`${begin}\n${first}\n${end}${nextBegin}\n${second}${tail}`);

    expect(redacted).toBe(REDACTED_COMMAND_TEXT_VALUE.repeat(2));
  });

  it.each([
    ["doubly escaped newlines", "\\\\n", ""],
    ["doubly escaped CRLF", "\\\\r\\\\n", ""],
    ["a cut escaped newline", "\\n", "\\"],
    ["a cut doubly escaped newline", "\\\\n", "\\\\"],
    ["a cut escaped CRLF", "\\r\\n", "\\r\\"],
  ])("redacts all of a cut block with %s", (_name, newline, cut) => {
    const block = [begin, first, "c2hvcnQ="].join(newline) + cut;

    expect(redactCommandText(block)).toBe(REDACTED_COMMAND_TEXT_VALUE);
  });

  it.each([
    ["a quote and brace", '{"out":"', "\\n", '"}'],
    ["an escaped quote", '{"out":"{\\"log\\":\\"', "\\\\n", '\\"}"'],
    ["a bracket and more lines", "(", "\n", ")\nnext line"],
    ["a code fence", "```\n", "\n", "\n```"],
  ])("redacts a cut block's short tail before %s", (_name, open, newline, close) => {
    const block = [begin, first, "c2hvcnQ=", "=ab12"].join(newline);

    expect(redactCommandText(open + block + close)).toBe(open + REDACTED_COMMAND_TEXT_VALUE + close);
  });

  it.each([
    ["three dots", "..."],
    ["three dots after a space", " ..."],
    ["a Unicode ellipsis", "\u2026"],
    ["a bracketed marker", "[truncated]"],
    ["a bracketed marker on its own line", "\n[truncated 5 chars]"],
    ["a parenthesised marker", "\n(truncated)"],
    ["a dotted suffix", ".host.internal"],
  ])("redacts a cut block's short tail before %s", (_name, marker) => {
    const redacted = redactCommandText([begin, first, "c2hvcnQ="].join("\n") + marker);

    expect(redacted).not.toContain("c2hvcnQ=");
  });

  it.each([
    ["real newlines", "\n"],
    ["escaped newlines", "\\n"],
  ])("redacts a whole token glued to a partial END marker, %s", (_name, newline) => {
    const token = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJwcm9iZSJ9", "c2lnbmF0dXJlc2ln"].join(".");
    const redacted = redactCommandText([begin, first, token].join(newline) + "-----END RSA PRIV");

    expect(redacted).toBe(`${REDACTED_COMMAND_TEXT_VALUE}-----END RSA PRIV`);
  });

  it.each(["new", "releases"])("redacts a cut block whose header value spells a literal escape (%s)", (word) => {
    const redacted = redactCommandText(`${begin}\nComment: C:\\keys\\${word}\n\n${first}\n`);

    expect(redacted).not.toContain(first);
  });

  it("leaves prose with quotes after a cut block", () => {
    const prose = '\nand then the server said "ok"';

    expect(redactCommandText(`${begin}\n${first}${prose}`)).toBe(REDACTED_COMMAND_TEXT_VALUE + prose);
  });

  it("leaves text between two separate blocks", () => {
    const block = `${begin}\n${first}\n${end}`;

    expect(redactCommandText(`${block} and ${block}`)).toBe(
      `${REDACTED_COMMAND_TEXT_VALUE} and ${REDACTED_COMMAND_TEXT_VALUE}`,
    );
  });

  it.each([
    ["a whole block", true, "\n"],
    ["a block cut before its END line", false, "\n"],
    ["a cut block with escaped newlines", false, "\\n"],
  ])("redacts PGP armor: %s", (_name, whole, newline) => {
    const label = ["PGP PRIVATE", "KEY BLOCK"].join(" ");
    const body = "c3ludGhldGljLW5vdC1hLXJlYWwta2V5LWJvZHktbGluZQ".repeat(2);
    const lines = [`-----BEGIN ${label}-----`, "Version: synthetic 1.0", "", body, "=ab12"];
    if (whole) lines.push(`-----END ${label}-----`);

    expect(redactCommandText(lines.join(newline))).toBe(REDACTED_COMMAND_TEXT_VALUE);
  });

  it.each([
    ["a short final line and checksum", ["c2hvcnQ=", "=ab12"], "\n"],
    ["a short final line and a cut END line", ["c2hvcnQ=", "-----END PGP PRIV"], "\n"],
    ["a cut END line with escaped newlines", ["=ab12", "-----E"], "\\n"],
    ["a header value holding a backslash", [], "\n", "Comment: C:\\keys \\u003c"],
    ["encrypted PEM headers", [], "\n", "Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,00FF"],
  ])("redacts all of a cut block with %s", (_name, tail, newline, header = "Version: synthetic") => {
    const label = ["PGP PRIVATE", "KEY BLOCK"].join(" ");
    const body = "c3ludGhldGljLW5vdC1hLXJlYWwta2V5LWJvZHktbGluZQ".repeat(2);
    const block = [`-----BEGIN ${label}-----`, header, "", body, ...tail].join(newline);

    expect(redactCommandText(block)).toBe(REDACTED_COMMAND_TEXT_VALUE);
  });

  it.each(["PRIVATE_KEY=", "--private-key ", "TOKEN=", "TOKEN=glued", "Authorization: Bearer "])(
    "redacts a key block that follows %s (BLO-65644)",
    (prefix) => {
      expect(redactCommandText(`${prefix}${begin}\n${first}\n${end}`)).not.toContain(first);
      const armor = ["PGP PRIVATE", "KEY BLOCK-----"].join(" ");
      expect(redactCommandText(`${prefix}-----BEGIN ${armor}\n${first}\n-----END ${armor}`)).not.toContain(first);
    },
  );

  it.each([
    ["PASSWORD=Sup3rSecret99!Extra", "Extra"],
    ['DATABASEPASSWORD="correct horse battery"', "horse"],
  ])("still redacts %s after a cut-off key block (BLO-65644)", (assignment, leftover) => {
    expect(redactCommandText(`${begin}\n${first}\n${assignment}`)).not.toContain(leftover);
  });

  it.each([
    ["a header value", `\nComment: ${"x".repeat(16_000_000)}\n\n`],
    ["a whitespace run", " ".repeat(16_000_000)],
  ])("redacts a cut block with a very long %s (BLO-66530)", (_name, middle) => {
    expect(redactCommandText(`${begin}${middle}${first}`)).toBe(REDACTED_COMMAND_TEXT_VALUE);
  });

  it.each(["\n", "\\n", "\\\\n"])("leaves no token segment after a cut block joined by %j (BLO-66530)", (newline) => {
    const token = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJzeW50aGV0aWMifQ", "c2lnbmF0dXJlLXN5bnRoZXRpYw"];
    const output = redactCommandText([begin, first, token.join(".")].join(newline));

    expect(output).not.toContain(token[1]);
    expect(output).not.toContain(token[2]);
  });

  // The walk can take a token's first segment, which hides the rest from the JWT rule.
  it.each(["\n", "\\n", "\\\\n"])("leaves no token segment when the head has a `_` past 16 characters, joined by %j", (newline) => {
    const token = [`${"A".repeat(20)}_ab`, "eyJzdWIiOiJzeW50aGV0aWMifQ", "c2lnbmF0dXJlLXN5bnRoZXRpYw"];
    const output = redactCommandText([begin, first, token.join(".")].join(newline));

    expect(output).not.toContain(token[1]);
    expect(output).not.toContain(token[2]);
  });

  it.each(["\n", "\\n", "\\\\n"])("redacts a key line with dotted text attached, joined by %j", (newline) => {
    for (const line of [first, `${first.slice(0, 60)}+xy`]) {
      const output = redactCommandText([begin, first, `${line}.backend01.internal`].join(newline));

      expect(output).not.toContain(first.slice(0, 60));
    }
  });

  it.each(["", ".host"])("does not eat the header of a block glued to a cut one after %j", (glue) => {
    const second = "c2Vjb25kc2Vjb25kc2Vjb25k".repeat(2);

    expect(redactCommandText(`${begin}\n${first}${glue}${begin}\n${second}`)).not.toContain(second);
  });

  it.each([
    ["a closing quote", '","ok":1}'],
    ["an escaped newline and a closing quote", '\\\\n","ok":1}'],
  ])("ends a doubly escaped header value before %s", (_name, rest) => {
    const output = redactCommandText(`{"out":"${begin}\\\\nComment: x\\\\n${rest}`);

    expect(output.endsWith('","ok":1}')).toBe(true);
  });

  it("ends a doubly escaped header value where the body starts", () => {
    const output = redactCommandText(`{"out":"${begin}\\\\nComment: x\\\\n\\\\n${first}","ok":1}`);

    expect(output).toBe(`{"out":"${REDACTED_COMMAND_TEXT_VALUE}","ok":1}`);
  });

  it("keeps a literal backslash-n inside a header value", () => {
    const output = redactCommandText(`${begin}\\nComment: C:\\\\new\\n${first}`);

    expect(output).toBe(REDACTED_COMMAND_TEXT_VALUE);
  });

  it.each(["releasesigningkey2024.asc", "releasesigningkey2024\\\\release.asc"])(
    "redacts the body after a header value ending in the path %s",
    (file) => {
      const output = redactCommandText(`${begin}\nComment: C:\\\\keys\\\\${file}\n${first}`);

      expect(output).not.toContain(first);
    },
  );

  // A regex that repeats a group per character overflows its stack at about 9M characters.
  it.each(["token=", "--token ", "Authorization: Bearer "])("redacts a very long value after %s (BLO-65644)", (prefix) => {
    for (const value of ["a".repeat(12_000_000), "a-".repeat(6_000_000)]) {
      expect(redactCommandText(prefix + value)).toBe(`${prefix}***REDACTED***`);
    }
  });

  it.each(["\n", "\t", "\r", "\u0001"])("keeps serialized JSON parseable after %j (BLO-66992)", (gap) => {
    const part = (value: string) => Buffer.from(value).toString("base64url");
    const token = [part('{"alg":"dir"}'), "", part("synthetic-iv"), part("body"), part("synthetic-tag-16")].join(".");
    const line = JSON.stringify({ text: `got${gap}${token} end` });
    expect(JSON.parse(redactCommandText(line))).toEqual({ text: `got${gap}${REDACTED_COMMAND_TEXT_VALUE} end` });
  });
});

describe("redactCommandText serialized input (BLO-67473)", () => {
  it("masks a value before an escaped quote and keeps the line parseable", () => {
    // Built at runtime so no credential literal sits in the source.
    const value = ["abc", "123", "def", "456"].join("");
    const inners = [`-H "Authorization: Bearer ${value}"`, `curl --token ${value}"`];
    for (const inner of inners) {
      for (const line of [JSON.stringify({ a: inner }), JSON.stringify(JSON.stringify({ a: inner }))]) {
        const out = redactCommandText(line);
        expect(out).not.toContain(value);
        expect(() => JSON.parse(out)).not.toThrow();
      }
    }
  });
  // Assembled so no literal here has a credential shape.
  const body = "NOTAREAL0123456789abcdefghijklmn";
  const values = [
    "ghp_" + body,
    "github_pat_" + body,
    "AKIA" + "NOTAREAL01234567",
    "AIza" + body,
    "xoxb-" + body,
    "sk-" + body,
  ];

  describe.each(["\b", "\f", "\n", "\r", "\t", "\u0001", "\u001b"])("case group %#", (gap) => {
    it.each(values)("value %#", (value) => {
      const line = JSON.stringify({ text: `got${gap}${value} end` });
      expect(JSON.parse(redactCommandText(line))).toEqual({ text: `got${gap}${REDACTED_COMMAND_TEXT_VALUE} end` });
    });

    it.each(["Authorization: Bearer ", "-password "])("prefix %#", (prefix) => {
      const line = JSON.stringify({ text: `got${gap}${prefix}${body} end` });
      expect(JSON.parse(redactCommandText(line))).toEqual({
        text: `got${gap}${prefix}${REDACTED_COMMAND_TEXT_VALUE} end`,
      });
    });
  });

  it("leaves benign words unchanged", () => {
    const line = JSON.stringify({ text: `got\ntask-${body} disk-${body}` });
    expect(redactCommandText(line)).toBe(line);
  });
});

describe("redactCommandText cost on long runs of name characters (BLO-66856)", () => {
  it.each(["a-", "-", "x--", "token", "TOKEN_", "a-------.", "aaaaaaaa.", "TOKEN=a ", '--token TOKEN="," '])("is linear over 1 MiB of %j", (unit) => {
    const started = performance.now();
    redactCommandText(`token ${unit.repeat(Math.ceil(2 ** 20 / unit.length))}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 600_000);

  const jwt = ["eyJhbGciOiJI", "eyJzdWIiOiIx", "c2lnbmF0dXJl"].join(".");

  it.each([
    ["x--token=abc123", "x--token=***REDACTED***"],
    ["a-a--my-secret abc123 tail", "a-a--my-secret ***REDACTED*** tail"],
    ["--my-token-name=abc123", "--my-token-name=***REDACTED***"],
    ["-x-api_key=abc123", "-x-api_key=***REDACTED***"],
    ["a-token abc123", "a-token abc123"],
    [`see --${jwt} now`, "see --***REDACTED*** now"],
    [`a-b-${jwt}`, "***REDACTED***"],
    [`${jwt}--`, "***REDACTED***"],
  ])("redacts %j as before", (input, expected) => {
    expect(redactCommandText(input)).toBe(expected);
  });
});

describe("redactCommandText: a token right after a serialized escape (BLO-69438)", () => {
  const jwt = ["eyJhbGciOiJI", "eyJzdWIiOiIx", "c2lnbmF0dXJl"].join(".");

  it.each(["n", "r", "t"])("masks it and keeps the escape, so the JSON still parses (\\%s)", (c) => {
    const out = redactCommandText(JSON.stringify({ a: `x${JSON.parse(`"\\${c}"`)}${jwt} tail` }));
    expect(out).toBe(`{"a":"x\\${c}${REDACTED_COMMAND_TEXT_VALUE} tail"}`);
    expect(() => JSON.parse(out)).not.toThrow();
  });
});

describe("redactCommandText on serialized JSON (BLO-67097)", () => {
  it.each(["\n", "\t", "\r", "\b", "\f", "\u001b"])("keeps a three-part match parseable after %j", (gap) => {
    const part = (value: string) => Buffer.from(value).toString("base64url");
    const token = [part('{"alg":"HS256"}'), part("synthetic-claims"), part("synthetic-signature")].join(".");
    const line = JSON.stringify({ text: `got${gap}${token} end` });
    expect(JSON.parse(redactCommandText(line))).toEqual({ text: `got${gap}${REDACTED_COMMAND_TEXT_VALUE} end` });
  });
});

describe("redactCommandText on serialized quoted values (BLO-67097)", () => {
  const value = ["synthetic", "value", "123456"].join("-");
  const masked = REDACTED_COMMAND_TEXT_VALUE;

  it.each([
    [`TOKEN="${value}"`, `TOKEN="${masked}"`],
    [`TOKEN="two ${value}"`, `TOKEN="${masked}"`],
    [`TOKEN="${value}`, `TOKEN="${masked}`],
    [`say "TOKEN=${value}"`, `say "TOKEN=${masked}"`],
    [`run --token "${value}"`, `run --token "${masked}"`],
    [`run --token="${value}"`, `run --token="${masked}"`],
    [`say "run --token ${value}"`, `say "run --token ${masked}"`],
    [`Authorization: Bearer "${value}"`, `Authorization: Bearer "${masked}"`],
    [`say "Authorization: Bearer ${value}"`, `say "Authorization: Bearer ${masked}"`],
    [`run --password ""`, `run --password ""`],
  ])("handles quoted input, case %#", (input, expected) => {
    const once = JSON.stringify({ text: input });
    expect(JSON.parse(redactCommandText(once))).toEqual({ text: expected });
    const twice = JSON.stringify({ outer: once });
    expect(JSON.parse(JSON.parse(redactCommandText(twice)).outer)).toEqual({ text: expected });
  });

  const two = "\\".repeat(2);
  it.each([
    ["run --token ", two, `${two}"`],
    ["Authorization: Bearer ", two, ""],
    ["TOKEN=", two, ""],
    ["TOKEN=", "\\".repeat(64), ""],
    ["run --token ", "\\".repeat(65), ""],
  ])("masks after %j with a longer opener, case %#", (name, slashes, closer) => {
    expect(redactCommandText(`${name}${slashes}"${value}${closer}`)).toBe(`${name}${slashes}"${masked}${closer}`);
  });

  it.each([",", "]", "}", ":", " "])("keeps a run before a quote followed by %j", (next) => {
    for (const slashes of [two, "\\".repeat(64)]) {
      const input = `TOKEN=${slashes}"${next}"tail"`;
      expect(redactCommandText(input)).toBe(input);
    }
  });

  it.each(["TOKEN=", "run --token ", "run --token=", "Authorization: Bearer "])(
    "leaves a string that ends in a backslash after %j parseable",
    (name) => {
      const line = JSON.stringify([`${name}\\`, "next"]);
      expect(redactCommandText(line)).toBe(line);
    },
  );

  const one = "\\";
  it.each(
    [one, two].flatMap((slashes) => [
      [`run --token ${slashes}"--password `, ""],
      [`run --token ${slashes}"PASSWORD="`, `"`],
      [`Authorization: Bearer ${slashes}"--password `, ""],
      [`TOKEN=${slashes}"--password=`, ""],
    ]),
  )("handles an escaped quote before another name, case %#", (before, after) => {
    expect(redactCommandText(`${before}${value}${after}`)).not.toContain(value);
    const line = JSON.stringify([`${before}${value}${after}`]);
    expect(redactCommandText(line)).not.toContain(value);
    expect(() => JSON.parse(redactCommandText(line))).not.toThrow();
  });

  const long = "x".repeat(70);
  it.each([
    ...[":", "=", ",", "]", "}"].flatMap((first) => [
      `run --token ${one}"--password ":${first}${value}"`,
      `run --token ${two}"--password "${first}${value}"`,
    ]),
    `run --token ${one}"--password=" ${value}"`,
    `run --token ${one}"--password-${long} ${value}`,
    `run --token ${one}"--${long}-password ${value}`,
    `run --token ${one}"abcToken=}${value}${one}"`,
    `Authorization: Bearer ${one}"abcToken=${value}${one}"`,
    `TOKEN=${one}"abcToken=}${value}`,
    `run --token ${one}"--password ${one}"${value}${one}"`,
    `run --token ${one}"PASSWORD=${two}${one}"${value}`,
  ])("masks a value that follows or contains another name, case %#", (input) => {
    expect(redactCommandText(input)).not.toContain(value);
  });

  it.each([`run --token --password="${value}${one}`, `TOKEN=${one}"${value}${two}`])(
    "keeps a serialized line with a trailing backslash parseable, case %#",
    (input) => {
      const output = redactCommandText(JSON.stringify([input]));
      expect(output).not.toContain(value);
      expect(() => JSON.parse(output)).not.toThrow();
    },
  );

  it.each([
    `Authorization: Bearer --token --password ${value}`,
    `run --token TOKEN= password ="${value}"`,
    `run --token ${one}"--password ${one}"${one}${value}${one}"`,
  ])("masks a value after a name that is itself another rule's value, case %#", (input) => {
    expect(redactCommandText(input)).not.toContain(value);
  });

  it.each([`run --token TOKEN=`, `Authorization: Bearer --token `])(
    "keeps a line parseable when a name sits inside an earlier value, case %#",
    (name) => {
      const line = JSON.stringify([name, "x"]);
      expect(JSON.parse(redactCommandText(line))).toHaveLength(2);
    },
  );

  it("still masks a quoted secret that only looks like an assignment", () => {
    expect(redactCommandText(`TOKEN=${one}"abcTokenXyz==`)).toBe(`TOKEN=${one}"${masked}`);
  });

  it("stays linear on long backslash runs", () => {
    for (const opener of [63, 100_000]) {
      const input = `TOKEN=${"\\".repeat(opener)}"${"\\".repeat(400_000)}`;
      const started = performance.now();
      redactCommandText(input);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });
});

describe("redactCommandText serialized value at end of string (BLO-69995)", () => {
  it.each([
    [`{"m":"password=hunter2"}`, "hunter2"],
    [`{"m":"Authorization: Bearer abc123def"}`, "abc123def"],
  ])("keeps %s parseable", (input, secret) => {
    const out = redactCommandText(input);
    expect(out).toContain(REDACTED_COMMAND_TEXT_VALUE);
    expect(out).not.toContain(secret);
    expect(() => JSON.parse(out)).not.toThrow();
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
      const out = redactCommandText(input);
      for (const l of lines) expect(out).not.toContain(l);
    },
  );

  it.each(["-", " ", "\\", "- ", "> ", "\\n-", "+", "+ ", ">", "# ", "// ", "/", "* ", "| ", "$ ", "12: ", "1\t", "1\\t"])("stays linear on a long run of %j", (unit) => {
    for (const input of [begin + unit.repeat(200_000), `${begin}\n${lines[0]}\n${unit.repeat(200_000)}`]) {
      const started = performance.now();
      redactCommandText(input);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it("stays linear on a prefix run that ends in a non-key character", () => {
    for (const unit of ["+ ", "> ", "- ", "# ", "// ", "* ", "| ", "$ ", "12: "]) {
      const started = performance.now();
      redactCommandText(`${begin}\n${unit.repeat(50_000)}!`);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });

  it("masks the bodies of two cut keys in a row", () => {
    const out = redactCommandText(`${begin}\n${lines[0]}\n${begin}\n${lines[1]}\n- ok`);
    for (const l of lines.slice(0, 2)) expect(out).not.toContain(l);
    expect(out).not.toContain("- ok"); // the trailing bullet is masked by the tail alternative
  });
});

describe("redactCommandText quoted values (BLO-70100)", () => {
  // Built at runtime so no credential-shaped literal sits in the source.
  const parts = ["hunter", "two"];
  const cases: [string, string][] = [
    [`--password "${parts.join(" ")}"`, `--password "${REDACTED_COMMAND_TEXT_VALUE}"`],
    [`--password '${parts.join(" ")}'`, `--password '${REDACTED_COMMAND_TEXT_VALUE}'`],
    [`--password "it's a ${parts[0]}"`, `--password "${REDACTED_COMMAND_TEXT_VALUE}"`],
    [`--password 'say "${parts[0]}" now'`, `--password '${REDACTED_COMMAND_TEXT_VALUE}'`],
    [`PASSWORD="it's-${parts[0]}" go`, `PASSWORD="${REDACTED_COMMAND_TEXT_VALUE}" go`],
    [`PASSWORD='a "${parts[0]}" c' go`, `PASSWORD='${REDACTED_COMMAND_TEXT_VALUE}' go`],
    // A chunk cut inside the value: no closing quote.
    [`--password "${parts.join(" ")}`, `--password "${REDACTED_COMMAND_TEXT_VALUE}`],
    [`PASSWORD='it"s ${parts[0]}`, `PASSWORD='${REDACTED_COMMAND_TEXT_VALUE}`],
    // A terminal colour code directly before the option (BLO-70100).
    [`\u001b[0m--token "${parts.join(" ")}"`, `\u001b[0m--token "${REDACTED_COMMAND_TEXT_VALUE}"`],
    // A JSON string's closing quote is not an opener: the structure after it stays.
    ['["TOKEN="]', '["TOKEN="]'],
    ['{"a":"run --token "}', '{"a":"run --token "}'],
    ['"TOKEN=",', '"TOKEN=",'],
  ];
  it.each(cases)("masks the whole value in %s", (input, expected) => {
    expect(redactCommandText(input)).toBe(expected);
  });

  it.each([
    '["TOKEN=","x"]',
    '["run --token ", "x"]',
    '["TOKEN=",{}]',
    '{"a":"TOKEN="}\n{"b":1}',
    JSON.stringify([JSON.stringify(["--token ", "x"])]),
    JSON.stringify([JSON.stringify([JSON.stringify(["--token ", "x"])])]),
    JSON.stringify({ p: "C:\\", k: "--token ", z: "x" }),
  ])("keeps the JSON after a string as it is: %s", (input) => {
    expect(redactCommandText(input)).toBe(input);
  });

  it.each([
    ["API_TOKEN='{}'", `API_TOKEN='${REDACTED_COMMAND_TEXT_VALUE}'`],
    ['--password "{}"', `--password "${REDACTED_COMMAND_TEXT_VALUE}"`],
    // A stray quote before it: no pair on the line is sure.
    ['say "hi --token "}"', `say "hi --token "${REDACTED_COMMAND_TEXT_VALUE}"`],
    ['--secret ",,,"', `--secret "${REDACTED_COMMAND_TEXT_VALUE}"`],
    ['PASSWORD=","', `PASSWORD="${REDACTED_COMMAND_TEXT_VALUE}"`],
    ['--token "]]"', `--token "${REDACTED_COMMAND_TEXT_VALUE}"`],
    ["X_TOKEN='}'", `X_TOKEN='${REDACTED_COMMAND_TEXT_VALUE}'`],
    [String.raw`{"cmd":"PASSWORD=\",\""}`, String.raw`{"cmd":"PASSWORD=\"${REDACTED_COMMAND_TEXT_VALUE}\""}`],
  ])("masks a quoted secret made only of delimiters: %s", (input, expected) => {
    expect(redactCommandText(input)).toBe(expected);
  });

  it("stays linear on long quote, space and backslash runs", () => {
    for (const run of ["'\"", " ", "\\", ","]) {
      for (const head of ['PASSWORD="', '--password "']) {
        const started = performance.now();
        redactCommandText(head + run.repeat(300_000));
        expect(performance.now() - started).toBeLessThan(2_000);
      }
    }
  });
});

describe("redactCommandText prefixed vendor tokens (BLO-67685)", () => {
  // Built at runtime so no literal credential shape sits in the source.
  const values = [
    ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4"],
    ["glpat", "-abcdEFGH1234ijklMNOPqr"],
    ["glpat", "-abcdEFGH1234ijkl"],
    ["rk_li", "ve_abcdEFGH1234ijklMNOP5678"],
    ["sk_li", "ve_abcdEFGH1234ijklMNOP5678"],
    ["pk_li", "ve_abcdEFGH1234ijklMNOP5678"],
    ["gs", "k_abcdEFGH1234ijklMNOP5678"],
  ].map(([a, b]) => a + b);
  const leads = ["x ", "\u001b[32m", "\\u001b[32m", "\u001b[1;32m", "\r\u001b[2K", "\u001b[?25h"];

  it.each(values.flatMap((value) => leads.map((lead) => [lead, value] as const)))(
    "masks the value after lead %j, raw and serialized",
    (lead, value) => {
      expect(redactCommandText(lead + value)).not.toContain(value);
      const line = JSON.stringify({ text: lead + value });
      const out = redactCommandText(line);
      expect(out).not.toContain(value);
      expect(JSON.parse(out)).toHaveProperty("text");
    },
  );

  it("masks a vendor token that is a segment of a dotted composite", () => {
    const sig = "c2lnbmF0dXJl";
    for (const value of values.slice(3)) {
      const out = redactCommandText(`eyJhbGciOiJIUzI1NiJ9.${value}.${sig}`);
      expect(out).not.toContain(sig);
      expect(out).not.toContain(value);
    }
  });
});
