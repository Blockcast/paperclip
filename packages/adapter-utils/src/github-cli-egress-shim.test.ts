import { describe, expect, it } from "vitest";

import {
  hasGitHubCliAttachment,
  hasGitHubCliStdinTextFile,
  parseGitHubCliArgv,
  scrubGitHubCliInvocation,
  type GitHubCliScrubIo,
} from "./github-cli-egress-shim.js";
import { redactionMarker } from "./github-egress-scrub.js";

// Synthetic throughout — see github-egress-scrub.test.ts for the standing rule.
const SYNTHETIC_OPAQUE_VALUE = "s7Kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0Tg";
const SYNTHETIC_PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "U1lOVEhFVElDLU5PVC1BLVJFQUwtS0VZLXBhZGRpbmctbGluZS1vbmUtLS0tLS0t",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

const redactable = `API_SECRET_TOKEN=${SYNTHETIC_OPAQUE_VALUE}`;

function makeIo(files: Record<string, string> = {}): GitHubCliScrubIo & {
  written: string[];
} {
  const written: string[] = [];
  return {
    written,
    readText(path: string) {
      const found = files[path];
      if (found === undefined) throw new Error(`unexpected read: ${path}`);
      return found;
    },
    writeTempText(contents: string) {
      written.push(contents);
      return `/tmp/scrubbed-${written.length}`;
    },
  };
}

describe("hasGitHubCliAttachment", () => {
  it("matches both spellings on any command, and nothing else", () => {
    expect(hasGitHubCliAttachment(["pr", "review", "1", "--attach", "./a.png#alt"])).toBe(true);
    expect(hasGitHubCliAttachment(["issue", "comment", "1", "--attach=./a.png"])).toBe(true);
    expect(hasGitHubCliAttachment(["pr", "comment", "1", "--body", "about --attach"])).toBe(false);
  });
});

