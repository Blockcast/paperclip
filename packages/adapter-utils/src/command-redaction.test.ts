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

  it("stays linear on long backslash runs", () => {
    for (const opener of [63, 100_000]) {
      const input = `TOKEN=${"\\".repeat(opener)}"${"\\".repeat(400_000)}`;
      const started = performance.now();
      redactCommandText(input);
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });
});

describe("redactCommandText on quoted values and string boundaries (BLO-67904)", () => {
  const value = ["synthetic", "value", "123456"].join("-");
  const masked = REDACTED_COMMAND_TEXT_VALUE;

  it.each(["run --token ", "run --token=", "TOKEN=", "Authorization: Bearer "])(
    "handles a value in quotes after %j, raw and serialized",
    (prefix) => {
      for (const [quote, inner] of [['"', `two ${value}`], ['"', `it's-${value}`], ["'", `two "${value}"`]]) {
        const input = `${prefix}${quote}${inner}${quote} end`;
        const expected = `${prefix}${quote}${masked}${quote} end`;
        expect(redactCommandText(input)).toBe(expected);
        expect(JSON.parse(redactCommandText(JSON.stringify([input])))).toEqual([expected]);
      }
      const nextLine = `x\n${prefix}"two ${value}"`;
      expect(JSON.parse(redactCommandText(JSON.stringify([nextLine])))).toEqual([`x\n${prefix}"${masked}"`]);
      const escaped = `${prefix}"a\\"${value}" end`;
      expect(redactCommandText(escaped)).toBe(`${prefix}"${masked}" end`);
      expect(JSON.parse(redactCommandText(JSON.stringify([escaped])))).toEqual([`${prefix}"${masked}" end`]);
    },
  );

  it.each(["TOKEN=", "TOKEN=\\", "run --token ", "run --token="])(
    "leaves neighbouring strings alone after %j",
    (name) => {
      const once = JSON.stringify([name, "next"]);
      expect(redactCommandText(once)).toBe(once);
      const twice = JSON.stringify(once);
      expect(redactCommandText(twice)).toBe(twice);
    },
  );

  it.each(['"', "'"])("leaves a following value to its own rule after an empty one in %j", (quote) => {
    const input = `echo "set TOKEN=${quote} && login --password ${quote}$${value}${quote}`;
    expect(redactCommandText(input)).not.toContain(value);
  });

  it.each([
    { cmd: "export TOKEN='abc", cwd: "/x", note: "the users' files" },
    { a: { cmd: "TOKEN='abc" }, b: "users' x" },
    { cmd: "TOKEN='abc \"x\" y", note: "users' z" },
  ])("keeps a single quoted value inside its own field of %j", (record) => {
    for (const input of [JSON.stringify(record), JSON.stringify(JSON.stringify(record))]) {
      expect(redactCommandText(input)).toBe(input);
    }
  });

  it("handles a quoted value next to another name", () => {
    for (const input of [
      `echo "set TOKEN=" && login --password "!${value}"`,
      `run --password "${value} secret=" end`,
    ]) {
      expect(redactCommandText(input)).not.toContain(value);
      expect(redactCommandText(JSON.stringify([input]))).not.toContain(value);
    }
  });

  it("masks a quoted JSON document with several fields, raw and serialized", () => {
    const input = `CREDENTIALS='{"a":"${value}","c":"d"}' end`;
    expect(redactCommandText(input)).toBe(`CREDENTIALS='${masked}' end`);
    expect(JSON.parse(redactCommandText(JSON.stringify([input])))).toEqual([`CREDENTIALS='${masked}' end`]);
  });

  it("masks a quoted JSON document", () => {
    expect(redactCommandText(`CREDENTIALS='{"id":"${value}"}'`)).toBe(`CREDENTIALS='${masked}'`);
  });

  it("stays linear on a long run of spaces after a flag", () => {
    const started = performance.now();
    redactCommandText(`--token${" ".repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("stays linear on unclosed quotes", () => {
    for (const input of [`TOKEN="${"\\a".repeat(200_000)}`, 'TOKEN=\\" '.repeat(40_000)]) {
      const started = performance.now();
      redactCommandText(input);
      expect(performance.now() - started).toBeLessThan(3_000);
    }
  });
});

describe("redactCommandText on quote pairing and string levels (BLO-67904)", () => {
  const value = ["synthetic", "value", "123456"].join("-");
  const masked = REDACTED_COMMAND_TEXT_VALUE;

  it.each([`a":${value}`, `a",${value}`, `a"}${value}`, `Basic {"a":"${value}"}`, `[${value}",q`])(
    "masks a single quoted value holding %j outside a string",
    (inner) => {
      for (const prefix of ["login --password ", "TOKEN=", 'echo "go" && TOKEN=']) {
        expect(redactCommandText(`${prefix}'${inner}' end`)).toBe(`${prefix}'${masked}' end`);
      }
    },
  );

  it("masks a value with a quote and a delimiter inside a serialized string", () => {
    const record = JSON.stringify({ cmd: `login --password 'a":${value}'` });
    expect(redactCommandText(record)).not.toContain(value);
    expect(() => JSON.parse(redactCommandText(record))).not.toThrow();
  });

  it.each([
    { cmd: "export TOKEN='[abc", note: "the users' files" },
    { cmd: "export TOKEN='{abc", note: "the users' files" },
    { cmd: "export TOKEN='abc\\", note: "the users' files" },
  ])("keeps an unclosed value inside its own field of %j", (record) => {
    for (const input of [JSON.stringify(record), JSON.stringify(JSON.stringify(record))]) {
      expect(redactCommandText(input)).toContain("the users' files");
    }
  });

  it("finds the closing quote after a literal trailing backslash", () => {
    const input = JSON.stringify(["export TOKEN='abc\\", "the users' files"]);
    expect(redactCommandText(input)).toContain("the users' files");
  });

  it.each([
    `echo "set TOKEN=" && login --password "\\n${value}"`,
    `echo "set TOKEN=" && echo 'ok' && export PASSWORD=" ${value}"`,
    `echo "set TOKEN=" && login --password " ${value}"`,
  ])("masks the next value when its opening quote could end the previous one: %j", (input) => {
    expect(redactCommandText(input)).not.toContain(value);
    expect(redactCommandText(JSON.stringify([input]))).not.toContain(value);
  });
});
