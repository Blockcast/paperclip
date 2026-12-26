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
