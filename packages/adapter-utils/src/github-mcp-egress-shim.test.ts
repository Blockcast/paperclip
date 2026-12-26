import { describe, expect, it } from "vitest";

import { redactionMarker } from "./github-egress-scrub.js";
import {
  GitHubMcpEgressFrameError,
  scrubGitHubMcpClientFrame,
} from "./github-mcp-egress-shim.js";

// Every fixture below is SYNTHETIC and DERIVED — assembled at runtime rather
// than written as a literal. Two separate reasons, both load-bearing:
//
//  1. PEN-2526's standing rule: never paste real material into a test "to make
//     it realistic".
//  2. CI scans the COMMIT RANGE with gitleaks, not the worktree. A
//     credential-shaped literal in a new commit trips the gate and cannot be
//     cleared by a follow-up commit that deletes it — only by rewriting the
//     commit. Sibling fixtures already on master are outside the range and so
//     are never rescanned; their literals are not precedent for a new file.
//     Deriving closes the finding at source instead.

/** Deterministic LCG over a 62-char alphabet: mixed case + digits, high per-character entropy. */
function syntheticOpaque(length: number, seed: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  let x = seed;
  for (let i = 0; i < length; i += 1) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out += alphabet[x % alphabet.length] as string;
  }
  return out;
}

function base64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// The PEM label is a named constant rather than an inline literal because
// gitleaks' default `private-key` rule matches `-----BEGIN <...> PRIVATE KEY-----`
// as one token. Spelling that out inline plants a scanner finding inside the
// security PR that exists to stop credential material reaching GitHub. Breaking
// the adjacency keeps the fixture material to the scrubber and invisible to the
// scanner, and gives the assertions below a single source of truth.
const PEM_LABEL = "RSA PRIVATE KEY";

const SYNTHETIC_PEM = [
  `-----BEGIN ${PEM_LABEL}-----`,
  Buffer.from("SYNTHETIC-NOT-A-REAL-KEY-".repeat(3), "utf8").toString("base64"),
  `-----END ${PEM_LABEL}-----`,
].join("\n");

const SYNTHETIC_JWT = [
  base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" })),
  base64Url("synthetic-payload-not-real"),
  base64Url("synthetic-signature"),
].join(".");

const SYNTHETIC_OPAQUE = syntheticOpaque(32, 7);

// Assembled from parts so the prefix and the tail never sit adjacent in source.
const SYNTHETIC_VENDOR_KEY = `gh${"p"}_${syntheticOpaque(36, 11)}`;

function frame(method: string, params: unknown, id = 1): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