describe("scrubGitHubCliInvocation", () => {
  it.each([
    ["codespace", "ssh", "--debug", "--", "-F", "-"],
    ["codespace", "ssh", "--debug", "--", "grep", "-F", "pattern", "log.txt"],
    ["cs", "cp", "-e", "--", "-F", "-"],
    ["repo", "clone", "o/r", "--no-upstream", "--", "-F", "-"],
    ["repo", "fork", "o/r", "--clone", "--", "-F", "-"],
    ["gist", "clone", "abc", "--unknown", "--", "-F", "-"],
  ])("leaves pass-through arguments alone: %s %s %s", (...argv) => {
    expect(hasGitHubCliStdinTextFile(argv)).toBe(false);
    expect(scrubGitHubCliInvocation(argv, makeIo()).argv).toEqual(argv);
  });

  it.each([
    ["repo", "edit", "o/r", "--remove-topic", "-d", "--description"],
    ["pr", "edit", "1", "--a-switch", "-b", "--", "--title"],
    ["pr", "review", "1", "--approve", "--body"],
    ["repo", "edit", "o/r", "--template", "--description"],
  ])("scrubs the text after %s %s %s %s", (...flags) => {
    const argv = [...flags, `- ${redactable}`];
    const result = scrubGitHubCliInvocation(argv, makeIo());

    expect(result.redacted).toBe(true);
    expect(result.argv.join("\n")).not.toContain(SYNTHETIC_OPAQUE_VALUE);
  });

  it.each([
    ["pr", "review", "1", "--approve", "--body", "-Fixed the race"],
    ["pr", "review", "1", "-a", "--body", "-Removed the lock"],
    ["pr", "review", "1", "-ac", "--body", "-Fixed the race"],
    ["pr", "comment", "1", "--edit-last", "--body", "-Removed the lock"],
  ])("takes a value starting with - after a switch: %s %s %s %s", (...argv) => {
    expect(parseGitHubCliArgv(argv).flags.map((flag) => [flag.name, flag.value])).toEqual([["--body", argv.at(-1)]]);
  });

  it("reads a file name starting with - after `release upload --clobber --`", () => {
    const { positionals } = parseGitHubCliArgv(["release", "upload", "v1", "--clobber", "--", "-prod.env"]);
    expect(positionals).toEqual(["v1", "-prod.env"]);
  });

  it.each([
    ["rest", "repos/o/r/issues", "-f", `body=${redactable}`],
    ["rest", "repos/o/r/issues", `-fbody=${redactable}`],
    ["rest", "repos/o/r/issues", `-f=body=${redactable}`],
    ["rest", "repos/o/r/issues", "-f", "-b", redactable],
  ])("scrubs a -f field behind an alias: %s %s %s", (...argv) => {
    const result = scrubGitHubCliInvocation(argv, makeIo());

    expect(result.redacted).toBe(true);
    expect(result.argv.join("\n")).not.toContain(SYNTHETIC_OPAQUE_VALUE);
  });

  describe("pass-through", () => {
    it("leaves a clean invocation byte-identical", () => {
      const argv = ["pr", "review", "1435", "--comment", "--body", "LGTM, shipping."];
      const io = makeIo();
      const result = scrubGitHubCliInvocation(argv, io);

      expect(result.argv).toEqual(argv);
      expect(result.redacted).toBe(false);
      expect(result.classes).toEqual([]);
      expect(io.written).toEqual([]);
    });

    it("does not rewrite a clean body file", () => {
      const io = makeIo({ "/tmp/review.md": "## Review\n\nNo findings." });
      const result = scrubGitHubCliInvocation(
        ["pr", "review", "--body-file", "/tmp/review.md"],
        io,
      );

      expect(result.argv).toEqual(["pr", "review", "--body-file", "/tmp/review.md"]);
      expect(result.redacted).toBe(false);
      // No temp file created — the original path is still what gh will read.
      expect(io.written).toEqual([]);
    });

    it("ignores flags that do not carry authored text", () => {
      const argv = ["api", "-X", "POST", "/repos/a/b/issues", "--jq", ".number"];
      const result = scrubGitHubCliInvocation(argv, makeIo());
      expect(result.argv).toEqual(argv);
      expect(result.redacted).toBe(false);
    });
  });

  describe("inline text flags", () => {
    it("scrubs --body given as a separate argument", () => {
      const result = scrubGitHubCliInvocation(
        ["pr", "comment", "--body", `token ${SYNTHETIC_OPAQUE_VALUE ? "ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd" : ""}`],
        makeIo(),
      );

      expect(result.redacted).toBe(true);
      expect(result.classes).toContain("vendor-key");
      expect(result.argv[3]).not.toContain("ghp_");
    });

    it("scrubs the fused --body=<text> form", () => {
      const result = scrubGitHubCliInvocation(
        ["pr", "comment", `--body=key is ${SYNTHETIC_PEM}`],
        makeIo(),
      );

      expect(result.redacted).toBe(true);
      expect(result.classes).toContain("private-key-block");
      expect(result.argv[2]).toMatch(/^--body=/);
      expect(result.argv[2]).not.toContain("BEGIN RSA PRIVATE KEY");
    });

    it("scrubs -b, --title and -m", () => {
      for (const flag of ["-b", "--title", "-m"]) {
        const result = scrubGitHubCliInvocation(
          ["pr", "create", flag, `x ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd`],
          makeIo(),
        );
        expect(result.redacted, `flag ${flag}`).toBe(true);
        expect(result.argv[3]).not.toContain("ghp_");
      }
    });
  });

  describe("a private key split over text flags", () => {
    const [header, body, footer] = SYNTHETIC_PEM.split("\n") as [string, string, string];
    const head = `${header}\n${body}`;
    const tail = `${body}\n${footer}`;

    it.each([
      ["--title and --body", ["pr", "create", "--title", head, "--body", tail], {}],
      ["--notes= and -t", ["release", "create", "v1", `--notes=${head}`, "-t", tail], {}],
      ["--desc and a label name", ["label", "create", tail, "--description", head], {}],
      ["--body-file and --title", ["pr", "create", "--body-file", "/tmp/a", "--title", tail], { "/tmp/a": head }],
      ["--notes-file alone", ["release", "create", "v1", "--notes-file", "/tmp/a"], { "/tmp/a": head }],
    ] as [string, string[], Record<string, string>][])("refuses %s", (_name, argv, files) => {
      const result = scrubGitHubCliInvocation(argv, makeIo(files));

      expect(result.refusals).toContainEqual(expect.objectContaining({ splitKey: true }));
    });
  });

  describe("body files — the PEN-2526 path", () => {
    // Ally posts its consolidated review with `gh pr review --body-file`.
    it("rewrites argv to a scrubbed temp file and never mutates the original", () => {
      const original = [
        "## Ally review",
        "",
        "Looks good. Runtime env is",
        `PAPERCLIP_AGENT_JWT_SECRET=${SYNTHETIC_OPAQUE_VALUE}`,
        "SERVICE_HOST=paperclip-api.default.svc",
        "SERVICE_PORT=3000",
        "NODE_ENV=production",
        "FEATURE_FLAG_A=true",
        "",
        "so the gate is fine.",
      ].join("\n");
      const io = makeIo({ "/tmp/review.md": original });

      const result = scrubGitHubCliInvocation(
        ["pr", "review", "1435", "--comment", "--body-file", "/tmp/review.md"],
        io,
      );

      expect(result.redacted).toBe(true);
      // argv now points at the scrubbed copy, not the original.
      expect(result.argv[5]).toBe("/tmp/scrubbed-1");
      expect(io.written).toHaveLength(1);

      const scrubbed = io.written[0] as string;
      expect(scrubbed).not.toContain(SYNTHETIC_OPAQUE_VALUE);
      expect(scrubbed).toContain("## Ally review");
      expect(scrubbed).toContain("so the gate is fine.");
    });

    it("handles the fused --body-file=<path> form", () => {
      const io = makeIo({ "/tmp/r.md": `k ${SYNTHETIC_PEM}` });
      const result = scrubGitHubCliInvocation(["pr", "review", "--body-file=/tmp/r.md"], io);

      expect(result.argv[2]).toBe("--body-file=/tmp/scrubbed-1");
      expect(io.written[0]).not.toContain("BEGIN RSA PRIVATE KEY");
    });

    it("identifies stdin-backed body files so the runtime can reject them", () => {
      const io = makeIo();
      const result = scrubGitHubCliInvocation(["pr", "review", "--body-file", "-"], io);

      // makeIo throws on any read; reaching here proves none was attempted.
      expect(result.argv).toEqual(["pr", "review", "--body-file", "-"]);
      expect(result.redacted).toBe(false);
      expect(hasGitHubCliStdinTextFile(result.argv)).toBe(true);
    });

    it("identifies fused stdin-backed body and notes files", () => {
      expect(hasGitHubCliStdinTextFile(["pr", "review", "--body-file=-"])).toBe(true);
      expect(hasGitHubCliStdinTextFile(["pr", "edit", "--notes-file", "-"])).toBe(true);
      expect(hasGitHubCliStdinTextFile(["pr", "edit", "--body-file", "/tmp/body.md"])).toBe(false);
    });
  });

  describe("gh api request bodies and fields", () => {
    it("scrubs raw and typed fields that carry comment text", () => {
      for (const flag of ["-f", "--raw-field", "-F", "--field"]) {
        const result = scrubGitHubCliInvocation(
          [
            "api",
            "repos/acme/widget/issues/7/comments",
            flag,
            `body=comment text ${"ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"}`,
          ],
          makeIo(),
        );

        expect(result.redacted, `flag ${flag}`).toBe(true);
        expect(result.argv[3]).toMatch(/^body=/);
        expect(result.argv[3]).not.toContain("ghp_");
      }
    });

    it("scrubs fused raw and typed field forms", () => {
      const result = scrubGitHubCliInvocation(
        [
          "api",
          "repos/acme/widget/issues/7",
          "--raw-field=body=issue text ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd",
          "-F=body=PR text ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd",
        ],
        makeIo(),
      );

      expect(result.argv[2]).toMatch(/^--raw-field=body=/);
      expect(result.argv[2]).not.toContain("ghp_");
      expect(result.argv[3]).toMatch(/^-F=body=/);
      expect(result.argv[3]).not.toContain("ghp_");
      expect(result.classes).toContain("vendor-key");
    });

    it("scrubs a generic --input request body without mutating the source file", () => {
      const original = `{"body":"comment ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"}`;
      const io = makeIo({ "/tmp/request.json": original });

      const result = scrubGitHubCliInvocation(
        ["api", "repos/acme/widget/issues/7/comments", "--input", "/tmp/request.json"],
        io,
      );

      expect(result.argv[3]).not.toBe("/tmp/request.json");
      expect(io.written).toHaveLength(1);
      expect(io.written[0]).toContain('"body":"comment');
      expect(io.written[0]).not.toContain("ghp_");
      expect(original).toContain("ghp_");
    });

    it("scrubs a typed @file field before gh reads it", () => {
      const io = makeIo({
        "/tmp/comment.txt": "comment ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd",
      });

      const result = scrubGitHubCliInvocation(
        ["api", "repos/acme/widget/issues/7/comments", "-F", "body=@/tmp/comment.txt"],
        io,
      );

      expect(result.argv[3]).toBe("body=@/tmp/scrubbed-1");
      expect(io.written[0]).not.toContain("ghp_");
    });

    it("recognizes request-body stdin forms as fail-closed inputs", () => {
      expect(hasGitHubCliStdinTextFile(["api", "repos/acme/widget/issues/7", "--input", "-"])).toBe(true);
      expect(hasGitHubCliStdinTextFile(["api", "repos/acme/widget/issues/7", "--input=-"])).toBe(true);
      expect(hasGitHubCliStdinTextFile(["api", "repos/acme/widget/issues/7", "-F", "body=@-"])).toBe(true);
      expect(hasGitHubCliStdinTextFile(["api", "repos/acme/widget/issues/7", "--field=body=@-"])).toBe(true);
      expect(hasGitHubCliStdinTextFile(["api", "repos/acme/widget/issues/7", "-f", "body=@-"])).toBe(false);
    });
  });

  // BLO-33171. The boundary is pinned in BOTH directions in this one block on
  // purpose: the tempting "fix" for the corruption is to exempt `content` from
  // the scrubber, which converts a loud-on-review corruption into a silent
  // credential-exfiltration bypass. Every positive case below is paired with
  // the prose case that must still be redacted.
  describe("repository content is refused, never rewritten", () => {
    // The shape that was actually eaten on #1542: a vendor-key literal used as
    // the INPUT FIXTURE of a redaction regression test.
    // Derived at runtime, never embedded: an inline literal here would be real
    // credential-shaped material in tracked source, which the git publish guard
    // (PEN-3156) refuses on any commit that touches this line.
    const VENDOR_TOKEN = ["sk", "ant", "api03-AAAAAAAAAAAAAAAAAAAA"].join("-");
    const SOURCE_WITH_FIXTURE = [
      "const REDACTION_FIXTURES = [",
      `  "${VENDOR_TOKEN}",`,
      "];",
    ].join("\n");

    // BLO-41262: the refusal names the line. The excerpt is the SCRUBBED line,
    // so the message cannot carry the material it refused back out to stderr.
    const fixtureLocation = (key: string | null) => ({
      key,
      line: 2,
      classes: ["vendor-key"],
      excerpt: `  "${redactionMarker("vendor-key")}",`,
    });

    it("passes clean content through byte-exact", () => {
      const argv = ["api", "repos/o/r/git/blobs", "-f", "content=export const x = 1;\n"];
      const result = scrubGitHubCliInvocation(argv, makeIo());

      expect(result.argv).toEqual(argv);
      expect(result.refusals).toEqual([]);
      expect(result.redacted).toBe(false);
    });

    it("leaves credential-shaped content byte-exact and refuses the call", () => {
      const argv = ["api", "repos/o/r/git/blobs", "-f", `content=${SOURCE_WITH_FIXTURE}`];
      const io = makeIo();
      const result = scrubGitHubCliInvocation(argv, io);

      // The bytes are untouched — this is what stops the silent corruption.
      expect(result.argv).toEqual(argv);
      expect(result.argv[3]).toContain(VENDOR_TOKEN);
      expect(io.written).toEqual([]);
      // ...but the invocation is not allowed to run.
      expect(result.refusals).toEqual([
        {
          field: "content",
          path: null,
          classes: ["vendor-key"],
          locations: [fixtureLocation(null)],
        },
      ]);
    });

    it("still redacts the SAME token in a prose body (no blanket exemption)", () => {
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "-f", `body=${SOURCE_WITH_FIXTURE}`],
        makeIo(),
      );

      expect(result.argv[3]).toContain(redactionMarker("vendor-key"));
      expect(result.argv[3]).not.toContain(VENDOR_TOKEN);
      expect(result.refusals).toEqual([]);
      expect(result.redacted).toBe(true);
    });

    it("refuses a typed content field backed by a file", () => {
      const io = makeIo({ "/tmp/src.ts": SOURCE_WITH_FIXTURE });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/git/blobs", "-F", "content=@/tmp/src.ts"],
        io,
      );

      expect(result.argv[3]).toBe("content=@/tmp/src.ts");
      expect(io.written).toEqual([]); // no scrubbed temp copy for gh to send
      expect(result.refusals).toEqual([
        {
          field: "content",
          path: "/tmp/src.ts",
          classes: ["vendor-key"],
          locations: [fixtureLocation(null)],
        },
      ]);
    });

    it("refuses a --input request body carrying file bytes", () => {
      const body = JSON.stringify({ content: SOURCE_WITH_FIXTURE, encoding: "utf-8" });
      const io = makeIo({ "/tmp/blob.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/git/blobs", "--input", "/tmp/blob.json"],
        io,
      );

      expect(result.argv[3]).toBe("/tmp/blob.json");
      expect(io.written).toEqual([]);
      expect(result.refusals).toEqual([
        {
          field: "--input",
          path: "/tmp/blob.json",
          classes: ["vendor-key"],
          locations: [fixtureLocation("content")],
        },
      ]);
    });

    it("passes an RFC-XML draft through a --input blob write (BLO-41262)", () => {
      // The regression. A `seriesInfo` draft name in a quoted `value` scores above
      // the entropy floor, so every .md draft in Blockcast/moqcast-draft was
      // unwritable through the REST fallback while git push was down.
      const draft = [
        "# draft-ramadan-moq-fec",
        "<reference anchor='MOQ-MULTICAST'>",
        // Derived — see github-egress-scrub.test.ts on why.
        `  <seriesInfo name='Internet-Draft' value='${["draft", "ramadan", "moq", "multicast", "00"].join("-")}'/>`,
        "</reference>",
      ].join("\n");
      const body = JSON.stringify({ content: draft, encoding: "utf-8" });
      const io = makeIo({ "/tmp/draft.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/git/blobs", "--input", "/tmp/draft.json"],
        io,
      );

      expect(result.refusals).toEqual([]);
      expect(result.argv[3]).toBe("/tmp/draft.json"); // no rewritten temp copy
      expect(io.written).toEqual([]);
      expect(result.redacted).toBe(false);
    });

    it("refuses content nested in a git/trees request body", () => {
      const body = JSON.stringify({
        tree: [{ path: "a.ts", mode: "100644", content: SOURCE_WITH_FIXTURE }],
      });
      const io = makeIo({ "/tmp/tree.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/git/trees", "--input", "/tmp/tree.json"],
        io,
      );

      // Behavioural assertion first: without the fix gh is handed a scrubbed
      // temp copy, so this fails on the corruption rather than on a shape.
      expect(io.written).toEqual([]);
      expect(result.argv[3]).toBe("/tmp/tree.json");
      expect(result.refusals).toHaveLength(1);
    });

    it("scrubs prose beside clean content instead of refusing the whole body", () => {
      // The `contents/{path}` write path: base64 bytes plus an authored commit
      // message. A detector firing in the MESSAGE must not condemn the bytes —
      // refusing on any-hit-anywhere would block the documented fleet path over
      // prose the scrubber is supposed to rewrite in place.
      const clean = Buffer.from("export const x = 1;\n", "utf8").toString("base64");
      const body = JSON.stringify({ content: clean, message: `rotate ${VENDOR_TOKEN}` });
      const io = makeIo({ "/tmp/put.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/contents/a.ts", "--input", "/tmp/put.json"],
        io,
      );

      expect(result.refusals).toEqual([]);
      expect(io.written).toHaveLength(1);

      const sent = JSON.parse(io.written[0] as string) as Record<string, string>;
      // Bytes survive byte-exact...
      expect(sent.content).toBe(clean);
      // ...while the prose beside them is still redacted.
      expect(sent.message).toContain(redactionMarker("vendor-key"));
      expect(sent.message).not.toContain(VENDOR_TOKEN);
      expect(result.classes).toContain("vendor-key");
    });

    it("scrubs prose strings nested in arrays beside clean content", () => {
      // walk() used to hand primitive strings straight back, so a string
      // INSIDE an array reached neither the content branch nor the scrubber.
      // Once any `content` key set sawContent, the body was sent as-is and the
      // credential shipped verbatim — a leak, not a corruption.
      const clean = Buffer.from("export const x = 1;\n", "utf8").toString("base64");
      const body = JSON.stringify({
        content: clean,
        messages: [`rotate ${VENDOR_TOKEN}`, { note: `also ${VENDOR_TOKEN}` }],
      });
      const io = makeIo({ "/tmp/put.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/contents/a.ts", "--input", "/tmp/put.json"],
        io,
      );

      expect(result.refusals).toEqual([]);
      expect(io.written).toHaveLength(1);
      expect(io.written[0]).not.toContain(VENDOR_TOKEN);

      const sent = JSON.parse(io.written[0] as string) as {
        content: string;
        messages: [string, { note: string }];
      };
      expect(sent.content).toBe(clean);
      expect(sent.messages[0]).toContain(redactionMarker("vendor-key"));
      expect(sent.messages[1].note).toContain(redactionMarker("vendor-key"));
      expect(result.classes).toContain("vendor-key");
    });

    it("refuses on the content value even when prose beside it is clean", () => {
      // The mirror of the case above: attribution has to work in both
      // directions, or "attribute the match" degrades into "never refuse".
      const body = JSON.stringify({ content: SOURCE_WITH_FIXTURE, message: "add fixtures" });
      const io = makeIo({ "/tmp/put.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/contents/a.ts", "--input", "/tmp/put.json"],
        io,
      );

      expect(io.written).toEqual([]);
      expect(result.refusals).toEqual([
        { field: "--input", path: "/tmp/put.json", classes: ["vendor-key"], locations: [fixtureLocation("content")] },
      ]);
    });

    it("still scrubs a --input body that is prose, not content", () => {
      const body = JSON.stringify({ body: `comment ${SOURCE_WITH_FIXTURE}` });
      const io = makeIo({ "/tmp/comment.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "--input", "/tmp/comment.json"],
        io,
      );

      expect(result.refusals).toEqual([]);
      expect(io.written).toHaveLength(1);
      expect(io.written[0]).toContain(redactionMarker("vendor-key"));
    });

    it("keeps a match only the decoded value shows, with no content key (BLO-65499)", () => {
      // The raw JSON holds `\n` escapes, so the dump is one line there.
      const body = JSON.stringify({ body: ["A_HOST=a", "B_PORT=1", "C_USER=c", "D_MODE=d", "E_ZONE=e"].join("\n") });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(["api", "repos/o/r/issues", "--input", "/tmp/c.json"], io);

      expect(io.written).toEqual([JSON.stringify({ body: redactionMarker("environment-dump") })]);
      expect(result.refusals).toEqual([]);
    });

    it.each([
      ["a value", { body: `intro ${VENDOR_TOKEN}\0 and the rest of the document` }],
      ["a list item", { labels: [`x\0${VENDOR_TOKEN}`] }],
      ["an object key", { meta: { [`x\0${VENDOR_TOKEN}`]: 1 } }],
    ])("refuses, never replaces, NUL-bearing prose in %s of a --input body", (_name, parsed) => {
      const io = makeIo({ "/tmp/c.json": JSON.stringify(parsed) });
      const result = scrubGitHubCliInvocation(["api", "repos/o/r/issues/7", "-X", "PATCH", "--input", "/tmp/c.json"], io);

      expect(result.refusals.map((r) => r.classes)).toEqual([["vendor-key"]]);
      expect(io.written).toEqual([]);
      expect(JSON.stringify(result.refusals)).not.toContain(VENDOR_TOKEN);
    });

    it("scrubs object keys in a --input body", () => {
      const other = `${VENDOR_TOKEN}x`;
      // Read as one document, `link` through `user` looks like a credentialed URI.
      const clean = { link: "http://example.test:8080", user: "someone@me" };
      const body = JSON.stringify({
        body: `a ${SYNTHETIC_PEM}`,
        ...clean,
        meta: { [VENDOR_TOKEN]: VENDOR_TOKEN, [other]: 1 },
      });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "--input", "/tmp/c.json"],
        io,
      );

      expect(io.written).toHaveLength(1);
      const sent = JSON.parse(io.written[0] as string);
      expect(sent).toMatchObject(clean);
      expect(Object.values(sent.meta)).toEqual([redactionMarker("vendor-key"), 1]);
      expect(JSON.stringify([io.written, result])).not.toContain(VENDOR_TOKEN);
      expect(result.classes).toEqual(["private-key-block", "vendor-key"]);
    });

    it("refuses a NUL-bearing --input body with a private key split across strings", () => {
      const body = JSON.stringify({ a: "x\0", lines: SYNTHETIC_PEM.split("\n") });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "--input", "/tmp/c.json"],
        io,
      );

      expect(result.refusals).toEqual([expect.objectContaining({ splitKey: true })]);
      expect(io.written).toHaveLength(0);
    });

    it("refuses, not renames, a secret-shaped key beside file bytes in a --input body", () => {
      const body = JSON.stringify({ files: { [VENDOR_TOKEN]: { content: "clean" } } });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(["api", "gists/abc", "-X", "PATCH", "--input", "/tmp/c.json"], io);

      expect(result.refusals.map((r) => r.classes)).toEqual([["vendor-key"]]);
      expect(io.written).toEqual([]);
      expect(JSON.stringify(result.refusals)).not.toContain(VENDOR_TOKEN);
    });

    it("refuses a split private key whose header a NUL breaks", () => {
      const [header, ...lines] = SYNTHETIC_PEM.split("\n");
      const body = JSON.stringify({ a: `${header!.slice(0, 7)}\0${header!.slice(7)}`, lines });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "--input", "/tmp/c.json"],
        io,
      );

      expect(result.refusals).toEqual([expect.objectContaining({ splitKey: true })]);
      expect(io.written).toEqual([]);
    });

    it("does not let a certificate END line close a split private key", () => {
      const [header, ...rest] = SYNTHETIC_PEM.split("\n");
      const body = JSON.stringify({ a: `x\0\n${header}\n-----END CERTIFICATE-----`, lines: rest });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "--input", "/tmp/c.json"],
        io,
      );

      expect(result.refusals).toEqual([expect.objectContaining({ splitKey: true })]);
      expect(io.written).toEqual([]);
    });

    // Built from the fixture: each pair shares five dashes.
    const [pemHeader, ...pemRest] = SYNTHETIC_PEM.split("\n");
    const pemFooter = pemRest.at(-1)!;

    it.each([
      ["an END line's dashes open the next header", pemFooter + pemHeader!.slice(5)],
      ["a header's dashes open the END line", pemHeader + pemFooter.slice(5)],
    ])("refuses a split key when %s", (_name, markers) => {
      const body = JSON.stringify({ a: `x\0\n${markers}`, lines: pemRest });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "--input", "/tmp/c.json"],
        io,
      );

      expect(result.refusals).toEqual([expect.objectContaining({ splitKey: true })]);
      expect(io.written).toEqual([]);
    });

    it("drops the value when a redacted token takes part of a NUL-broken key header", () => {
      const [header, ...rest] = SYNTHETIC_PEM.split("\n");
      const broken = `${header!.slice(0, 7)}\0${header!.slice(7)}`;
      const result = scrubGitHubCliInvocation(
        ["pr", "comment", "1", "--body-file", "/tmp/b.md"],
        makeIo({ "/tmp/b.md": `${VENDOR_TOKEN}${[broken, ...rest].join("\n")}` }),
      );

      expect(result.refusals[0]?.classes).toEqual(expect.arrayContaining(["private-key-block", "vendor-key"]));
    });

    it("refuses a whole private key that NULs interleave as content, not as split", () => {
      const body = JSON.stringify({ body: [...SYNTHETIC_PEM].join("\0") });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "--input", "/tmp/c.json"],
        io,
      );

      expect(result.refusals).toEqual([expect.objectContaining({ classes: ["private-key-block"] })]);
      expect(result.refusals[0]?.splitKey).toBeUndefined();
      expect(io.written).toEqual([]);
    });

    it("does not refuse prose that merely mentions a content key", () => {
      // Name-shaped text inside a PROSE value must not trip the content rule —
      // this is why the --input predicate parses JSON instead of grepping.
      const body = JSON.stringify({
        body: `the "content": field broke, see ${SOURCE_WITH_FIXTURE}`,
      });
      const io = makeIo({ "/tmp/c.json": body });
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/issues/7/comments", "--input", "/tmp/c.json"],
        io,
      );

      expect(result.refusals).toEqual([]);
      expect(io.written).toHaveLength(1);
    });

    it("leaves the documented base64 fleet write path working", () => {
      // AGENTS.md:467 — `contents/{path}` PUT with base64 content and a prose
      // commit message. Clean bytes pass; the message beside them is prose and must still be scrubbed.
      const encoded = Buffer.from("export const x = 1;\n", "utf8").toString("base64");
      const result = scrubGitHubCliInvocation(
        [
          "api", "repos/o/r/contents/src/a.ts", "-X", "PUT",
          "-f", `message=land ${VENDOR_TOKEN}`,
          "-f", `content=${encoded}`,
          "-f", "branch=main",
        ],
        makeIo(),
      );

      expect(result.refusals).toEqual([]);
      expect(result.argv[7]).toBe(`content=${encoded}`); // content untouched
      expect(result.argv[5]).toContain(redactionMarker("vendor-key"));
    });
  });

  // BLO-65565: `contents/{path}` and `git/blobs` take base64, which is what GitHub decodes and publishes.
  describe("base64 file content", () => {
    const secret = `notes\n${redactable}\n`;
    const encoded = Buffer.from(secret, "utf8").toString("base64");
    const wrapped = encoded.replace(/.{20}/g, "$&\n");
    const body = (value: unknown) => makeIo({ "/tmp/b.json": JSON.stringify(value) });
    const input = ["api", "repos/o/r/contents/a", "-X", "PUT", "--input", "/tmp/b.json"];

    it.each([
      ["a field", ["api", "repos/o/r/contents/a", "-X", "PUT", "-f", `content=${encoded}`], makeIo()],
      ["a blob", ["api", "repos/o/r/git/blobs", "-f", `content=${wrapped}`, "-f", "encoding=base64"], makeIo()],
      ["a file", ["api", "repos/o/r/contents/a", "-F", "content=@/tmp/c"], makeIo({ "/tmp/c": wrapped })],
      ["a request body", input, body({ message: "x", content: encoded })],
      ["a GraphQL addition", input, body({ variables: { additions: [{ path: "a", contents: encoded }] } })],
    ])("refuses a credential sent as %s", (_label, argv, io) => {
      const result = scrubGitHubCliInvocation(argv, io);

      expect(result.refusals).toHaveLength(1);
      expect(result.argv).toEqual(argv);
      expect(io.written).toEqual([]);
      expect(JSON.stringify(result.refusals)).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });
  });

  // BLO-65565: both are published, and neither was scanned.
  it.each([
    ["repo", "edit", "o/r", "--homepage"],
    ["repo", "edit", "o/r", "-h"],
    ["repo", "create", "o/r", "--public", "--homepage"],
  ])("scrubs the URL after %s %s %s %s", (...argv) => {
    const password = ["hunter2", "synthetic"].join("-");
    const url = ["https://admin", `${password}@example.com/`].join(":");
    const result = scrubGitHubCliInvocation([...argv, url], makeIo());

    expect(result.redacted).toBe(true);
    expect(result.argv.join(" ")).not.toContain(password);
  });

  it("refuses a label whose name carries a credential, and passes an ordinary one", () => {
    const refused = scrubGitHubCliInvocation(["label", "create", redactable, "-c", "ff0000"], makeIo());
    expect(refused.refusals.map((refusal) => refusal.field)).toEqual(["label name"]);
    expect(JSON.stringify(refused.refusals)).not.toContain(SYNTHETIC_OPAQUE_VALUE);

    expect(scrubGitHubCliInvocation(["label", "create", "needs-review"], makeIo()).refusals).toEqual([]);
  });

  // BLO-65798: GitHub decodes base64 whatever the field is called.
  describe("base64 under other names", () => {
    const encoded = Buffer.from(`notes\n${redactable}\n`, "utf8").toString("base64");
    const literal = `mutation { x(input: { path: "a b!" contents: "${encoded}" }) }`;
    const api = ["api", "graphql"];
    const input = [...api, "--input", "/tmp/b.json"];
    const body = (value: unknown) => makeIo({ "/tmp/b.json": JSON.stringify(value) });

    it.each([
      ["a variable", [...api, "-f", `blob=${encoded}`], makeIo()],
      ["a wrapped variable", [...api, "-f", `blob=${encoded.replace(/.{20}/g, "$&\n")}`], makeIo()],
      ["a variable file", [...api, "-F", "blob=@/tmp/c"], makeIo({ "/tmp/c": encoded })],
      ["a literal in query", [...api, "-f", `query=${literal}`], makeIo()],
      ["a request body variable", input, body({ query: "q", variables: { blob: encoded } })],
      ["a request body list", input, body({ variables: { blobs: [encoded] } })],
      ["a literal in a request body query", input, body({ query: literal })],
    ])("refuses a credential sent as %s", (_label, argv, io) => {
      const result = scrubGitHubCliInvocation(argv, io);

      expect(result.refusals).toHaveLength(1);
      expect(result.argv).toEqual(argv);
      expect(io.written).toEqual([]);
      expect(JSON.stringify(result.refusals)).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    // `?` runs encode to `/`, which GraphQL lets a literal write escaped.
    const withSlash = Buffer.from(`???\n${redactable}\n`, "utf8").toString("base64");
    const escaped = {
      slash: withSlash.replaceAll("/", "\\/"),
      unicode: `\\u00${encoded.charCodeAt(0).toString(16)}${encoded.slice(1)}`,
      braced: `\\u{${encoded.charCodeAt(0).toString(16)}}${encoded.slice(1)}`,
      newline: `${encoded}\\n`,
      // Long enough to match before the escape, so only a head is visible as sent.
      split: `ghp_${"a1".repeat(12)}\\u0041${"b2".repeat(12)}`,
      plain: [...redactable].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
    };
    const escapedQuery = (name: keyof typeof escaped) => `mutation { x(input: { v: "${escaped[name]}" }) }`;

    it.each(Object.keys(escaped) as (keyof typeof escaped)[])("refuses an escaped literal: %s", (name) => {
      const query = escapedQuery(name);
      const routes = [
        [[...api, "-f", `query=${query}`], makeIo()],
        [[...api, "-F", "query=@/tmp/q"], makeIo({ "/tmp/q": query })],
        [input, body({ query })],
      ] as const;
      for (const [argv, io] of routes) {
        const result = scrubGitHubCliInvocation(argv, io);
        expect(result.refusals).toHaveLength(1);
        expect(io.written).toEqual([]);
      }
    });

    it("still rewrites a plain value in an escaped query, and ignores escapes outside query", () => {
      const rewritten = scrubGitHubCliInvocation([...api, "-f", `query={ x(a: "${redactable}\\n") }`], makeIo());
      expect(rewritten.refusals).toEqual([]);
      expect(rewritten.redacted).toBe(true);
      const prose = scrubGitHubCliInvocation([...api, "-f", `body=${escaped.plain}`], makeIo());
      expect(prose.refusals).toEqual([]);
    });

    it("refuses when the plain match runs past an escape", () => {
      const url = ["https://admin", "synthetic-pass@example.com/"].join(":");
      const result = scrubGitHubCliInvocation([...api, "-f", `query={ x(a: "${url}\\nnext") }`], makeIo());

      expect(result.refusals).toHaveLength(1);
    });

    it("leaves escapes in a variable named query as written", () => {
      const query = [1, 2, 3, 4, 5].map((n) => `VAR_${n}=${n}`).join("\\n");
      const result = scrubGitHubCliInvocation(input, body({ query: "q", variables: { query } }));

      expect(result.refusals).toEqual([]);
    });

    it("passes clean base64, and leaves a body file undecoded", () => {
      const clean = Buffer.from("export const x = 1;\n", "utf8").toString("base64");
      const argv = [...api, "-f", `blob=${clean}`, "-f", `query={ x(a: "${clean}") }`];

      expect(scrubGitHubCliInvocation(argv, makeIo()).refusals).toEqual([]);
      const prose = scrubGitHubCliInvocation(["pr", "comment", "1", "-F", "/tmp/r.md"], makeIo({ "/tmp/r.md": encoded }));
      expect(prose.refusals).toEqual([]);
    });
  });

  it.each([
    ["label", "edit", "bug", "--name", redactable],
    ["label", "edit", "bug", "-n", redactable],
    ["label", "edit", "bug", `--name=${redactable}`],
  ])("refuses, not rewrites, %s %s %s %s", (...argv) => {
    const result = scrubGitHubCliInvocation(argv, makeIo());

    expect(result.refusals.map((refusal) => refusal.field)).toEqual(["label name"]);
    expect(result.argv).toEqual(argv);
    expect(result.rewrites).toEqual([]);
  });

  // BLO-69626: `gh` also fills in `{owner}`/`{repo}`, so as the final segment they can name a label or variable collection.
  describe("a final owner or repo placeholder", () => {
    it.each(["repos/o/r/{repo}", "repos/o/{repo}", "repos/o/r/:repo", "repos/o/r/{owner}/", "repos/o/r/{repo}/.", "repos/o/r/{repo}/./", "repos/o/r/{repo}//", "repos/o/r/{owner}/variables", "repos/{owner}/{repo}/{repo}"])("refuses a credential sent to %s", (endpoint) => {
      const result = scrubGitHubCliInvocation(["api", endpoint, "-f", `name=${redactable}`], makeIo());

      expect(result.refusals).toHaveLength(1);
      expect(result.rewrites).toEqual([]);
    });

    it("still rewrites a credential sent to a path that only starts with the placeholders", () => {
      const result = scrubGitHubCliInvocation(["api", "repos/{owner}/{repo}/issues", "-f", `title=${redactable}`], makeIo());

      expect(result.refusals).toEqual([]);
      expect(result.rewrites).not.toEqual([]);
    });
  });

  // BLO-69277: `gh` fills in `{branch}` after the endpoint check, so it can name a label or variable collection.
  describe("a final branch placeholder", () => {
    it("refuses a credential sent to it", () => {
      const result = scrubGitHubCliInvocation(["api", "repos/o/r/{branch}", "-f", `name=${redactable}`], makeIo());

      expect(result.refusals).toHaveLength(1);
      expect(result.rewrites).toEqual([]);
    });

    it.each(["repos/o/r/:branch", "repos/o/r/{branch}/variables/NAME", "repos/o/r/la{branch}", "repos/o/r/{branch}/", "repos/o/r/{branch}/bug"])(
      "refuses a credential sent to %s",
      (endpoint) => {
        const result = scrubGitHubCliInvocation(["api", endpoint, "-f", `name=${redactable}`], makeIo());

        expect(result.refusals).toHaveLength(1);
        expect(result.rewrites).toEqual([]);
      },
    );

    it("refuses a credential sent to a branch placeholder after an unlisted flag's value", () => {
      const result = scrubGitHubCliInvocation(
        ["api", "--unlisted", "v", "repos/o/r/{branch}", "-f", `name=${redactable}`],
        makeIo(),
      );

      expect(result.refusals).toHaveLength(1);
      expect(result.rewrites).toEqual([]);
    });

    // A branch named `%2e%2e/labels/x` would lead out of `contents/`, so such a path is no contents write.
    it("refuses a contents write with the placeholder in the path", () => {
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/contents/{branch}", "-X", "PUT", "-f", `message=${redactable}`],
        makeIo(),
      );

      expect(result.refusals).toHaveLength(1);
      expect(result.rewrites).toEqual([]);
    });

    it("still rewrites a contents write with the placeholder in the query", () => {
      const result = scrubGitHubCliInvocation(
        ["api", "repos/o/r/contents/labels/x.md?ref={branch}", "-X", "PUT", "-f", `message=${redactable}`],
        makeIo(),
      );

      expect(result.refusals).toEqual([]);
      expect(result.rewrites).toHaveLength(1);
    });
  });

  // BLO-66147: a label endpoint stores `name` / `new_name`, so a rewrite would save the marker.
  describe("label names through gh api", () => {
    const labels = ["api", "repos/o/r/labels"];
    const input = [...labels, "--input", "/tmp/b.json"];
    const body = (value: unknown) => makeIo({ "/tmp/b.json": JSON.stringify(value) });

    it.each([
      ["a create field", [...labels, "-f", `name=${redactable}`], makeIo()],
      ["a rename field", ["api", "repos/o/r/labels/bug?x=1", "-X", "PATCH", "-f", `new_name=${redactable}`], makeIo()],
      ["a typed field file", [...labels, "-F", "name=@/tmp/n"], makeIo({ "/tmp/n": redactable })],
      ["a request body name", input, body({ name: redactable, color: "ff0000" })],
      ["a request body new_name", input, body({ new_name: redactable })],
      ["a request body name with no located line", input, body({ name: SYNTHETIC_PEM })],
      ["a request body behind a BOM", input, makeIo({ "/tmp/b.json": `\uFEFF${JSON.stringify({ name: redactable })}` })],
      ["an endpoint with a fragment", ["api", "repos/o/r/labels#x", "-f", `name=${redactable}`], makeIo()],
      ["a percent-escaped segment", ["api", "repos/o/r/%6Cabels/bug", "-X", "PATCH", "-f", `new_name=${redactable}`], makeIo()],
      ["a label name with encoded slashes and dots", ["api", "repos/o/r/labels/a%2F..%2F..%2Fb", "-X", "PATCH", "-f", `new_name=${redactable}`], makeIo()],
      ["an upper-case segment", ["api", "repos/o/r/Labels", "-f", `name=${redactable}`], makeIo()],
      ["an endpoint after an unlisted flag's value", ["api", "--unlisted", "v", "repos/o/r/labels", "-f", `name=${redactable}`], makeIo()],
    ])("refuses a credential sent as %s", (_label, argv, io) => {
      const result = scrubGitHubCliInvocation(argv, io);

      expect(result.refusals).toHaveLength(1);
      expect(result.rewrites).toEqual([]);
      expect(JSON.stringify(result.refusals)).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it.each([
      ["a label description", [...labels, "-f", `description=${redactable}`], makeIo()],
      ["a label body description", input, body({ name: "bug", description: redactable })],
      ["a name elsewhere", ["api", "repos/o/r/releases", "-f", `name=${redactable}`], makeIo()],
    ])("still rewrites %s", (_label, argv, io) => {
      const result = scrubGitHubCliInvocation(argv, io);

      expect(result.refusals).toEqual([]);
      expect(result.rewrites).toHaveLength(1);
    });
  });

  // BLO-66529: label names also travel in `labels` lists and GraphQL label mutations.
  describe("label names in lists and GraphQL", () => {
    const issue = ["api", "repos/o/r/issues/1"];
    const input = [...issue, "--input", "/tmp/b.json"];
    const graphql = ["api", "graphql"];
    const body = (value: unknown) => makeIo({ "/tmp/b.json": JSON.stringify(value) });
    const create = "mutation($n:String!){createLabel(input:{repositoryId:1,name:$n}){label{id}}}";
    const update = `mutation { updateLabel(input: { id: 1, name: "${redactable}" }) { label { id } } }`;

    it.each([
      ["a labels[] field", [...issue, "-f", `labels[]=${redactable}`], makeIo()],
      ["a labels[] field file", [...issue, "-F", "labels[]=@/tmp/n"], makeIo({ "/tmp/n": redactable })],
      ["a labels[][name] field", [...issue, "-f", `labels[][name]=${redactable}`], makeIo()],
      ["a request body list", input, body({ labels: ["bug", redactable] })],
      ["a request body list of objects", input, body({ labels: [{ name: redactable }] })],
      ["a bare list on a label endpoint", ["api", "repos/o/r/issues/1/labels", "--input", "/tmp/b.json"], body([redactable])],
      ["a createLabel variable", [...graphql, "-f", `query=${create}`, "-f", `n=${redactable}`], makeIo()],
      ["a variable ahead of its query file", [...graphql, "-f", `n=${redactable}`, "-F", "query=@/tmp/q"], makeIo({ "/tmp/q": create })],
      ["an updateLabel literal", [...graphql, "-f", `query=${update}`], makeIo()],
      ["a createLabel request body", [...graphql, "--input", "/tmp/b.json"], body({ query: create, variables: { n: redactable } })],
      ["a comma before the arguments", [...graphql, "-f", `query=${create.replace("createLabel(", "createLabel,(")}`, "-f", `n=${redactable}`], makeIo()],
      ["a comment before the arguments", [...graphql, "-F", "query=@/tmp/q", "-f", `n=${redactable}`], makeIo({ "/tmp/q": create.replace("createLabel(", "createLabel # ( \n# two\r\n (") })],
      ["a commented mutation in a request body", [...graphql, "--input", "/tmp/b.json"], body({ query: create.replace("createLabel(", "createLabel#x\n("), variables: { n: redactable } })],
      ["a mutation in the endpoint", ["api", `graphql?query=${create}`, "-f", `n=${redactable}`], makeIo()],
      ["a mutation in the endpoint after an unlisted flag's value", ["api", "--unlisted", "v", `graphql?query=${encodeURIComponent(create)}`, "-f", `n=${redactable}`], makeIo()],
      ["a bare mixed-case graphql endpoint after an unlisted flag's value", ["api", "--unlisted", "v", "GraphQL", "-f", `query=${create}`, "-f", `n=${redactable}`], makeIo()],
      ["an encoded mutation in the endpoint", ["api", `graphql?query=${encodeURIComponent(create).replace("createLabel", "createLabel%28")}`, "-f", `n=${redactable}`], makeIo()],
      ["a mutation in a request body that is not JSON", [...graphql, "--input", "/tmp/b.json"], makeIo({ "/tmp/b.json": `${create} ${redactable}` })],
      ["a multi-line createLabel request body", [...graphql, "--input", "/tmp/b.json"], body({ query: create.replaceAll("createLabel(", "\ncreateLabel\n("), variables: { n: redactable } })],
    ])("refuses a credential sent as %s", (_label, argv, io) => {
      const result = scrubGitHubCliInvocation(argv, io);

      expect(result.refusals).toHaveLength(1);
      expect(result.rewrites).toEqual([]);
      expect(JSON.stringify(result.refusals)).not.toContain(SYNTHETIC_OPAQUE_VALUE);
    });

    it.each([
      ["an issue body beside clean labels", input, body({ body: redactable, labels: ["bug"] })],
      ["another list", input, body({ assignees: [redactable] })],
      ["a comment body file quoting a label mutation", [...graphql, "-f", "query=mutation { addComment { id } }", "-F", "b=@/tmp/r"], makeIo({ "/tmp/r": `svc.createLabel(x) ${redactable}` })],
      ["a request body variable quoting a label mutation", [...graphql, "--input", "/tmp/b.json"], body({ query: "mutation { addComment { id } }", variables: { b: `svc.createLabel(x) ${redactable}` } })],
      ["another GraphQL mutation", [...graphql, "-f", "query=mutation { addComment { id } }", "-f", `n=${redactable}`], makeIo()],
      ["a workflow input called labels", ["workflow", "run", "w.yml", "-f", `labels=${redactable}`], makeIo()],
    ])("still rewrites %s", (_label, argv, io) => {
      const result = scrubGitHubCliInvocation(argv, io);

      expect(result.refusals).toEqual([]);
      expect(result.rewrites).toHaveLength(1);
    });
  });

  it("does not write refused piped content to a temp copy", () => {
    const io = { ...makeIo({ "/dev/stdin": `key ${SYNTHETIC_PEM}` }), isRegularFile: () => false };
    const result = scrubGitHubCliInvocation(["api", "repos/o/r/contents/a", "-F", "content=@/dev/stdin"], io);

    expect(result.refusals).toHaveLength(1);
    expect(io.written).toEqual([]);
  });

  describe("names and endpoints, which cannot be rewritten", () => {
    const token = `ghp_${"Ab1".repeat(12)}`;

    it.each([
      ["alone", ["issue", "develop", "5", `-n${token}`]],
      ["with =", ["issue", "develop", "5", `-n=${token}`]],
      ["after a grouped switch", ["issue", "develop", "5", `-cn${token}`]],
      ["after a listed switch", ["issue", "create", "-wz" + token]],
      ["after an unlisted switch", ["issue", "create", `-xz${token}`]],
    ])("refuses an unlisted short flag's attached value: %s (BLO-66869)", (_label, argv) => {
      const result = scrubGitHubCliInvocation(argv, makeIo());

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["vendor-key"]]);
      expect(JSON.stringify(result.refusals)).not.toContain(token);
    });

    it.each([
      ["run", "list", `-u${token}`],
      ["repo", "clone", "o/r", `-u${token}`],
      ["issue", "develop", "5", "-nfeature/release-notes-2026"],
      ["issue", "develop", "5", "-ntask-BLO-66869-add-Retry"],
    ])("allows %s %s %s", (...argv) => {
      expect(scrubGitHubCliInvocation(argv, makeIo()).refusals).toEqual([]);
    });

    it.each([
      ["a gist rename", ["gist", "rename", "abc", "old.txt", `${token}.txt`]],
      // `gh` sends a rename target whole, so a leading segment counts too.
      ["a gist rename into a path", ["gist", "rename", "abc", "old.txt", `${token}/new.txt`]],
      ["a gist upload path", ["gist", "create", `/tmp/${token}.txt`]],
      ["a gist edit --add", ["gist", "edit", "abc", `--add=${token}.txt`, "/tmp/a.txt"]],
      ["a gh api endpoint", ["api", "-X", "DELETE", `repos/o/r/contents/${token}.txt`]],
    ])("refuses %s carrying a token, without echoing it", (_label, argv) => {
      const result = scrubGitHubCliInvocation(argv, makeIo({ [`/tmp/${token}.txt`]: "hi", "/tmp/a.txt": "hi" }));

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["vendor-key"]]);
      expect(JSON.stringify(result.refusals)).not.toContain(token);
    });

    const encoded = token.replace("g", "%67");
    it.each([
      ["a quoted literal in a query", `graphql?query=${encodeURIComponent(`{ search(query:"${token}") }`)}`],
      ["an encoded letter in a query", `graphql?query=x+${encoded}`],
      ["an encoded letter in a path", `repos/o/r/contents/${encoded}`],
      ["a GraphQL escape in a query", `graphql?query=${encodeURIComponent(token.replace("g", "\\u0067"))}`],
      ["a GraphQL escape broken by an encoded NUL", `graphql?query=${token.replace("g", "%5C%00u0067")}`],
      ["a broken escape beside an escaped NUL", `graphql?query=${token.replace("g", "%5C%00u0067").replace("_", "_%5Cu0000")}`],
    ])("refuses a token sent as %s", (_label, endpoint) => {
      const result = scrubGitHubCliInvocation(["api", endpoint], makeIo());

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["vendor-key"]]);
      expect(JSON.stringify(result.refusals)).not.toContain(token);
    });

    it("reads a run of percent escapes as UTF-8", () => {
      const url = ["https://admin", "synth\u00e0pass@example.com/"].join(":");
      const result = scrubGitHubCliInvocation(["api", `graphql?query=${encodeURIComponent(url)}`], makeIo());

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["credentialed-uri"]]);
    });

    it("refuses a token split by an encoded NUL", () => {
      const endpoint = `repos/o/r/contents/${token.slice(0, 6)}%00${token.slice(6)}`;
      const result = scrubGitHubCliInvocation(["api", endpoint], makeIo());

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["vendor-key"]]);
    });

    it("does not echo a second, encoded token beside a plain one", () => {
      const result = scrubGitHubCliInvocation(["api", `repos/o/r/contents/${token}/${encoded}`], makeIo());

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["vendor-key"]]);
      expect(JSON.stringify(result.refusals)).not.toContain(encoded);
    });

    it("reads `+` as a space in an endpoint query", () => {
      const query = new URLSearchParams({ query: SYNTHETIC_PEM });
      const result = scrubGitHubCliInvocation(["api", `graphql?${query}`], makeIo());

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["private-key-block"]]);
    });

    it.each([
      ["gist", "rename", "abc", `${token}.txt`, "new.txt"],
      // Assembled: the literal trips the push guard's own high-entropy rule.
      ["api", ["repos/o/r/commits?sha", "release-notes-for-the-gh-egress-Checks-2026"].join("=")],
    ])("allows %s %s", (...argv) => {
      expect(scrubGitHubCliInvocation(argv, makeIo()).refusals).toEqual([]);
    });

    it.each([
      ["a label name", ["label", "create", token]],
      ["a new repo name", ["repo", "rename", token]],
      ["a release tag", ["release", "create", `v1-${token}`]],
      ["a release asset", ["release", "upload", "v1", `dist/build_${token}.zip`]],
      ["a release asset label", ["release", "create", "v1", `a.zip#notes ${token}`]],
      ["a search query", ["search", "issues", token]],
      ["a new tag on release edit", ["release", "edit", "v1", "--tag", token]],
      ["a tag after --target", ["release", "create", "--target", "main", `${token}/v1`]],
      ["a tag after --notes-start-tag", ["release", "create", "--notes-start-tag", "v0", `${token}/v1`]],
      ["a tag after --discussion-category", ["release", "create", "--discussion-category", "c", `${token}/v1`]],
      ["a second operand of pr comment", ["pr", "comment", "1", token]],
      ["a --target value", ["release", "create", "v1", "--target", token]],
      ["a --target= value", ["release", "edit", "v1", `--target=${token}`]],
      ["a --notes-start-tag value", ["release", "create", "v1", "--notes-start-tag", token]],
      ["a --discussion-category value", ["release", "create", "v1", "--discussion-category", token]],
      ["a --match-head-commit value", ["pr", "merge", "--match-head-commit", token, "5"]],
      ["a --match-head-commit= value", ["pr", "merge", "5", `--match-head-commit=${token}`]],
      ["an attached new tag on release edit", ["release", "edit", "v1", `--tag=${token}`]],
      ["a fork name", ["repo", "fork", "o/r", "--fork-name", token]],
      ["an attached fork name", ["repo", "fork", "o/r", `--fork-name=${token}`]],
    ])("refuses %s carrying a token, without echoing it (BLO-65644)", (_label, argv) => {
      // Asset contents are read too, so the fake needs the files.
      const result = scrubGitHubCliInvocation(argv, makeIo({ [`dist/build_${token}.zip`]: "hi", "a.zip": "hi" }));

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["vendor-key"]]);
      expect(JSON.stringify(result.refusals)).not.toContain(token);
    });

    it.each(["--org", "--fork-name", "--remote-name"])(
      "refuses a spaced repo fork %s value carrying a token (BLO-67572)",
      (flag) => {
        const result = scrubGitHubCliInvocation(["repo", "fork", "o/r", flag, token], makeIo());

        expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["vendor-key"]]);
        expect(JSON.stringify(result.refusals)).not.toContain(token);
      },
    );

    it.each(["--clone", "--default-branch-only", "--remote", "--help"])(
      "reads the flags after repo fork %s when -- is a flag's value (BLO-67572, BLO-67819)",
      (flag) => {
        const argv = ["repo", "fork", "o/r", flag, "--remote-name", "--", `--fork-name=${token}`, "--help=false"];

        expect(scrubGitHubCliInvocation(argv, makeIo()).refusals.map((refusal) => refusal.classes)).toEqual([
          ["vendor-key"],
        ]);
      },
    );

    it.each([
      // Neither the directory of an asset nor the operands of a pass-through command are names.
      ["release", "upload", "v1", `${token}/build.zip`],
      ["repo", "clone", `o/${token}`],
      // These publish nothing new: they read or delete what exists, or name what is being renamed.
      ["pr", "checkout", `feature/${token}`],
      ["pr", "view", `feature/${token}`],
      ["pr", "merge", `feature/${token}`],
      ["pr", "comment", `feature/${token}`, "--body", "done"],
      ["pr", "close", `feature/${token}`],
      ["label", "delete", token],
      ["release", "delete-asset", "v1", token],
      ["run", "list", "--branch", token],
      ["release", "download", "--dir", token],
      ["label", "edit", token, "--name", "new"],
    ])("allows %s %s %s", (...argv) => {
      expect(scrubGitHubCliInvocation(argv, makeIo({ [`${token}/build.zip`]: "hi" })).refusals).toEqual([]);
    });

    it.each([
      // Every long value flag that is sent and has no other check.
      ...[
        "--repo",
        "--method",
        "--header",
        "--hostname",
        "--cache",
        "--preview",
        "--add-assignee",
        "--add-blocked-by",
        "--add-blocking",
        "--add-label",
        "--add-project",
        "--add-reviewer",
        "--add-sub-issue",
        "--assignee",
        "--base",
        "--blocked-by",
        "--blocking",
        "--head",
        "--label",
        "--milestone",
        "--parent",
        "--project",
        "--recover",
        "--reviewer",
        "--type",
      ].map((flag) => ["pr", "edit", "1", flag, token]),
      // Those only a command's shorthand table lists.
      ["workflow", "run", "ci.yml", "--ref", token],
      ["workflow", "run", "ci.yml", `--ref=${token}`],
      ["workflow", "run", "ci.yml", `-r${token}`],
      ["discussion", "create", "--category", token],
      ["discussion", "create", "-c", token],
      ["pr", "merge", "1", "--author-email", token],
      ["issue", "close", "1", "--reason", token],
      ["gist", "edit", "abc", "--filename", token],
      ["label", "create", "n", "--color", token],
      ["repo", "create", "n", "--gitignore", token],
      ["repo", "create", "n", "--license", token],
      ["repo", "create", "n", "--remote", token],
      ["repo", "create", "n", "--source", token],
      ["repo", "create", "n", "--team", token],
      ["repo", "create", "n", "--template", token],
      ["variable", "set", "N", "--body", "v", "--env", token],
      ["variable", "set", "N", "--body", "v", "--org", token],
      ["variable", "set", "N", "--body", "v", "--repos", token],
      ["variable", "set", "N", "--body", "v", "--visibility", token],
      ["api", "user", "-H", `X-Note: ${token}`],
      ["pr", "create", "-B", token],
    ].map((argv) => [argv.join(" ").replaceAll(token, "<token>"), argv] as const))("refuses a token in %s", (_label, argv) => {
      const result = scrubGitHubCliInvocation(argv, makeIo());

      expect(result.refusals.map((refusal) => refusal.classes)).toEqual([["vendor-key"]]);
      expect(JSON.stringify(result.refusals)).not.toContain(token);
    });

    it.each([
      // Signs the request in; nothing publishes it.
      ["api", "user", "-H", `Authorization: Bearer ${token}`],
      ["api", "user", `--header=authorization: token ${token}`],
      // Runs on this machine.
      ["api", "user", "--jq", `.[] | select(. == "${token}")`],
      // A local format string, which may print `KEY=value` lines.
      ["api", "user", "--template", "A_KEY=1\nB_KEY=2\nC_KEY=3\nD_KEY=4\nE_KEY=5\nF_KEY=6\nG_KEY=7\nH_KEY=8\nI_KEY=9\n"],
      // Takes down what is already there.
      ["issue", "edit", "1", "--remove-label", token],
    ])("allows %s %s", (...argv) => {
      expect(scrubGitHubCliInvocation(argv, makeIo()).refusals).toEqual([]);
    });

    it("does not rewrite a field value made of words that start like a key (BLO-65644)", () => {
      const argv = ["api", "repos/o/r/git/refs", "-f", `ref=refs/heads/${["sk", "add-retry-to-the-fetcher"].join("-")}`];
      const result = scrubGitHubCliInvocation(argv, makeIo());

      expect(result.argv).toEqual(argv);
      expect(result.redacted).toBe(false);
    });

    // Assembled, as a literal trips the push guard. The digit makes these words match the shared
    // `sk-` pattern, which the name check then discounts.
    const words = ["sk", "translation-strings-for-locale-v2"].join("-");

    it.each([
      ["api", `repos/o/r/git/ref/heads/fix-${words}`],
      ["api", `repos/o/r/contents/docs/${words}.md`],
      ["api", `repos/o/r/contents/docs/my_${words}.md`],
      ["gist", "rename", "abc", "old.md", `${words}.md`],
    ])("allows hyphenated words that start like a key: %s %s", (...argv) => {
      expect(scrubGitHubCliInvocation(argv, makeIo()).refusals).toEqual([]);
    });

    it.each([
      ["hex", "0f3a".repeat(8)],
      // No 16-character run and no uppercase.
      ["UUID", ["0f3a9c1e", "4b2d", "4e8a", "9c1d", "7a6b5c4d3e2f"].join("-")],
      ["prefixed UUID", ["lf", "0f3a9c1e", "4b2d", "4e8a", "9c1d", "7a6b5c4d3e2f"].join("-")],
      ["project", `proj-${"Ab1-cd_".repeat(6)}`],
      ["Anthropic", `ant-api03-${"Ab1-".repeat(8)}`],
    ])("still refuses a %s `sk-` key, also beside such words", (_label, tail) => {
      const argv = ["api", `repos/o/r/contents/${words}/sk-${tail}`];

      expect(scrubGitHubCliInvocation(argv, makeIo()).refusals.map((refusal) => refusal.classes)).toEqual([
        ["vendor-key"],
      ]);
    });
  });

  it("still refuses another vendor key held in hyphenated words that start like a key", () => {
    // Assembled, as above. No 16-character run, UUID or capital.
    const argv = ["api", `repos/o/r/contents/${["sk", "docs", ["psk", "abcd-efgh-ijkl-mnop"].join("_")].join("-")}`];

    expect(scrubGitHubCliInvocation(argv, makeIo()).refusals.map((refusal) => refusal.classes)).toEqual([
      ["vendor-key"],
    ]);
  });

  it("reports every class it removed across mixed argv", () => {
    const io = makeIo({ "/tmp/r.md": `body ${SYNTHETIC_PEM}` });
    const result = scrubGitHubCliInvocation(
      ["pr", "create", "--title", "fix ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd", "--body-file", "/tmp/r.md"],
      io,
    );

    expect(result.classes).toContain("vendor-key");
    expect(result.classes).toContain("private-key-block");
  });
});

