import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  ENVIRONMENT_DUMP_MAX_INERT_GAP,
  ENVIRONMENT_DUMP_MIN_RUN,
  GITHUB_EGRESS_REGION_CLASSES,
  type GitHubEgressScrubClass,
  locateGitHubEgressMatches,
  redactionMarker,
  scrubGitHubEgressNulText,
  scrubGitHubEgressText,
} from "./github-egress-scrub.js";

// Every fixture below is SYNTHETIC. Nothing here is copied from the PEN-2526
// exposure, and nothing here is or was a live credential. The values are shaped
// to trip the detectors and nothing more; see the ticket's standing rule
// against pasting real material into tests "to make it realistic".
const SYNTHETIC_PEM_BODY = [
  "U1lOVEhFVElDLU5PVC1BLVJFQUwtS0VZLXBhZGRpbmctbGluZS1vbmUtLS0tLS0t",
  "U1lOVEhFVElDLU5PVC1BLVJFQUwtS0VZLXBhZGRpbmctbGluZS10d28tLS0tLS0t",
].join("\n");

const SYNTHETIC_PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  SYNTHETIC_PEM_BODY,
  "-----END RSA PRIVATE KEY-----",
].join("\n");

// Header decodes to {"alg":"HS256","typ":"JWT"} — the standard example header.
const SYNTHETIC_JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.c3ludGhldGljLXBheWxvYWQtbm90LXJlYWw.c3ludGhldGljLXNpZ25hdHVyZQ";

// High per-character entropy, obviously fake, mixed case + digits.
const SYNTHETIC_OPAQUE_VALUE = "s7Kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0Tg";
// A 20-letter run, derived rather than written out for the same reason: as a
// literal it is itself credential-shaped and the publish guard refuses it.
const LONG_LEXICAL_TAIL = "abcdefghijklmnopqrstuvwxyz".slice(0, 20);

// PEN-3907 fixtures. DERIVED, not pasted: a 64-hex literal in `name="value"`
// form is exactly what the pre-push guard refuses, so a hardcoded digest here
// would make this very file unpushable from an agent seat until the fix it
// tests has already shipped. Deriving it also makes the fixture self-evidently
// a content digest rather than a value someone chose.
const SYNTHETIC_SHA256 = createHash("sha256").update("pen-3907 fixture").digest("hex");
const SYNTHETIC_SHA1 = createHash("sha1").update("pen-3907 fixture").digest("hex");
const SYNTHETIC_SHA512 = createHash("sha512").update("pen-3907 fixture").digest("hex");

// PEN-3932 fixtures. DERIVED for the same reason as the PEN-3907 ones above:
// an uppercase credential literal is exactly what this change teaches the
// guard to refuse, so pasting one would make this file unpushable the moment
// the fix it tests ships. Deriving from a hash also makes each fixture
// reproducibly random rather than a value someone chose to look random.
const SYNTHETIC_SHA256_UPPER = SYNTHETIC_SHA256.toUpperCase();

/** Canonical RFC 4648 base32 — `A-Z2-7`, the alphabet TOTP/HOTP seeds, recovery
 *  codes and base32-encoded keys all use, and uppercase by construction. */
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function syntheticBase32(length: number, label: string): string {
  const bytes = createHash("sha512").update(label).digest();
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += BASE32_ALPHABET[(bytes[i % bytes.length] as number) % 32] as string;
  }
  return out;
}
const SYNTHETIC_TOTP_SEED = syntheticBase32(40, "pen-3932 totp seed");