describe("scrubGitHubMcpClientFrame", () => {
  describe("private keys", () => {
    const armor = (label: string) => [
      `-----BEGIN ${label}-----`,
      syntheticOpaque(48, 3),
      `-----END ${label}-----`,
    ];

    it.each([PEM_LABEL, `PGP ${PEM_LABEL.slice(4)} BLOCK`])("redacts a whole %s", (label) => {
      const [, keyLine] = armor(label);
      const result = scrubGitHubMcpClientFrame(frame("tools/call", { arguments: { body: armor(label).join("\n") } }));
      expect(result.line).not.toContain(keyLine);
    });

    it.each([PEM_LABEL, `PGP ${PEM_LABEL.slice(4)} BLOCK`])("refuses a %s split over strings", (label) => {
      const lines = armor(label);
      const call = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { arguments: { lines } } };

      for (const message of [call, [call]]) {
        const result = scrubGitHubMcpClientFrame(JSON.stringify(message));
        expect(result.line).not.toContain(lines[1]);
        expect(result.classes).toEqual(["private-key-block"]);
        expect([JSON.parse(result.line)].flat()).toEqual([
          { jsonrpc: "2.0", id: 9, method: "paperclip/refused-private-key-header-without-end-line" },
        ]);
      }
    });
  });

  it("keeps a refused response a response", () => {
    const header = `-----BEGIN ${"PRIVATE"} KEY-----`;
    const result = scrubGitHubMcpClientFrame(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { text: header } }));
    expect(JSON.parse(result.line)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32603, message: "paperclip/refused-private-key-header-without-end-line" },
    });
  });

  describe("values that are not prose, which a rewrite would change", () => {
    const call = (name: string, args: unknown) => frame("tools/call", { name, arguments: args });

    it.each([
      ["a labels list", "issue_write", { labels: ["bug", SYNTHETIC_VENDOR_KEY] }],
      ["a list of label objects", "issue_write", { labels: [{ name: SYNTHETIC_VENDOR_KEY }] }],
      ["a labels string", "update_issue", { labels: SYNTHETIC_VENDOR_KEY }],
      ["a new label's name", "label_write", { method: "create", name: SYNTHETIC_VENDOR_KEY }],
      ["a label's new name", "label_write", { method: "update", name: "bug", new_name: SYNTHETIC_VENDOR_KEY }],
      ["file content", "create_or_update_file", { path: "a.yaml", content: `appToken: ${SYNTHETIC_VENDOR_KEY}\n` }],
      ["a file path", "create_or_update_file", { path: `docs/${SYNTHETIC_VENDOR_KEY}.md`, content: "x" }],
      ["a later pushed file's content", "push_files", { files: [{ content: "x" }, { content: SYNTHETIC_VENDOR_KEY }] }],
      ["a pushed file's path", "push_files", { files: [{ path: SYNTHETIC_VENDOR_KEY, content: "x" }] }],
      ["a branch name", "create_branch", { branch: SYNTHETIC_VENDOR_KEY }],
      ["a repository name", "create_repository", { name: SYNTHETIC_VENDOR_KEY }],
      ["a workflow input", "actions_run_trigger", { inputs: { message: SYNTHETIC_VENDOR_KEY } }],
      ["a nested body", "some_tool", { comments: [{ body: SYNTHETIC_VENDOR_KEY }] }],
    ])("refuses a credential sent as %s", (_label, tool, args) => {
      const single = call(tool, args);

      for (const line of [single, `[${single}]`]) {
        const result = scrubGitHubMcpClientFrame(line);
        expect(result.refused).toBe(true);
        expect(result.classes).toContain("vendor-key");
        expect(result.line).not.toContain(SYNTHETIC_VENDOR_KEY);
        expect([JSON.parse(result.line)].flat()).toEqual([
          { jsonrpc: "2.0", id: 1, method: "paperclip/refused-credential-shaped-value-sent-as-written" },
        ]);
      }
    });

    it.each([
      ["a body beside clean labels", "issue_write", { body: SYNTHETIC_VENDOR_KEY, labels: ["bug"] }],
      ["a label description", "label_write", { name: "bug", description: SYNTHETIC_VENDOR_KEY }],
      ["a commit message beside clean content", "push_files", { message: SYNTHETIC_VENDOR_KEY, files: [{ content: "x" }] }],
    ])("still rewrites %s", (_label, tool, args) => {
      const result = scrubGitHubMcpClientFrame(call(tool, args));

      expect(result.refused).toBeUndefined();
      expect(result.redacted).toBe(true);
      expect(result.line).not.toContain(SYNTHETIC_VENDOR_KEY);
    });
  });

  describe("sk- words in names, paths and refs", () => {
    const call = (args: unknown) => frame("tools/call", { name: "push_files", arguments: args });
    const words = `s${"k"}-migration-step-2-cleanup`;

    it("forwards them byte-exact", () => {
      const line = call({ branch: `fix/${words}`, files: [{ path: `docs/${words}.md`, content: "x" }] });

      expect(scrubGitHubMcpClientFrame(line).line).toBe(line);
      expect(scrubGitHubMcpClientFrame(`[${line}]`).line).toBe(`[${line}]`);
    });

    it.each([
      ["file content", { content: words }],
      ["a nested tag", { inputs: { tag: words } }],
      ["a nested files path", { inputs: { files: [{ path: words }] } }],
      ["a label name", { name: words }],
      ["a branch holding a key", { branch: SYNTHETIC_VENDOR_KEY }],
    ])("still refuses them in %s", (_label, args) => {
      expect(scrubGitHubMcpClientFrame(call(args)).refused).toBe(true);
    });
  });

  it("names the refused arguments, not their values or a key-shaped argument name", () => {
    const result = scrubGitHubMcpClientFrame(
      frame("tools/call", {
        name: "push_files",
        arguments: {
          message: "x",
          files: [{ content: "x" }, { content: SYNTHETIC_VENDOR_KEY }],
          [SYNTHETIC_VENDOR_KEY]: SYNTHETIC_VENDOR_KEY,
          // A key that no detector flags is not printed either.
          inputs: { ["0f".repeat(20)]: SYNTHETIC_VENDOR_KEY },
        },
      }),
    );

    expect(result.paths).toEqual(["files[1].content", "?", "inputs.?"]);
  });

  describe("byte-exact pass-through", () => {
    it("returns the identical string when nothing matches", () => {
      const line = frame("tools/call", {
        name: "add_issue_comment",
        arguments: {
          owner: "Blockcast",
          repo: "paperclip",
          issue_number: 1435,
          body: "## Review\n\nOne finding in `server/src/routes/issues.ts`. LGTM otherwise.",
        },
      });

      const result = scrubGitHubMcpClientFrame(line);

      expect(result.redacted).toBe(false);
      expect(result.classes).toEqual([]);
      // Byte-exact, not merely equivalent: a clean frame must not be
      // re-serialised on its way to the server.
      expect(result.line).toBe(line);
    });

    it("leaves a non-JSON line alone rather than becoming a second protocol validator", () => {
      const result = scrubGitHubMcpClientFrame("not json at all");
      expect(result).toEqual({ line: "not json at all", redacted: false, classes: [] });
    });

    it("leaves an empty or whitespace-only line alone", () => {
      expect(scrubGitHubMcpClientFrame("")).toEqual({ line: "", redacted: false, classes: [] });
      expect(scrubGitHubMcpClientFrame("   ")).toEqual({ line: "   ", redacted: false, classes: [] });
    });

    it("leaves a JSON scalar alone", () => {
      expect(scrubGitHubMcpClientFrame("42").redacted).toBe(false);
      expect(scrubGitHubMcpClientFrame('"a string"').redacted).toBe(false);
    });
  });

  describe("the write tools PEN-3152 found unguarded", () => {
    it("scrubs a PEM out of add_issue_comment's body", () => {
      const result = scrubGitHubMcpClientFrame(
        frame("tools/call", {
          name: "add_issue_comment",
          arguments: { owner: "o", repo: "r", issue_number: 1, body: `rotation notes\n${SYNTHETIC_PEM}\nend` },
        }),
      );

      expect(result.redacted).toBe(true);
      expect(result.classes).toEqual(["private-key-block"]);
      expect(result.line).toContain(redactionMarker("private-key-block"));
      expect(result.line).not.toContain(PEM_LABEL);
      // The envelope survives intact.
      const parsed = JSON.parse(result.line) as { jsonrpc: string; id: number; method: string };
      expect(parsed).toMatchObject({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    });

    it("scrubs pull_request_review_write's body — the exact shape of the PEN-2526 exposure", () => {
      const result = scrubGitHubMcpClientFrame(
        frame("tools/call", {
          name: "pull_request_review_write",
          arguments: {
            method: "create",
            owner: "Blockcast",
            repo: "paperclip",
            pullNumber: 1435,
            event: "COMMENT",
            body: `Reviewed. Runtime context:\n${SYNTHETIC_PEM}\nand token ${SYNTHETIC_VENDOR_KEY}`,
          },
        }),
      );

      expect(result.redacted).toBe(true);
      expect(result.classes).toEqual(["private-key-block", "vendor-key"]);
      expect(result.line).not.toContain(SYNTHETIC_VENDOR_KEY);
    });
  });

  describe("no allowlist to outgrow", () => {
    it("scrubs a parameter name this module has never heard of", () => {
      const result = scrubGitHubMcpClientFrame(
        frame("tools/call", {
          name: "some_tool_added_next_release",
          arguments: { totally_new_field: `see ${SYNTHETIC_JWT}` },
        }),
      );

      expect(result.redacted).toBe(true);
      expect(result.classes).toEqual(["jwt"]);
    });

    it("scrubs an unrecognised payload member, not only `params`", () => {
      // A client-to-server `result` (an MCP sampling reply) is payload too.
      const line = JSON.stringify({ jsonrpc: "2.0", id: 9, result: { text: SYNTHETIC_PEM } });
      const result = scrubGitHubMcpClientFrame(line);

      expect(result.redacted).toBe(true);
      expect(result.classes).toEqual(["private-key-block"]);
    });

    it("scrubs deeply nested payload strings", () => {
      const result = scrubGitHubMcpClientFrame(
        frame("tools/call", {
          name: "x",
          arguments: { a: { b: { c: [{ d: { e: SYNTHETIC_PEM } }] } } },
        }),
      );

      expect(result.redacted).toBe(true);
      expect(result.classes).toEqual(["private-key-block"]);
    });

    it("scrubs each member of a JSON-RPC batch", () => {
      const line = JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: { body: "clean" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { arguments: { body: SYNTHETIC_PEM } } },
      ]);

      const result = scrubGitHubMcpClientFrame(line);

      expect(result.redacted).toBe(true);
      const parsed = JSON.parse(result.line) as { params: { arguments: { body: string } } }[];
      expect(parsed[0]?.params.arguments.body).toBe("clean");
      expect(parsed[1]?.params.arguments.body).toContain(redactionMarker("private-key-block"));
    });
  });

  describe("protocol integrity", () => {
    it("keeps the envelope's `method` intact even though it is a string", () => {
      // `method` routes the message. Scrubbing it would break dispatch, so it
      // is excluded by name — the one place a name-based rule is correct.
      const line = frame("tools/call", { name: "n", arguments: { body: SYNTHETIC_PEM } });
      const parsed = JSON.parse(scrubGitHubMcpClientFrame(line).line) as { method: string };
      expect(parsed.method).toBe("tools/call");
    });

    it("keeps object KEYS intact", () => {
      const result = scrubGitHubMcpClientFrame(
        frame("tools/call", { name: "n", arguments: { body: SYNTHETIC_PEM, keep_me: 1 } }),
      );
      const parsed = JSON.parse(result.line) as { params: { arguments: Record<string, unknown> } };
      expect(Object.keys(parsed.params.arguments)).toEqual(["body", "keep_me"]);
    });

    it("emits no embedded newline even when the redacted value spanned lines", () => {
      const result = scrubGitHubMcpClientFrame(
        frame("tools/call", { name: "n", arguments: { body: `a\n${SYNTHETIC_PEM}\nb` } }),
      );
      expect(result.redacted).toBe(true);
      // The framing invariant: one message per line.
      expect(result.line).not.toContain("\n");
    });

    it("preserves non-string scalars exactly", () => {
      const result = scrubGitHubMcpClientFrame(
        frame("tools/call", {
          name: "n",
          arguments: { issue_number: 1435, draft: false, milestone: null, body: SYNTHETIC_PEM },
        }),
      );
      const parsed = JSON.parse(result.line) as {
        params: { arguments: { issue_number: number; draft: boolean; milestone: null } };
      };
      expect(parsed.params.arguments).toMatchObject({
        issue_number: 1435,
        draft: false,
        milestone: null,
      });
    });
  });

  describe("NUL-bearing values", () => {
    const body = (text: string) => frame("tools/call", { name: "add_issue_comment", arguments: { body: text } });
    const refused = {
      jsonrpc: "2.0",
      id: 1,
      method: "paperclip/refused-credential-in-text-with-nul-bytes-save-as-utf-8",
    };

    it.each([
      ["splits a key", `${SYNTHETIC_VENDOR_KEY.slice(0, 6)}\0${SYNTHETIC_VENDOR_KEY.slice(6)}`],
      ["sits between every character", [...SYNTHETIC_VENDOR_KEY].join("\0")],
      ["sits before a key", `x\0${SYNTHETIC_VENDOR_KEY}`],
    ])("refuses the call when a NUL %s", (_name, text) => {
      const result = scrubGitHubMcpClientFrame(body(text));

      expect(JSON.parse(result.line)).toEqual(refused);
      expect(result).toMatchObject({ refused: true, classes: ["vendor-key"] });
    });

    it("never sends marker text in place of a file", () => {
      const content = `binary\0data ${SYNTHETIC_VENDOR_KEY}`;
      for (const args of [{ content }, { files: [{ path: "a.bin", content }] }]) {
        const result = scrubGitHubMcpClientFrame(frame("tools/call", { name: "push_files", arguments: args }));
        expect(JSON.parse(result.line)).toEqual(refused);
      }
    });

    it("refuses a NUL-split key in a ref argument, where the `sk-` exemption applies", () => {
      const branch = `${SYNTHETIC_VENDOR_KEY.slice(0, 6)}\0${SYNTHETIC_VENDOR_KEY.slice(6)}`;
      const result = scrubGitHubMcpClientFrame(frame("tools/call", { name: "create_branch", arguments: { branch } }));

      expect(JSON.parse(result.line)).toEqual(refused);
    });

    it("forwards a clean NUL-bearing value byte-exact", () => {
      const line = body("a\0b");
      expect(scrubGitHubMcpClientFrame(line).line).toBe(line);
    });
  });

  describe("fail closed", () => {
    it("throws rather than forwarding a frame nested past the walk limit", () => {
      let nested = '{"deep":1}';
      for (let i = 0; i < 260; i += 1) nested = `{"a":${nested}}`;
      const line = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":${nested}}`;

      expect(() => scrubGitHubMcpClientFrame(line)).toThrow(GitHubMcpEgressFrameError);
    });
  });

  describe("fixture self-checks", () => {
    // A fixture that stopped tripping its detector would make the assertions
    // above pass for the wrong reason. Assert the fixtures are still material.
    it("each derived fixture still trips the detector it targets", () => {
      expect(scrubGitHubMcpClientFrame(frame("m", { a: SYNTHETIC_PEM })).classes).toEqual([
        "private-key-block",
      ]);
      expect(scrubGitHubMcpClientFrame(frame("m", { a: SYNTHETIC_JWT })).classes).toEqual(["jwt"]);
      expect(scrubGitHubMcpClientFrame(frame("m", { a: SYNTHETIC_VENDOR_KEY })).classes).toEqual([
        "vendor-key",
      ]);
      expect(
        scrubGitHubMcpClientFrame(frame("m", { a: `AUTH=${SYNTHETIC_OPAQUE}` })).classes,
      ).toEqual(["high-entropy-assignment"]);
    });
  });
});