describe("gh api field names and nested file bytes (BLO-65153)", () => {
  const token = ["ghp", "S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"].join("_");
  const api = ["api", "repos/o/r/git/trees"];

  const expectRefused = (argv: string[], files: Record<string, string> = {}) => {
    const io = makeIo(files);
    const result = scrubGitHubCliInvocation(argv, io);
    expect(result.refusals.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.refusals)).not.toContain(token);
    expect(result.argv).toEqual(argv);
    expect(io.written).toEqual([]);
  };

  it.each([
    ["-f", `files[a.ts][content]=${token}`],
    ["-F", `tree[][content]=${token}`],
    ["-f", `content[]=${token}`],
  ])("refuses nested file bytes: %s %s", (flag, field) => {
    expectRefused([...api, flag, field]);
  });

  it("refuses nested file bytes read from a file", () => {
    expectRefused([...api, "-F", "files[a.ts][content]=@/tmp/a.ts"], { "/tmp/a.ts": token });
  });

  it("replays nested file bytes read from a pipe", () => {
    const io = { ...makeIo({ "/dev/fd/63": "bytes" }), isRegularFile: () => false };
    const result = scrubGitHubCliInvocation([...api, "-F", "files[a][content]=@/dev/fd/63"], io);
    expect(result.argv.at(-1)).toBe("files[a][content]=@/tmp/scrubbed-1");
    expect(io.written).toEqual(["bytes"]);
  });

  it.each([
    ["-f", `files[${token}][content]=hi`],
    ["-F", `${token}=1`],
    ["-f", `${token}[]`],
  ])("refuses a secret in a field name: %s", (flag, field) => {
    expectRefused([...api, flag, field]);
  });

  it.each([
    ["tree[].path", { tree: [{ path: token, content: "hi" }] }],
    ["a gist filename after the bytes", { files: { a: { content: "hi", filename: token } } }],
  ])("refuses to rename %s beside file bytes in an --input body", (_name, body) => {
    expectRefused([...api, "--input", "/tmp/body.json"], { "/tmp/body.json": JSON.stringify(body) });
  });

  it("refuses a secret in an --input object key beside file bytes", () => {
    const body = JSON.stringify({ files: { [token]: { content: "hi" } } });
    const argv = [...api, "--input", "/tmp/body.json"];
    expectRefused(argv, { "/tmp/body.json": body });
    const [refusal] = scrubGitHubCliInvocation(argv, makeIo({ "/tmp/body.json": body })).refusals;
    expect(refusal?.locations.map((location) => location.key)).toContain("object key");
  });

  it.each([
    ["a gist delete", { files: { [token]: null } }],
    ["a gist rename", { files: { [token]: { filename: "b.txt" } } }],
  ])("refuses a secret in an --input object key with no file bytes: %s (BLO-65499)", (_name, body) => {
    expectRefused([...api, "--input", "/tmp/body.json"], { "/tmp/body.json": JSON.stringify(body) });
  });

  it("refuses to rename a path in an --input body with no file bytes", () => {
    const body = JSON.stringify({ path: token, body: "hi" });
    expectRefused([...api, "--input", "/tmp/body.json"], { "/tmp/body.json": body });
  });

  it.each([`tree[][path]=${token}`, `files[a][filename]=${token}`])("refuses to rewrite a file name field", (field) => {
    expectRefused([...api, "-f", field]);
  });
});

// `gh` reads stdin for `variable set --env-file -`.
it.each(["--env-file=-", "--env-file -"])("reads `variable set %s` as stdin", (flag) => {
  expect(hasGitHubCliStdinTextFile(["variable", "set", ...flag.split(" ")])).toBe(true);
});