describe("scrubGitHubEgressText", () => {
  describe("byte-exact pass-through", () => {
    it("returns ordinary review prose completely unchanged", () => {
      const prose = [
        "## Review",
        "",
        "Two findings, both in `server/src/routes/issues.ts`.",
        "",
        "1. The ownership check at line 13284 precedes the `deletedAt` check, so a",
        "   delete on an already-tombstoned comment 403s instead of returning 200.",
        "2. `LOG_LEVEL=debug` is left on in the staging values file.",
        "",
        "Verified against fadb7ae179f334d46b25fc0b17b5268a9f157ca9 on master.",
        "Clone with git@github.com:Blockcast/paperclip.git and see",
        "https://github.com/Blockcast/paperclip/pull/1435 for context.",
        "",
        "Bumped the dep to 4.1.8 — see node_modules/.pnpm for the resolved tree.",
      ].join("\n");

      const result = scrubGitHubEgressText(prose);

      expect(result.text).toBe(prose);
      expect(result.redacted).toBe(false);
      expect(result.classes).toEqual([]);
    });

    it("does not reformat whitespace, trailing newlines, or CRLF endings", () => {
      const text = "line one\r\n\r\n  indented two\r\n\ttabbed three\r\n\r\n";
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });

    it("leaves a short run of config assignments alone", () => {
      // Below the dump threshold and each value is ordinary config.
      const text = ["PORT=8080", "LOG_LEVEL=debug", "NODE_ENV=test"].join("\n");
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });

    it("handles empty input", () => {
      expect(scrubGitHubEgressText("")).toEqual({ text: "", redacted: false, classes: [] });
    });
  });

  describe("private-key headers with no end line (BLO-66788)", () => {
    const header = ["-----BEGIN PRIVATE", "KEY-----"].join(" ");
    const end = ["-----END PRIVATE", "KEY-----"].join(" ");

    it.each([
      ["headers only", `${header}\n`.repeat(40_000)],
      ["end lines that open the next key", `${header}\n` + `${end}${header.slice(5)}\n`.repeat(20_000)],
    ])("takes the rest of the text in one scan: %s", (_name, input) => {
      const started = performance.now();
      expect(scrubGitHubEgressText(`before\n${input}`).text).toBe(`before\n${redactionMarker("private-key-block")}`);
      expect(performance.now() - started).toBeLessThan(3_000);
    }, 600_000);
  });

  describe("detector: private-key-block", () => {
    it("redacts a complete PEM envelope as a single marker", () => {
      const result = scrubGitHubEgressText(`Here is the key:\n${SYNTHETIC_PEM}\nthanks`);

      expect(result.classes).toContain("private-key-block");
      expect(result.text).toBe(
        `Here is the key:\n${redactionMarker("private-key-block")}\nthanks`,
      );
      expect(result.text).not.toContain("BEGIN RSA PRIVATE KEY");
      expect(result.text).not.toContain(SYNTHETIC_PEM_BODY);
    });

    it("fails closed on an unterminated PEM envelope", () => {
      // A dump cut off by a length cap never emits the END line. Passing the
      // remainder through because the envelope is malformed is the whole bug.
      const truncated = `prefix\n-----BEGIN PRIVATE KEY-----\n${SYNTHETIC_PEM_BODY}`;
      const result = scrubGitHubEgressText(truncated);

      expect(result.classes).toContain("private-key-block");
      expect(result.text).toBe(`prefix\n${redactionMarker("private-key-block")}`);
      expect(result.text).not.toContain(SYNTHETIC_PEM_BODY);
    });
  });

  describe("detector: credentialed-uri", () => {
    // Joined so this file does not itself hold a credentialed URI.
    const rest = ["//user", "pass@db.internal/app"].join(":");
    const marker = redactionMarker("credentialed-uri");

    it.each([
      [`1.x.https:${rest}`, `1.${marker}`],
      [`_ab.cd:${rest}`, `_ab.${marker}`],
      [`_1://a:b@https:${rest}`, `_1://a:b@${marker}`],
      [`x.y-https:${rest}`, marker],
    ])("redacts from the first scheme boundary: %s", (input, expected) => {
      expect(scrubGitHubEgressText(input).text).toBe(expected);
    });

    it.each(["eyeyeyey.", "_psk_a"])("scans a long run of %s once", (unit) => {
      const input = unit.repeat(20_000);
      const started = performance.now();
      scrubGitHubEgressText(input);
      expect(performance.now() - started).toBeLessThan(5_000);
    }, 60_000);

    it("counts a lowercase sk- run past the lookahead bound as a key", () => {
      expect(scrubGitHubEgressText(`sk-${"a-".repeat(150)}`).text).toBe(redactionMarker("vendor-key"));
    });

    it("redacts a URI carrying inline credentials", () => {
      const result = scrubGitHubEgressText(
        `Connect via postgres://dbuser:${SYNTHETIC_OPAQUE_VALUE}@db.internal:5432/app now.`,
      );

      expect(result.classes).toContain("credentialed-uri");
      expect(result.text).toBe(`Connect via ${redactionMarker("credentialed-uri")} now.`);
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    // Joined, as above.
    const uri = (scheme: string, tail: string) => `${scheme}:` + `//${tail}`;

    it.each([
      uri("redis", `:${SYNTHETIC_OPAQUE_VALUE}@host`),
      uri("postgres", `user:ab/${SYNTHETIC_OPAQUE_VALUE}@host/db`),
      uri("redis", `:ab/${SYNTHETIC_OPAQUE_VALUE}@host`),
      uri("https", `${SYNTHETIC_OPAQUE_VALUE}@host/repo`),
      uri("https", `${SYNTHETIC_OPAQUE_VALUE}%40x.io@host/repo`),
      uri("https", `ops%40${SYNTHETIC_OPAQUE_VALUE}.io@host/repo`),
    ])("redacts the whole of %#", (input) => {
      expect(scrubGitHubEgressText(input)).toEqual({ text: marker, redacted: true, classes: ["credentialed-uri"] });
    });

    it.each([`:x@host`, `${SYNTHETIC_OPAQUE_VALUE}@host`])("takes a quoted query value along: %#", (tail) => {
      const input = uri("https", `${tail}?token="${SYNTHETIC_OPAQUE_VALUE}"`);
      expect(scrubGitHubEgressText(input).text).toBe(marker);
    });

    it.each([`?sig=abc=`, `?q=`])("keeps the text after a quoted URL ending in a query value: %s", (query) => {
      for (const host of ["user:pw@host", `${SYNTHETIC_OPAQUE_VALUE}@host`]) {
        const url = uri("https", `${host}/blob${query}`);
        expect(scrubGitHubEgressText(`{"u":"${url}","k":1}`).text).toBe(`{"u":"${marker}","k":1}`);
        const assigned = scrubGitHubEgressText(`url="${url}",api_key="${SYNTHETIC_OPAQUE_VALUE}"`);
        expect(assigned.text).toBe(`url="${marker}",api_key="${redactionMarker("high-entropy-assignment")}"`);
      }
    });

    it.each([`:x@host`, `:pw@host`, `u:a/b@host`, `${SYNTHETIC_OPAQUE_VALUE}@host`])(
      "takes a quoted query value opening with + along: %#",
      (tail) => {
        for (const rest of ["", "&x=1"]) {
          const input = uri("https", `${tail}?token="+${SYNTHETIC_OPAQUE_VALUE}${rest}"`);
          expect(scrubGitHubEgressText(input).text).toBe(marker);
        }
      },
    );

    it.each(["$", "!"])("takes a quoted query value opening with %s", (first) => {
      const input = uri("https", `user:pw@host?token="${first}${SYNTHETIC_OPAQUE_VALUE}"`);
      expect(scrubGitHubEgressText(input).text).toBe(marker);
    });

    it.each(["?next=", ","])("redacts a URI that follows rejected userinfo after %s", (joint) => {
      const first = uri("https", "deploy-bot-readonly-mirror@host/r");
      const input = `${first}${joint}${uri("https", `${SYNTHETIC_OPAQUE_VALUE}@host2/x`)}`;
      expect(scrubGitHubEgressText(input).text).toBe(`${first}${joint}${marker}`);
    });

    it.each(["", '"'])("keeps a marker the URI holds whole: %s", (quote) => {
      const token = `${"gh" + "p_"}${SYNTHETIC_OPAQUE_VALUE}`;
      for (const host of ["user:pw@host", `${SYNTHETIC_OPAQUE_VALUE}@host`]) {
        const input = uri("https", `${host}/repo?access_token=${quote}${token}${quote}`);
        const result = scrubGitHubEgressText(input);
        expect(result.text).not.toContain(token);
        expect(result.text.replaceAll(/ ?\[paperclip-egress-scrub redacted: [a-z-]+\]/g, "")).toBe("");
      }
    });

    it.each([`)`, `"`, `'`, `]`, `<`, `>`])("redacts a second URI whose password holds %s", (stop) => {
      for (const first of [":x@h1", "u:a/b@h1"]) {
        const input = `${uri("https", first)},${uri("https", `u:pa${stop}${SYNTHETIC_OPAQUE_VALUE}@db`)}`;
        expect(scrubGitHubEgressText(input).text).toBe(marker);
      }
    });

    it.each(["", '?q="'])("scans a 16 MB tail: %s", (opening) => {
      const input = uri("https", `u:pw@host${opening}${"a".repeat(1 << 24)}`);
      expect(scrubGitHubEgressText(input).text).toBe(marker);
    }, 60_000);

    it("scans a 16 MB run of quoted values", () => {
      const input = uri("https", `u:pw@host?q="a${`="a`.repeat((1 << 24) / 3)}`);
      expect(scrubGitHubEgressText(input).text).toBe(marker);
    }, 60_000);

    it("keeps code concatenated after a quoted URL", () => {
      const code = `"+encodeURIComponent(v)`;
      const input = `"${uri("https", "u:pw@host/x?q=")}${code}`;
      expect(scrubGitHubEgressText(input).text).toBe(`"${marker}${code}`);
    });

    it.each([`"+searchQueryValue`, `".concat(searchQueryValue)`, `'+searchQueryValue`])(
      "takes the next assignment with a quoted value it cannot end: %s",
      (code) => {
        const quote = code[0]!;
        for (const host of ["u:pw@host", `${SYNTHETIC_OPAQUE_VALUE}@host`]) {
          const input = `${quote}${uri("https", `${host}/x?q=`)}${code},apiKey=${quote}${SYNTHETIC_OPAQUE_VALUE}${quote}`;
          expect(scrubGitHubEgressText(input).text).toBe(`${quote}${marker}`);
        }
      },
    );

    it.each([".", "/", "-", "a"])("redacts a quoted value ending in = with %s after its quote", (next) => {
      for (const host of [":pw@host", `${SYNTHETIC_OPAQUE_VALUE}@host`]) {
        const input = uri("https", `${host}/db?secret="${SYNTHETIC_OPAQUE_VALUE}="${next}`);
        expect(scrubGitHubEgressText(input).text).toBe(marker);
      }
    });

    it("redacts what follows a quoted value ending in =", () => {
      const input = uri("https", `${SYNTHETIC_OPAQUE_VALUE}@host?token="abc="${SYNTHETIC_OPAQUE_VALUE}"`);
      expect(scrubGitHubEgressText(input).text).toBe(marker);
    });

    it.each(["$", "!", "%", "#", "*", "@", "{"])(
      "takes a glued URI's quoted value opening with %s",
      (first) => {
        const glued = uri("https", `u:pw@h2?password="${first}${SYNTHETIC_OPAQUE_VALUE}"`);
        const input = uri("https", `u:pw@host?q="x="${glued}`);
        expect(scrubGitHubEgressText(input).text).toBe(marker);
      },
    );

    it.each([`"'`, `'"`])("takes a quoted query value past an inner quote: %s", ([quote, inner]) => {
      for (const host of ["u:pw@host", `${SYNTHETIC_OPAQUE_VALUE}@host`]) {
        const input = uri("https", `${host}?password=${quote}ab${inner}${SYNTHETIC_OPAQUE_VALUE}${quote}`);
        expect(scrubGitHubEgressText(input).text).toBe(marker);
      }
    });

    it("redacts a quoted value holding the start of a marker", () => {
      const input = uri("https", `u:pw@host?token="${SYNTHETIC_OPAQUE_VALUE}[paperclip-egress-scrub x"`);
      expect(scrubGitHubEgressText(input).text).toBe(`${marker} x"`);
    });

    it("takes a marker inside a quoted value whole", () => {
      const nested = redactionMarker("private-key-block");
      const input = uri("https", `u:pw@host?q="a${nested}="b`);
      expect(scrubGitHubEgressText(input).text).toBe(`${marker} ${nested}`);
    });

    it("redacts a token userinfo followed by a placeholder host", () => {
      const input = uri("https", `${SYNTHETIC_OPAQUE_VALUE}@<host>/repo`);
      expect(scrubGitHubEgressText(input).text).toBe(`${marker}<host>/repo`);
    });

    it.each([
      `[${uri("http", "localhost:5173")}](${uri("http", "localhost:5173/@vite/client")})`,
      `\${REG:-${uri("http", "localhost:4873")}}/@scope/pkg`,
      `{"addr":"${uri("redis", ":9090")}","owner":"ops@example.com"}`,
      uri("https", "firstname.lastname%40company.com@host/repo"),
      uri("http", "host:8080/a@b"),
      uri("http", "host:8080?next=/a@b"),
      uri("http", "localhost:${PORT}/@vite/client"),
      uri("http", "localhost:{port}/users/@me"),
      uri("http", "localhost:PORT/@vite/client"),
      uri("http", "localhost:*/@vite/client"),
      uri("http", "localhost:XXXX/@vite/client"),
      uri("http", "localhost:%PORT%/@vite/client"),
      uri("http", "localhost:3000&next=/a@b"),
      uri("http", "127.0.0.1:%d/a@b"),
      uri("http", "[::1]/a@b"),
      uri("http", "[fe80::1]:8080/a@b"),
      `[app](${uri("http", "localhost:3000")}),[me](${uri("https", "x.com/@user")})`,
      `${uri("http", "localhost:5173")}\${base}/@vite/client`,
      `**${uri("http", "localhost:3000")}**/@vite`,
      `{"url":"${uri("http", "h:x/y")}","email":"a@b"}`,
      uri("ssh", "git@host"),
      uri("https", "deploy-bot-readonly-mirror@host/repo"),
    ])("leaves %s alone", (input) => {
      expect(scrubGitHubEgressText(input).text).toBe(input);
    });

    it("keeps the class and host of a vendor token used as userinfo", () => {
      const result = scrubGitHubEgressText(uri("https", `${"gh" + "p_"}${SYNTHETIC_OPAQUE_VALUE}@host/repo`));
      expect(result.classes).toEqual(["vendor-key"]);
      expect(result.text).toContain("@host/repo");
    });

    it.each([
      uri("a", ""),
      uri("a", ":"),
      uri("a", ":b/"),
      uri("a", "b:c/"),
      uri("a", `${"b".repeat(30)}@`),
    ])("scans 1 MiB of %s quickly", (unit) => {
      const input = unit.repeat(Math.ceil((1 << 20) / unit.length));
      const started = performance.now();
      scrubGitHubEgressText(input);
      expect(performance.now() - started).toBeLessThan(5_000);
    }, 60_000);

    it("leaves an SSH remote and a plain https URL alone", () => {
      const text = "git@github.com:Blockcast/paperclip.git and https://api.github.com/repos/a/b";
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });
  });

  describe("detector: jwt", () => {
    it("redacts a token whose header decodes to JSON carrying alg", () => {
      const result = scrubGitHubEgressText(`Authorization: Bearer ${SYNTHETIC_JWT}`);

      expect(result.classes).toContain("jwt");
      expect(result.text).toBe(`Authorization: Bearer ${redactionMarker("jwt")}`);
      expect(result.text).not.toContain(SYNTHETIC_JWT);
    });

    it("redacts a token joined to other text, keeping that text", () => {
      const encode = (value: string) => Buffer.from(value).toString("base64url");
      const jwt = [
        encode(JSON.stringify({ alg: "HS256", typ: "JWT" })),
        encode("synthetic-payload-not-real"),
        encode("synthetic-signature"),
      ].join(".");
      const marker = redactionMarker("jwt");

      for (const [text, expected] of [
        [`dump_${jwt}.txt`, `dump_${marker}.txt`],
        [`dump-${jwt}.txt`, `dump-${marker}.txt`],
        [`filename.${jwt}`, `filename.${marker}`],
        [`dump_${jwt}_${jwt}.txt`, `dump_${marker}.txt`],
        [`${jwt}.${jwt}`, `${marker}.${marker}`],
      ]) {
        const result = scrubGitHubEgressText(text!);
        expect(result.classes).toEqual(["jwt"]);
        expect(result.text).toBe(expected);
      }
    });

    it("finds a joined-on header that is very long or starts with `ew`", () => {
      const encode = (value: string) => Buffer.from(value).toString("base64url");
      const rest = `${encode("synthetic-payload-not-real")}.${encode("synthetic-signature")}`;
      const long = encode(JSON.stringify({ alg: "HS256", pad: "a".repeat(9000) }));
      const spaced = encode('{\n"alg":"HS256"}');
      expect(spaced.startsWith("ew")).toBe(true);

      for (const [prefix, header] of [
        ["-", long],
        ["dump_", long],
        ["dump_", spaced],
        ["-", encode(' {"alg":"HS256"}')],
      ]) {
        const result = scrubGitHubEgressText(`${prefix}${header}.${rest}`);
        expect(result.text).toBe(`${prefix}${redactionMarker("jwt")}`);
      }
    });

    it("covers compact form A (BLO-66809)", () => {
      const encode = (value: string) => Buffer.from(value).toString("base64url");
      const [iv, body, tag] = ["synthetic-iv", "synthetic-ciphertext", "synthetic-tag"].map(encode);
      const token = `${encode(JSON.stringify({ alg: "dir", enc: "A256GCM" }))}..${iv}.${body}.${tag}`;
      const marker = redactionMarker("jwt");

      for (const [text, expected] of [
        [token, marker],
        [`dump_${token}`, `dump_${marker}`],
        [`a.b.${token}.txt`, `a.b.${marker}.txt`],
        [`${token}.${token}`, `${marker}.${marker}`],
        [`${token}...`, `${marker}...`],
      ]) {
        const result = scrubGitHubEgressText(text!);
        expect(result.classes).toEqual(["jwt"]);
        expect(result.text).toBe(expected);
      }
    });

    it("covers compact form B (BLO-66809)", () => {
      const encode = (value: string) => Buffer.from(value).toString("base64url");
      const rest = `${encode("synthetic-payload-not-real")}.${encode("synthetic-signature")}`;

      for (const space of [" ", "\t", "\n", "\r"]) {
        // The second character of the encoding depends on what follows the first.
        for (const json of ['{"alg":"HS256"}', ' {"alg":"HS256"}', '\n{"alg":"HS256"}']) {
          const header = encode(space + json);
          for (const prefix of ["dump_", "dump-", "dump"]) {
            const result = scrubGitHubEgressText(`${prefix}${header}.${rest}`);
            expect(result.text).toBe(`${prefix}${redactionMarker("jwt")}`);
          }
        }
      }
    });

    it("takes the part count from the header (BLO-66809)", () => {
      const encode = (value: string) => Buffer.from(value).toString("base64url");
      const [key, iv, body, tag] = ["synthetic-key", "synthetic-iv", "synthetic-ciphertext", "synthetic-tag"].map(encode);
      const jwe = `${encode(JSON.stringify({ alg: "A256KW", enc: "A256GCM" }))}.${key}.${iv}.${body}.${tag}`;
      const detached = `${encode(JSON.stringify({ alg: "HS256" }))}..${encode("synthetic-signature")}`;
      const marker = redactionMarker("jwt");

      expect(scrubGitHubEgressText(`${jwe}.build.log`).text).toBe(`${marker}.build.log`);
      expect(scrubGitHubEgressText(`${detached}.build.log`).text).toBe(`${marker}.build.log`);
    });

    it("covers compact form C (BLO-66998)", () => {
      const encode = (value: string) => Buffer.from(value).toString("base64url");
      const header = encode(JSON.stringify({ alg: "HS256" }));
      const signature = encode("synthetic-signature");
      const marker = redactionMarker("jwt");

      for (const payload of ["", encode("{}"), encode("1")]) {
        const token = `${header}.${payload}.${signature}`;
        for (const [text, expected] of [
          [token, marker],
          [`dump_${token}.`, `dump_${marker}.`],
        ]) {
          const result = scrubGitHubEgressText(text!);
          expect(result.classes).toEqual(["jwt"]);
          expect(result.text).toBe(expected);
        }
      }

      const value = "q7Rk2mXp9Lw4Tz8Vb3Nc6Jd1Hs5Gf0Ya";
      const claims = encode('{"sub":"1"}');
      const jweHeader = encode(JSON.stringify({ alg: "dir", enc: "A256GCM" }));
      for (const prefix of [`${header}..`, `${header}.v1.`, `${header}.${claims}.`, `${jweHeader}.v1.abcdefgh.`]) {
        for (const [name, operator] of [
          ["API_TOKEN", "="],
          ["API_TOKEN", "=="],
          ["API_TOKEN", '="='],
          ["SERVICE_ACCOUNT_REFRESH_TOKEN_FOR_STAGING_USE", "="],
          ["SECRET", "="],
        ]) {
          const result = scrubGitHubEgressText(`${prefix}${name}${operator}${value}`);
          expect(result.classes).toEqual(["jwt", "high-entropy-assignment"]);
          expect(result.text).toContain(`${marker}.${name}=`);
          expect(result.text).not.toContain(value);
        }
      }
      // Nothing the assignment pass would redact follows, so the last part is a signature or tag.
      const plain = "a".repeat(20);
      for (const token of [
        `${header}.${claims}.${Buffer.alloc(32, 7).toString("base64url")}`,
        `${jweHeader}..abcdefgh.abcdefgh.${Buffer.alloc(16, 7).toString("base64url")}`,
      ]) {
        expect(scrubGitHubEgressText(`${token}=${plain}`).text).toBe(`${marker}=${plain}`);
      }
      // A value longer than the lookahead reads still keeps its name.
      const long = scrubGitHubEgressText(`${header}.${claims}.API_TOKEN=${"a".repeat(200)}${value.repeat(20)}`);
      expect(long.text).toBe(`${marker}.API_TOKEN=${redactionMarker("high-entropy-assignment")}`);
      // Too short for the assignment pass, so nothing is kept for it.
      expect(scrubGitHubEgressText(`${header}.${claims}.API_TOKEN=short`).text).toBe(`${marker}=short`);
    });

    it("finds a joined header whose JSON has nested objects and quoted braces", () => {
      const header = { alg: "ES256", jwk: { kty: "EC", note: 'one } and one " quote, then \\' }, crit: [{}] };
      for (const indent of [0, 2]) {
        const encoded = Buffer.from(JSON.stringify(header, null, indent)).toString("base64url");
        for (const prefix of ["x", "xx", "xxx", "xxxx"]) {
          const result = scrubGitHubEgressText(`${prefix}_${encoded}.synthetic1.synthetic2`);
          expect(result.text).toBe(`${prefix}_${redactionMarker("jwt")}`);
        }
      }
    });

    it("keeps indented JSON that has no `alg`", () => {
      const rows = Array.from({ length: 200 }, (_, id) => ({ id, tags: { name: "synthetic" } }));
      const encoded = Buffer.from(JSON.stringify({ rows }, null, 4)).toString("base64url");
      const text = `${encoded}.synthetic1.synthetic2`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it("keeps long `ey` runs, whether or not they end like a header", () => {
      for (const run of ["ey".repeat(2000), `${"eyAg".repeat(2000)}${Buffer.from("  }").toString("base64url")}`]) {
        const text = `x_${run}.synthetic1.synthetic2`;
        const result = scrubGitHubEgressText(text);
        expect(result.text).toBe(text);
        expect(result.redacted).toBe(false);
      }
    });

    it("leaves a dotted identifier that is not a JWT alone", () => {
      // Matches the three-segment shape but the header does not decode to JSON.
      const text = "See mymodule.submodule.functions for the helper.";
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });
  });

  describe("detector: vendor-key", () => {
    // Synthetic bodies: correct prefix and length, random-looking tail.
    const cases: Array<[string, string]> = [
      ["GitHub server token", "ghs_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"],
      ["GitHub PAT", "ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"],
      ["Paperclip service key", "psk_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1"],
      ["OpenAI key", "sk-S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0Tg"],
      ["Anthropic key", "sk-ant-S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5"],
      ["AWS access key id", "AKIAS7KQ2VT9LM4XB8ND"],
    ];

    for (const [label, token] of cases) {
      it(`redacts a ${label}`, () => {
        const result = scrubGitHubEgressText(`token is ${token} ok`);
        expect(result.classes).toContain("vendor-key");
        expect(result.text).toBe(`token is ${redactionMarker("vendor-key")} ok`);
        expect(result.text).not.toContain(token);
      });
    }
  });

  describe("detector: vendor-key edges (BLO-65644)", () => {
    // Assembled at runtime, so no key-shaped literal sits in the source.
    const tail = "Ab1c".repeat(10);
    const tokens = [
      ["gh", `p_${tail}`],
      ["github_", `pat_${tail}`],
      ["psk", `_${tail}`],
      ["sk", `-${tail}`],
      ["xox", `b-${tail}`],
      ["glpat", `-${tail}`],
      ["AKIA", "ABCD".repeat(4)],
      ["AIza", tail],
      ["dop_v1", `_${"0a1b".repeat(10)}`],
      ["npm", `_${tail}`],
    ].map((parts) => parts.join(""));

    it.each(tokens)("redacts %s joined to a file name by `_`", (token) => {
      const { text } = scrubGitHubEgressText(`dump_${token}_old.txt`);
      expect(text).toContain(`dump_${redactionMarker("vendor-key")}`);
      expect(text).not.toContain(token);
    });

    it.each(["-task-queue-v2-enabled", "-risk-score-v2-threshold-99"])("passes the word %s", (word) => {
      expect(scrubGitHubEgressText(`set ${word} here`).classes).toEqual([]);
    });

    it.each(["0a1b".repeat(5), "ab-Cd-12-ef-gh-ij", "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f"])(
      "redacts an `sk-` token-shaped tail joined to a short flag (%#)",
      (tail) => {
        const { classes } = scrubGitHubEgressText(`-F${["sk", `-${tail}`].join("")}`);
        expect(classes).toContain("vendor-key");
      },
    );

    it.each(["-F", "-pF"])("redacts a key joined to the short flag %s", (flag) => {
      for (const token of tokens) {
        const { text } = scrubGitHubEgressText(`refusing \`${flag}${token}\``);
        expect(text).toBe(`refusing \`${flag}${redactionMarker("vendor-key")}\``);
      }
    });

    it.each([
      ["SSL_CTX_set", "psk", "use_session_callback"],
      ["wpa", "psk", "passphrase_file_path"],
      ["test", "github_pat", "is_redacted_from_logs"],
      ["test", "gho", "is_redacted_from_the_logs"],
    ])("leaves a snake_case name alone: %s_%s_%s", (...parts) => {
      const text = `calls ${parts.join("_")}() here`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it.each(["add-retry-to-the-fetcher", "translation-strings-for-locale"])(
      "leaves hyphenated words that start like a key: sk-%s",
      (words) => {
        const text = `ref is heads/${["sk", words].join("-")}`;
        expect(scrubGitHubEgressText(text).text).toBe(text);
      },
    );

    it.each([
      ["a 16-character run", "0f3a".repeat(8)],
      ["a UUID and no capital", ["0f3a9c1e", "4b2d", "4e8a", "9c1d", "7a6b5c4d3e2f"].join("-")],
      ["a capital and a digit", `proj-${"Ab1-cd_".repeat(6)}`],
      ["words and a digit", "litellm-master-key-1234"],
    ])("still redacts an sk- key with %s", (_label, body) => {
      expect(scrubGitHubEgressText(`key ${["sk", body].join("-")} end`).text).toBe(
        `key ${redactionMarker("vendor-key")} end`,
      );
    });

    it("still redacts a token that follows such words", () => {
      const text = `${["sk", "notes-for-the"].join("-")}-${tokens[0]}`;
      expect(scrubGitHubEgressText(text).classes).toEqual(["vendor-key"]);
    });
  });

  describe("a key with one NUL before it and another inside it", () => {
    // Built at runtime, so no token-shaped literal is committed.
    const tail = "Ab3".repeat(9);
    const fine = [["gh", "p_"].join("") + tail.slice(0, 10), tail] as const;
    const aws = [["AK", "IA"].join("") + "ABCD1234", "EFGH5678"] as const;
    const ocean = [["dop", "_v1_"].join("") + "a1".repeat(10), "b2".repeat(6)] as const;

    it.each([
      ["a GitHub token", fine],
      ["an sk- key", [["s", "k-"].join("") + tail.slice(0, 10), tail] as const],
      ["an AWS key id", aws],
      ["a DigitalOcean key", ocean],
    ])("catches %s", (_name, [head, rest]) => {
      expect(scrubGitHubEgressNulText(`word\0${head}\0${rest}`).classes).toContain("vendor-key");
      expect(scrubGitHubEgressNulText(`word\0${head}\0${rest}\0more`).classes).toContain("vendor-key");
    });

    // These two have a closed tail, so a following word hides the edge a NUL gave them.
    it.each([
      ["an AWS key id", aws],
      ["a DigitalOcean key", ocean],
    ])("catches %s with only a NUL between it and the next word", (_name, [head, rest]) => {
      expect(scrubGitHubEgressNulText(` ${head}\0${rest}\0zzzz`).classes).toContain("vendor-key");
    });

    it("lifts the word edge only where a NUL stood", () => {
      expect(scrubGitHubEgressNulText(`\0word${fine[0]}${fine[1]}`).redacted).toBe(false);
    });

    // UTF-16 puts a NUL beside every ASCII character, which is padding, not an edge.
    it.each([
      ["UTF-16LE", (text: string) => Buffer.from(text, "utf16le").toString("utf8")],
      ["UTF-16BE", (text: string) => Buffer.from(text, "utf16le").swap16().toString("utf8")],
    ])("passes a hyphenated word in %s", (_name, encode) => {
      const word = "see tas" + "k-definition-v2-prod\r\nand dis" + "k-pressure-node-12-total\n";
      for (const text of [word, `\ufeff${word}`]) {
        expect(scrubGitHubEgressNulText(encode(text)).redacted).toBe(false);
      }
    });

    it.each([
      ["an AWS key id", `${aws[0]}${aws[1]}MOREWORD`],
      ["a DigitalOcean key", `${ocean[0]}${"c3".repeat(16)}zz`],
    ])("needs a right edge after %s when the value holds a NUL elsewhere", (_name, run) => {
      expect(scrubGitHubEgressNulText(`${run}\n\0\0binary`).redacted).toBe(false);
      expect(scrubGitHubEgressNulText(`word\0${run}`).redacted).toBe(false);
    });

    it.each([
      ["straight after the shortest key", `word\0${ocean[0]}${ocean[1]}\0abcxyz`],
      ["inside a longer key", `word\0${ocean[0]}${ocean[1]}\0${"c3".repeat(8)}`],
      ["a lone word-shaped piece inside a split key", `word\0${["gh", "p_"].join("")}Ab3Ab3\0kqz\0${"Ab3".repeat(6)}`],
      ["after a key that follows a clean match", `${aws[0]}${aws[1]}MORE ${aws[0]}\0${aws[1]}\0zzzz`],
    ])("takes a NUL %s as its right edge", (_name, text) => {
      expect(scrubGitHubEgressNulText(text).classes).toContain("vendor-key");
    });

    it.each([
      ["a locale table", "si-LK\0sk-SK\0sl-SI\0sq-AL\0sr-Cyrl-RS\0"],
      ["a locale table that starts a value", "sk-SK\0sl-SI\0sq-AL\0sr-Cyrl-RS\0"],
      ["a locale table that starts a line", "locales:\nsk-SK\0sl-SI\0es-419\0sr-Latn-RS\0"],
      ["short strings after a key prefix", `x ${aws[0].slice(0, 4)}\0ABCDEFGH\0IJKLMNOP\0zz`],
      ["a symbol table after a key prefix", `x\0${["ps", "k_"].join("")}handshake\0main\0init\0`],
      ["identifiers after a key prefix", `x\0${["gh", "p_"].join("")}list\0id\0getSessionName\0SSL_CTX_new\0sha256_init\0`],
    ])("does not join %s across two NULs", (_name, text) => {
      expect(scrubGitHubEgressNulText(text).redacted).toBe(false);
    });

    it("passes a very long string between NULs", () => {
      expect(scrubGitHubEgressNulText(`x\0${"ab_".repeat(2_000_000)}\0`).redacted).toBe(false);
    });

    it("catches a short split key followed by a run longer than the lookahead cap", () => {
      const key = `gh\0p_${"aB3".repeat(12)}`;
      expect(scrubGitHubEgressNulText(`word\0${key}\0${"x9Q".repeat(1400)}.`).classes).toContain("vendor-key");
    });

    it("bounds the key lookahead across many NUL-separated pieces", () => {
      const piece = `_${["gh", "p_"].join("")}${"a_".repeat(100)}`;
      const start = Date.now();
      scrubGitHubEgressNulText(Array.from({ length: 3000 }, () => piece).join("\0"));
      expect(Date.now() - start).toBeLessThan(5000);
    });

    // Only `sk-` and `AKIA` end at a second NUL; a random piece is not a word.
    it.each([
      ["a GitHub token after a word", `word\0${fine[0].slice(0, 10)}\0Ab3Ab3\0Ab3Ab3\0Ab3Ab3Ab3`],
      ["a DigitalOcean key before a word", ` ${ocean[0].slice(0, 20)}\0${ocean[0].slice(20)}\0${ocean[1]}\0zzzz`],
      ["a DigitalOcean key after a word", `word\0${ocean[0].slice(0, 20)}\0${ocean[0].slice(20)}\0${ocean[1]}`],
    ])("catches %s split by more than one NUL", (_name, text) => {
      expect(scrubGitHubEgressNulText(text).classes).toContain("vendor-key");
    });

    // The preceding character's low byte is zero, and the key ends the input.
    it("reads a UTF-16BE key that follows a character with a zero low byte", () => {
      const text = Buffer.from(`\u4e00${aws[0]}${aws[1]}`, "utf16le").swap16().toString("utf8");
      expect(scrubGitHubEgressNulText(text).classes).toContain("vendor-key");
    });
  });

  it.each(["\n", "\r\n"])("reads a NUL-separated dump with a value spanning lines (%j)", (newline) => {
    const entries = ["VAR_A=1", "VAR_B=2", `VAR_C=first${newline}second`, "VAR_D=4", "VAR_E=5"];
    for (const text of [entries.join("\0"), `${entries.join("\0")}\0`, `@@\n${entries.join("\0")}`]) {
      expect(scrubGitHubEgressNulText(text).classes).toContain("environment-dump");
    }
    expect(scrubGitHubEgressNulText(`${entries.slice(1).join("\0")}\0`).redacted).toBe(false);
  });

  describe("detector: environment-dump", () => {
    it(`redacts a run of ${ENVIRONMENT_DUMP_MIN_RUN} or more NAME=VALUE lines`, () => {
      const dump = [
        "SERVICE_HOST=paperclip-api.default.svc",
        "SERVICE_PORT=3000",
        "NODE_ENV=production",
        "FEATURE_FLAG_A=true",
        "FEATURE_FLAG_B=false",
      ].join("\n");
      const result = scrubGitHubEgressText(dump);

      expect(result.classes).toContain("environment-dump");
      expect(result.text).toBe(redactionMarker("environment-dump"));
    });

    it.each([
      ["double", ['CCC="first', "second words", 'third"']],
      ["single", ["CCC='first", "second words", "third'"]],
      ["escaped double", ['CCC="first \\"', "second words", 'third"']],
    ])("counts a %s-quoted value that spans lines as one assignment", (_name, spanning) => {
      const dump = ["AAA=1", "BBB=2", ...spanning, "DDD=4", "EEE=5"].join("\n");

      expect(scrubGitHubEgressText(dump).text).toBe(redactionMarker("environment-dump"));
    });

    it("does not let an unclosed quote join or hide assignments", () => {
      const run = Array.from({ length: ENVIRONMENT_DUMP_MIN_RUN }, (_, i) => `VAR_${i}=short`);
      const apart = [...run.slice(0, 2), 'OPEN="left', "echo done", ...run.slice(2, 4)].join("\n");

      expect(scrubGitHubEgressText(apart).redacted).toBe(false);
      expect(scrubGitHubEgressText(['OPEN="left', "echo done", ...run].join("\n")).text).toBe(
        `OPEN="left\necho done\n${redactionMarker("environment-dump")}`,
      );
    });

    it.each([
      ["has assignment-like lines and nothing after it", ['KEY="l1', "EEE=2", 'secret words"']],
      ["closes before `;`", ['KEY="l1', 'secret words";']],
      ["closes before a line continuation", ['KEY="l1', 'secret words" \\']],
      ["closes before a comment", ["KEY='l1", "secret words' # note"]],
    ])("redacts to the end of a quoted value that %s", (_name, spanning) => {
      const dump = ["AAA=1", "BBB=2", "CCC=3", "DDD=4", ...spanning].join("\n");

      expect(scrubGitHubEgressText(dump).text).not.toContain("secret words");
    });

    it.each([
      ["`&&` and a command", '" && ./deploy'],
      ["`>>`", '" >> out.txt'],
      ["a numbered redirect", '" 2>&1'],
      ["a pipe", '" | cat'],
      ["`)`", '")'],
      ["a comma", '",'],
      ["a path", '" ./cmd'],
      ["another assignment", '" NEXT=2'],
    ])("redacts to the end of a quoted value that closes before %s", (_name, closing) => {
      const dump = ["AAA=1", "BBB=2", "CCC=3", "DDD=4", 'KEY="l1', `secret words${closing}`].join("\n");

      expect(scrubGitHubEgressText(dump).text).not.toContain("secret words");
    });

    it("reads `'\\''` as part of a single-quoted value", () => {
      const dump = ["AAA=1", "BBB=2", "CCC=3", "DDD=4", "KEY='it", "'\\''s secret words'"].join("\n");

      expect(scrubGitHubEgressText(dump).text).toBe(redactionMarker("environment-dump"));
    });

    it.each([
      ["another assignment", 'first" NEXT="more'],
      ["an export", 'first" && export NEXT="more'],
    ])("follows a value opened by %s on the closing line", (_name, closing) => {
      const dump = ["AAA=1", "BBB=2", "CCC=3", "DDD=4", 'KEY="l1', closing, 'secret words"'].join("\n");

      expect(scrubGitHubEgressText(dump).text).toBe(redactionMarker("environment-dump"));
    });

    it("reads `'\"'\"'` as part of a single-quoted value", () => {
      const dump = ["AAA=1", "BBB=2", "CCC=3", "DDD=4", "KEY='it", "'\"'\"'s secret words'"].join("\n");

      expect(scrubGitHubEgressText(dump).text).toBe(redactionMarker("environment-dump"));
    });

    it.each([
      ["a `'\\''` right after `=`", ["KEY='sh -c X='\\''y'\\''", "secret words'"]],
      ["a closing quote before a command", ['KEY="l1', 'secret words" npm start']],
      ["a closing quote before `}`", ['KEY="l1', 'secret words"}']],
      ["a closing quote before `]`", ['KEY="l1', 'secret words"]']],
      ["a second value after one that does not close", ['KEY="$HOME"/bin TOKEN="l1', 'secret words"']],
    ])("still reads a multi-line value with %s", (_name, lines) => {
      const dump = ["AAA=1", "BBB=2", "CCC=3", "DDD=4", ...lines].join("\n");

      expect(scrubGitHubEgressText(dump).text).not.toContain("secret words");
    });

    it("counts a value that runs past assignments to open another on its closing line", () => {
      const dump = ["AAA=1", "BBB=2", 'KEY="l1', 'secret words"; OTHER="', "CCC=3", "DDD=4", '"'].join("\n");

      expect(scrubGitHubEgressText(dump).text).not.toContain("secret words");
    });

    it("scans many chained and failed openers without slowing down", () => {
      const chained = 'A01="\n'.concat('B02="; C03="\n'.repeat(100_000));
      const oneLine = `D04=${'x="y" z="y"/ '.repeat(200_000)}`;

      expect(scrubGitHubEgressText(`${chained}\n${oneLine}`).classes).toContain("environment-dump");
    }, 30_000);

    it("redacts a value that a stray quote would otherwise pair past", () => {
      const text = ['XXX="oops', "AAA=1", "BBB=2", "CCC=3", 'YYY="', 'secret words"'].join("\n");

      expect(scrubGitHubEgressText(text).text).toBe(redactionMarker("environment-dump"));
    });

    it("redacts a quoted value inside a longer pairing that crosses unchanged lines", () => {
      const added = ["AAA=1", 'XXX="start', "YYY='", "secret words", "'", "DDD=4", "EEE=5", "FFF=6", "~", 'end"'];

      expect(scrubGitHubEgressText(added.join("\n")).text).not.toContain("secret words");
    });

    it("still sees a quoted value dump next to a huge unclosed quote", () => {
      const huge = `BIG="${"\n".repeat(16 << 20)}`;
      const dump = ["AAA=1", "BBB=2", 'CCC="first', 'second"', "DDD=4", "EEE=5"].join("\n");

      expect(scrubGitHubEgressText(`${huge}\nplain prose\n${dump}`).text.endsWith(
        `plain prose\n${redactionMarker("environment-dump")}`,
      )).toBe(true);
    }, 60_000);

    it("keeps the plain line run that a stray quote would swallow", () => {
      const text = ['XXX="oops', "AAA=1", "BBB=2", "CCC=3", 'YYY="', "tail"].join("\n");

      expect(scrubGitHubEgressText(text).text).toBe(`${redactionMarker("environment-dump")}\ntail`);
    });

    it("does not close an unclosed quote on a later apostrophe in prose", () => {
      const text = ["AA1=1", "AA2=2", "MSG='oops", "some prose", "this doesn't work", "AA3=3", "AA4=4"].join("\n");

      expect(scrubGitHubEgressText(text).redacted).toBe(false);
    });

    // Pins a known limit (see the `shortcut:` at ENV_AFTER_QUOTE_RE): a word-final apostrophe followed by a
    // space is indistinguishable from `secret words' npm start`, so a stray opener can pair with it. Fails closed.
    it("lets a stray single quote close on a word-final apostrophe in prose", () => {
      const text = ["AA1=1", "AA2=2", "MSG='oops", "some prose", "the users' data", "AA3=3", "AA4=4"].join("\n");

      expect(scrubGitHubEgressText(text).text).toBe(redactionMarker("environment-dump"));
    });

    it("reads a quoted value across lines when a NUL sits elsewhere in the text", () => {
      const dump = ["AAA=1", "BBB=2", 'CCC="first', "second words", 'third"', "DDD=4", "EEE=5"].join("\n");

      expect(scrubGitHubEgressText(`bin\0ary\n${dump}`).text).toBe(`bin\0ary\n${redactionMarker("environment-dump")}`);
    });

    it.each([
      ["one 16 MB value", `AAA="${"\n".repeat(16 << 20)}"`],
      ["many large values", `AAA="${"\n".repeat(9999)}"\n`.repeat(1600)],
    ])("still redacts a plain dump next to %s", (_name, huge) => {
      const dump = Array.from({ length: ENVIRONMENT_DUMP_MIN_RUN }, (_, i) => `VAR_${i}=short`).join("\n");

      const { text } = scrubGitHubEgressText(`${huge}\nplain prose\n${dump}`);

      expect(text.endsWith(`plain prose\n${redactionMarker("environment-dump")}`)).toBe(true);
    }, 60_000);

    it.each(['"', "'"])("does not carry a %s-quoted value across a hunk break", (quote) => {
      const text = ["AAA=1", "BBB=2", `CCC=${quote}first`, "@@", `second${quote}`, "DDD=4", "EEE=5"].join("\n");

      expect(scrubGitHubEgressText(text).redacted).toBe(false);
    });

    it("keeps a NUL run that leads into a quoted value", () => {
      const nulRun = ["x", "AAA=1", "BBB=2", "CCC=3", "DDD=4"].join("\0");
      const quoted = ['EEE="first', 'second"', "FFF=6", "GGG=7", "HHH=8", "III=9"].join("\n");

      expect(scrubGitHubEgressText(`${nulRun}\n${quoted}`).text).not.toContain("AAA=1");
    });

    it.each([
      ["inside each value", "ab\0cd", "\n"],
      ["in a comment between entries", "short", "\n# a\0b\n"],
    ])("still sees a newline dump with a NUL %s", (_name, value, between) => {
      const dump = Array.from({ length: ENVIRONMENT_DUMP_MIN_RUN }, (_, i) => `VAR_${i}=${value}`).join(between);
      expect(scrubGitHubEgressText(dump).text).toBe(redactionMarker("environment-dump"));
    });

    it("treats NUL as a line break, as in `env -0` and /proc/<pid>/environ", () => {
      const dump = Array.from({ length: ENVIRONMENT_DUMP_MIN_RUN }, (_, i) => `VAR_${i}=short`).join("\0");

      expect(scrubGitHubEgressText(`${dump}\0`).text).toBe(`${redactionMarker("environment-dump")}\0`);
      expect(scrubGitHubEgressText(dump.replace("\0VAR_1", "\0not an entry\0VAR_1")).redacted).toBe(false);
    });

    it("collapses the whole run into one marker, not one per line", () => {
      const dump = Array.from({ length: 12 }, (_, i) => `VAR_${i}=value_${i}`).join("\n");
      const result = scrubGitHubEgressText(dump);

      const markerCount = result.text.split(redactionMarker("environment-dump")).length - 1;
      expect(markerCount).toBe(1);
    });

    it(`leaves a run of ${ENVIRONMENT_DUMP_MIN_RUN - 1} assignments alone`, () => {
      const text = Array.from({ length: ENVIRONMENT_DUMP_MIN_RUN - 1 }, (_, i) => `VAR_${i}=short`).join(
        "\n",
      );
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });
  });

  describe("PEN-6123: the run rule is value-blind, and stays that way", () => {
    const runOf = (values: string[]) => values.map((value, i) => `VAR_${i}=${value}`).join("\n");

    // A "zero-entropy value" exemption was written for this rule and withdrawn
    // before merge (see the long note in github-egress-scrub.ts). These are the
    // values that defeated it. Each is a literal secret sitting in the blob
    // behind a shape the clause read as information-free, and each is under the
    // 16-character floor of ASSIGNMENT_RE, so nothing else catches them: if the
    // run rule declines, they ship. Pinned as still-refused so the clause
    // cannot be reintroduced in that form without turning this suite red.
    it.each([
      ["a default value is a literal in the blob", "${DB_PASSWORD:-hunter22}"],
      ["a password that begins with $", "$ecretP4ss"],
      ["a command substitution carrying a literal", "$(echo dragon417)"],
      ["a backtick substitution carrying a literal", "`echo admin:hunter22`"],
      ["the quoted form of a default value", '"${API_KEY:-s3cr3t-pw}"'],
      ["an unbounded digit run is a PIN", "824193"],
      ["digits behind an arbitrary alpha suffix", "4471xyz"],
    ])("refuses a bulk dump of %s", (_label, value) => {
      const values = Array.from({ length: ENVIRONMENT_DUMP_MIN_RUN }, () => value);
      expect(scrubGitHubEgressText(runOf(values)).classes).toContain("environment-dump");
    });

    // The whole point of the count rule is bulk secrets no value-level rule can
    // see. PEN-6123 rejected four wider allowlist clauses because each admitted
    // one of these generators outright; they are pinned here so a later
    // widening cannot reintroduce the hole quietly.
    it.each([
      [
        "short symbol passwords",
        ["hunter2!", "Tr0ub4dor", "s3cr3t-99", "letmein12", "p@ssw0rd1"],
      ],
      [
        "a passphrase per line",
        [
          "dragon winter 42",
          "falcon sunset 17",
          "monkey shadow 91",
          "master orange 33",
          "silver qwerty 58",
        ],
      ],
      [
        "path-like secrets",
        [
          "/srv/keys/dragon417",
          "/srv/keys/falcon221",
          "/srv/keys/monkey908",
          "/srv/keys/sunset144",
          "/srv/keys/winter673",
        ],
      ],
      [
        "user:pass pairs",
        [
          "admin:hunter22",
          "admin:dragon41",
          "admin:falcon77",
          "admin:monkey18",
          "admin:winter63",
        ],
      ],
      [
        "dashed lowercase tokens",
        ["dragon-4471", "falcon-2210", "monkey-9083", "sunset-1447", "winter-6735"],
      ],
    ])("still refuses a bulk dump of %s", (_label, values) => {
      expect(scrubGitHubEgressText(runOf(values)).classes).toContain("environment-dump");
    });

    // Control for the two blocks above: they must not be passing because the
    // run regex never matched. A run one line under the threshold is untouched,
    // so the matches above are the rule firing and not a malformed fixture.
    it("is not vacuous: one line under the threshold is left alone", () => {
      const values = Array.from({ length: ENVIRONMENT_DUMP_MIN_RUN - 1 }, () => "$ecretP4ss");
      const text = runOf(values);
      expect(scrubGitHubEgressText(text).classes).not.toContain("environment-dump");
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });
  });

  // PEN-6127. Until 2026-11-08 the run had to be physically adjacent, so ONE
  // interleaved comment or blank line defeated the rule outright. These values
  // are short and low-entropy on purpose: every one is below
  // HIGH_ENTROPY_MIN_LENGTH, so `isOpaqueSecretValue` never sees them and this
  // count rule is the ONLY layer that can refuse them. If it does not fire,
  // nothing does. All synthetic.
  describe("PEN-6127: an inert line does not break the run", () => {
    const SHORT_SECRETS = ["hunter2!", "Tr0ub4dor", "s3cr3t-99", "letmein12", "p@ssw0rd1"];

    it("pins the gap the literal layouts below assume", () => {
      // The behavioural tests in this block are written against LITERAL
      // layouts so that widening the constant turns them red instead of
      // moving with it. This assertion is the other half of that: it names
      // the value those literals were chosen for, so a deliberate change to
      // the bound arrives here first rather than as a puzzling failure in a
      // test about blank lines.
      expect(ENVIRONMENT_DUMP_MAX_INERT_GAP).toBe(2);
    });

    // The headline of the filing: a realistic sectioned `.env`. Nine values,
    // three of them short passwords, grouped into stanzas. Byte-identical
    // content to a contiguous dump — only the layout differs.
    const SECTIONED_ENV = [
      "# database",
      "DB_HOST=postgres.internal",
      "DB_PORT=5432",
      "DB_USER=appuser",
      "DB_PASSWORD=hunter2!",
      "",
      "# redis",
      "REDIS_HOST=redis.internal",
      "REDIS_PASSWORD=Tr0ub4dor",
      "",
      "# smtp",
      "SMTP_HOST=smtp.internal",
      "SMTP_USER=mailer",
      "SMTP_PASSWORD=s3cr3t-99",
    ].join("\n");

    it("refuses a sectioned .env that the adjacency rule let through", () => {
      const result = scrubGitHubEgressText(SECTIONED_ENV);

      expect(result.classes).toContain("environment-dump");
      // The point of the row: the values must not survive into the output.
      for (const secret of ["hunter2!", "Tr0ub4dor", "s3cr3t-99"]) {
        expect(result.text).not.toContain(secret);
      }
    });

    it("refuses the same run separated by a single comment line", () => {
      const dump = SHORT_SECRETS.flatMap((v, i) => [`# stanza ${i}`, `SECRET_${i}=${v}`]).join("\n");
      const result = scrubGitHubEgressText(dump);

      expect(result.classes).toContain("environment-dump");
      for (const secret of SHORT_SECRETS) expect(result.text).not.toContain(secret);
    });

    it("refuses the same run separated by a single blank line", () => {
      const dump = SHORT_SECRETS.map((v, i) => `SECRET_${i}=${v}`).join("\n\n");
      const result = scrubGitHubEgressText(dump);

      expect(result.classes).toContain("environment-dump");
      for (const secret of SHORT_SECRETS) expect(result.text).not.toContain(secret);
    });

    it("refuses a blank line AND a comment between every assignment", () => {
      // Exactly ENVIRONMENT_DUMP_MAX_INERT_GAP inert lines — the stanza break
      // the constant is sized for, and the shape the filing measured passing.
      const dump = SHORT_SECRETS.map((v, i) => `SECRET_${i}=${v}`).join("\n\n# next\n");
      expect(scrubGitHubEgressText(dump).classes).toContain("environment-dump");
    });

    it("still collapses an inert-separated run into exactly one marker", () => {
      const dump = Array.from({ length: 12 }, (_, i) => `VAR_${i}=value_${i}`).join("\n\n# s\n");
      const text = scrubGitHubEgressText(dump).text;

      expect(text.split(redactionMarker("environment-dump")).length - 1).toBe(1);
    });

    // ---- positive controls: the rule must still DISCRIMINATE, not just fire.
    // A narrowing verified only by "the dump is now refused" cannot tell a
    // widened rule from one that refuses everything. Mirror of PEN-6123 #4.

    it("leaves a shell script whose constants are separated by CODE alone", () => {
      // A non-inert line breaks the run at every gap setting. This is what
      // keeps the rule off ordinary scripts, and it is the whole reason the
      // gap admits blank/comment rather than "any line".
      const script = [
        "#!/bin/bash",
        "NAMESPACE=arc-systems",
        'kubectl create ns "$NAMESPACE" || true',
        "CHART_VERSION=1.2.3",
        "helm repo update",
        "RELEASE=gateway",
        'helm upgrade --install "$RELEASE" ./chart',
        "TIMEOUT=300s",
        'kubectl rollout status deploy/"$RELEASE"',
        "REPLICAS=3",
      ].join("\n");
      const result = scrubGitHubEgressText(script);

      expect(result.text).toBe(script);
      expect(result.redacted).toBe(false);
    });

    it("leaves a benign constants block one assignment under the threshold", () => {
      // Guards against the pins above passing vacuously on a widened rule: if
      // the gap logic ever stopped counting, this would start to fire.
      const block = Array.from(
        { length: ENVIRONMENT_DUMP_MIN_RUN - 1 },
        (_, i) => `# why ${i}\nCONST_${i}=short`,
      ).join("\n");
      const result = scrubGitHubEgressText(block);

      expect(result.text).toBe(block);
      expect(result.redacted).toBe(false);
    });

    it("breaks the run at 3 consecutive inert lines", () => {
      // The layouts below are LITERAL, not derived from
      // ENVIRONMENT_DUMP_MAX_INERT_GAP. A test written in terms of the constant
      // moves with it and can never fail: raising the constant to 99 was
      // measured to leave such a test green, which makes it no control at all.
      // Pinning the literal means widening the bound turns this red and has to
      // be a deliberate decision rather than a tuning tweak.
      const dump = SHORT_SECRETS.map((v, i) => `SECRET_${i}=${v}`).join("\n\n\n\n");
      const result = scrubGitHubEgressText(dump);

      expect(result.text).toBe(dump);
      expect(result.redacted).toBe(false);
    });

    it("spans exactly 2 inert lines and no more", () => {
      // Both halves pinned literally, so the bound is located rather than
      // merely bounded on one side.
      const two = SHORT_SECRETS.map((v, i) => `SECRET_${i}=${v}`).join("\n\n# next\n");
      const three = SHORT_SECRETS.map((v, i) => `SECRET_${i}=${v}`).join("\n\n# next\n\n");

      expect(scrubGitHubEgressText(two).classes).toContain("environment-dump");
      expect(scrubGitHubEgressText(three).redacted).toBe(false);
    });

    it("does not treat a line of code as inert", () => {
      // Guards the ENV_INERT_LINE pattern itself: if it ever widened to "any
      // line", the run would span real statements. Measured to be the mutation
      // the code-separated control above also catches — kept separate because
      // this one names the single interleaved line rather than a whole script.
      const dump = SHORT_SECRETS.map((v, i) => `SECRET_${i}=${v}`).join("\necho hello\n");
      expect(scrubGitHubEgressText(dump).redacted).toBe(false);
    });

    it("counts assignments, not inert lines, toward the threshold", () => {
      // ENVIRONMENT_DUMP_MIN_RUN - 1 assignments padded with many comments must
      // not reach the threshold on line count alone.
      const padded = Array.from(
        { length: ENVIRONMENT_DUMP_MIN_RUN - 1 },
        (_, i) => `# c\n# c\nVAR_${i}=v`,
      ).join("\n");
      expect(scrubGitHubEgressText(padded).redacted).toBe(false);
    });
  });

  describe("PEN-3907: content digests are not credentials", () => {
    // A lowercase-hex digest saturates the 4.0 bits/char ceiling a 16-symbol
    // alphabet allows, so entropy alone cannot separate it from a hex-encoded
    // secret. The exemption is therefore a conjunction of NAME and SHAPE, and
    // both halves are pinned below, each with the opposite case as its control.

    it("passes a sha256 pin bound to a digest-named key through byte-exact", () => {
      // The blocking case from PEN-3896: a promtool series fixture carrying the
      // admission-drift expectation pin. The refusal's advice — derive it at
      // runtime — is unavailable, because the sibling copy of this literal lives
      // in a PromQL matcher inside a PrometheusRule and a gate asserts it there.
      const text = `paperclip_admission_policy_drift_expectation_info{job="drift",sha256="${SYNTHETIC_SHA256}"}`;
      const result = scrubGitHubEgressText(text);

      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
      expect(result.classes).toEqual([]);
    });

    it.each([
      ["sha256", SYNTHETIC_SHA256],
      ["IMAGE_DIGEST", SYNTHETIC_SHA256],
      ["expected_checksum", SYNTHETIC_SHA256],
      ["manifest_sha512", SYNTHETIC_SHA512],
      ["commit_sha1", SYNTHETIC_SHA1],
    ])("exempts %s bound to a hex digest", (name, digest) => {
      const text = `${name}="${digest}"`;
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
    });

    // -- controls: the exemption must not have widened past its conjunction --

    it("still redacts a 64-hex value under a name that does not claim a digest", () => {
      // THE control for the shape half. Hex-encoded signing keys are routinely
      // 32 or 64 hex, so exempting bare hex would pass a real credential. This
      // value is byte-identical to the exempt one above; only the name differs.
      const result = scrubGitHubEgressText(`SECRET_KEY="${SYNTHETIC_SHA256}"`);

      expect(result.redacted).toBe(true);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_SHA256);
    });

    it("still redacts when the name only mentions a hash rather than ending in one", () => {
      const result = scrubGitHubEgressText(`sha256_signing_key="${SYNTHETIC_SHA256}"`);
      expect(result.redacted).toBe(true);
      expect(result.text).not.toContain(SYNTHETIC_SHA256);
    });

    it("still redacts a digest-named key whose value is not a hex digest", () => {
      // THE control for the name half: naming a value `sha256` does not make an
      // opaque token a digest. Mixed case and the wrong length both disqualify.
      const result = scrubGitHubEgressText(`sha256="${SYNTHETIC_OPAQUE_VALUE}"`);
      expect(result.redacted).toBe(true);
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it("still redacts a digest-named key whose hex value is the wrong length", () => {
      const notADigestLength = SYNTHETIC_SHA256.slice(0, 48);
      const result = scrubGitHubEgressText(`sha256="${notADigestLength}"`);
      expect(result.redacted).toBe(true);
    });

    it("leaves every other detector intact on the same call", () => {
      // The done-when's positive control: a real-shaped PEM in the same text as
      // an exempt digest must still refuse, so the exemption cannot be read as
      // "digest present ⇒ text is clean".
      const result = scrubGitHubEgressText(
        `sha256="${SYNTHETIC_SHA256}"\n${SYNTHETIC_PEM}`,
      );

      expect(result.classes).toContain("private-key-block");
      expect(result.text).toContain(SYNTHETIC_SHA256);
      expect(result.text).not.toContain(SYNTHETIC_PEM_BODY);
    });

    it("pins the OCI prefixed form, which is exempt for a different reason", () => {
      // `sha256:<hex>` never reached the entropy test at all: `:` is outside the
      // token alphabet in `isOpaqueSecretValue`. That is incidental rather than
      // intended, so it is pinned here — if the alphabet ever gains `:`, this
      // fails and points at `isContentDigestAssignment` as the deliberate home
      // for the behaviour, instead of image-digest pins silently starting to
      // refuse.
      const text = `DIGEST="sha256:${SYNTHETIC_SHA256}"`;
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
    });
  });

  describe("PEN-3932: an all-uppercase credential is still a credential", () => {
    // `isOpaqueSecretValue` bucketed uppercase and digits into ONE character
    // class, so a value drawn only from `A-Z` and `0-9` scored one class and
    // returned BEFORE the entropy test ran — unreachable at any randomness.
    // Canonical base32 is `A-Z2-7`, so every TOTP seed and recovery code sat in
    // that blind spot, as did hex from any tool that uppercases.

    it("redacts a 64-hex value whose only difference from a redacted one is case", () => {
      // THE regression. Identical name, identical length, identical bytes —
      // case is the only variable, so a pass here cannot be explained by
      // entropy, length, or alphabet admissibility.
      const lower = scrubGitHubEgressText(`SECRET_KEY="${SYNTHETIC_SHA256}"`);
      const upper = scrubGitHubEgressText(`SECRET_KEY="${SYNTHETIC_SHA256_UPPER}"`);

      expect(lower.classes).toContain("high-entropy-assignment");
      expect(upper.classes).toContain("high-entropy-assignment");
      expect(upper.text).not.toContain(SYNTHETIC_SHA256_UPPER);
    });

    it("redacts a canonical base32 seed, the family that motivated this", () => {
      const result = scrubGitHubEgressText(`TOTP_SEED="${SYNTHETIC_TOTP_SEED}"`);

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_TOTP_SEED);
    });

    it("redacts an uppercase-alphanumeric token under a name claiming nothing", () => {
      const token = SYNTHETIC_TOTP_SEED.slice(0, 24);
      const result = scrubGitHubEgressText(`API_TOKEN="${token}"`);

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    // -- controls: the widening must not have cost anything it was not meant to --

    it("still exempts a lowercase digest bound to a digest-naming key", () => {
      // PEN-3907's conjunction, re-asserted here rather than only in its own
      // block: this change moves the gate that runs immediately before it, and
      // a widening that swallowed the exemption would still pass that block.
      const text = `sha256="${SYNTHETIC_SHA256}"`;
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
    });

    it("does NOT extend that exemption to the uppercase form of the same digest", () => {
      // HEX_DIGEST_RE is lowercase-only on purpose — an uppercase digest is not
      // the canonical form any consuming tool emits, so it stays a credential.
      // Before this change the class gate refused it anyway and this could not
      // be observed; now it is the exemption's own anchoring that holds.
      const result = scrubGitHubEgressText(`sha256="${SYNTHETIC_SHA256_UPPER}"`);

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_SHA256_UPPER);
    });

    it("still exonerates a SCREAMING_SNAKE constant as a lexical identifier", () => {
      // The false-positive direction. These values only became REACHABLE by
      // the entropy rule with this change, so `isLexicalIdentifier` is now
      // load-bearing for them where previously the class gate hid them.
      const text = "CLUSTER=US_EAST_1_PRODUCTION_CLUSTER";
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it("leaves PEN-3920's mixed-case corpus exactly where it was", () => {
      // These already scored two classes, so splitting the class cannot move
      // them. Pinned because the obvious reading of this change is that it
      // makes PEN-3920 worse, and the bound is that it cannot touch any value
      // carrying a lowercase letter.
      for (const value of [
        "ArcRunnerPoolCeilingClipped",
        "Vlan1MacvlanV6ProbeInstrumentBroken",
        "vlan1_macvlan_v6_listener",
      ]) {
        // Bound to a neutral name: BLO-46448 since exonerates an UpperCamelCase
        // value bound to `alertname` specifically, which is a different rule.
        expect(scrubGitHubEgressText(`label=${value}`).redacted).toBe(true);
      }
    });

    it("leaves every other detector intact on the same call", () => {
      const result = scrubGitHubEgressText(
        `TOTP_SEED="${SYNTHETIC_TOTP_SEED}"\n${SYNTHETIC_PEM}\nPAT=ghp_${"A1b2C3d4E5f6G7h8I9j0"}`,
      );

      expect(result.classes).toContain("private-key-block");
      expect(result.classes).toContain("vendor-key");
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_PEM_BODY);
    });

    it("documents the residual: a single-case LETTERS-ONLY value is still unreachable", () => {
      // Scoring is symmetric, so uppercase-letters-only scores one class just
      // as lowercase-letters-only does and never reaches the entropy test. For
      // a base32 seed that means the ~0.7% of 24-char draws (0.026% at 40) that
      // happen to contain no digit. Closing it means dropping the class gate,
      // which admits paths and branch slugs; the trade is recorded on PEN-3932
      // and in `classIndex`. Pinned so the gap is a decision, not a surprise.
      const lettersOnly = SYNTHETIC_TOTP_SEED.replace(/[2-7]/g, "Q");
      expect(/^[A-Z]+$/.test(lettersOnly)).toBe(true);
      expect(scrubGitHubEgressText(`SEED="${lettersOnly}"`).redacted).toBe(false);
    });
  });

  describe("detector: high-entropy-assignment", () => {
    it("redacts one interpolated secret below the dump threshold", () => {
      // The fail-closed net: a single assignment is not a "dump" but is still
      // a secret, and no variable-name list is consulted to reach that verdict.
      const result = scrubGitHubEgressText(`SOME_UNENUMERATED_NAME=${SYNTHETIC_OPAQUE_VALUE}`);

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).toBe(
        `SOME_UNENUMERATED_NAME=${redactionMarker("high-entropy-assignment")}`,
      );
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it("keeps the variable name and redacts only the value", () => {
      // Name-based scrubbers redact the name and make runbooks unreadable;
      // this is the opposite trade and it is deliberate.
      const result = scrubGitHubEgressText(`ROTATE_ME=${SYNTHETIC_OPAQUE_VALUE}`);
      expect(result.text).toContain("ROTATE_ME=");
    });

    it("leaves a long low-entropy value alone", () => {
      const text = "DESCRIPTION=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });

    it("redacts a credential carried in a URL query parameter", () => {
      const result = scrubGitHubEgressText(
        `https://example.internal/cb?access_token=${SYNTHETIC_OPAQUE_VALUE}`,
      );
      expect(result.redacted).toBe(true);
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });
  });

  describe("PEN-6162: the assignment net requires an unspaced NAME=VALUE", () => {
    // ASSIGNMENT_RE's `=` is literal and adjacent, so a secret written to
    // prettier/PEP8/gofmt spacing is not matched at all. That gap is accepted
    // and dated in the detector's own comment block, which also records why
    // the naive `[ \t]*=[ \t]*` widening is refused and what gates the
    // affordable variant. These cases pin the gap in BOTH directions: if a
    // spaced arm lands, the first group goes red and whoever lands it has to
    // read the PEN-6163 coupling before touching them.
    //
    // Assembled at runtime, same convention as the fixtures above: written out
    // contiguously each unspaced line is material the deployed guard refuses,
    // which would make this file unpushable.
    const T = SYNTHETIC_OPAQUE_VALUE;
    const spaced = (decl: string, name: string) => `${decl}${name} = "${T}"`;

    it.each([
      ["TypeScript", spaced("const ", "SESSION_SIGNING_KEY")],
      ["Python", spaced("", "WEBHOOK_SECRET")],
      ["Go", spaced("var ", "apiSecret")],
    ])("passes a spaced %s assignment through byte-exact", (_language, text) => {
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });

    it.each([
      ["TypeScript", `const SESSION_SIGNING_KEY="${T}";`],
      ["dotenv", `WEBHOOK_SECRET=${T}`],
    ])("still redacts the same bytes unspaced in %s", (_language, text) => {
      // The positive control. Without it the group above is a mute instrument:
      // a detector that fired on nothing would pass it just as happily.
      const result = scrubGitHubEgressText(text);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(T);
    });

    it("passes a colon-bound value at any spacing (PEN-6167, not the gap above)", () => {
      // `:` is not `=`, so this never reaches ASSIGNMENT_RE and removing the
      // space changes nothing. Pinned here so the YAML/JSON gap is not mistaken
      // for the whitespace one and read as fixed when the spaced arm lands.
      const spacedText = `webhook_secret: "${T}"`;
      const tightText = `webhook_secret:"${T}"`;
      expect(scrubGitHubEgressText(spacedText).text).toBe(spacedText);
      expect(scrubGitHubEgressText(tightText).text).toBe(tightText);
      // Control: the detector does read this line — a vendor prefix on the same
      // shape still redacts, so the pass above is the operator, not blindness.
      const vendor = `webhook_secret: "ghp_${"A1b2C3d4E5f6G7h8I9j0"}"`;
      expect(scrubGitHubEgressText(vendor).classes).toContain("vendor-key");
    });
  });

  describe("PEN-6255: a value with no binding name at all is never a candidate", () => {
    // ASSIGNMENT_RE captures a binding NAME before it ever looks at the value,
    // so this gap is one axis wider than PEN-6162 (spacing) or PEN-6167 (the
    // operator): both of those still have a binder to widen toward and this
    // has none. Accepted and dated in the detector's own comment block, which
    // also records that no operator-level widening can reach it.
    //
    // Pinned in BOTH directions. If a no-binder arm ever lands, the first
    // group goes red and whoever lands it has to read the cost paragraphs
    // beside ASSIGNMENT_RE before touching these.
    //
    // Assembled at runtime, same convention as the fixtures above: written out
    // contiguously the control line is material the deployed guard refuses,
    // which would make this file unpushable.
    const T = SYNTHETIC_OPAQUE_VALUE;

    it.each([
      ["a Python tuple element", `    "${T}",`],
      ["a YAML sequence item", `tokens:\n  - ${T}`],
      ["a positional argument", `assert_token("${T}")`],
      ["a JSON array element", `{"tokens": ["${T}"]}`],
      ["a Go slice literal", `keys := []string{"${T}"}`],
      ["a bare return", `    return "${T}"`],
    ])("passes %s through byte-exact", (_form, text) => {
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });

    it("still redacts the same bytes the moment a binder is adjacent", () => {
      // The positive control. Without it the group above is a mute instrument:
      // the same value clears the shape and entropy floors here, so what
      // exempts it above is purely structural and not a judgement that
      // material written that way is safe.
      const result = scrubGitHubEgressText(`apiSecret="${T}"`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(T);
    });

    it.each([
      ["vendor-key", `    "${["ghp", "S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"].join("_")}",`],
      ["jwt", `    "${SYNTHETIC_JWT}",`],
      // Split at the `:` for the same reason as the vendor-key row above: written
      // out contiguously this line is itself a credentialed URI to the deployed
      // pre-push guard, which would make this file unpushable. Caught by running
      // that guard over this very diff.
      [
        "credentialed-uri",
        `    "${["https://svc", `${T}@db.internal:5432/app`].join(":")}",`,
      ],
    ])("still fires %s on a bare sequence element, which bounds the exposure", (cls, text) => {
      // The name-free classes are binder-independent, so what passes above is
      // exactly an opaque secret with NO recognisable vendor prefix.
      expect(scrubGitHubEgressText(text).classes).toContain(cls);
    });

    it("still fires private-key-block on an indented bare sequence element", () => {
      const text = SYNTHETIC_PEM.split("\n")
        .map((line) => `    ${line}`)
        .join("\n");
      expect(scrubGitHubEgressText(text).classes).toContain("private-key-block");
    });
  });

  describe("PEN-6167: a colon-bound value never reaches the assignment net", () => {
    // `:` is not `=`, so YAML, JSON and a Kubernetes Secret `stringData` block
    // pass at any spacing. That gap is ACCEPTED and dated in the detector's own
    // comment block, which prices every candidate widening and records why none
    // of them lands.
    //
    // The whole reported set is pinned rather than one example, because the
    // obvious one-character fix — `=` to `[=:]` — is still ADJACENT and so
    // reaches ONLY the unspaced spelling below. Land it and every spaced case
    // here stays green, which reads as "PEN-6167 is closed" while nothing a
    // human would actually write has changed. Measured 2026-11-08: that one
    // character newly refuses 2,301 lines of this repo, 1,969 of them ordinary
    // `https://` URLs, and closes one of the seven forms below.
    //
    // Assembled at runtime, same convention as the fixtures above: written out
    // contiguously these are material the deployed guard refuses, which would
    // make this file unpushable.
    const T = SYNTHETIC_OPAQUE_VALUE;
    // Derived, not written out, for the same reason as the PEN-3907 fixtures
    // above: a 64-hex literal is credential-shaped to the deployed pre-push
    // guard in its `=` form, and deriving it keeps this file pushable.
    const HEX64 = createHash("sha256").update("pen-6167 fixture").digest("hex");

    it.each([
      ["a k8s Secret stringData entry", `  webhook-signing-key: "${T}"`],
      ["a quoted YAML value", `webhook_secret: "${T}"`],
      ["a bare YAML scalar", `signing_key: ${T}`],
      ["a JSON quoted key", `{"sessionSecret": "${T}"}`],
      ["a JSON 64-hex value", `{"hmacKey": "${HEX64}"}`],
      ["a quoted YAML key", `"webhook_secret": "${T}"`],
      ["an unspaced colon", `webhook_secret:"${T}"`],
    ])("passes %s through byte-exact", (_form, text) => {
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });

    it("still redacts other classes on the same colon shapes", () => {
      // The positive control. Without it the group above is a mute instrument:
      // a detector that read none of these lines would pass it just as happily.
      // Both of these are colon-bound too, so what differs is the class, not
      // the syntax — which is what makes the passes above a statement about
      // `high-entropy-assignment` specifically.
      const vendor = `  webhook-signing-key: "ghp_${"A1b2C3d4E5f6G7h8I9j0"}"`;
      expect(scrubGitHubEgressText(vendor).classes).toContain("vendor-key");

      // Split across two pieces so this source line is not ITSELF a
      // credentialed URI — written contiguously, the deployed push guard
      // refuses it and this file stops being pushable.
      const uri = `{"dsn": "postgres://dbuser:${T}` + `@db.internal:5432/app"}`;
      expect(scrubGitHubEgressText(uri).classes).toContain("credentialed-uri");
      expect(scrubGitHubEgressText(uri).text).not.toContain(T);
    });
  });

  describe("BLO-67211: credentialed URI gaps", () => {
    const uri = (scheme: string, tail: string) => `${scheme}:` + `//${tail}`;
    const T = SYNTHETIC_OPAQUE_VALUE;

    it("redacts a password after a user name that holds an @", () => {
      const text = `see ${uri("postgres", `admin@myserver:${T}@db.example.com/x`)}`;
      const result = scrubGitHubEgressText(text);
      expect(result.text).not.toContain(T);
      expect(result.classes).toContain("credentialed-uri");
    });

    it("redacts a password whose @ ends the text", () => {
      const result = scrubGitHubEgressText(`dsn ${uri("postgres", `user:${T}@`)}`);
      expect(result.text).not.toContain(T);
    });

    it.each([uri("ssh", "git@host/repo"), uri("http", "host:8080/a@b")])("leaves %s unchanged", (text) => {
      expect(scrubGitHubEgressText(text)).toMatchObject({ text, redacted: false });
    });

    it("stays linear on repeated @ and : runs", () => {
      for (const unit of [uri("x", "a@"), uri("x", "a@b:"), uri("x", "a@b:c/")]) {
        const started = performance.now();
        scrubGitHubEgressText(unit.repeat(8000));
        expect(performance.now() - started).toBeLessThan(2000);
      }
    });
  });

  describe("BLO-41262 regression: a hyphenated identifier is not a credential", () => {
    // `draft-ramadan-moq-multicast-00` scores 3.74 bits/char, above the 3.5
    // floor, so the entropy test alone read an RFC-XML <seriesInfo> element as
    // credential-shaped. Every .md IETF draft in Blockcast/moqcast-draft became
    // unwritable through `gh api .../git/blobs` while git push was down.
    // Derived, not written out: until THIS fix is deployed the wrapper's own
    // pre-push hook refuses a commit that adds the literal — the regression
    // test for a false positive cannot be pushed past the false positive.
    const DRAFT = ["draft", "ramadan", "moq", "multicast", "00"].join("-");
    const SERIES_INFO = `<seriesInfo name='Internet-Draft' value='${DRAFT}'/>`;

    it("passes an RFC-XML seriesInfo element through byte-exact", () => {
      const result = scrubGitHubEgressText(SERIES_INFO);
      expect(result.text).toBe(SERIES_INFO);
      expect(result.redacted).toBe(false);
    });

    it.each([
      "draft-ramadan-moq-multicast-00",
      "draft-ramadan-moq-fec-00",
      "draft-ramadan-moq-mmt-00",
      "draft-ietf-moq-transport-14",
    ])("leaves the draft name %s alone", (name) => {
      const text = `value='${name}'`;
      const result = scrubGitHubEgressText(text);
      // `.text` alone would still pass if some other detector fired and left
      // the bytes unchanged.
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
      expect(result.classes).toEqual([]);
    });

    // Random-looking letter runs for the bound cases below. Derived, not
    // embedded, like LONG_LEXICAL_TAIL: as literals they are credential-shaped.
    const LETTERS = "QwrtypsdfghjklzxmnbvcXZLKJHGFDSAPOIUYTREWQ";
    const letterRun = (offset: number, length: number) =>
      LETTERS.slice(offset, offset + length);

    it("refuses two 16-letter segments (long-segment count and summed length)", () => {
      // Each segment is within the per-segment cap, but two ~75-bit segments
      // are ~150 bits. Two checks refuse this independently: both segments
      // are long, and 32 letters exceeds the summed-length cap — so deleting
      // either check alone leaves it refused. The 2 × 11 and 4 × 10 cases
      // below are the ones that pin each check.
      const token = [letterRun(0, 16), letterRun(16, 16)].join("-");
      const result = scrubGitHubEgressText(`sessionkey=${token}`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it("refuses two 11-letter segments: pins LEXICAL_LONG_SEGMENT_LENGTH", () => {
      // 11 is one over the long-segment length, and 11 + 11 + 2 is under the
      // summed-length cap, so only the long-segment count refuses this. The
      // `00` tail lifts it over the 24-character entropy floor (2 × 11 alone
      // is 23 characters and would pass without reaching any rule here), and
      // must itself be lexical: a mixed tail like `v2` is refused on shape and
      // would let this case pass with the constant deleted.
      const token = [letterRun(0, 11), letterRun(11, 11), "00"].join("-");
      const result = scrubGitHubEgressText(`sessionkey=${token}`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it("refuses four 10-letter segments: pins the summed-length cap", () => {
      // No segment is long, so only LEXICAL_IDENTIFIER_MAX_CONTENT_LENGTH (30)
      // refuses 40 letters (~188 bits). Before it, any number of 10-letter
      // segments was exonerated.
      const token = [0, 10, 20, 30].map((o) => letterRun(o, 10)).join("-");
      const result = scrubGitHubEgressText(`sessionkey=${token}`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it("still exonerates three 10-letter segments: the cap narrows, it does not close", () => {
      // Documents a known gap rather than a desired property. 3 × 10 sums to
      // exactly the cap (30, ~141 bits) and passes. No length or count rule
      // separates it from a real draft name of 26; what keeps random tokens
      // out of this shape is that generators do not emit homogeneous letter
      // runs, not this rule. If the cap is ever tightened, flip this case.
      const token = [0, 10, 20].map((o) => letterRun(o, 10)).join("-");
      const text = `sessionkey=${token}`;
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.classes).toEqual([]);
    });

    it("still refuses a random token in the same assignment position", () => {
      // The negative control. The rule is narrowed, not disabled: a credential
      // is ONE opaque run, and this one has no lexical segments at all.
      const result = scrubGitHubEgressText(`apikey=${SYNTHETIC_OPAQUE_VALUE}`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it("still refuses a value whose segments are words but whose tail is long", () => {
      // Both conjuncts carry weight: lexical segments alone do not exonerate,
      // or a `prefix-<20 opaque chars>` token would walk straight through.
      // Derived, not embedded: the literal would be credential-shaped material
      // in tracked source and the PEN-3156 publish guard refuses that.
      const token = ["release", "Candidate", LONG_LEXICAL_TAIL].join("-");
      const result = scrubGitHubEgressText(`token=${token}`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it("documents that an all-lowercase value was never reachable here", () => {
      // Pre-existing, and it bounds what the length conjunct above has to
      // carry: the detector needs two character classes, so a pure-lowercase
      // run never reaches the entropy test with or without this change.
      const text = "token=release_candidate_abcdefghijklmnopqrstuv";
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it("still refuses a UUID-shaped value", () => {
      // Fail closed: `386c81e8` is neither a word nor a number, so a GUID API
      // key stays covered — at the cost of redacting the fleet's own ids.
      const uuid = "386c81e8-e454-41ba-8e1d-7bb692331185";
      const result = scrubGitHubEgressText(`session=${uuid}`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(uuid);
    });
  });

  describe("BLO-41153 regression: a gRPC method path is not a credential", () => {
    // Measured on Blockcast/magma PR #2289 @ 7c95ac44: scanning the two files
    // the push guard named found exactly one firing value in each, and it was
    // neither a metric name nor a Chart.lock digest — it was the gRPC method
    // path, at 4.05 bits/char in the runbook and 3.64 in the alert rule.
    //
    // Every binding below is assembled at runtime. Written out contiguously
    // the pair is the material the unfixed rule refuses, so a literal here
    // could not be pushed past the false positive it tests for. Same reason
    // as the PEN-3907 and BLO-41262 fixtures above.
    const GRPC_METHOD = "/magma.orc8r.Bootstrapper/GetChallenge";
    const GRPC_SERVICE = "/magma.orc8r.Bootstrapper/";
    const bind = (name: string, value: string) => `${name}=${value}`;

    it.each([GRPC_METHOD, GRPC_SERVICE])("passes %s through byte-exact", (path) => {
      const text = bind("method", path);
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
      expect(result.classes).toEqual([]);
    });

    it.each(["method", "rpc", "grpc_method", "full_method"])(
      "exempts on shape, not on the name %s",
      (name) => {
        // The exemption is deliberately name-free. A name list would drift,
        // and the first name nobody enumerated reproduces this false positive.
        const text = bind(name, GRPC_METHOD);
        expect(scrubGitHubEgressText(text).text).toBe(text);
      },
    );

    it("still refuses an opaque token in the same assignment position", () => {
      // The negative control for the name half: `method` is not a pass.
      const result = scrubGitHubEgressText(bind("method", SYNTHETIC_OPAQUE_VALUE));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it("still refuses a slash-rooted value with no dot in the package", () => {
      // The dot is what keeps every credential ENCODING out of this shape:
      // base64url has no `.` and no `/`, standard base64 and hex have no `.`.
      // Without this conjunct a standard-base64 secret that happens to start
      // with `/` — 1 in 64 of them — would be exonerated, so this case is the
      // whole security argument for the rule and not a corner.
      //
      // Both runs are sliced to start with a LETTER on purpose. An earlier
      // split landed a digit at the head of the second run, which the
      // per-segment shape refused on its own — so the test passed with the
      // dot conjunct deleted and pinned nothing.
      //
      // BLO-45605: and both runs are now letters-only and uppercase-initial,
      // because #2633's method bound and this change's service bound each
      // refused the old split by themselves — the dot was again pinning
      // nothing. `Qx` only lifts the letters-only value past the length floor.
      const letters = `${SYNTHETIC_OPAQUE_VALUE.replace(/[0-9]/g, "")}Qx`;
      const token = `/S${letters.slice(1, 12)}/W${letters.slice(12)}`;
      const result = scrubGitHubEgressText(bind("method", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it.each([
      "/0agma.orc8r.Bootstrapper/GetChallenge",
      "/magma.0rc8r.Bootstrapper/GetChallenge",
      "/magma.orc8r.Bootstrapper/0etChallenge",
    ])("still refuses %s: a run that does not start with a letter", (token) => {
      // Shape hygiene rather than a security bound — the dot conjunct is what
      // keeps token encodings out — but pinned in all three run positions so
      // the narrowing is not a comment. A proto identifier starts with a
      // letter; one case per position, because a mutation to any one of them
      // is invisible to the other two.
      const result = scrubGitHubEgressText(bind("method", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it.each([
      // Pins the no-digit half: uppercase-initial, so only the digits refuse it.
      `/a.b/S${SYNTHETIC_OPAQUE_VALUE.slice(1)}`,
      // Pins the uppercase-initial half: letters only, so only the case refuses it.
      `/a.b/${SYNTHETIC_OPAQUE_VALUE.replace(/[0-9]/g, "")}`,
    ])("still refuses %s: an opaque token in the method position (BLO-45350)", (token) => {
      // The method run used to be `[A-Za-z][A-Za-z0-9]*`, so any letter-initial
      // token rode in behind a two-letter dotted package. One case per conjunct
      // of `[A-Z][A-Za-z]*`, because a mutation to either is invisible to a
      // fixture the other one already refuses.
      const result = scrubGitHubEgressText(bind("method", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it.each([
      // Package cap: `.B` keeps the service legal, so only the cap refuses these.
      `/${SYNTHETIC_OPAQUE_VALUE}.B/`,
      `/${SYNTHETIC_OPAQUE_VALUE}.B/Get`,
      // Service uppercase-initial: letters only, so only the case refuses it.
      `/a.${SYNTHETIC_OPAQUE_VALUE.replace(/[0-9]/g, "")}/`,
      // Service digits-as-tail: uppercase-initial, so only the interior digits refuse it.
      `/a.S${SYNTHETIC_OPAQUE_VALUE.slice(1)}/`,
    ])("still refuses %s: an opaque token in a package or service run (BLO-45605)", (token) => {
      // Ally's shapes on #2633 were `/<opaque>.b/`, `/<opaque>.b/Get` and
      // `/a.<opaque>/`. The service is written `B`, not `b`: with a lowercase
      // service the service bound refuses the first two on its own, and they
      // would pass with the package cap deleted. One case per conjunct.
      const result = scrubGitHubEgressText(bind("method", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it("passes the magma rpc corpus through byte-exact (BLO-45605)", () => {
      // Every `/<package>.<Service>/<Method>` declared in Blockcast/magma's
      // .proto files, and each one's service prefix. The two
      // `tenants_beacon` paths are left out: the `_` already refused them
      // before any of these bounds existed.
      const corpus = readFileSync(
        new URL("./github-egress-scrub.magma-rpcs.txt", import.meta.url),
        "utf8",
      )
        .trim()
        .split("\n");
      expect(corpus.length).toBeGreaterThan(150);
      const paths = [...new Set(corpus.flatMap((m) => [m, m.replace(/[^/]+$/, "")]))];
      const flagged = paths.filter((p) => {
        const text = bind("method", p);
        return scrubGitHubEgressText(text).text !== text;
      });
      expect(flagged).toEqual([]);
    });

    it("still refuses a credential with a real method path appended", () => {
      // Pins the start anchor, as the extra-segment case below pins the end
      // one. Unanchored, the regex would find the valid path in the tail and
      // exonerate the whole value, token and all.
      const token = `${SYNTHETIC_OPAQUE_VALUE}${GRPC_METHOD}`;
      const result = scrubGitHubEgressText(bind("method", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it("still refuses a dotted path whose segments leave the identifier alphabet", () => {
      // Pins the per-run `[A-Za-z][A-Za-z0-9]*` shape. `-` and `_` are in the
      // token alphabet a secret is drawn from, so admitting them here would
      // reopen the gap the dot conjunct closes.
      const token = `/magma.orc8r.Boot_strapper/${SYNTHETIC_OPAQUE_VALUE}`;
      const result = scrubGitHubEgressText(bind("method", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    it("still refuses a path with an extra segment carrying a credential", () => {
      // The regex is anchored at both ends and allows exactly one `/` after
      // the dotted package, so a real method path is not a prefix a token can
      // ride in on. Appended inside the token alphabet deliberately: an
      // out-of-alphabet joiner such as `?` would be refused by the alphabet
      // gate upstream and would not exercise the anchoring at all.
      const token = `${GRPC_METHOD}/${SYNTHETIC_OPAQUE_VALUE}`;
      const result = scrubGitHubEgressText(bind("method", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });
  });

  describe("BLO-44747 regression: one word with a short digit run is still a word", () => {
    // A Prometheus scrape-job name already public on onprem-k8s master. Derived,
    // not embedded: until this fix deploys, the pre-push guard refuses the literal.
    const JOB = ["orc8r", "cdn", "forward", "queue", "federate"].join("-");
    const EXPR = `expr: up{job="${JOB}"} == 0 or absent(up{job="${JOB}"})`;

    it("passes the onprem-k8s alert expression through byte-exact", () => {
      expect(scrubGitHubEgressText(EXPR).text).toBe(EXPR);
      expect(locateGitHubEgressMatches(EXPR)).toEqual([]);
    });

    it.each(["k8s", "ipv6", "eastus2", "i18n"])("exonerates the mixed segment %s", (word) => {
      const text = `job="${[word, "cdn", "forward", "federate"].join("-")}"`;
      expect(scrubGitHubEgressText(text).classes).toEqual([]);
    });

    it.each([
      ["two mixed segments", ["orc8r", "k8s", "forward", "queue", "federate"]],
      ["a mixed segment over 8 chars", ["orchestr8r", "cdn", "forward", "federate"]],
      ["a 3-digit run", ["orc888r", "cdn", "forward", "queue", "federate"]],
      ["a digit-led segment", ["8orcr", "cdn", "forward", "queue", "federate"]],
      ["two digit runs in one segment", ["o2rc8r", "cdn", "forward", "queue", "federate"]],
      ["a mixed-case mixed segment", ["oRc8r", "cdn", "forward", "queue", "federate"]],
      // A random 4×6 lower+digit key with exactly one admissible mixed segment:
      // refused by the uniform-length check (Ally, review 5496550156).
      ["a fixed-layout key", ["xotjia", "uzvdso", "mhknub", "sn1prx"]],
    ])("still refuses %s", (_label, parts) => {
      const token = parts.join("-");
      const result = scrubGitHubEgressText(`sessionkey=${token}`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });
  });

  describe("PEN-4939 regression: a word followed by a ticket number is still a word", () => {
    // Assembled, never embedded: until this fix deploys the pre-push guard
    // refuses these literals, which is the bug. Same convention as the
    // BLO-44747 fixtures above.
    const probe = (ticket: string) => ["zz", ticket, "hostnet", "probe"].join("-");

    it.each([
      ["a PEN ticket number", probe("pen3261")],
      ["a BLO ticket number", probe("blo49591")],
    ])("exonerates a probe-object name carrying %s", (_label, name) => {
      const text = `name="${name}"`;
      expect(scrubGitHubEgressText(text).classes).toEqual([]);
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it("exonerates the name and the one-character variant it was renamed to", () => {
      // The two differ only in where a hyphen falls. Before this fix the guard
      // refused the first and passed the second, which is what taught authors
      // to reshape names until the door opened.
      for (const name of [probe("pen3261"), ["zz", "pen", "3261", "hostnet", "probe"].join("-")]) {
        expect(scrubGitHubEgressText(`name="${name}"`).classes).toEqual([]);
      }
    });

    it.each([
      // The UUID invariant BLO-44747 documents: `e454` must stay opaque, so the
      // digits need at least TWO letters ahead of them.
      ["a single-letter prefix", ["e454", "cdn", "forward", "queue", "federate"]],
      ["a digit-led segment", ["386c81e8", "cdn", "forward", "queue", "federate"]],
      // Digits must terminate the segment; `orc888r` stays refused as before.
      ["a 3-digit run followed by a letter", ["orc888r", "cdn", "forward", "queue", "federate"]],
      ["a 6-digit run", ["orc888888", "cdn", "forward", "queue", "federate"]],
      ["two mixed segments", ["pen3261", "blo49591", "forward", "queue", "federate"]],
      ["a fixed-layout key", ["xotjia", "uzvdso", "mhknub", "sn1prx"]],
    ])("still refuses %s", (_label, parts) => {
      const token = parts.join("-");
      const result = scrubGitHubEgressText(`sessionkey=${token}`);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });
  });

  describe("BLO-43580: a nested assignment is not swallowed by the one before it", () => {
    // Every binding is assembled at runtime: written out contiguously each one
    // is the material the deployed guard refuses, so a literal would make this
    // file unpushable. Same convention as the fixtures above.
    const T = SYNTHETIC_OPAQUE_VALUE;
    const bind = (name: string, value: string) => `${name}=${value}`;
    const MARKER = redactionMarker("high-entropy-assignment");
    const expectRedacted = (text: string) => {
      const result = scrubGitHubEgressText(text);
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(T);
    };

    it("redacts the token behind a gRPC method path and a `?`", () => {
      // The measured case. The method path itself still passes (BLO-41153).
      const text = `${bind("method", "/magma.orc8r.Bootstrapper/GetChallenge")}?${bind("key", T)}`;
      const result = scrubGitHubEgressText(text);
      expect(result.classes).toEqual(["high-entropy-assignment"]);
      expect(result.text).toBe(`${bind("method", "/magma.orc8r.Bootstrapper/GetChallenge")}?${bind("key", MARKER)}`);
    });

    const JOINERS = ["?", "&", ",", ";", "(", ")", "{", "}", "|", "#"];
    const filler = (name: string) => bind(name, "alpha");

    it.each(JOINERS)("redacts a token in second position after %s", (j) => {
      // Second of three: an out-of-alphabet joiner on BOTH sides of the token,
      // so the capture has to stop at the trailing one too.
      expectRedacted([filler("one"), bind("key", T), filler("two")].join(j));
    });

    it.each(JOINERS)("redacts a token in third position after %s", (j) => {
      expectRedacted([filler("one"), filler("two"), bind("key", T), filler("three")].join(j));
    });

    it.each(JOINERS)("redacts a token in last position after %s", (j) => {
      expectRedacted([filler("one"), filler("two"), bind("key", T)].join(j));
    });

    it("redacts a quoted token followed by junk before the closing quote", () => {
      // The old `\2` backreference demanded the closing quote right after the
      // value, so `"<token>?…"` matched neither arm and escaped.
      expectRedacted(`${bind("token", `"${T}?x=1"`)}`);
    });

    it("redacts a token nested inside a quoted URL", () => {
      expectRedacted(bind("href", `"/cb?${bind("key", T)}"`));
    });

    it("keeps both quotes around a quoted token, exactly once each", () => {
      // The closing quote is no longer consumed, so the replacer must not
      // re-append it.
      expect(scrubGitHubEgressText(bind("token", `"${T}"`)).text).toBe(bind("token", `"${MARKER}"`));
    });

    // pnpm-lock.yaml writes `postgres@3.4.9(patch_hash=<26 base32>)`. It used to
    // pass only because the trailing `)` failed the old greedy capture; the
    // narrower capture exposed it and every dependency bump re-writing such a
    // line became unpushable. Derived: base32 of an md5, as pnpm does.
    const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
    const md5 = createHash("md5").update("synthetic-patch").digest();
    let bits = 0n;
    for (const byte of md5) bits = (bits << 8n) | BigInt(byte);
    const PATCH_HASH = Array.from({ length: 26 }, (_, i) =>
      BASE32[Number((bits << 2n >> BigInt(125 - i * 5)) & 31n)],
    ).join("");

    it("passes a pnpm lockfile patch_hash through byte-exact", () => {
      expect(PATCH_HASH).toMatch(/^[a-z2-7]{26}$/);
      const text = `postgres@3.4.9(${bind("patch_hash", PATCH_HASH)})`;
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
    });

    it("still refuses the same value under any other name", () => {
      // Name half of the conjunction: the shape alone is a 130-bit token.
      const result = scrubGitHubEgressText(`(${bind("access_hash", PATCH_HASH)})`);
      expect(result.classes).toContain("high-entropy-assignment");
    });

    it("still refuses an opaque token bound to patch_hash", () => {
      // Shape half: the name alone exonerates nothing.
      expectRedacted(`(${bind("patch_hash", T)})`);
    });
  });

  describe("BLO-46448 regression: an alert name in an amtool matcher is not a credential", () => {
    // Derived, not embedded: until this fix deploys, the pre-push guard refuses the literal.
    const pair = (value: string) => ["alertname", value].join("=");

    it.each([
      "VaultTLSProbeUnreachable",
      "HarborDatabaseEndpointMissing",
      "NodeFilesystemAlmostOutOfSpace",
      "ArcRunnerPoolCeilingClipped",
    ])(
      "passes %s through byte-exact, quoted or not",
      (name) => {
        for (const text of [`    ${pair(name)}`, `    ${pair(`"${name}"`)}`]) {
          expect(scrubGitHubEgressText(text).text).toBe(text);
          expect(locateGitHubEgressMatches(text)).toEqual([]);
        }
      },
    );

    it("still refuses the same value under any other name", () => {
      // Name half: the shape alone exonerates nothing.
      const result = scrubGitHubEgressText(["password", "VaultTLSProbeUnreachable"].join("="));
      expect(result.classes).toContain("high-entropy-assignment");
    });

    it.each(["Kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5", "KqVtLmXbNdWpZcYrHjTgPsQF"])(
      "still refuses the opaque token %s bound to alertname",
      (token) => {
        // Shape half: unbounded digit runs, or capitals not forming words, keep
        // a token opaque. PEN-3920 (D4) moved one case off this list on purpose
        // (see that describe block): a BOUNDED digit run no longer condemns a
        // value under an anchored name. Both tokens here are still refused, and
        // for reasons D4 does not touch: the first carries 8 digit runs against
        // a cap of 2, the second is letters-only but ends in a bare acronym run.
        const result = scrubGitHubEgressText(pair(token));
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(token);
      },
    );
  });

  describe("BLO-47509 regression: a Kubernetes kind in a label selector is not a credential", () => {
    // Derived, not embedded: until this fix deploys, the pre-push guard refuses the literal.
    const pair = (value: string) => ["kind", value].join("=");

    it.each(["ValidatingAdmissionPolicy", "MutatingWebhookConfiguration", "CustomResourceDefinition"])(
      "passes %s through byte-exact, quoted or not",
      (kind) => {
        for (const text of [
          `kube_resource{${pair(`"${kind}"`)}}`,
          `kubectl get -l ${pair(kind)}`,
        ]) {
          expect(scrubGitHubEgressText(text).text).toBe(text);
          expect(locateGitHubEgressMatches(text)).toEqual([]);
        }
      },
    );

    it("still refuses the same value under any other name", () => {
      const result = scrubGitHubEgressText(["password", "ValidatingAdmissionPolicy"].join("="));
      expect(result.classes).toContain("high-entropy-assignment");
    });

    // The letters-only case is refused only by its trailing bare acronym run
    // (`QF`), which fails ALERT_NAME_RE. A letters-only token that does fit the
    // CamelCase shape passes under `kind`: that is the accepted BLO-46448
    // residual, and this case does not cover it.
    it.each(["Kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5", "KqVtLmXbNdWpZcYrHjTgPsQF"])(
      "still refuses %s bound to kind (digit-bearing, or failing the CamelCase shape)",
      (token) => {
        const result = scrubGitHubEgressText(pair(token));
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(token);
      },
    );
  });

  describe("PEN-5734 regression: the force-push form another control MANDATES is publishable", () => {
    // Derived, never embedded — the same convention as the BLO-46448 /
    // BLO-47509 / PEN-3920 blocks above, and here it is load-bearing twice
    // over. Until this fix deploys, the SHIPPED scrubber redacts the literal,
    // so a contiguous `--force-with-lease=<ref>:<oid>` anywhere in this file
    // would make the file itself unpushable through the very door it tests.
    const lease = (ref: string, expected?: string) =>
      // paperclip:allow-git-push: fixture text only — `lease()` BUILDS the recipe string this suite feeds to the scrubber. It is input to a detector, never a command; no child process and no remote.
      `git push ${["--force-with-lease", expected === undefined ? ref : `${ref}:${expected}`].join("=")}`;
    const pair = (name: string, value: string) => [name, value].join("=");

    /** The branch from the measured instance, PR #3055 (PEN-5215). A branch
     *  name is PUBLIC — this is not a secret, it is the value the control
     *  mistook for one. */
    const BRANCH = ["chore", "/", "PEN-5215-lock-holder-notes-and-render-guards"].join("");
    /** The abbreviated OID the measured instance pinned. */
    const EXPECTED_OID = "ff113077";

    // ---- the three attempts from the row, pinned exactly as measured -------
    //
    // Attempts 1 and 2 are what the CTO ran against #3055 on 2026-11-06; both
    // published `--force-with-lease=[…marker…]:<oid>`, a non-command, from a
    // `gh pr edit` that exited 0. Attempt 3 is the variable workaround that
    // got the correct recipe into that PR body, and it must keep working: it
    // is what every already-published recipe uses.
    it.each([
      ["attempt 1: pinned lease, full 40-hex OID", lease(BRANCH, `${EXPECTED_OID}${"a".repeat(32)}`)],
      ["attempt 2: pinned lease, abbreviated OID", lease(BRANCH, EXPECTED_OID)],
      ["bare lease, no expectation", lease(BRANCH)],
      // paperclip:allow-git-push: fixture text only — the quoted recipe form, fed to the scrubber as input. Never executed.
      ["quoted, as a shell recipe writes it", `git push ${["--force-with-lease", `"${BRANCH}:${EXPECTED_OID}"`].join("=")}`],
      ["fully-qualified ref", lease(`refs/heads/${BRANCH}`, EXPECTED_OID)],
    ])("publishes %s byte-exact", (_label, text) => {
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    it("attempt 3, the variable workaround, still passes exactly as it was written", () => {
      // Verbatim from PR #3055's body, two-character variable name included.
      const text = [
        pair("BR", BRANCH),
        pair("EXPECT", EXPECTED_OID),
        // paperclip:allow-git-push: fixture text only — attempt 3 from the row, fed to the scrubber as input. Never executed.
        `git push ${["--force-with-lease", '"$BR:$EXPECT"'].join("=")}`,
      ].join("\n");

      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it("…but only because `BR` is two characters — the workaround is fragile", () => {
      // Worth pinning, because it changes what the workaround is worth. The
      // row reads attempt 3 as evidence that the BINDING NAME discriminates,
      // and it does — but `BR` also happens to sit below `ASSIGNMENT_RE`'s
      // three-character name floor, so that particular spelling never reached
      // the detector at all. Rename the variable to anything a person would
      // more naturally write and the workaround silently stops working: the
      // branch is redacted out of the assignment instead of out of the flag,
      // and the recipe is corrupted in a different place.
      //
      // That is the argument against leaving this as a documented workaround
      // rather than fixing the anchor. It is not merely undiscoverable; it is
      // undiscoverably conditional on the length of a name nobody chose for
      // this reason.
      for (const name of ["BRANCH_REF", "BRANCH", "REF"]) {
        const text = [
          pair(name, BRANCH),
          pair("EXPECT", EXPECTED_OID),
          // paperclip:allow-git-push: fixture text only — the shell-variable workaround from the row, fed to the scrubber as input. Never executed.
          `git push ${["--force-with-lease", `"$${name}:$EXPECT"`].join("=")}`,
        ].join("\n");

        const result = scrubGitHubEgressText(text);
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(BRANCH);
      }
    });

    // ---- the discriminating negative: the fix is ANCHORED, not a weakening --
    //
    // This is the half that stops the block becoming a vacuous pass. Widening
    // the entropy rule, or lowering the floor, would make the five cases above
    // pass while silently exonerating the same branch string everywhere else.
    // Each name below must STILL be refused.
    //
    // ⚠ A note on the row's own attempt 3, because replicating it with a
    // different variable name gives a different answer and the reason is not
    // the one the row infers. `BR=<branch>` passed in the measured session,
    // but not because `BR` is unanchored: `ASSIGNMENT_RE` requires a name of
    // at least three characters, so a two-character name never reaches the
    // detector at all. `BRANCH=<the same string>` IS refused, before this fix
    // and after it. The row's CONCLUSION — that the discriminator is the
    // binding name — is right; that particular evidence had a second cause.
    it.each(["BR"])("a name too short for the detector is untested, not exonerated (%s)", (name) => {
      expect(scrubGitHubEgressText(pair(name, BRANCH)).redacted).toBe(false);
      // The positive control that proves the line above is about NAME LENGTH.
      expect(scrubGitHubEgressText(pair(`${name}ANCH`, BRANCH)).classes).toContain(
        "high-entropy-assignment",
      );
    });

    it.each(["BRANCH", "lease", "my_lease", "password", "ref_name"])(
      "still refuses the same branch string under the unanchored name %s",
      (name) => {
        const result = scrubGitHubEgressText(pair(name, BRANCH));
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(BRANCH);
      },
    );

    it("the anchor is the literal flag, not the captured name `lease`", () => {
      // `ASSIGNMENT_RE` captures `lease` from `--force-with-lease=` because
      // `-` is outside the name alphabet. Exonerating that captured name would
      // reach every one of these, none of which any control mandates.
      for (const nearMiss of ["--lease", "--force-lease", "--with-lease", "-force-with-lease"]) {
        // paperclip:allow-git-push: fixture text only — near-miss flag strings fed to the scrubber to assert they are still REFUSED. Never executed.
        const text = `git push ${[nearMiss, `${BRANCH}:${EXPECTED_OID}`].join("=")}`;
        const result = scrubGitHubEgressText(text);
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(BRANCH);
      }
    });

    // ---- per-segment bounds on BOTH halves ---------------------------------
    //
    // The anchor must never admit `<ref>:<opaque>` as a unit. The halves are
    // bounded independently, and these pin each one.

    it("refuses an opaque EXPECTATION even beside a clean ref — the half that had no bound at all", () => {
      // Before PEN-5734 this published byte-exact: `:` ends ASSIGNMENT_RE's
      // value capture, so nothing after the colon was offered to any detector.
      // The ref half here is deliberately short and clean, so the only thing
      // that can fire is the new expectation bound.
      const opaque = ["xJ9vQ2mTzR4pLw8", "KdH3NbYcF6sEa0UgV"].join("");
      const result = scrubGitHubEgressText(lease("main", opaque));

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(opaque);
      expect(result.text).toContain("main:");
    });

    it("refuses an opaque expectation that hides behind a SECOND colon", () => {
      // Ally, review 5797006954, measured at e765389: the expectation pass
      // originally stopped at the NEXT colon, so `<ref>:sha256:<token>`
      // captured only `sha256` — not an OID, not opaque, match returned
      // untouched — and the token published BYTE-EXACT. Group 1 still stops at
      // the first colon, so this is the expectation half, not the ref half.
      //
      // This is the done-when's "must not admit an opaque `<ref>:<opaque>`
      // whole" in its least obvious form: the opaque part is not the whole
      // expectation, it is a suffix of it behind a plausible algorithm label.
      const opaque = ["Xq7rLm2PvYw9TbNc", "4HsKdFgJ8ZaQe3Ui"].join("");
      const result = scrubGitHubEgressText(lease("feature/pen-5734-x", `sha256:${opaque}`));

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(opaque);
    });

    it("still admits the mandated pinned form, which carries exactly one colon", () => {
      // The negative half of the test above: widening the expectation alphabet
      // to include `:` must not cost the form PEN-4869 REQUIRES. Exoneration
      // is `LEASE_EXPECTED_OID_RE` alone, which rejects anything with a colon,
      // so admitting `:` can only ever offer MORE to the detector.
      const result = scrubGitHubEgressText(lease(BRANCH, EXPECTED_OID));

      expect(result.redacted).toBe(false);
      expect(result.text).toContain(BRANCH);
      expect(result.text).toContain(EXPECTED_OID);
    });

    it("treats `:` as a SEPARATOR, so a dangling colon does not eat the pinned OID", () => {
      // Ally, review 5798756712, measured at 19c9b48: with `:` a plain member
      // of the expectation alphabet, prose that punctuates the command with a
      // trailing colon captured `<oid>:`, which LEASE_EXPECTED_OID_RE rejects
      // — so a VALID pinned OID was redacted. That is PEN-5734's own defect
      // (the mandated form is unpublishable) reintroduced by PEN-5734's fix,
      // in a narrower case. Failing closed is not good enough here: this
      // binding exists precisely so the mandated form survives prose.
      // A FULL 40-hex OID, deliberately: the 8-hex `EXPECTED_OID` the row
      // measured is too short to read as opaque once a colon is appended, so
      // it survives under BOTH forms and cannot discriminate. The mandated
      // pinned lease normally carries the full object name, which is exactly
      // the value the looser form ate.
      const fullOid = "a3f91c8e2b7d405fa6c19e83bd27f04a1c6e59b8";
      const result = scrubGitHubEgressText(`${lease(BRANCH, fullOid)}: then push`);

      expect(result.redacted).toBe(false);
      expect(result.text).toContain(fullOid);
    });

    it("refuses an opaque expectation hidden behind a DOUBLED colon", () => {
      // Ally, review 5798876353, measured at 3ee44ad, and reproduced here
      // before the fix. The single-separator form `[.:]` admits exactly ONE
      // colon before each alphabet run, so `::` ENDS the capture and the tail
      // is never offered to the detector at all — the regex did not match,
      // and the token published BYTE-EXACT.
      //
      // Note this is the escape the SECOND-colon test above was meant to
      // close, returning in a form that test could not see. The lesson is in
      // the block comment: "cannot widen exoneration" says nothing about
      // material that never enters the match. Monotonic exoneration and total
      // capture are different properties; only the second closes an escape.
      const opaque = ["Xq7rLm2PvYw9TbNc", "4HsKdFgJ8ZaQe3Ui"].join("");
      const result = scrubGitHubEgressText(lease("feature/pen-5734-x", `:${opaque}`));

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(opaque);
    });

    it("refuses a DOUBLED-colon tail even when a valid OID precedes it", () => {
      // The nastier half: `<ref>:<oid>::<token>` captured only `<oid>`, which
      // LEASE_EXPECTED_OID_RE EXONERATES — so the match was returned untouched
      // and the token after `::` published byte-exact. A well-formed pinned
      // OID was acting as cover for the opaque tail behind it.
      const fullOid = "a3f91c8e2b7d405fa6c19e83bd27f04a1c6e59b8";
      const opaque = ["Xq7rLm2PvYw9TbNc", "4HsKdFgJ8ZaQe3Ui"].join("");
      const result = scrubGitHubEgressText(
        lease("feature/pen-5734-x", `${fullOid}::${opaque}`),
      );

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(opaque);
    });

    it("refuses an opaque REF even beside a well-formed OID", () => {
      const opaque = ["Qz7Z4mWvT2pK", "9dLxR6bN3sYcH1gF"].join("");
      const result = scrubGitHubEgressText(lease(opaque, EXPECTED_OID));

      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(opaque);
    });

    it("refuses BOTH halves when both are opaque — the composite is never admitted whole", () => {
      const left = ["Qz7Z4mWvT2pK", "9dLxR6bN3sYcH1gF"].join("");
      const right = ["xJ9vQ2mTzR4pLw8", "KdH3NbYcF6sEa0UgV"].join("");
      const result = scrubGitHubEgressText(lease(left, right));

      expect(result.text).not.toContain(left);
      expect(result.text).not.toContain(right);
    });

    it("refuses an expectation that is not a git object name", () => {
      // Hex is the shape; an opaque token of the same length under the same
      // anchor is not exonerated by it.
      const notAnOid = ["Zm9vYmFy", "QmF6UXV4MTIzNDU2Nzg5"].join("");
      expect(scrubGitHubEgressText(lease("main", notAnOid)).text).not.toContain(notAnOid);
    });

    it("admits no opaque run inside the ref, however it is segmented", () => {
      // The ref rule spends ZERO opaque budget: every run must be a word, a
      // number, or a bounded word-with-digits. A generated segment glued to
      // real words is still refused.
      for (const ref of [
        `${BRANCH}-${["k3Jx9Qm2", "Vb7Td4Ns"].join("")}`,
        ["release", "/", "deploy-", ["a1B2c3D4e5F6g7H8"].join("")].join(""),
      ]) {
        expect(scrubGitHubEgressText(lease(ref, EXPECTED_OID)).classes).toContain(
          "high-entropy-assignment",
        );
      }
    });

    // ---- the two conjuncts that HOLD the ref rule --------------------------
    //
    // Pinned by a failing mutation apiece, the convention the POSIX path rule
    // above states ("each is pinned by a failing mutation in the test file,
    // because each one is load-bearing on its own"). Without these, deleting
    // either bound leaves every other assertion in this block green while the
    // measured residual triples — see PEN-3920 §11.3 for the table.

    it("requires GIT_REF_MIN_WORD_MASS characters of letter runs", () => {
      // Word mass is the conjunct that keeps real credential FORMATS out:
      // none musters fourteen characters of letter runs. The pair below sits
      // either side of the floor and is otherwise identical in shape.
      const refusedMass13 = ["release", "/", "deploy-4471-20261106"].join("");
      const admittedMass15 = ["release", "/", "deployed-4471-20261106"].join("");

      expect(scrubGitHubEgressText(lease(refusedMass13, EXPECTED_OID)).classes).toContain(
        "high-entropy-assignment",
      );
      expect(scrubGitHubEgressText(lease(admittedMass15, EXPECTED_OID)).redacted).toBe(false);
    });

    it("caps the ref at GIT_REF_MAX_COMPONENTS slash components", () => {
      // `/` is the separator the chopped-token families use to reach a
      // word-only rule, so this is a real bound rather than hygiene. The cap
      // sits exactly on the corpus maximum: `refs/remotes/origin/<branch>`.
      const admittedFour = ["Zephyr", "Mordant", "Quibble", "Fathom"].join("/");
      const refusedFive = ["release", admittedFour].join("/");

      expect(scrubGitHubEgressText(lease(admittedFour, EXPECTED_OID)).redacted).toBe(false);
      expect(scrubGitHubEgressText(lease(refusedFive, EXPECTED_OID)).classes).toContain(
        "high-entropy-assignment",
      );
    });

    it("keeps a more specific class's marker rather than re-redacting over it", () => {
      // A vendor-keyed expectation is caught by VENDOR_KEY_RE first; the
      // expectation pass must not then replace that marker with its own and
      // leave `classes` naming a class with no visible marker.
      const text = lease("main", ["AKIA", "IOSFODNN7EXAMPLE"].join(""));
      const result = scrubGitHubEgressText(text);

      expect(result.classes).toContain("vendor-key");
      for (const cls of result.classes) expect(result.text).toContain(redactionMarker(cls));
    });

    it("does not swallow the sentence a recipe is written into", () => {
      // The expectation capture admits `.` only BETWEEN token runs. Borrowing
      // ASSIGNMENT_RE's alphabet whole would take the full stop, turn a clean
      // 40-hex OID into a 41-character non-OID, and redact it.
      const text = `Run ${lease(BRANCH, `${EXPECTED_OID}${"a".repeat(32)}`)}.`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });
  });

  describe("PEN-6163 regression: an alert name asserted by a lockstep guard test is not a credential", () => {
    // Derived, not embedded, throughout: the SHIPPED rule refuses this pair,
    // so writing it contiguously would make this file unpushable until the fix
    // deploys. Same convention as the BLO-47509 and PEN-5406 blocks.
    const KWARG = ["want", "in", "output"].join("_");
    const pair = (name: string, value: string) => [name, value].join("=");
    // The measured false positive: the onprem-k8s lockstep guard tests assert
    // that a script prints a given alert name, so the alert name is a literal
    // the test has to spell out and cannot derive.
    const ALERT = "ArcScaleSetDarkWhileUnhealthy";

    it("passes the asserted alert name through byte-exact, quoted or not", () => {
      for (const text of [
        `        ${pair(KWARG, `"${ALERT}"`)},`,
        `    ${pair(KWARG, ALERT)}`,
      ]) {
        expect(scrubGitHubEgressText(text).text).toBe(text);
        expect(scrubGitHubEgressText(text).redacted).toBe(false);
        expect(locateGitHubEgressMatches(text)).toEqual([]);
      }
    });

    // Shape half: the name alone exonerates nothing. A value that fails
    // ALERT_NAME_RE — or carries more digit runs than D4 allows — is still
    // refused under this name, exactly as it is under `alertname` and `kind`.
    it.each([
      SYNTHETIC_OPAQUE_VALUE,
      // Digit-bearing beyond the two-run D4 bound.
      "Kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5",
      // A trailing bare acronym run, which fails the CamelCase shape.
      "KqVtLmXbNdWpZcYrHjTgPsQF",
      // Lowercase opaque: no CamelCase structure at all.
      "kq2vt9lm4xb8nd3wp6zc1yr5",
      // Separator-bearing: a `.` is outside ALERT_NAME_RE's alphabet.
      // NB a `-` or `_` separated run of plain words is NOT a usable fixture
      // here: it is exonerated name-free by isLexicalIdentifier, so it would
      // pass under every name and pin nothing about this exemption.
      ["ArcScaleSet", "DarkWhileUnhealthy"].join("."),
    ])("still refuses the non-alert-name value %s bound to the assertion kwarg", (token) => {
      const result = scrubGitHubEgressText(pair(KWARG, token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });

    // ⛔ The guard rail on the refused generalisation. If anyone replaces the
    // exact name in CAMEL_CASE_VALUE_NAMES with a `want_*` prefix test or a
    // `*_SELECTOR` suffix test, these fail. An UpperCamelCase value genuinely
    // CAN be the credential under these names, so each must keep refusing
    // until someone brings a measured false positive for it specifically.
    it.each([
      ["want", "token"].join("_"),
      ["want", "secret"].join("_"),
      ["want", "password"].join("_"),
      ["API", "KEY", "SELECTOR"].join("_"),
      ["CREDENTIAL", "SELECTOR"].join("_"),
      ["want", "in", "output", "token"].join("_"),
    ])("still refuses an alert-shaped value bound to %s", (name) => {
      const result = scrubGitHubEgressText(pair(name, ALERT));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(ALERT);
    });
  });

  describe("PEN-3920 regression: an identifier carrying bounded digit runs is not a credential", () => {
    // Derived, not embedded, throughout this block: several of these pairs are
    // the exact material the SHIPPED rule refuses, so writing one contiguously
    // would make this file unpushable until the fix deploys. Same convention as
    // the BLO-46448/BLO-47509 blocks above and the PEN-3907 fixtures.
    const pair = (name: string, value: string) => [name, value].join("=");

    // D4: each CamelCase word may carry a trailing digit run of at most 2, and
    // the value at most 2 runs. The tail is on the ACRONYM branch too, which is
    // what reaches `V6` and `HTTP2` - they have no lowercase run to attach to.
    it.each([
      "Vlan1MacvlanV6ProbeInstrumentBroken",
      "ArcRunnerPool2CeilingClipped",
      "HTTP2ServerStreamsExhausted",
      "Ipv6RouteAdvertisementStale",
    ])("passes the digit-bearing alert name %s byte-exact under an anchored name", (name) => {
      for (const text of [`    ${pair("alertname", name)}`, `kube{${pair("kind", `"${name}"`)}}`]) {
        expect(scrubGitHubEgressText(text).text).toBe(text);
        expect(locateGitHubEgressMatches(text)).toEqual([]);
      }
    });

    // D5: a `job` value is lowercase snake_case with bounded digit runs. This
    // is the case isLexicalIdentifier cannot reach - TWO mixed segments
    // (`vlan1`, `v6`) against its cap of one - and raising that cap was
    // measured at a 4x widening under every binding name, so it was REFUSED.
    it("passes a snake_case job value carrying two mixed segments", () => {
      const text = `    ${pair("job", "vlan1_macvlan_v6_listener")}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // The name anchor is the load-bearing half (PEN-3920 section 4). Shape
    // alone exonerates nothing, so the same values under a credential-ish name
    // must still be caught.
    it.each([
      ["alertname", "Vlan1MacvlanV6ProbeInstrumentBroken"],
      ["job", "vlan1_macvlan_v6_listener"],
    ])("refuses the %s-shaped value when it is bound to `password` instead", (_name, value) => {
      const result = scrubGitHubEgressText(pair("password", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // The digit bound is a CAP, not a licence. These are the shapes it keeps
    // out, and each fails on a different conjunct.
    it.each([
      // 8 digit runs against a cap of 2.
      ["alertname", "Kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5"],
      // 3-digit run: longer than the per-word tail of 2.
      ["alertname", "Arc123RunnerPoolCeilingClipped"],
      // lowercase tail after a digit run - the variant measured at ~1.6x the
      // residual and DECLINED, so it must stay refused.
      ["alertname", "CoreDNSPanicCount24hRetryStorm"],
      // same caps on the snake_case branch.
      ["job", "kq2vt9lm4xb8nd3wp6zc1yr5"],
      ["job", "a1b2c3d4e5f6g7h8i9j0k1l2"],
    ])("still refuses %s bound to a value the digit bound does not admit", (name, value) => {
      const result = scrubGitHubEgressText(pair(name, value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // Regression on the half D4 explicitly does NOT widen: a letters-only
    // token has no digits to bound, so every digit-free name already exempt
    // stays exempt and nothing new is exonerated on that alphabet.
    it.each(["VaultTLSProbeUnreachable", "NodeFilesystemAlmostOutOfSpace", "ArcRunnerPoolCeilingClipped"])(
      "keeps the digit-free alert name %s passing",
      (name) => {
        const text = `    ${pair("alertname", name)}`;
        expect(scrubGitHubEgressText(text).text).toBe(text);
      },
    );
  });

  describe("PEN-4438 regression: a Kubernetes object name is not a credential", () => {
    // Derived, not embedded, throughout: every positive below is the exact
    // material the SHIPPED rule refuses, so writing one contiguously would make
    // this file unpushable until the fix deploys. Same convention as the
    // PEN-3920 block above and the PEN-3907 fixtures.
    const pair = (name: string, value: string) => [name, value].join("=");

    // The four shapes, one per anchored name, taken from the PromQL label
    // matchers in Blockcast/onprem-k8s that this rule unblocks. Kubernetes
    // appends the generated segments; the author cannot choose them, and a
    // label matcher cannot derive its literal at runtime.
    const POD = ["arc", "gha", "rs", "controller", "57fdd5ff6", "z5sdf"].join("-");
    const LISTENER = ["arc", "default", "6bdb5cb7", "listener"].join("-");
    const SERVICE = [
      ["orc8r", "kube", "state", "metrics"].join("-"),
      ["production", "orc8r"].join("-"),
      "svc",
    ].join(".");
    const CRONJOB = ["blo28848", "imagepull", "selftest"].join("-");
    // Five dot-labels: the corpus maximum, and the only real value that needs
    // K8S_NAME_MAX_LABELS above four.
    const SERVICE_FQDN = [
      ["orc8r", "prometheus"].join("-"),
      ["production", "orc8r"].join("-"),
      "svc",
      "cluster",
      "local",
    ].join(".");

    it.each([
      ["pod", POD],
      ["name", LISTENER],
      ["instance", SERVICE],
      ["instance", SERVICE_FQDN],
      ["cronjob", CRONJOB],
    ])("passes the %s label matcher byte-exact under its anchored name", (name, value) => {
      const text = `            kube_pod_info{${pair(name, `"${value}"`)}}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // The name anchor is the load-bearing half (PEN-3920 section 4). Shape
    // alone exonerates nothing, so every one of these stays refused under a
    // credential-ish name — and under the near-miss names the anchor
    // deliberately withholds it from.
    it.each([
      ["password", POD],
      ["token", SERVICE],
      ["k8s_pod_name", POD],
      ["k8s_job_name", LISTENER],
    ])("refuses a Kubernetes-shaped value bound to %s instead", (name, value) => {
      const result = scrubGitHubEgressText(pair(name, value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // Each bound is a cap, not a licence. One case per conjunct, each failing
    // on a different one, so loosening any single constant fails a test.
    it.each([
      // Word mass 15 against a floor of 16 — the conjunct that holds the rule,
      // pinned one character below the boundary.
      ["word mass", ["kube", "state", "metric", "a1f93kd82"].join("-")],
      // Three generated segments against a cap of two.
      ["generated count", ["controller", "listener", "57fdd5ff6", "z5sdf", "9fk2d"].join("-")],
      // Generated mass 18 against a cap of 16.
      ["generated mass", ["controller", "listener", "57fdd5ff6", "8kd93mf2s"].join("-")],
      // An 11-character generated segment against a cap of 10.
      ["generated length", ["controller", "listener", "57fdd5ff6a2"].join("-")],
      // Uppercase: not a DNS-1123 label, and the half that keeps every
      // mixed-case credential alphabet out of this rule entirely.
      ["uppercase", ["controller", "listener", "57FDD5FF6"].join("-")],
      // `_` is not a Kubernetes name separator.
      ["underscore separator", ["controller", "listener", "57fdd5ff6"].join("_")],
      // Six dot-labels against a cap of five.
      ["label count", ["controller", "listener", "metrics", "a1b2c3d4", "svc", "local"].join(".")],
      // One opaque run: no separator, no word mass. A credential looks like
      // this and a Kubernetes name does not.
      ["lowercase hex digest", "a3f91c8e2b7d405fa6c19e83bd27f04a1c6e59b8"],
      // A UUID stays opaque here for the same reason it does in
      // isLexicalIdentifier: its groups are neither words nor numbers.
      ["uuid", ["386c81e8", "e454", "4f2a", "9b31", "7c5d2e8a1f04"].join("-")],
    ])("still refuses a value failing the %s bound, under an anchored name", (_why, value) => {
      const result = scrubGitHubEgressText(pair("pod", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });
  });

  describe("PEN-5921 regression: a generated pod name with a short service name", () => {
    // Derived, not embedded, for the reason the PEN-4438 block states: every
    // positive here is material the SHIPPED rule refuses, so writing one
    // contiguously would make this file unpushable until the fix deploys.
    const pair = (name: string, value: string) => [name, value].join("=");
    // The pod-template-hash and the 5-character suffix, drawn from the
    // alphabet k8s.io/apimachinery/pkg/util/rand actually emits.
    const HASH = ["7d4f9", "bc85x"].join("");
    const SUFFIX = ["k2", "mnp"].join("");

    // Word mass 8 and 13 against the general floor of 16. These are ordinary
    // Deployment pods; the author does not choose the trailing segments.
    it.each([
      ["short service name", ["llm", "proxy", HASH, SUFFIX].join("-")],
      ["two-word service name", ["penstock", "proxy", HASH, SUFFIX].join("-")],
      // DaemonSet / Job layout: one generated suffix, no pod-template-hash.
      ["daemonset layout", ["alloy", "ebpf", "logs", SUFFIX].join("-")],
    ])("passes a %s pod label matcher byte-exact", (_why, value) => {
      const text = `            kube_pod_info{${pair("pod", `"${value}"`)}}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // The anchor is the load-bearing half. This layout is admitted under
    // `pod` ALONE — not under the other seven names the general rule anchors,
    // and not under a credential-ish name.
    it.each([
      ["password", ["llm", "proxy", HASH, SUFFIX].join("-")],
      ["token", ["llm", "proxy", HASH, SUFFIX].join("-")],
      ["name", ["llm", "proxy", HASH, SUFFIX].join("-")],
      ["instance", ["llm", "proxy", HASH, SUFFIX].join("-")],
      ["namespace", ["llm", "proxy", HASH, SUFFIX].join("-")],
    ])("refuses the same layout bound to %s instead", (name, value) => {
      const result = scrubGitHubEgressText(pair(name, value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // One case per conjunct of the layout rule, each failing on a different
    // one, so loosening any single constant fails a test. Verified by
    // mutation rather than asserted: each case below flips to admitted when
    // its own constant is loosened by one, and stays refused under every
    // other. The one exception is `synthetic segments`, which is refused by
    // the suffix WIDTH and the suffix ALPHABET at once and so pins neither on
    // its own; it is kept as the documented residual, not as a bound.
    it.each([
      // Word mass 7 against the layout floor of 8.
      ["layout word mass", ["llm", "prox", HASH, SUFFIX].join("-")],
      // A vowel in the suffix: not an alphabet k8s rand can emit.
      ["suffix alphabet", ["llm", "proxy", HASH, ["k2", "mna"].join("")].join("-")],
      // `0` and `1` are outside the k8s rand alphabet too.
      ["hash alphabet", ["llm", "proxy", ["7d410", "bc85x"].join(""), SUFFIX].join("-")],
      // Suffix of 4 against a fixed width of 5.
      ["suffix width", ["llm", "proxy", HASH, ["k2", "mn"].join("")].join("-")],
      // A 7-character run standing in for a pod-template-hash, against a
      // floor of 8. Padded past HIGH_ENTROPY_MIN_LENGTH so the value is
      // actually scanned rather than passing on length alone.
      ["hash width", ["llm", "proxy", "service", ["7d4f", "9bc"].join(""), SUFFIX].join("-")],
      // The hand-written synthetic name the rule deliberately leaves refused:
      // `rs1` and `pod1` are segments no controller emits.
      ["synthetic segments", ["penstock", "gateway", "rs1", "pod1"].join("-")],
      // A wide opaque run hiding MID-NAME behind a trailing word: the suffix
      // and the layout are both impeccable, and the run is what matters.
      ["inline generated width", ["llm", "proxy", ["0a1e3", "u9xyq"].join(""), "fix", SUFFIX].join("-")],
    ])("still refuses a value failing the %s conjunct, under pod", (_why, value) => {
      const result = scrubGitHubEgressText(pair("pod", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // The mid-name cap is a cap, not a blanket refusal: a SHORT mixed segment
    // is an ordinary service-name fragment and still passes. `ipv6` here is
    // the exact shape the live cluster carries in `cilium-ipv6-ndp-fix-…`.
    it("still admits a short mixed service-name segment mid-name", () => {
      const value = ["cilium", "ipv6", "ndp", "fix", SUFFIX].join("-");
      const text = `            kube_pod_info{${pair("pod", `"${value}"`)}}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // PEN-6046: the general rule's budget charges the pod-template-hash and
    // the suffix like any other opaque segment, so one ordinary version or
    // product token in the service name exhausted it BEFORE any conjunct of
    // the layout rule was consulted. Every positive here is a real live pod.
    it.each([
      // `orc8r` — Magma Orchestrator. 55 live pods wear this shape.
      ["a product token", ["orc8r", "orchestrator", ["55fdf", "b4945"].join(""), ["t7", "jzg"].join("")].join("-")],
      // `k8s` — three characters, and it is in our own names.
      ["our own k8s token", ["paperclip", "mcp", "gateway", "k8s", "ro", ["5b848", "cbfc"].join(""), ["74", "zlz"].join("")].join("-")],
      // `v6` — a version token, two characters.
      ["a version token", ["blackbox", "exporter", "v6", "vantage", ["6b54f", "45d9b"].join(""), ["jq", "7nl"].join("")].join("-")],
    ])("passes a pod whose service name carries %s", (_why, value) => {
      const text = `            kube_pod_info{${pair("pod", `"${value}"`)}}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // One case per bound of the mid-name budget. A fixture only pins a bound
    // if it REACHES it, so both of these are built to clear every conjunct
    // that runs first and then fail on the budget alone — each verified by
    // loosening its own constant by one and watching the case flip to
    // admitted, and verified NOT to flip under any of the other six
    // (K8S_GENERATED_LAYOUT_MIN_WORD_MASS, K8S_GENERATED_SEGMENT_RE,
    // K8S_POD_SUFFIX_LENGTH, K8S_POD_TEMPLATE_HASH_MIN_LENGTH,
    // K8S_INLINE_GENERATED_MAX_LENGTH, and each other's).
    //
    // Both mid-name tokens are CONSTRUCTED, not live names: the bound needs a
    // token drawn from K8S_GENERATED_SEGMENT_RE, and the real tokens that
    // motivated this rule (`orc8r`, `chrome150`) all carry vowels, so none of
    // them can reach the budget at all. The case below this one is that trap.
    it.each([
      // K8S_LAYOUT_MAX_INLINE_MASS is 5; this token is 6, and every character
      // is inside K8S_GENERATED_SEGMENT_RE, so it reaches the budget.
      ["mid-name mass", ["bgp4v6", "orchestrator", ["55fdf", "b4945"].join(""), ["t7", "jzg"].join("")].join("-")],
      // K8S_LAYOUT_MAX_INLINE_SEGMENTS is 1; this name carries two, massing
      // exactly 5 so the mass cap cannot refuse it first.
      ["mid-name segment count", ["v6", "k8s", "orchestrator", ["55fdf", "b4945"].join(""), ["t7", "jzg"].join("")].join("-")],
    ])("still refuses a value failing the %s bound, under pod", (_why, value) => {
      const result = scrubGitHubEgressText(pair("pod", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // The trap the two cases above are built to avoid, pinned so it stays
    // visible: a WIDE mid-name token carrying a vowel is refused by the
    // alphabet conjunct in isGeneratedPodName and never reaches the budget at
    // all. `orc8r6` is `orc8r` plus one character — it looks like the obvious
    // mass-bound fixture and is not one, because `o` is outside
    // K8S_GENERATED_SEGMENT_RE and the token is over
    // K8S_INLINE_GENERATED_MAX_LENGTH. Loosening EITHER budget constant
    // leaves this refused, which is why it pins neither.
    it("refuses a wide vowel-bearing mid-name token before the budget", () => {
      const value = ["orc8r6", "orchestrator", ["55fdf", "b4945"].join(""), ["t7", "jzg"].join("")].join("-");
      const result = scrubGitHubEgressText(pair("pod", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // The anchor again, for the budget specifically: the relaxation reaches
    // `pod` alone and none of the seven other names the general rule anchors.
    it.each([["name"], ["instance"], ["namespace"], ["node"], ["token"]])(
      "refuses a budget-admitted pod layout bound to %s instead",
      (name) => {
        const value = ["orc8r", "orchestrator", ["55fdf", "b4945"].join(""), ["t7", "jzg"].join("")].join("-");
        const result = scrubGitHubEgressText(pair(name, value));
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(value);
      },
    );

    // The budget is a UNION: path 1 is the general rule's own budget, so a
    // name PEN-5921 admitted must still be admitted. This pins the direction
    // — a future tightening of path 2 cannot silently regress path 1.
    it("still admits a layout whose mid-name run only path 1 allows", () => {
      // Two generated segments massing exactly K8S_NAME_MAX_GENERATED_MASS,
      // with an all-letters trailing suffix: inside the general budget, and
      // over the mid-name budget at 6 characters.
      const value = ["yhoht", "qfklw", ["9qrp", "4c"].join(""), ["8dbww", "vwlsh"].join(""), "pdsqw"].join("-");
      const text = `            kube_pod_info{${pair("pod", `"${value}"`)}}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    // PEN-6046 review (#3521): the DaemonSet/Job branch passes positional=1,
    // and at that width the mid-name budget cannot reach past the general
    // one — so that branch is the general budget and buys no relaxation.
    // This pins the direction rather than the arithmetic: the value below is
    // a DaemonSet layout the general budget refuses (3 generated segments
    // massing 17), and it must STAY refused. It flips to admitted if the
    // mid-name caps are ever raised far enough to make that branch a real
    // relaxation, which is the change the comment there says is not happening.
    it("does not let the daemonset branch relax the general budget", () => {
      const value = ["alloy", ["bgp4", "v6"].join(""), ["nvdp", "24"].join(""), "logs", SUFFIX].join("-");
      const result = scrubGitHubEgressText(pair("pod", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // The general rule keeps sole ownership of the StatefulSet ordinal: a
    // digits-only trailing run is not a generated suffix.
    it("does not admit a five-digit trailing run as a generated suffix", () => {
      const value = ["llm", "proxy", HASH, "24567"].join("-");
      const result = scrubGitHubEgressText(pair("pod", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });
  });

  describe("BLO-49591 regression: a namespace or node name is not a credential", () => {
    // Derived, not embedded: these are the exact values the shipped rule
    // refused in Blockcast/onprem-k8s promtool fixtures, so writing them
    // contiguously would make this file unpushable until the fix deploys.
    const pair = (name: string, value: string) => [name, value].join("=");
    const NAMESPACE = ["staging", "depin", "preview", "blo", "35185", "ix", "umh", "probe", "input"].join("-");
    const NODE = ["k8s", "paperclip", "calibration", "mean", "rate"].join("-");

    it.each([
      ["namespace", NAMESPACE, `      - series: 'kube_deployment_status_replicas{${pair("namespace", `"${NAMESPACE}"`)}}'`],
      ["host_name", NODE, `description: "imagefs on {${pair("host_name", `'${NODE}'`)}} is low"`],
      ["node", NODE, `kube_node_info{${pair("node", `"${NODE}"`)}}`],
    ])("passes a %s label matcher byte-exact", (_name, _value, text) => {
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // Positive controls: the name anchor narrows, it does not licence.
    it.each([
      ["namespace", "a3f91c8e2b7d405fa6c19e83bd27f04a1c6e59b8"],
      ["host_name", ["386c81e8", "e454", "4f2a", "9b31", "7c5d2e8a1f04"].join("-")],
      ["node", SYNTHETIC_OPAQUE_VALUE],
      ["password", NAMESPACE],
      ["token", NODE],
    ])("still refuses a credential-shaped value under %s", (name, value) => {
      const result = scrubGitHubEgressText(pair(name, value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });
  });

  describe("BLO-49668 regression: a k8s Job name under job_name is not a credential", () => {
    // Derived, not embedded: the exact value the shipped rule refused.
    const pair = (name: string, value: string) => [name, value].join("=");
    const JOB = ["blockcastd", "relay", "contract", "guard", "29885531"].join("-");

    it("passes a job_name label matcher byte-exact", () => {
      const text = `kube_job_status_failed{${pair("job_name", `"${JOB}"`)}}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    it.each([
      ["job_name", "a3f91c8e2b7d405fa6c19e83bd27f04a1c6e59b8"],
      ["job_name", SYNTHETIC_OPAQUE_VALUE],
      ["token", JOB],
    ])("still refuses a credential-shaped value under %s", (name, value) => {
      const result = scrubGitHubEgressText(pair(name, value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });
  });

  describe("BLO-56073 regression: xml2rfc anchors and Internet-Draft names are not credentials", () => {
    // Derived, not embedded, so this file stays pushable before the fix deploys.
    const pair = (name: string, value: string) => [name, value].join("=");
    const SLUG = ["test", "vectors", "bc", "provenance", "version", "2"].join("-");
    const DRAFT = ["draft", "ramadan", "mboned", "mcast", "manifest", "01"].join("-");

    it.each([
      [`<section ${pair("anchor", `"${SLUG}"`)}><name>Test Vectors</name>`],
      [`are in <xref ${pair("target", `"${SLUG}"`)}></xref>.</t>`],
      [`<seriesInfo name="Internet-Draft" ${pair("value", `"${DRAFT}"`)}></seriesInfo>`],
      [`<rfc version="3" ${pair("docName", `"${DRAFT}"`)} category="std">`],
    ])("passes %s byte-exact", (text) => {
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // Positive controls: the name anchor narrows, it does not licence.
    it.each([
      ["anchor", "a3f91c8e2b7d405fa6c19e83bd27f04a1c6e59b8"],
      ["target", SYNTHETIC_OPAQUE_VALUE],
      ["value", SLUG],
      ["value", ["draft", "a3f91c8e2b7d405fa6c19e83bd27f04a", "01"].join("-")],
      ["docName", SYNTHETIC_OPAQUE_VALUE],
      ["password", DRAFT],
    ])("still refuses a credential-shaped value under %s", (name, value) => {
      const result = scrubGitHubEgressText(pair(name, `"${value}"`));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });
  });

  describe("BLO-50225 regression: an orc8r network id under networkID is not a credential", () => {
    // Derived, not embedded, so this file stays pushable before the fix deploys.
    const pair = (name: string, value: string) => [name, value].join("=");
    const NETWORK_ID = ["5c7e1a2b", "9d34", "4f6a", "8b21", "0e3d7c9f1a64"].join("-");

    it("passes a networkID label matcher and its YAML exp_labels form byte-exact", () => {
      for (const text of [
        `gateway_checkin_status{${pair("networkID", `"${NETWORK_ID}"`)}}`,
        // Pre-existing pass-through, not coverage for this fix: ASSIGNMENT_RE
        // needs `=`, so the YAML form never reaches the networkID exemption.
        `networkID: ${NETWORK_ID}`,
      ]) {
        expect(scrubGitHubEgressText(text).text).toBe(text);
        expect(scrubGitHubEgressText(text).redacted).toBe(false);
        expect(locateGitHubEgressMatches(text)).toEqual([]);
      }
    });

    it.each([
      ["networkID", SYNTHETIC_OPAQUE_VALUE],
      ["networkID", "s7Kq2Vt9-Lm4X-b8Nd-3Wp6-Zc1Yr5Hj0Tg9"],
      ["networkID", NETWORK_ID.toUpperCase()],
      // Lowercase 8-4-4-4-12 but not hex: pins the hex alphabet ([0-9a-z] would pass it).
      ["networkID", "s7kq2vt9-lm4x-b8nd-3wp6-zc1yr5hj0tg9"],
      // UUID plus a dashed suffix: pins the `$` anchor.
      ["networkID", `${NETWORK_ID}-deadbeefcafe`],
      ["token", NETWORK_ID],
    ])("still refuses a credential-shaped value under %s", (name, value) => {
      const result = scrubGitHubEgressText(pair(name, value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });
  });

  describe("BLO-51639 regression: a blackbox module name under module is not a credential", () => {
    // Derived, not embedded, so this file stays pushable before the fix deploys.
    const pair = (name: string, value: string) => [name, value].join("=");
    const MODULE = ["dns", "amtrelay", "pool", "answer", "shred197", "v6"].join("_");

    it("passes a module label matcher byte-exact", () => {
      const text = `probe_success{${pair("job", '"dns_pool_probe"')}, ${pair("module", `"${MODULE}"`)}}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    it.each([
      ["module", SYNTHETIC_OPAQUE_VALUE],
      // Interior digits: pins the tail-only digit placement.
      ["module", "dns_a7mt3relay_po9ol_answer_s4hred"],
      // 4-digit tail: pins the {0,3} bound.
      ["module", "dns_amtrelay_pool_answer_shred1975"],
      // Three digit runs: pins the digit-run cap.
      ["module", "dns_amtrelay_pool1_answer_shred197_v6"],
      // The 3-digit tail stays under module only.
      ["job", MODULE],
      ["token", MODULE],
    ])("still refuses a credential-shaped value under %s", (name, value) => {
      const result = scrubGitHubEgressText(pair(name, value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });
  });

  describe("PEN-6152 regression: a descriptive snake_case label value under error_code", () => {
    // Derived, not embedded, throughout: every positive below is the exact
    // material the SHIPPED rule refuses, so a contiguous `name=value` literal
    // here would make this file unpushable until the fix deploys. Same
    // convention as the BLO-51639 and PEN-3920 blocks above.
    const pair = (name: string, value: string) => [name, value].join("=");
    // A Paperclip error code: `<subsystem>_<what failed>`. Two segments over
    // LEXICAL_LONG_SEGMENT_LENGTH, and the subsystem prefix carries the only
    // digit, which is what lifts it to two character classes.
    const ERROR_CODE = ["k8s", "concurrency", "guard", "unreachable"].join("_");
    // Guards the negative controls against vacuity: a value that never reaches
    // the entropy test proves nothing about a bound on the exemption. A
    // digit-free snake_case value scores ONE class and is exonerated well
    // before any rule in this file, so it is not a control either.
    const reachesEntropyTest = (value: string) =>
      value.length >= 24 && [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(value)).length >= 2;

    it("pins the shape this rule is about", () => {
      expect(reachesEntropyTest(ERROR_CODE)).toBe(true);
      const segments = ERROR_CODE.split("_");
      expect(segments.filter((s) => s.length > 10)).toHaveLength(2);
    });

    it("passes an error_code label matcher byte-exact", () => {
      const text = `paperclip_heartbeat_run_failed_total{${pair("error_code", `"${ERROR_CODE}"`)}}`;
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    it.each([
      // An interior digit run, which JOB_NAME_RE's tail-only form refuses.
      ["orc8r", "concurrency", "guard", "unreachable"],
      // Two mixed segments, which isLexicalIdentifier refuses under any name.
      ["k8s", "i18n", "concurrency", "guard", "unreachable"],
      // Whatever `job` admits, admitted here too: the rule is a union with it.
      // This one is over LEXICAL_IDENTIFIER_MAX_CONTENT_LENGTH, so only the
      // union arm reaches it — isLexicalIdentifier refuses it under any name.
      ["penstock", "registration", "config", "reconcile", "v2"],
    ])("passes %s… through byte-exact", (...segments: string[]) => {
      const value = segments.join("_");
      const text = pair("error_code", value);
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it.each([
      ["error_code", SYNTHETIC_OPAQUE_VALUE],
      // A single opaque run cannot hide between underscores: the per-segment
      // cap LEXICAL_SEGMENT_MAX_LENGTH is kept.
      ["error_code", ["k8s", "abcdefghijklmnopq", "guard"].join("_")],
      // Three digit runs: pins ALERT_NAME_MAX_DIGIT_RUNS, which is what bounds
      // how many mixed segments a value may carry.
      ["error_code", ["k8s", "i18n", "ipv6", "concurrency", "guard"].join("_")],
      // A UUID and a hex digest stay opaque under the anchored name too.
      ["error_code", ["386c81e8", "e454", "4f2a", "9b31", "7c5d2e8a1f04"].join("-")],
      // The exemption is the conjunction of name AND shape: the same value
      // under any other name is unchanged by this rule.
      ["job", ["k8s", "concurrency", "guard", "unreachable"].join("_")],
      ["reason", ["k8s", "concurrency", "guard", "unreachable"].join("_")],
      ["token", ["k8s", "concurrency", "guard", "unreachable"].join("_")],
    ])("still refuses a credential-shaped or unanchored value under %s", (name, value) => {
      expect(reachesEntropyTest(value)).toBe(true);
      const result = scrubGitHubEgressText(pair(name, value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // PEN-6152, Ally review at 9feae3e2: the segment grammar has no aggregate
    // bound of its own, and the digit-run gate does not supply one for PLAIN
    // segments — only a MIXED segment must carry a digit run. So before
    // ERROR_CODE_MAX_CONTENT_LENGTH, one digit-bearing prefix could tow any
    // number of 16-letter plain segments: measured 0/200 refused at every
    // width from 1 to 8 segments, up to 139 characters and ~602 bits, while
    // the same values are refused 200/200 under a bare name from 3 segments.
    // These pin the cap. Deterministic letters, so the boundary is exact.
    const A16 = "abcdefghijklmnop";
    const B16 = "qrstuvwxyzabcdef";

    it("exonerates a value at exactly ERROR_CODE_MAX_CONTENT_LENGTH", () => {
      const value = ["k8s", A16, B16, "ghijklmnop"].join("_");
      expect(value).toHaveLength(48);
      expect(reachesEntropyTest(value)).toBe(true);
      const text = pair("error_code", value);
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it.each([
      // One character over the cap: the same shape, refused.
      ["one over the cap", ["k8s", A16, B16, "ghijklmnopq"].join("_"), 49],
      // The unbounded tail the cap exists to close.
      ["three plain 16-letter segments", ["k8s", A16, B16, A16].join("_"), 54],
      ["five plain 16-letter segments", ["k8s", A16, B16, A16, B16, A16].join("_"), 88],
    ])("refuses %s under error_code", (_label: string, value: string, length: number) => {
      expect(value).toHaveLength(length);
      expect(reachesEntropyTest(value)).toBe(true);
      // Not vacuous: every segment is within the per-segment cap and the value
      // carries one digit run, so the ONLY conjunct refusing it is the content
      // cap. Without it this value is exonerated.
      expect(value.split("_").every((s: string) => s.length <= 16)).toBe(true);
      const result = scrubGitHubEgressText(pair("error_code", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    it("keeps the cap clear of the live error-code population", () => {
      // 153 distinct codes in this repo: p50 21, p90 30, p99 36, longest 38.
      // The cap must clear the longest with room, or it reintroduces the very
      // false positive this row exists to fix — silently, for a later author.
      const longest = ["routine", "execution", "duplicate", "suppressed"].join("_");
      expect(longest).toHaveLength(38);
      const headroom = 48 - longest.length;
      expect(headroom).toBeGreaterThanOrEqual(10);
    });

    // PEN-6152's decision, pinned so it cannot be undone by a later "cleanup".
    // Relaxing isLexicalIdentifier's long-segment count — the one conjunct that
    // refused the value above — exonerates 20000/20000 random mixed-case
    // letters-only tokens at every two-word split from 11+13 to 15+15, under
    // EVERY binding name, against 0/20000 today. Keying it on equal-length
    // segments blocks only the uniform column. These stay refused.
    it.each([
      ["Qwertyuiopas", "dfghjklzxcvbn"],
      ["Mnbvcxzlkjhg", "fdsapoiuytrewq"],
      ["Zaqwsxcdevfrb", "gtnhymjukilop"],
      ["Plmoknijbuhvy", "gctfxrdzeswaq"],
    ])("keeps two long mixed-case word segments refused under a bare name (%s)", (a, b) => {
      for (const separator of ["-", "_", "."]) {
        const value = [a, b].join(separator);
        expect(reachesEntropyTest(value)).toBe(true);
        expect(value.split(/[-._]/).filter((s) => s.length > 10)).toHaveLength(2);
        for (const name of ["val", "error_code", "job"]) {
          const result = scrubGitHubEgressText(pair(name, value));
          expect(result.classes).toContain("high-entropy-assignment");
        }
      }
    });
  });

  describe("PEN-6187 regression: a gbrain source id under source is not a credential", () => {
    // Derived, not embedded, so this file stays pushable before the fix
    // deploys. Same convention as the PEN-4438 and PEN-3907 blocks above.
    const pair = (name: string, value: string) => [name, value].join("=");
    // The legacy layout: the `gstack` namespace, the `code` strategy, a
    // four-letter repo slug, and the two hex runs the id generator appends.
    // A promtool fixture has to spell the label value out, so "derive it at
    // runtime" is unavailable — the class PEN-4428 removed from the refusal
    // text. The hex payloads here are synthetic; what this rule pins is the
    // SHAPE, and the live ids differ from these only in those two runs.
    const HASH = ["2ff5", "f7ed"].join("");
    const TAIL = ["16c", "bdc"].join("");
    const SOURCE_ID = ["gstack", "code", "rtal", HASH, TAIL].join("-");

    it("passes a source label matcher byte-exact, in the form a rule test writes it", () => {
      const text = `      - series: 'gbrain_code_index_source_last_sync_timestamp_seconds{${pair("source", `"${SOURCE_ID}"`)}}'`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // The name anchor is the load-bearing half of the usual trade (PEN-3920
    // section 4), and here it is only half of it: the `gstack` segment is the
    // other. This rule is anchored to `source` ALONE — not to the eight names
    // the general Kubernetes rule anchors, not to the adjacent `source_id`,
    // and not to `paperclip_dedupe_domain`, which carries the same value in
    // the same fixture and is deliberately left refused until it is measured.
    it.each(["password", "token", "source_id", "paperclip_dedupe_domain", "pod", "name", "instance", "namespace"])(
      "refuses the same gbrain source id bound to %s instead",
      (name) => {
        const result = scrubGitHubEgressText(pair(name, SOURCE_ID));
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(SOURCE_ID);
      },
    );

    // One case per conjunct, each failing on a different one, so loosening any
    // single constant fails a test. Every payload below carries both a letter
    // and a digit, so no segment can be reclassified as a word and pass for a
    // reason the case was not written to test.
    it.each([
      // No namespace segment: the conjunct the whole rule rests on.
      ["namespace literal", ["gbrain", "code", "rtal", HASH, TAIL].join("-")],
      // The namespace as a prefix rather than a segment.
      ["namespace as a segment", ["gstackcode", "rtal", HASH, TAIL].join("-")],
      // Second segment opaque rather than a strategy word.
      ["strategy word", ["gstack", HASH, "rtal", TAIL].join("-")],
      // Word mass 8 against a floor of 10.
      ["word mass", ["gstack", "co", HASH + "ab", TAIL].join("-")],
      // An 11-character run against K8S_NAME_MAX_GENERATED_LENGTH.
      ["generated length", ["gstack", "code", "rtal", HASH + "a1b", TAIL].join("-")],
      // Generated mass 20 against K8S_NAME_MAX_GENERATED_MASS, with both runs
      // inside the per-segment length cap so only the mass conjunct fails.
      ["generated mass", ["gstack", "code", "rtal", HASH + "ab", TAIL + "cd12"].join("-")],
      // Three generated segments against K8S_NAME_MAX_GENERATED_SEGMENTS,
      // summing to exactly the mass cap so only the count conjunct fails.
      ["generated count", ["gstack", "code", "rtal", "2ff5f7", TAIL, "9f3c"].join("-")],
      // base36 rather than hex: pins the generator's alphabet, and is what
      // keeps a base36 or base62 payload from riding in behind the namespace.
      ["generated alphabet", ["gstack", "code", "rtal", "2ffz7ywq", "16kbxc"].join("-")],
      // Uppercase is not a DNS-1123 label, and this is the half that keeps
      // every mixed-case credential alphabet out of the rule entirely.
      ["dns-1123 label", ["gstack", "code", "RTAL", HASH, TAIL].join("-")],
      // `_` is not the separator a gbrain source id uses.
      ["separator", ["gstack", "code", "rtal", HASH, TAIL].join("_")],
      // A flat opaque run wearing no structure.
      ["opaque run", SYNTHETIC_OPAQUE_VALUE],
      // A UUID stays opaque here for the same reason it does elsewhere in
      // this file: its groups are neither words nor numbers.
      ["uuid", ["386c81e8", "e454", "4f2a", "9b31", "7c5d2e8a1f04"].join("-")],
      // A 40-hex digest: hex segments are admitted, a flat hex run is not.
      ["hex digest", "a3f91c8e2b7d405fa6c19e83bd27f04a1c6e59b8"],
    ])("still refuses a value failing the %s conjunct, under source", (_why, value) => {
      const result = scrubGitHubEgressText(pair("source", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    // The `-cluster` ids the generator emits today never reached the entropy
    // test at all — one character class — so this rule must not be read as
    // what makes them pass. Pinned so a later widening cannot quietly claim
    // credit for them, and so the two paths cannot be confused when the next
    // false positive in this family is triaged.
    it("leaves the single-character-class cluster ids on their existing path", () => {
      const value = ["gstack", "code", "paperclip", "cluster"].join("-");
      const text = `gbrain_code_index_source_never_synced{${pair("source", `"${value}"`)}}`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });
  });

  describe("PEN-4637 regression: an absolute POSIX path is not a credential", () => {
    // Derived, not embedded, throughout. Every positive below is the exact
    // material the SHIPPED rule refuses, so a contiguous `name=value` literal
    // here would make this file unpushable until the fix deploys. Same
    // convention as the PEN-3920, PEN-4438 and PEN-3907 blocks above.
    const pair = (name: string, value: string) => [name, value].join("=");
    const path = (...segments: string[]) => `/${segments.join("/")}`;
    // A UUID stays opaque here for the same reason it does in
    // isLexicalIdentifier: its groups are neither words nor numbers.
    const UUID_SEGMENT = ["386c81e8", "e454", "4f2a", "9b31", "7c5d2e8a1f04"].join("-");
    // Guards the negative controls below against vacuity: a value that never
    // reaches the entropy test proves nothing about a bound on the exemption.
    const reachesEntropyTest = (value: string) =>
      value.length >= 24 && [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(value)).length >= 2;

    // The shapes this rule unblocks, one per structural class in the measured
    // corpus. A PromQL label matcher, a systemd unit and a runbook command all
    // have to spell the literal out; none of them can derive it at runtime.
    const HOME_CONFIG = path("paperclip", ".gitconfig.backup.2026-10-24");
    const UNIT_EXEC = path("usr", "local", "sbin", "vlan40-snooping.sh");
    const BPF_MAP = path("sys", "fs", "bpf", "tc", "globals", "cilium_lb4_services_v2");
    const JVM_HOME = path("usr", "lib", "jvm", "java-11-openjdk-amd64");
    const DEV_HOME = path("Users", "example", "Documents", "Paperclip", "tmp", "parity", "home");
    const API_ROUTE = path("api", "v1", "namespaces", "monitoring", "services", "prometheus");
    // The capture stops at the first character outside the token alphabet, so
    // a path interpolated with `$(date …)` arrives as a prefix ending in `-`.
    const TRUNCATED_PREFIX = `${path("root", "interfaces.pre-vlan33")}-`;

    const PATHS = [HOME_CONFIG, UNIT_EXEC, BPF_MAP, JVM_HOME, DEV_HOME, API_ROUTE, TRUNCATED_PREFIX];

    it.each(PATHS)("passes %s through byte-exact", (value) => {
      const text = pair("config", value);
      const result = scrubGitHubEgressText(text);
      expect(result.text).toBe(text);
      expect(result.redacted).toBe(false);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    it("passes the PromQL matcher PEN-4402 pins", () => {
      const text = `        expr: absent(git_credential_at_rest_present{${pair("config", `"${HOME_CONFIG}"`)}})`;
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    // The exemption is deliberately NAME-FREE, and this is the test that says
    // so. PEN-3920 section 4 prefers a name anchor; here it is unavailable,
    // measured rather than assumed. Across the three repos, 782 assignments
    // bind a slash-rooted value under 250 distinct names and the 69 values
    // refused today sit under 52 of them — `new`, `prev`, `raw`, `href`,
    // `CAP`, `MAP`, `DLL`, `backup`, `override` among them. `config`, the one
    // name PEN-4637 was filed about, is not even in that set. A name list
    // would drift on its first omission, exactly as GRPC_METHOD_PATH_RE
    // records for `method` / `rpc` / `grpc_method` / `full_method`.
    it.each(["config", "path", "ExecStart", "href", "raw", "SDF", "password", "token", "SA_TOKEN"])(
      "exempts on shape, not on the name %s",
      (name) => {
        const text = pair(name, UNIT_EXEC);
        expect(scrubGitHubEgressText(text).text).toBe(text);
      },
    );

    it("passes the measured corpus through byte-exact", () => {
      // Every structural class in the 69 values the detector refused across
      // Blockcast/paperclip, Blockcast/onprem-k8s and
      // Blockcast/penstock-llm-proxy-core, with home-directory and
      // operator-identifying components replaced by stand-ins.
      const corpus = readFileSync(
        new URL("./github-egress-scrub.posix-paths.txt", import.meta.url),
        "utf8",
      )
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"));
      expect(corpus.length).toBeGreaterThan(40);
      // Guard against a vacuous corpus: every line must still be a value the
      // entropy rule would test, or this asserts nothing.
      expect(corpus.filter((value) => !reachesEntropyTest(value))).toEqual([]);
      const flagged = corpus.filter((value) => {
        const text = pair("config", value);
        return scrubGitHubEgressText(text).text !== text;
      });
      expect(flagged).toEqual([]);
    });

    // Each bound is a cap, not a licence: one case per conjunct, each failing
    // on a different one, so loosening any single constant fails a test. This
    // rule is name-free, so every one of these is a value that would be
    // exonerated under EVERY binding name in the fleet if the bound moved.
    // Every case below is asserted to reach the entropy test first, so each
    // is a real mutation test and not a value that was never in scope.
    const WORDS = [
      "workspace", "instances", "prometheus", "monitoring", "kubernetes",
      "controller", "execution", "telemetry", "forwarder", "dashboards",
      "collector", "aggregator", "namespace",
    ];
    it.each([
      // No leading slash: the gate that keeps every credential alphabet out.
      // base64url, base62, base32 and hex cannot produce the first character.
      ["no leading slash", "etc/sysctl.d/99-arc-tuning-profile.conf"],
      // One segment. A credential needs an interior `/` as well as a leading
      // one, and standard base64 emits `/` at one character in sixty-four.
      ["single segment", path("Qk9SSU5HdGVzdHZhbHVlMTIzNDU2Nzg5")],
      // An interior empty segment — `//` — is not a path this rule admits.
      ["empty interior segment", "/etc//sysctl.d/99-arc-tuning-profile.conf"],
      // An opaque run. This is the whole point of the per-run bound: the rule
      // admits ZERO opaque mass, because it has no name anchor carrying the
      // other half of the decision.
      ["opaque run", path("api", "attachments", SYNTHETIC_OPAQUE_VALUE, "content")],
      // A UUID segment. The refusal that produced PEN-4637 was exactly this:
      // a per-seat home carrying an execution-workspace uuid.
      ["uuid run", path("workspaces", UUID_SEGMENT, "home")],
      // A hex digest segment.
      ["hex digest run", path("var", "cache", "a3f91c8e2b7d405fa6c19e83bd27f04a1c6e59b8")],
      // A four-word CamelCase run against a cap of three. Unbounded, this run
      // shape is the 2.3e-1 residual PEN-3920 section 3 measured. The run is
      // 12 characters so it clears POSIX_PATH_MAX_RUN_LENGTH (16) and the
      // word cap is the only conjunct left to refuse it — the earlier
      // 26-character fixture died on the run-length cap and left the word cap
      // unpinned (Ally, review 5637058490).
      ["camel word count", path("opt", "vendor8", "AbcDefGhiJkl")],
      // Two-character CamelCase runs against a five-character floor. Without
      // the floor a mixed-case token sliced into 4-character runs is
      // exonerated at 1.1e-3; with it, at 0.
      ["camel run length", path("opt", "vendor8", "Ab", "Cd", "Ef", "Gh", "Ij", "Kl", "Mn", "Op")],
      // A third run mixing letters and digits, against a cap of two. The
      // corpus maximum over all 421 shape-matching values is exactly 2, and
      // this is the conjunct that closes the chopped-token families.
      ["mixed run count", path("opt", "lb4", "v2", "arm7", "bin", "libexec", "share")],
      // A mixed run carrying four digits against a cap of two. Measured:
      // allowing three puts a standard-base64 alphabet back above zero, so
      // this real systemd path stays refused and is named in the residue.
      ["mixed run digits", path("usr", "local", "libexec", "st2059-sm-tlv-profile")],
      // A nine-character mixed run against a cap of eight.
      ["mixed run length", path("opt", "megaraid8", "storcli64x", "bin", "libexec")],
      // A mixed run opening with a digit: the shape a generated suffix takes.
      // Deliberately short with ONE one-character digit group, so it clears
      // POSIX_PATH_MIXED_RUN_MAX_LENGTH and the single-group digit rule and
      // fails only on the letter-initial requirement of
      // POSIX_PATH_MIXED_RUN_RE. That conjunct is NOT redundant with the
      // digit-group rule: this run carries one group of one digit, which the
      // digit rule admits (Ally, review 5637058490). The earlier `7fdd5ff6a`
      // fixture was 9 characters with 3 digit groups and tripped both of the
      // other bounds first.
      ["digit-initial mixed run", path("opt", "vendor8", "7abc", "libexec", "share")],
      // A seventeen-character run against a cap of sixteen.
      ["run length", path("opt", "vendor8", "abcdefghijklmnopq", "libexec")],
      // Content 108 against a cap of 96, every run a real word and only
      // twelve of them — so this fails on mass alone, not on run count.
      ["content length", path("opt9", ...WORDS.slice(0, 11))],
      // Eighteen runs against a cap of sixteen, content 82 — under the mass
      // cap, so this fails on count alone.
      ["run count", path(
        "opt9", "alpha", "bravo", "delta", "echo", "fox", "golf", "hotel",
        "india", "juliet", "kilo", "lima", "mike", "nov", "oscar", "papa",
        "quebec", "sierra",
      )],
    ])("still refuses a value failing the %s bound", (_why, value) => {
      expect(reachesEntropyTest(value)).toBe(true);
      const result = scrubGitHubEgressText(pair("config", value));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(value);
    });

    it("keeps the length cap unreachable, so it is not mistaken for a bound", () => {
      // POSIX_PATH_MAX_LENGTH is a cost guard, not a security bound: the run
      // and content caps already imply a shorter ceiling, so the length cap
      // can never be the conjunct that refuses a value.
      //
      // Asserted behaviourally rather than as arithmetic on literals, which
      // could not fail if the constants moved (Ally, review 5637058490).
      // This is the largest value the run and content caps admit: 16 runs of
      // 6 characters hits POSIX_PATH_MAX_RUNS and POSIX_PATH_MAX_CONTENT_
      // LENGTH exactly, giving 96 content characters, 15 interior separators
      // and the leading slash — 112. Exonerating it pins the length cap at or
      // above the ceiling the other caps imply; lower it and this fails.
      //
      // The opposite drift — raising the run or content cap until the length
      // cap starts to bite — is caught by the `run count` and `content
      // length` negative controls above, which sit one run and twelve
      // characters past those caps respectively.
      const maximal = path(
        "alphas", "bravos", "charli", "deltas", "echoes", "foxtro", "golfer",
        "hotels", "indias", "juliet", "kilose", "limase", "mikens", "novemb",
        "oscars", "QUEBEC",
      );
      expect(maximal).toHaveLength(112);
      // Vacuity guard, as for every other case in this block.
      expect(reachesEntropyTest(maximal)).toBe(true);
      const text = pair("config", maximal);
      expect(scrubGitHubEgressText(text).text).toBe(text);
    });

    it("still refuses a credential with a real path appended", () => {
      // Pins the start anchor. Unanchored, the predicate would find the valid
      // path in the tail and exonerate the whole value, token and all.
      const token = `${SYNTHETIC_OPAQUE_VALUE}${UNIT_EXEC}`;
      const result = scrubGitHubEgressText(pair("config", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it("still refuses a real path with a credential appended", () => {
      // Pins the end anchor: a real path is not a prefix a token can ride in
      // on. Appended inside the token alphabet deliberately — an
      // out-of-alphabet joiner would be stopped by the capture upstream and
      // would not exercise the anchoring at all.
      const token = `${UNIT_EXEC}/${SYNTHETIC_OPAQUE_VALUE}`;
      const result = scrubGitHubEgressText(pair("config", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it("leaves a standard-base64 value starting with a slash refused", () => {
      // The family this rule is measured hardest against: standard base64 is
      // the only credential alphabet that emits `/` at all. 300k random
      // values per length, slash-prefixed, newly exonerated: 0.
      const b64 = `/${"QUJDREVGR0hJSktMTU5PUFFSU1RVVld".slice(0, 28)}`;
      const result = scrubGitHubEgressText(pair("key", b64));
      expect(result.classes).toContain("high-entropy-assignment");
    });

    it("does not change the verdict on a value the other detectors own", () => {
      // A credentialed URI is full of slashes and must still be caught by its
      // own detector; this rule only ever runs inside isOpaqueSecretValue.
      // Assembled at runtime with the scheme split across the join, not
      // written out: interpolating the password is not enough, because
      // CREDENTIALED_URI_RE matches the template literal itself and this file
      // would not push. Breaking `://` is the minimal cut that avoids it.
      const text = [
        "clone https:/",
        `/dbuser:${SYNTHETIC_OPAQUE_VALUE}@github.example.com/org/repo.git now`,
      ].join("");
      const result = scrubGitHubEgressText(text);
      expect(result.classes).toContain("credentialed-uri");
      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });
  });

  describe("BLO-46892 regression: a flake input git commit pin is not a credential", () => {
    // Derived, not embedded: until this fix deploys, the pre-push guard refuses the literal.
    const sha = ["2515e5ca485854475eb2739d", "73aef58d765564f2"].join("");
    const rev = (value: string) => ["rev", value].join("=");

    it.each([
      `    url = "git+ssh://git@github.com/Blockcast/libmmt.git?ref=main&${rev(sha)}";`,
      `    url = "github:Blockcast/libmmt?${rev(sha)}";`,
      rev(sha),
    ])("passes %s through byte-exact", (text) => {
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    it("still refuses the same value under any other name", () => {
      // Name half: the shape alone exonerates nothing.
      const result = scrubGitHubEgressText(["password", sha].join("="));
      expect(result.classes).toContain("high-entropy-assignment");
    });

    it.each([sha.toUpperCase(), `${sha}ab`, SYNTHETIC_OPAQUE_VALUE])(
      "still refuses the non-SHA value %s bound to rev",
      (token) => {
        // Shape half: only exactly 40 lowercase hex is a commit pin.
        expect(scrubGitHubEgressText(rev(token)).classes).toContain("high-entropy-assignment");
      },
    );

    it("still fires the true-positive controls", () => {
      const ghp = ["ghp", "_", "Kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj7Tg0PsQFaB"].join("");
      expect(scrubGitHubEgressText(["token", ghp].join("=")).classes).toContain("vendor-key");
      expect(scrubGitHubEgressText(["password", SYNTHETIC_OPAQUE_VALUE].join("=")).classes).toContain(
        "high-entropy-assignment",
      );
    });
  });

  describe("PEN-5406 regression: a git object id under any git-object name is not a credential", () => {
    // Derived, not embedded, so this file stays pushable before the fix deploys.
    // Same value BLO-46892 pins, deliberately: it is already known to clear the
    // entropy floor, which is what keeps BOTH halves below deterministic. 95.3%
    // of uniform 40-hex values refuse under an unanchored name, so a freshly
    // generated fixture would be a ~1-in-21 flake.
    const sha = ["2515e5ca485854475eb2739d", "73aef58d765564f2"].join("");
    const pair = (name: string, value: string) => [name, value].join("=");

    // Every name BLO-46892 left out. `rev` keeps its own suite above.
    const GIT_OBJECT_NAMES = [
      "base",
      "baseRefOid",
      "base_sha",
      "commit",
      "commit_sha",
      "head",
      "headRefOid",
      "head_sha",
      "oid",
      "ref",
      "sha",
    ];

    it.each(GIT_OBJECT_NAMES)("passes a commit SHA bound to %s byte-exact", (name) => {
      const text = pair(name, sha);
      expect(scrubGitHubEgressText(text).text).toBe(text);
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
      expect(locateGitHubEgressMatches(text)).toEqual([]);
    });

    it("passes the REST query and GraphQL forms these names actually appear in", () => {
      for (const text of [
        `https://api.github.com/repos/o/r/commits?${pair("sha", sha)}&per_page=1`,
        `gh api graphql -F ${pair("headRefOid", sha)} -F ${pair("baseRefOid", sha)}`,
        `git log --format=%H -1 > /tmp/x && ${pair("commit_sha", sha)}`,
      ]) {
        expect(scrubGitHubEgressText(text).text).toBe(text);
        expect(locateGitHubEgressMatches(text)).toEqual([]);
      }
    });

    // The set is EXACT and case-sensitive, by the same discipline that keeps
    // the UUID names from becoming `/Id$/`. `GITHUB_SHA` — the environment
    // variable every GitHub Actions workflow exports — is a measured remaining
    // false positive that this decision did not cover, and it is pinned here
    // as still refused rather than folded in silently. Widening to it is a
    // separate decision on its own measured case.
    it.each(["GITHUB_SHA", "SHA", "Ref", "REV", "Commit"])(
      "still refuses a commit SHA under the un-decided name %s",
      (name) => {
        expect(scrubGitHubEgressText(pair(name, sha)).classes).toContain(
          "high-entropy-assignment",
        );
      },
    );

    // Half 1 — the SHAPE alone exonerates nothing. Widening the name set must
    // not become a blanket pass for 40 lowercase hex, which is exactly the
    // layout of a legacy GitHub personal access token (no prefix, so
    // VENDOR_KEY_RE cannot see one and the entropy rule is the only net).
    it.each(["password", "token", "secret", "api_key", "GITHUB_TOKEN"])(
      "still refuses the same 40-hex value under the unanchored name %s",
      (name) => {
        const result = scrubGitHubEgressText(pair(name, sha));
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(sha);
      },
    );

    // Half 2 — the NAME alone exonerates nothing. GIT_COMMIT_SHA_RE is
    // lowercase- and length-anchored and PEN-5406 did not touch it.
    it.each(GIT_OBJECT_NAMES)("still refuses a non-SHA value bound to %s", (name) => {
      for (const token of [sha.toUpperCase(), `${sha}ab`, sha.slice(0, 39), SYNTHETIC_OPAQUE_VALUE]) {
        const result = scrubGitHubEgressText(pair(name, token));
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(token);
      }
    });
  });

  describe("PEN-5406 regression: companyId carries a UUID, and /Id$/ stays un-generalised", () => {
    // Derived, not embedded, so this file stays pushable before the fix deploys.
    const pair = (name: string, value: string) => [name, value].join("=");
    const COMPANY_ID = ["b1d3f3d3", "adc9", "48af", "beb1", "013a18368d84"].join("-");

    it("passes a companyId binding byte-exact", () => {
      for (const text of [
        pair("companyId", COMPANY_ID),
        `https://paperclip.example.invalid/api/issues?${pair("companyId", COMPANY_ID)}`,
      ]) {
        expect(scrubGitHubEgressText(text).text).toBe(text);
        expect(scrubGitHubEgressText(text).redacted).toBe(false);
        expect(locateGitHubEgressMatches(text)).toEqual([]);
      }
    });

    // ⛔ The guard rail on the refused generalisation. If anyone replaces the
    // UUID_VALUE_NAMES set with a `/Id$/` test, these fail. A UUID genuinely
    // IS the credential wherever session ids or API keys are issued as UUIDs,
    // so each of these names must keep refusing until someone brings a
    // measured false positive for it specifically.
    it.each(["sessionId", "tokenId", "apiKeyId", "secretId", "credentialId", "keyId"])(
      "still refuses a UUID bound to %s",
      (name) => {
        const result = scrubGitHubEgressText(pair(name, COMPANY_ID));
        expect(result.classes).toContain("high-entropy-assignment");
        expect(result.text).not.toContain(COMPANY_ID);
      },
    );

    // Shape half, mirroring the BLO-50225 suite: the name alone exonerates
    // nothing, so a non-UUID token under companyId is still refused.
    it.each([
      SYNTHETIC_OPAQUE_VALUE,
      COMPANY_ID.toUpperCase(),
      ["s7kq2vt9", "lm4x", "b8nd", "3wp6", "zc1yr5hj0tg9"].join("-"),
      `${COMPANY_ID}-deadbeefcafe`,
    ])("still refuses the non-UUID value %s bound to companyId", (token) => {
      const result = scrubGitHubEgressText(pair("companyId", token));
      expect(result.classes).toContain("high-entropy-assignment");
      expect(result.text).not.toContain(token);
    });
  });

  describe("BLO-41262: locateGitHubEgressMatches names the line", () => {
    const token = SYNTHETIC_OPAQUE_VALUE;

    it("reports the 1-based line and omits clean lines", () => {
      const located = locateGitHubEgressMatches(
        ["clean first line", "", `apikey=${token}`, "clean last line"].join("\n"),
      );

      expect(located).toHaveLength(1);
      expect(located[0]?.line).toBe(3);
      expect(located[0]?.classes).toEqual(["high-entropy-assignment"]);
    });

    it("excerpts the SCRUBBED line, so the refusal cannot carry the material", () => {
      // PEN-2526's shape is echoing the match back out through the control
      // built to prevent it. The marker sits where the value was, which still
      // identifies the line.
      const located = locateGitHubEgressMatches(`apikey=${token}`);

      expect(located[0]?.excerpt).not.toContain(token);
      expect(located[0]?.excerpt).toContain(redactionMarker("high-entropy-assignment"));
      expect(located[0]?.excerpt).toContain("apikey=");
    });

    it("truncates a long line rather than reprinting it whole", () => {
      const located = locateGitHubEgressMatches(`apikey=${token} ${"x".repeat(500)}`);
      expect(located[0]?.excerpt.length).toBeLessThanOrEqual(201);
      expect(located[0]?.excerpt.endsWith("…")).toBe(true);
    });

    it("returns nothing for clean text", () => {
      expect(locateGitHubEgressMatches("ordinary review prose")).toEqual([]);
    });

    it("returns nothing for a private key, so an empty result is not a clean verdict", () => {
      // PEN-6255. The region rule is deliberate and is documented on the
      // function, but a measurer who reads an empty result as "this line is
      // clean" is fail-open on the class that matters most: two line-by-line
      // sweeps of this detector were built that way and neither sample
      // contained a PEM, so both read clean. This pins the divergence against
      // the only verdict there is, so the warning cannot go stale silently.
      expect(scrubGitHubEgressText(SYNTHETIC_PEM).classes).toContain("private-key-block");
      expect(locateGitHubEgressMatches(SYNTHETIC_PEM)).toEqual([]);
    });

    it("attributes no line when a region class fires, so nothing inside the region is echoed", () => {
      // A line inside an environment dump that also fires for its own reason
      // used to be re-scanned alone and printed with only that match removed,
      // carrying the short assignment the dump rule exists to catch.
      const vendorKey = ["gh", "p_", "S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"].join("");
      const shortSecret = "s3cretpw";
      const dump = [
        "HOME=/root",
        `TOKEN=${vendorKey} DB_PASS=${shortSecret}`,
        "PATH=/usr/bin",
        "LANG=C",
        "SHELL=/bin/sh",
      ].join("\n");
      expect(scrubGitHubEgressText(dump).classes).toContain("environment-dump");

      const located = locateGitHubEgressMatches(dump);
      expect(located).toEqual([]);
      expect(JSON.stringify(located)).not.toContain(shortSecret);
    });

    // Region-ness is derived, not trusted to the hand-kept list: a class is a
    // region class exactly when a per-line re-scan cannot reproduce the
    // whole-text scrub. The Record makes tsc demand a probe for every class,
    // so a new multi-line detector cannot silently escape
    // GITHUB_EGRESS_REGION_CLASSES and re-open per-line excerpts under it.
    const regionProbes: Record<GitHubEgressScrubClass, string> = {
      "private-key-block": `before\n${SYNTHETIC_PEM}\nafter`,
      "credentialed-uri": `a\npostgres://dbuser:${SYNTHETIC_OPAQUE_VALUE}@db.internal:5432/app\nb`,
      jwt: `a\nBearer ${SYNTHETIC_JWT}\nb`,
      "vendor-key": `a\ntoken is ${["ghp", "S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"].join("_")} ok\nb`,
      "environment-dump": Array.from({ length: ENVIRONMENT_DUMP_MIN_RUN }, (_, i) => `VAR_${i}=v`).join("\n"),
      "high-entropy-assignment": `a\nKEY=${SYNTHETIC_OPAQUE_VALUE}\nb`,
    };

    it.each(Object.entries(regionProbes))(
      "lists %s as a region class iff a per-line re-scan cannot reproduce it",
      (cls, input) => {
        const whole = scrubGitHubEgressText(input);
        expect(whole.classes).toContain(cls);
        const perLine = input
          .split("\n")
          .map((line) => scrubGitHubEgressText(line).text)
          .join("\n");
        expect(GITHUB_EGRESS_REGION_CLASSES.includes(cls as GitHubEgressScrubClass)).toBe(
          perLine !== whole.text,
        );
      },
    );

    it("does not leave a carriage return on a CRLF excerpt", () => {
      const located = locateGitHubEgressMatches(`clean\r\napikey=${token}\r\nclean`);
      expect(located).toHaveLength(1);
      expect(located[0]?.line).toBe(2);
      expect(located[0]?.excerpt.endsWith("\r")).toBe(false);
    });
  });

  describe("PEN-2526 regression: reviewer prose with an interpolated environment dump", () => {
    // This is the shape that actually caused the incident: a normal review body
    // whose text ran into the reviewer's own process environment mid-sentence.
    const incidentShaped = [
      "## Ally review — Blockcast/paperclip#1435",
      "",
      "Reviewed the inbound scrub. Two notes on `response-scrub.ts`:",
      "",
      "1. `scrubYamlText` handles the block-scalar case correctly.",
      "2. Consider asserting `content-length` is stripped. The runtime env is",
      "PAPERCLIP_AGENT_JWT_SECRET=" + SYNTHETIC_OPAQUE_VALUE,
      "DATABASE_URL=postgres://app:" + SYNTHETIC_OPAQUE_VALUE + "@db.internal:5432/paperclip",
      "PAPERCLIP_DEX_OIDC_CLIENT_SECRET=" + SYNTHETIC_OPAQUE_VALUE,
      "GITHUB_APP_INSTALLATION_ID=41234567",
      "SERVICE_ACCOUNT=paperclip-api",
      "GITHUB_APP_PRIVATE_KEY=" + SYNTHETIC_PEM,
      "",
      "so the gate should be fine.",
    ].join("\n");

    it("does not let the dump reach the GitHub API intact", () => {
      const result = scrubGitHubEgressText(incidentShaped);

      expect(result.redacted).toBe(true);
      expect(result.text).not.toBe(incidentShaped);
    });

    it("removes every synthetic secret value from the body", () => {
      const result = scrubGitHubEgressText(incidentShaped);

      expect(result.text).not.toContain(SYNTHETIC_OPAQUE_VALUE);
      expect(result.text).not.toContain(SYNTHETIC_PEM_BODY);
      expect(result.text).not.toContain("BEGIN RSA PRIVATE KEY");
    });

    it("names the classes it removed so a reviewer can tell a scrub from a truncation", () => {
      const result = scrubGitHubEgressText(incidentShaped);

      expect(result.classes).toContain("private-key-block");
      expect(result.classes.length).toBeGreaterThan(0);
      for (const cls of result.classes) {
        expect(result.text).toContain(redactionMarker(cls));
      }
    });

    it("preserves the surrounding review prose", () => {
      const result = scrubGitHubEgressText(incidentShaped);

      expect(result.text).toContain("## Ally review — Blockcast/paperclip#1435");
      expect(result.text).toContain("`scrubYamlText` handles the block-scalar case correctly.");
      expect(result.text).toContain("so the gate should be fine.");
    });
  });
});

// BLO-59104: Webflow-exported asset paths in Blockcast/blockcast.github.io.
// The two 24-hex ids are SYNTHETIC; the filenames are the real public ones.
describe("BLO-65142: camelCase identifiers on markup attributes", () => {
  // Assembled from parts: the guard refuses the contiguous literal in a pushed blob.
  const attr = (name: string, value: string, rest = '"') => `<div ${name}="${value}${rest}></div>`;
  const id = "anonymousBlockingEnabled";
  // Random letters, no digits: the only refused class this shape could be confused with.
  const opaque = ["qZrTnBvK", "pLmWxYcD", "fGhJkSaE"].join("");

  it.each([
    attr("name", id),
    attr("for", id),
    attr("ui-view", "deliveryServiceRequestsContent"),
    attr("ng-show", "tlsVersionHasPropertyError"),
    attr("ng-model", "currentDeliveryServicesPage"),
    attr("ng-click", "confirmQueueServerUpdates", '(cdn)"'),
    attr("ng-show", "tlsVersionHasPropertyError", '(ds)"'),
    `name='${id}'`,
  ])("passes byte-exact: %s", (line) => {
    const result = scrubGitHubEgressText(line);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(line);
  });

  it.each([
    ["opaque token under name", attr("name", opaque)],
    ["opaque token under ui-view", attr("ui-view", opaque)],
    ["opaque token called under ng-click", attr("ng-click", opaque, '()"')],
    ["a call under name", attr("name", id, `(${opaque})"`)],
    ["a call under for", attr("for", id, '()"')],
    ["a call under ui-view", attr("ui-view", id, '()"')],
    ["a call under ng-model", attr("ng-model", id, '()"')],
    ["a digit in the identifier", attr("name", id + "7")],
    ["a one-lowercase-letter word", attr("name", "anonymousBlockingXyEnabled")],
    ["over the length cap", attr("name", id + "Enabled".repeat(4))],
    ["no quote", `<div name=${id}></div>`],
    ["unclosed quote", attr("name", id, "")],
    ["a tail outside the capture", attr("name", id, ':x9Kq"')],
    ["an unlisted attribute", attr("title", id)],
    ["a longer attribute ending in a listed one", attr("data-name", id)],
    ["name= with no left boundary", `x.name="${id}"`],
  ])("still refuses %s", (_label, line) => {
    expect(scrubGitHubEgressText(line).classes).toEqual(["high-entropy-assignment"]);
  });
});

describe("BLO-59104: Webflow asset paths", () => {
  const SITE = "0123456789abcdef01234567";
  const ASSET = "89abcdef0123456789abcdef";
  const path = (filename: string) => `/cdn.prod.website-files.com/${SITE}/${ASSET}_${filename}`;

  it.each([
    `<img src="${path("Group%2085.svg")}" loading="lazy" alt="" />`,
    `<img src="${path("image_61.png")}" loading="lazy" />`,
    `srcset="${path("RW3-Ventures-Logo-Color-Transparent-p-500.png")} 500w"`,
    `href="${path("Blockcast_X_Profile_256x256.png")}"`,
    `src="${path("Video-Game-Logo-Streamplay--Streamline-Ultimate.svg")}"`,
    `src="${path(`${ASSET}_Group%20115.png`)}"`,
    `webflowPageId="${SITE}"`,
  ])("passes a real Webflow binding byte-exact: %s", (line) => {
    const result = scrubGitHubEgressText(line);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(line);
  });

  it.each([
    ["opaque token in the filename slot", `src="${path(`${SYNTHETIC_OPAQUE_VALUE}.png`)}"`],
    ["random base62 run in the filename", `src="${path("resource-database-9jqag0Gk3uQ-unsplash.jpg")}"`],
    ["a token formatted as Title-case runs", `src="${path("Xqzwpm-Rtvkls-Bnmhgf-Wqerty-Plokij-Uyhgtf.png")}"`],
    // Pronounceable Title-case runs that are not real corpus words (Ally on 66320cdb):
    // six runs sit under the run cap, so only the word allowlist refuses it.
    ["a token formatted as six pronounceable Title-case runs", `src="${path("Xqazwm-Rtvakl-Bnmagu-Jqevtx-Kzompr-Wfixel.png")}"`],
    ["a token formatted as seven pronounceable Title-case runs", `src="${path("Xqazwm-Rtvakl-Bnmagu-Jqevtx-Kzompr-Wfixel-Ydovcn.png")}"`],
    // Every run is a listed corpus word, so only the run cap refuses it.
    ["seven listed Title-case words", `src="${path("Video-Game-Logo-Real-Estate-Traffic-Network.png")}"`],
    ["a token formatted as WxH runs", `src="${path("1234x5678-9876x5432-4321x8765.png")}"`],
    ["binding name outside src/srcset/href", `token="${path("Group%2085.svg")}"`],
    ["a different host", `src="/cdn.example.com/${SITE}/${ASSET}_Group%2085.svg"`],
    ["a 40-hex segment where an ObjectId belongs", `src="/cdn.prod.website-files.com/${"a1".repeat(20)}/${ASSET}_hero.png"`],
    ["webflowPageId that is not 24-hex", `webflowPageId="${SYNTHETIC_OPAQUE_VALUE}"`],
  ])("still refuses %s", (_label, line) => {
    expect(scrubGitHubEgressText(line).classes).toEqual(["high-entropy-assignment"]);
  });
});

// BLO-61375: Android manifest permission names bound to `android:name`.
describe("BLO-61375: Android permission names", () => {
  // Assembled from parts: the guard refuses the contiguous literal in a pushed blob (this issue).
  const perm = (pkg: string, name: string) => `<uses-permission android:name="${pkg}.permission.${name}" />`;
  it.each([
    perm("android", "ACCESS_NETWORK" + "_STATE"),
    perm("android", "INTERNET"),
    perm("com.google.android.gms", "AD_ID"),
    perm("android", "POST_NOTIFICATIONS"),
    perm("com.google.android.c2dm", "RECEIVE"),
  ])("passes byte-exact: %s", (line) => {
    const result = scrubGitHubEgressText(line);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(line);
  });

  it.each([
    ["opaque token under android:name", `<x android:name="${SYNTHETIC_OPAQUE_VALUE}" />`],
    ["opaque token after the permission prefix", perm("android", SYNTHETIC_OPAQUE_VALUE)],
    ["digit payload in the CAPS suffix", perm("android", "ACCESS_NETWORK" + "_STATE_1234567890")],
    ["digit token in an early package label", perm("com." + "a1b2c3d4e5f6" + ".android", "INTERNET")],
    ["android: with no left boundary", `<x evil.android:name="${["android", "permission", "ACCESS_NETWORK"].join(".")}_STATE" />`],
    ["bare name= without android: prefix", `<x name="${["android", "permission", "ACCESS_NETWORK"].join(".")}_STATE" />`],
    ["binding name outside name", `token="${["android", "permission", "INTERNET_ACCESS_OK"].join(".")}"`],
  ])("still refuses %s", (_label, line) => {
    expect(scrubGitHubEgressText(line).classes).toEqual(["high-entropy-assignment"]);
  });
});

// BLO-64350: a CDN delivery-service FQDN under `hostname=`.
describe("BLO-64350: CDN delivery-service hostnames", () => {
  // Assembled from parts: the guard refuses the contiguous literal in a pushed blob (this issue).
  const fqdn = (service: string, zone = "public-st") => [service, zone, "cdn", "blockcast", "net"].join(".");
  const service = "cdn." + "pz-nabil-test-opencapacity-market-caa065";
  const host = fqdn(service);

  it.each([
    `probe_success{hostname="${host}"}`,
    `probe_success{hostname="${fqdn(service, "public-pr")}"}`,
    `probe_success{hostname="${fqdn("cdn." + "pz-abc-io-caa065")}"}`,
    `hostname: ${host}`,
    `- targets: ["${host}:443"]`,
    // The recorded residual: a flat mixed prefix at the 10-char segment cap.
    `hostname="${fqdn("9f3ab21c4d")}"`,
  ])("passes byte-exact: %s", (line) => {
    const result = scrubGitHubEgressText(line);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(line);
  });

  it.each([
    ["an opaque token", `hostname="${SYNTHETIC_OPAQUE_VALUE}"`],
    ["an opaque token as a label inside the zone", `hostname="${fqdn(SYNTHETIC_OPAQUE_VALUE)}"`],
    ["a hex run as a label inside the zone", `hostname="${fqdn("cdn." + "9f".repeat(8) + "3a1c")}"`],
    ["a flat mixed prefix one over the segment cap", `hostname="${fqdn("9f3ab21c4d7")}"`],
    ["another binding name", `token="${host}"`],
    ["another zone", `hostname="${[service, "public-st", "cdn", "example", "net"].join(".")}"`],
    ["a tail after the zone", `hostname="${host}.${SYNTHETIC_OPAQUE_VALUE}"`],
  ])("still refuses %s", (_label, line) => {
    expect(scrubGitHubEgressText(line).classes).toEqual(["high-entropy-assignment"]);
  });
});

// BLO-65031: dotted scope paths on AngularJS attributes.
describe("BLO-65031: AngularJS path bindings", () => {
  // Assembled from parts: the guard refuses the contiguous literal in a pushed blob (this issue).
  const path = (...segments: string[]) => segments.join(".");
  const attr = (attribute: string, value: string) => `<input ${attribute}="${value}" />`;
  const field = path("deliveryService", "rangeRequestHandling");

  it.each([
    attr("ng-model", field),
    attr("ng-show", field),
    attr("ng-required", field),
    attr("ng-model", path("deliveryService", "geoLimitRedirectURL")),
    attr("ng-model", path("cache", "originCacheControl", "honorSMaxAge")),
    attr("ng-model", path("auth", "oauth2Config", "tokenEndpoint")),
    attr("ng-model", path("deliveryMethod", "broadcast_base_pattern")),
    attr("ng-disabled", path("cdnGenerateDnssecKeysForm", "$invalid")),
    `ng-show="${field} && ready"`,
    attr("ng-model", `${field}[$index]`),
    attr("ng-show", `${field}.startsWith('HS')`),
  ])("passes byte-exact: %s", (line) => {
    const result = scrubGitHubEgressText(line);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(line);
  });

  it.each([
    ["an opaque token", attr("ng-model", SYNTHETIC_OPAQUE_VALUE)],
    ["an opaque token as a segment", attr("ng-model", path("scope", SYNTHETIC_OPAQUE_VALUE))],
    ["no dot", attr("ng-model", "secondaryParentCachegroupId")],
    ["a bare trailing dot", attr("ng-model", "secondaryParentCachegroupId.")],
    ["a capitalised first segment", attr("ng-model", path("DeliveryService", "rangeRequestHandling"))],
    ["three digit runs", attr("ng-model", path("auth2", "oauth2Config", "ipv6Endpoint"))],
    ["an acronym run over five", attr("ng-model", path("deliveryService", "geoRedirectABCDEFGH"))],
    ["a binding outside the list", attr("ng-init", field)],
    ["the name without ng-", attr("model", field)],
    ["ng- with no left boundary", attr("evil.ng-model", field)],
    ["no quote", `ng-model=${field}`],
    ["a tail joined by a colon", attr("ng-model", `${field}:${SYNTHETIC_OPAQUE_VALUE}`)],
    ["a tail joined by a dollar", attr("ng-model", `${field}$${SYNTHETIC_OPAQUE_VALUE}`)],
    ["a mismatched quote", `ng-model="${field}'`],
    ["an unclosed quote", `ng-model="${field}`],
    ["a path over 80 characters", attr("ng-model", path(...Array(4).fill("rangeRequestHandling")))],
  ])("still refuses %s", (_label, line) => {
    expect(scrubGitHubEgressText(line).classes).toEqual(["high-entropy-assignment"]);
  });

  it.each(["\n", "\r\n"])("does not locate a path binding that breaks right after the path (%j)", (eol) => {
    const input = [`<input ng-show="${field}`, `  && ready" />`, attr("ng-init", field)].join(eol);
    expect(locateGitHubEgressMatches(input).map((match) => match.line)).toEqual([3]);
  });
});

describe("BLO-65153: private keys that share END dashes", () => {
  const edge = (kind: "BEGIN" | "END") => ["-----", kind, " PRIVATE KEY-----"].join("");
  const second = "U0VDT05ELVNZTlRIRVRJQy1LRVktQk9EWS1ub3QtcmVhbA";

  it.each([
    ["all five dashes", ""],
    ["some of the dashes", "--"],
  ])("redacts the second key when it shares %s", (_name, extra) => {
    for (const end of [`\n${edge("END")}`, ""]) {
      const first = `${edge("BEGIN")}\nZmlyc3Q\n${edge("END")}`;
      const text = `${first}${extra}${edge("BEGIN").slice(5)}\n${second}${end}`;
      const result = scrubGitHubEgressText(text);
      expect(result.text).not.toContain(second);
      expect(result.classes).toContain("private-key-block");
    }
  });
});

describe("BLO-67654: Terraform resource addresses on the target flag", () => {
  // Interpolated so this file itself passes the door that is deployed today.
  const line = (flag: string, address: string) => `$ terraform apply ${flag}=${address}`;
  const SEEDS = "module.orc8r-app.null_resource.orc8r_seed_secrets";

  it.each([
    SEEDS,
    "module.orc8r-app.kubernetes_namespace.orc8r",
    "aws_s3_bucket_public_access_block.artifacts_v2",
  ])("publishes %s", (address) => {
    for (const text of [line("-target", address), `-target=${address}`, line("-target", `'${address}'`)]) {
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
    }
  });

  it("publishes an address that ends a sentence (BLO-68430)", () => {
    for (const text of [`Run ${line("-target", SEEDS)}.`, `Run ${line("-target", SEEDS)}. Then check the pod.`]) {
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
    }
  });

  it.each([" target", "--target", "my-target", "x-target", "-target_key"])("still refuses the address after %s", (flag) => {
    expect(scrubGitHubEgressText(line(flag, SEEDS)).classes).toEqual(["high-entropy-assignment"]);
  });

  it.each([
    ["no dot", ["aB3dE6gH9jK2", "mN5pQ8sT1vW4yZ7cF0x"].join("")],
    ["no underscored type", "module.orc8r-app.kubernetes.orc8r-gw-v4-qzjxfh"],
    ["opaque name", "module.orc8r-app.null_resource.x7k2q9m4w8z1r5t3"],
    ["long word", "module.orc8r-app.null_resource.qzjvkxwpfmbtrhdngs"],
    ["uppercase", "module.orc8r-app.null_resource.Orc8rSeedSecrets9"],
    ["over length", `module.orc8r-app.module.vpc_eks_v2.module.rds_pg14_backups.module.iam_irsa_fbwq.null_resource.seed_jkxz9`],
  ])("still refuses a value with %s", (_label, value) => {
    for (const tail of ["", "."]) {
      expect(scrubGitHubEgressText(line("-target", value + tail)).classes).toEqual(["high-entropy-assignment"]);
    }
  });
});

describe("BLO-68374: test ids in a data-test attribute selector", () => {
  // Interpolated so this file itself passes the door that is deployed today.
  const selector = (open: string, id: string, close = "]") => `w.find("${open}=${id}${close}")`;
  const ID = "delivery-report-window-24h";

  it.each([ID, "delivery-report-window-1h", "stream-stats-viewers-now-5m"])("publishes %s", (id) => {
    for (const value of [id, `'${id}'`]) {
      expect(scrubGitHubEgressText(selector("[data-test", value)).redacted).toBe(false);
    }
  });

  it.each(["test", "data-test", "[x-test", "[data_test", "[data-test-key"])("still refuses the id after %s", (open) => {
    expect(scrubGitHubEgressText(selector(open, ID)).classes).toEqual(["high-entropy-assignment"]);
  });

  it.each([
    ["no closing bracket", ID, ""],
    ["an unmatched quote", `'${ID}`, "]"],
    ["an opaque token", ["aB3dE6gH9jK2mN5p", "Q8sT1vW4yZ7cF0x"].join(""), "]"], // split: gitleaks generic-api-key reads the literal
    ["an opaque segment", "delivery-report-x7k2q9m4w8z1", "]"],
    ["uppercase", "delivery-report-Window-24h", "]"],
    ["a long word", "delivery-qzjvkxwpfmbtrhdngs-24h", "]"],
    ["three digit runs", "delivery-report-1h-24h-7d", "]"],
    ["over length", "delivery-report-channel-table-viewer-count-row-24h", "]"],
  ])("still refuses a selector with %s", (_label, value, close) => {
    expect(scrubGitHubEgressText(selector("[data-test", value, close)).classes).toEqual(["high-entropy-assignment"]);
  });
});

describe("BLO-68931: JVM module flags", () => {
  // Interpolated so this file itself passes the door that is deployed today.
  const line = (flag: string, value: string) => `JDK_JAVA_OPTIONS: "${flag}=${value}"`;
  const MOD = "java.base/java.lang=ALL-UNNAMED";

  it.each(["--add-opens", "--add-exports"])("publishes %s", (flag) => {
    for (const v of [MOD, "java.base/sun.nio.ch=ALL-UNNAMED", "jdk.unsupported/sun.misc=ALL-UNNAMED"]) {
      expect(scrubGitHubEgressText(line(flag, v)).redacted).toBe(false);
    }
  });

  it.each([
    ["no double dash", "-add-opens"],
    ["wrong flag", "--set-opens"],
    ["word char before flag", "x--add-opens"],
  ])("still refuses on %s", (_l, flag) => {
    expect(scrubGitHubEgressText(line(flag, MOD)).classes).toEqual(["high-entropy-assignment"]);
  });

  it.each([
    ["opaque package", "java.base/qzjvkxwpfmbtrhdngsqz=ALL-UNNAMED"],
    ["other target", `${MOD}-${"x7k2q9m4w8z1"}`],
    ["digits", "java.base/x7k2q9m4w8z1r5t3.lang=ALL-UNNAMED"],
    ["many short chunks", `java.base/${["qzjvkxwpfmbtrhd", "gsqzlcnyduvkxwj", "mbtrhdngsqzlcny", "pfmbtrhdngsqzlc", "vkxwjqzpfmbtrhd", "ngsqzlcnyduvkxw"].join(".")}=ALL-UNNAMED`],
  ])("still refuses a value with %s", (_l, v) => {
    expect(scrubGitHubEgressText(line("--add-opens", v)).redacted).toBe(true);
  });

  it("publishes a module flag nested in another assignment, and refuses an opaque value there", () => {
    const outer = ["JAVA_TOOL", "OPTIONS"].join("_");
    for (const flag of ["--add-opens", "--add-exports"]) {
      expect(scrubGitHubEgressText(`${outer}=${flag}=${MOD}`).redacted).toBe(false);
      expect(scrubGitHubEgressText(`${outer}=${flag}=java.base/qzjvkxwpfmbtrhdngsqz=ALL-UNNAMED`).redacted).toBe(true);
    }
  });

  it("does not exempt a module-flag-shaped value under a sensitive outer name", () => {
    // 85 chars: under JAVA_MODULE_FLAG_MAX_LENGTH, so only the outer name decides.
    const blob = `java.base/${["qzjvkxwpfmbtrhd", "gsqzlcnyduvkxwj", "mbtrhdngsqzlcny", "pfmbtrhdngsqzlc"].join(".")}=ALL-UNNAMED`;
    expect(scrubGitHubEgressText(`${["JAVA_TOOL", "OPTIONS"].join("_")}=--add-opens=${blob}`).redacted).toBe(false);
    for (const outer of [["DB", "PASSWORD"].join("_"), ["api", "key"].join("_"), "token"]) {
      expect(scrubGitHubEgressText(`${outer}=--add-opens=${blob}`).redacted).toBe(true);
    }
  });

  it("still refuses a real credential bound to opens", () => {
    const token = ["aB3dE6gH9jK2", "mN5pQ8sT1vW4yZ7cF0x"].join("");
    for (const name of ["--add-opens", "opens"]) {
      expect(scrubGitHubEgressText(`${name}=${token}`).redacted).toBe(true);
    }
  });
});

describe("BLO-69050: Java class names on Tomcat connector attributes", () => {
  const attr = "class" + "Name";
  const tail = "RouterSslImplementation";
  const cls = "org.apache.traffic_control.traffic_router.protocol.RouterSslImplementation";
  // Random letters, no digits: the shape a class name could be confused with.
  const opaque = ["qZrTnBvK", "pLmWxYcD", "fGhJkSaE"].join("");

  it.each(["sslImplementationName", "className", "protocol"])("passes byte-exact under %s", (name) => {
    const line = `\t\t\t   ${name}="${cls}"> </Connector>`;
    const result = scrubGitHubEgressText(line);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(line);
  });

  it.each([
    ["opaque token under the name", `sslImplementationName="${opaque}"`],
    ["a digit in the class", `sslImplementationName="${cls}7"`],
    ["a class name under another name", `sslKeyHolder="${cls}"`],
    ["an opaque tail on the package", `className="org.apache.${opaque}"`],
    ["a short package with a long mixed-case tail", `${attr}="a.b.Q${opaque}${opaque}"`],
    ["too many package runs", `${attr}="a.b.c.d.e.f.g.${tail}"`],
  ])("still refuses: %s", (_label, line) => {
    expect(scrubGitHubEgressText(line).redacted).toBe(true);
  });
});

describe("a sentence-ending period after a lease ref or digest pin (BLO-69144)", () => {
  // paperclip:allow-git-push: fixture text only — recipe strings fed to the scrubber, never executed.
  const lease = (ref: string) => `Run git push ${["--force-with-lease", ref].join("=")}`;
  const BRANCH = ["chore", "/", "PEN-5215-lock-holder-notes-and-render-guards"].join("");

  it.each([lease(`${BRANCH}.`), `${lease(BRANCH)}. Then check.`, `sha256=${SYNTHETIC_SHA256}.`, `The sha256=${SYNTHETIC_SHA256}. Done.`])(
    "publishes %s",
    (text) => {
      expect(scrubGitHubEgressText(text).redacted).toBe(false);
    },
  );

  it.each([lease(SYNTHETIC_OPAQUE_VALUE), lease(`${SYNTHETIC_OPAQUE_VALUE}.`), `sha256=${SYNTHETIC_OPAQUE_VALUE}`, `sha256=${SYNTHETIC_OPAQUE_VALUE}.`])(
    "still refuses %s",
    (text) => {
      expect(scrubGitHubEgressText(text).classes).toContain("high-entropy-assignment");
    },
  );
});

describe("BLO-69509: an exempt assignment value does not shield a suffix after `$`, `:` or `@`", () => {
  const uuid = "123e4567-e89b-42d3-a456-426614174000";
  const opaque = ["qZrTnBvK", "pLmWxYcD", "fGhJkSaE"].join("");

  it.each(["$", ":", "@"])("redacts an opaque token after %s on an exempt UUID", (sep) => {
    const result = scrubGitHubEgressText(`companyId=${uuid}${sep}${opaque}`);
    expect(result.classes).toEqual(["high-entropy-assignment"]);
    expect(result.text).not.toContain(opaque);
  });

  it.each([":", "@"])("does not let a suffix swallow the next assignment name (joined by %s)", (sep) => {
    const second = ["qZrTnBvK", "pLmWxYcD", "fGhJkSaE"].join("");
    const result = scrubGitHubEgressText(`FOO=aaaaaaaaaaaaaaaa${sep}SECRET_TOKEN_VALUE_NAME=${second}`);
    expect(result.text).not.toContain(second);
  });

  it.each(["$", ":", "@"])("redacts a base64 suffix with `=` padding after %s", (sep) => {
    for (const pad of ["=", "=="]) {
      const result = scrubGitHubEgressText(`companyId=${uuid}${sep}${opaque}${pad}`);
      expect(result.classes).toEqual(["high-entropy-assignment"]);
      expect(result.text).not.toContain(opaque);
    }
  });

  it.each(["--add-opens=java.base/java.lang=ALL-UNNAMED", `sha256=${SYNTHETIC_SHA256}`])("redacts an opaque token after %s", (exempt) => {
    expect(scrubGitHubEgressText(exempt).redacted).toBe(false);
    const result = scrubGitHubEgressText(`${exempt}:${opaque}`);
    expect(result.text).toContain(`${exempt}:`);
    expect(result.text).not.toContain(opaque);
  });

  it("is linear over a long suffix that names the next assignment", () => {
    const line = `FOO=aaaaaaaaaaaaaaaa:${"b".repeat(2 ** 18)}=c`;
    const started = performance.now();
    expect(scrubGitHubEgressText(line).redacted).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("still passes the bare exempt UUID byte-exact", () => {
    const line = `companyId=${uuid}`;
    expect(scrubGitHubEgressText(line).text).toBe(line);
  });
});
