import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  appendToContainerStderr,
  classifyGitHubCliRefusal,
  formatGitHubCliRefusalNotice,
  ownStderrIsContainerStderr,
  prepareGitHubCliInvocation,
  runGitHubCliEgressRuntime,
} from "./github-cli-egress-runtime.js";
import { redactionMarker } from "./github-egress-scrub.js";

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(sourceDirectory, "../../..");
const runtimeEntryPoint = path.join(sourceDirectory, "github-cli-egress-runtime.ts");

const syntheticCredential = "ghp_S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd";

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function makeFixture(): {
  directory: string;
  target: string;
  record: string;
} {
  const directory = mkdtempSync(path.join(os.tmpdir(), "paperclip-gh-egress-runtime-"));
  temporaryDirectories.push(directory);
  const target = path.join(directory, "gh-target.mjs");
  const record = path.join(directory, "target-record.json");

  writeFileSync(
    target,
    [
      "#!/usr/bin/env node",
      'import { readFileSync, writeFileSync } from "node:fs";',
      "const argv = process.argv.slice(2);",
      'const fileFlag = argv.findIndex((arg) => arg === "--body-file" || arg === "--input");',
      "const filePath = fileFlag >= 0 ? argv[fileFlag + 1] : undefined;",
      "const inputBody = filePath && filePath !== \"-\" ? readFileSync(filePath, \"utf8\") : null;",
      'const fieldArgs = [];',
      'for (let i = 0; i < argv.length; i += 1) {',
      '  const arg = argv[i];',
      '  const match = /^(--raw-field|--field)=([\\s\\S]*)$/.exec(arg);',
      '  if (match) fieldArgs.push(match[2]);',
      '  else if (arg === "-f" || arg === "-F" || arg === "--raw-field" || arg === "--field") fieldArgs.push(argv[i + 1]);',
      '}',
      `writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, inputBody, fieldArgs }));`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  return { directory, target, record };
}

/** A target that writes the given chunks to STDERR, flushing between them so
 *  they arrive as separate reads, then exits — non-zero by default, as a refused `gh` does.
 *  Used to exercise the PEN-6243 refusal scan over real chunk boundaries. */
function makeSplittingFixture(
  chunks: readonly string[],
  exitCode = chunks.length > 0 ? 1 : 0,
): { directory: string; target: string } {
  const directory = mkdtempSync(path.join(os.tmpdir(), "paperclip-gh-egress-refusal-"));
  temporaryDirectories.push(directory);
  const target = path.join(directory, "gh-target.mjs");
  writeFileSync(
    target,
    [
      "#!/usr/bin/env node",
      `const chunks = ${JSON.stringify(chunks)};`,
      "let i = 0;",
      "const next = () => {",
      `  if (i >= chunks.length) { process.exit(${exitCode}); return; }`,
      "  process.stderr.write(chunks[i++], () => setTimeout(next, 5));",
      "};",
      "next();",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { directory, target };
}

describe("github-cli-egress-runtime", () => {
  it("rejects stdin-backed bodies at the CLI entrypoint before the target starts", () => {
    const fixture = makeFixture();

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", runtimeEntryPoint, fixture.target, "pr", "review", "123", "--body-file", "-"],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: { ...process.env, RECORD_PATH: fixture.record },
        input: `review contains ${syntheticCredential}`,
      },
    );

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("stdin-backed GitHub text/request body is disabled");
    expect(() => readFileSync(fixture.record, "utf8")).toThrow();
  });

  it("rejects gh api --input - before the target starts", () => {
    const fixture = makeFixture();

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", runtimeEntryPoint, fixture.target, "api", "repos/acme/widget/issues/7", "--input", "-"],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        input: `{"body":"comment contains ${syntheticCredential}"}`,
      },
    );

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("stdin-backed GitHub text/request body is disabled");
    expect(() => readFileSync(fixture.record, "utf8")).toThrow();
  });

  it("rejects --body-file - before the target GitHub CLI starts", () => {
    const fixture = makeFixture();

    expect(() => {
      prepareGitHubCliInvocation({
        target: fixture.target,
        argv: ["pr", "review", "123", "--body-file", "-"],
      });
    }).toThrow("stdin-backed GitHub text/request body is disabled");
    expect(() => readFileSync(fixture.record, "utf8")).toThrow();
  });

  it("rejects the fused --body-file=- form before the target starts", () => {
    const fixture = makeFixture();

    expect(() => {
      prepareGitHubCliInvocation({
        target: fixture.target,
        argv: ["pr", "review", "123", "--body-file=-"],
      });
    }).toThrow("stdin-backed GitHub text/request body is disabled");
    expect(() => readFileSync(fixture.record, "utf8")).toThrow();
  });

  it("refuses --attach before the target starts", () => {
    const fixture = makeFixture();

    expect(() => {
      prepareGitHubCliInvocation({
        target: fixture.target,
        argv: ["pr", "review", "123", "--comment", "--attach=./shot.png#alt"],
      });
    }).toThrow("--attach is disabled");
    expect(() => readFileSync(fixture.record, "utf8")).toThrow();
  });

  it("rejects a typed gh api field that reads its value from stdin", () => {
    const fixture = makeFixture();

    expect(() => {
      prepareGitHubCliInvocation({
        target: fixture.target,
        argv: ["api", "repos/acme/widget/issues/7/comments", "--field", "body=@-"],
      });
    }).toThrow("stdin-backed GitHub text/request body is disabled");
    expect(() => readFileSync(fixture.record, "utf8")).toThrow();
  });

  it("refuses a credential-shaped repository blob before the target starts", () => {
    // BLO-33171. Same fail-closed shape as the stdin rejection above: gh never
    // runs, so no corrupted blob can reach GitHub.
    const fixture = makeFixture();

    const result = spawnSync(
      process.execPath,
      [
        "--import", "tsx", runtimeEntryPoint, fixture.target,
        "api", "repos/acme/widget/git/blobs",
        "-f", `content=const FIXTURES = ["${syntheticCredential}"];`,
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.stderr).toContain("`content`");
    expect(result.stderr).toContain("vendor-key");
    expect(() => readFileSync(fixture.record, "utf8")).toThrow();
  });

  it("names no line inside a refused environment dump, and says why", () => {
    // A region class has no line attribution: re-scanning a line inside the
    // dump on its own would echo the short assignment the dump rule exists to
    // catch into stderr and from there into run logs.
    const fixture = makeFixture();
    const shortSecret = "s3cretpw";
    const dump = [
      "HOME=/root",
      `TOKEN=${syntheticCredential} DB_PASS=${shortSecret}`,
      "PATH=/usr/bin",
      "LANG=C",
      "SHELL=/bin/sh",
    ].join("\n");

    const result = spawnSync(
      process.execPath,
      [
        "--import", "tsx", runtimeEntryPoint, fixture.target,
        "api", "repos/acme/widget/git/blobs", "-f", `content=${dump}`,
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("environment-dump");
    expect(result.stderr).toContain("no per-line location is reported");
    expect(result.stderr).not.toContain(shortSecret);
    expect(() => readFileSync(fixture.record, "utf8")).toThrow();
  });

  it("passes a clean repository blob through to the target byte-exact", () => {
    const fixture = makeFixture();
    const source = 'export const VERSION = "1.2.3";\n';

    const result = spawnSync(
      process.execPath,
      [
        "--import", "tsx", runtimeEntryPoint, fixture.target,
        "api", "repos/acme/widget/git/blobs", "-f", `content=${source}`,
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(0);
    const recorded = JSON.parse(readFileSync(fixture.record, "utf8")) as {
      fieldArgs: string[];
    };
    expect(recorded.fieldArgs).toContain(`content=${source}`);
  });

  it("still scrubs a prose comment body reaching the same target", () => {
    const fixture = makeFixture();

    const result = spawnSync(
      process.execPath,
      [
        "--import", "tsx", runtimeEntryPoint, fixture.target,
        "api", "repos/acme/widget/issues/7/comments", "-f", `body=leak ${syntheticCredential}`,
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(0);
    const recorded = JSON.parse(readFileSync(fixture.record, "utf8")) as {
      fieldArgs: string[];
    };
    expect(recorded.fieldArgs.join("\n")).toContain(
      redactionMarker("vendor-key"),
    );
    expect(recorded.fieldArgs.join("\n")).not.toContain(syntheticCredential);
  });

  it.each([
    ["issue", "--remove-assignee", "--"],
    ["issue", "--remove-assignee", "-b"],
    ["pr", "--add-reviewer", "--"],
    ["issue", "--a-flag-added-later", "--"],
  ])("reads the body after %s edit %s %s", (kind, flag, value) => {
    const fixture = makeFixture();
    const argv = [kind, "edit", "1", flag, value, "--body", `leak ${syntheticCredential}`];

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", runtimeEntryPoint, fixture.target, ...argv],
      { cwd: repositoryRoot, encoding: "utf8" },
    );

    expect(result.status).toBe(0);
    const recorded = JSON.parse(readFileSync(fixture.record, "utf8")) as { argv: string[] };
    expect(recorded.argv.join("\n")).not.toContain(syntheticCredential);
    expect(() =>
      prepareGitHubCliInvocation({
        target: fixture.target,
        argv: [kind, "edit", "1", flag, value, "--body-file", "-"],
      }),
    ).toThrow("stdin-backed GitHub text/request body is disabled");
  });

  it("scrubs a file-backed body before the target GitHub CLI reads it", () => {
    const fixture = makeFixture();
    const bodyPath = path.join(fixture.directory, "review.md");
    writeFileSync(bodyPath, `review text\n${syntheticCredential}\n`);

    return runGitHubCliEgressRuntime({ target: fixture.target, argv: ["pr", "review", "123", "--body-file", bodyPath] })
      .then((exitCode) => {
        expect(exitCode).toBe(0);

        const recorded = JSON.parse(readFileSync(fixture.record, "utf8")) as {
          argv: string[];
          inputBody: string | null;
          fieldArgs: string[];
        };
        expect(recorded.argv.slice(0, 4)).toEqual(["pr", "review", "123", "--body-file"]);
        expect(recorded.argv[4]).not.toBe(bodyPath);
        expect(recorded.inputBody).toContain("review text");
        expect(recorded.inputBody).not.toContain(syntheticCredential);
      });
  });

  it("scrubs generic gh api input and field values before the target reads them", () => {
    const fixture = makeFixture();
    const requestPath = path.join(fixture.directory, "request.json");
    writeFileSync(requestPath, `{"body":"issue comment ${syntheticCredential}"}`);

    return runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: [
        "api",
        "repos/acme/widget/issues/7/comments",
        "--input",
        requestPath,
        "-f",
        `body=short inline comment ${syntheticCredential}`,
        "--raw-field",
        `body=inline comment ${syntheticCredential}`,
        "--field",
        `issue[body]=typed comment ${syntheticCredential}`,
      ],
    }).then((exitCode) => {
      expect(exitCode).toBe(0);

      const recorded = JSON.parse(readFileSync(fixture.record, "utf8")) as {
        argv: string[];
        inputBody: string | null;
        fieldArgs: string[];
      };
      expect(recorded.argv).toContain("api");
      expect(recorded.argv).toContain("--input");
      expect(recorded.argv[recorded.argv.indexOf("--input") + 1]).not.toBe(requestPath);
      expect(recorded.inputBody).toContain("issue comment");
      expect(recorded.inputBody).not.toContain(syntheticCredential);
      expect(recorded.fieldArgs).toHaveLength(3);
      expect(recorded.fieldArgs.every((value) => !value.includes(syntheticCredential))).toBe(true);
    });
  });
});

describe("PEN-5734: a rewrite is announced, never silent", () => {
  /**
   * The defect this block pins, stated as the measurement that found it.
   *
   * On 2026-11-06 a `gh pr edit --body-file` carrying a force-push recipe ran,
   * exited 0, and printed NOTHING on either stream — while the body GitHub
   * then served back had the author's text replaced in place by a redaction
   * marker. Nothing in the tool result, the exit code, or the output
   * distinguished that from a clean write. The only reason anyone noticed was
   * that the author happened to read the artifact back.
   *
   * That is strictly worse than the refusal every other door in this family
   * performs: a refusal fails closed and tells you, whereas this published a
   * corrupted instruction and reported success, on a WRITE path, where the
   * corrupted text becomes the artifact other agents and humans then execute.
   */
  const opaqueValue = ["xJ9vQ2mTzR4pLw8", "KdH3NbYcF6sEa0UgV"].join("");
  const assignment = ["SOME_UNENUMERATED_NAME", opaqueValue].join("=");

  function captureNotices(argv: string[], io?: { readText(p: string): string }) {
    const notices: string[] = [];
    const result = prepareGitHubCliInvocation({
      target: "/usr/bin/gh",
      argv,
      io: { notify: (message) => notices.push(message) },
      ...(io ?? {}),
    });
    return { notices, result };
  }

  it("announces an inline --body rewrite", () => {
    const { notices, result } = captureNotices([
      "issue",
      "comment",
      "1435",
      "--body",
      `before\n${assignment}\nafter`,
    ]);

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("REWROTE outbound text");
    // Names the FIELD, so a caller knows which of several values moved.
    expect(notices[0]).toContain("`--body`");
    expect(notices[0]).toContain("high-entropy-assignment");
    // Names the SPAN: the 1-based line within the value that fired.
    expect(notices[0]).toContain("2: ");
    // The argv really was rewritten — the notice is not decorative.
    expect(result.argv.join(" ")).not.toContain(opaqueValue);
  });

  it("announces a --body-file rewrite and names the file", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "paperclip-gh-egress-rewrite-"));
    temporaryDirectories.push(directory);
    const bodyPath = path.join(directory, "body.md");
    writeFileSync(bodyPath, `line one\n${assignment}\nline three\n`);

    const { notices, result } = captureNotices(["pr", "edit", "3055", "--body-file", bodyPath]);

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("`--body-file`");
    expect(notices[0]).toContain(bodyPath);
    expect(notices[0]).toContain("2: ");
    // gh is handed a different file, and that file carries the marker.
    const rewrittenPath = result.argv[result.argv.length - 1] as string;
    expect(rewrittenPath).not.toBe(bodyPath);
    expect(readFileSync(rewrittenPath, "utf8")).toContain(
      redactionMarker("high-entropy-assignment"),
    );
    if (result.temporaryDirectory) rmSync(result.temporaryDirectory, { recursive: true, force: true });
  });

  it("never echoes the material it removed", () => {
    // The excerpt is the SCRUBBED line. Echoing the raw match would send the
    // material into agent stderr and from there into run logs and whatever the
    // agent pastes when it reports — PEN-2526's shape, reached from inside the
    // control built to prevent it.
    const { notices } = captureNotices([
      "issue",
      "comment",
      "1435",
      "--body",
      `token ${syntheticCredential}`,
    ]);

    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toContain(syntheticCredential);
    expect(notices[0]).toContain("vendor-key");
  });

  it("says nothing when the payload passes through byte-exact", () => {
    // The notice has to stay rare enough to mean something. A clean call must
    // be silent, or the signal is noise and the next reader filters it out.
    const { notices, result } = captureNotices([
      "issue",
      "comment",
      "1435",
      "--body",
      "## Review\n\nOne finding in `server/src/routes/issues.ts`. LGTM otherwise.",
    ]);

    expect(notices).toEqual([]);
    expect(result.rewrites).toEqual([]);
    expect(result.argv).toContain("## Review\n\nOne finding in `server/src/routes/issues.ts`. LGTM otherwise.");
  });

  it("is silent on the force-push recipe that provoked the row", () => {
    // Both halves of the fix in one assertion: the mandated form is no longer
    // rewritten, so there is nothing to announce.
    const branch = ["chore", "/", "PEN-5215-lock-holder-notes-and-render-guards"].join("");
    // paperclip:allow-git-push: fixture text only — a recipe STRING handed to the egress runtime as input to assert it is NOT rewritten. Never executed; no remote is contacted.
    const recipe = `git push ${["--force-with-lease", `${branch}:ff113077`].join("=")}`;

    const { notices, result } = captureNotices(["pr", "edit", "3055", "--body", recipe]);

    expect(notices).toEqual([]);
    expect(result.argv).toContain(recipe);
  });

  it("reports every rewritten value, not just the first", () => {
    const { notices } = captureNotices([
      "issue",
      "comment",
      "1435",
      "--title",
      `t ${syntheticCredential}`,
      "--body",
      `b ${assignment}`,
    ]);

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("`--title`");
    expect(notices[0]).toContain("`--body`");
  });

  it("keeps the notice OFF the refusal path, which still fails closed", () => {
    // A repository-content field is refused rather than rewritten, and the two
    // dispositions must not blur: a refusal that also printed "REWROTE" would
    // tell the author their bytes were published when they were not.
    expect(() =>
      prepareGitHubCliInvocation({
        target: "/usr/bin/gh",
        argv: ["api", "repos/o/r/contents/f", "-f", `content=${syntheticCredential}`],
        io: {
          notify: () => {
            throw new Error("a refusal must not emit a rewrite notice");
          },
        },
      }),
    ).toThrow(/refusing to rewrite GitHub repository content/);
  });

  it("tells the author to change a refused name or URL", () => {
    expect(() =>
      prepareGitHubCliInvocation({
        target: "/usr/bin/gh",
        argv: ["api", `repos/o/r/contents/${syntheticCredential}`],
      }),
    ).toThrow(/refusing to send a GitHub name or URL[\s\S]*Change the name or URL/);
  });
});
describe("PEN-6243: a seat's rate-limit refusal is counted, and nothing else is", () => {
  // The classifier is the whole discrimination, so it is tested directly:
  // a spawn test can only ever show that SOME path fired.
  it("classifies a primary installation rate-limit refusal", () => {
    const stderr =
      "gh: API rate limit exceeded for installation ID 138085375. " +
      "(HTTP 403)\n";
    expect(classifyGitHubCliRefusal(stderr)).toBe("rate_limit");
    expect(formatGitHubCliRefusalNotice("rate_limit", stderr)).toBe(
      "[paperclip] github-egress-refusal reason=rate_limit installation=138085375",
    );
  });

  it("classifies a secondary rate-limit refusal, which names no installation", () => {
    const stderr =
      "gh: You have exceeded a secondary rate limit. " +
      "Please wait a few minutes before you try again.\n";
    expect(classifyGitHubCliRefusal(stderr)).toBe("secondary_rate_limit");
    expect(formatGitHubCliRefusalNotice("secondary_rate_limit", stderr)).toBe(
      "[paperclip] github-egress-refusal reason=secondary_rate_limit installation=unknown",
    );
  });

  // The discipline DEFINITE_ABSENCE_PATTERN states: anything indeterminate
  // falls through uncounted. These are the refusals that are NOT budget ones,
  // and counting any of them would make the series invent blocked work.
  it.each([
    ["a bare 403, which is an authorization failure far more often", "gh: HTTP 403: Resource not accessible by integration\n"],
    ["a 404", "gh: Not Found (HTTP 404)\n"],
    ["a 5xx", "gh: HTTP 502: Bad gateway\n"],
    ["a DNS failure", "gh: Get \"https://api.github.com\": dial tcp: lookup api.github.com: no such host\n"],
    ["an auth prompt", "gh: To get started with GitHub CLI, please run: gh auth login\n"],
    ["empty stderr", ""],
  ])("does not count %s", (_label, stderr) => {
    expect(classifyGitHubCliRefusal(stderr)).toBeNull();
  });

  it("counts a refusal split across two stderr chunks", async () => {
    const fixture = makeSplittingFixture([
      "gh: API rate limit exce",
      "eded for installation ID 138085375.\n",
    ]);
    const notices: string[] = [];
    await runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: ["api", "/rate_limit"],
      io: { notify: (message) => notices.push(message) },
    });
    expect(notices).toEqual([
      "[paperclip] github-egress-refusal reason=rate_limit installation=138085375",
    ]);
  });

  it("emits ONE line even when gh prints the refusal on every retry", async () => {
    const line = "gh: API rate limit exceeded for installation ID 138085375.\n";
    const fixture = makeSplittingFixture([line, line, line]);
    const notices: string[] = [];
    await runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: ["api", "/rate_limit"],
      io: { notify: (message) => notices.push(message) },
    });
    expect(notices).toHaveLength(1);
  });

  it("re-emits the target's stderr byte-exact, refusal or not", async () => {
    const payload = "gh: API rate limit exceeded for installation ID 138085375.\nsecond line\n";
    const fixture = makeSplittingFixture([payload]);
    const captured: Buffer[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
      captured.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    try {
      await runGitHubCliEgressRuntime({
        target: fixture.target,
        argv: ["api", "/rate_limit"],
        io: { notify: () => {} },
      });
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (process.stderr as any).write = realWrite;
    }
    expect(Buffer.concat(captured).toString("utf8")).toBe(payload);
  });

  it.each([
    ["counts GraphQL's \"already exceeded\" wording on a failed call (BLO-64658)", "already exceeded", 1, 1],
    ["does not count the phrase echoed by a successful call (BLO-64658)", "exceeded", 0, 0],
  ])("%s", async (_label, wording, exitCode, expected) => {
    const fixture = makeSplittingFixture([`GraphQL: API rate limit ${wording} for user ID 1.\n`], exitCode);
    const notices: string[] = [];
    const published: string[] = [];
    await expect(
      runGitHubCliEgressRuntime({
        target: fixture.target,
        argv: ["api", "graphql"],
        io: {
          notify: (message) => notices.push(message),
          publishToCollectedStream: (message) => published.push(message),
        },
      }),
    ).resolves.toBe(exitCode);
    const notice = "[paperclip] github-egress-refusal reason=rate_limit installation=unknown";
    expect(notices).toEqual(Array(expected).fill(notice));
    expect(published).toEqual(notices);
  });

  it("says nothing on a call the target completes cleanly", async () => {
    const fixture = makeSplittingFixture([]);
    const notices: string[] = [];
    await runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: ["api", "/rate_limit"],
      io: { notify: (message) => notices.push(message) },
    });
    expect(notices).toEqual([]);
  });

  it("counts each invocation once, with a constant line the caller never sees (BLO-64503)", async () => {
    const fixture = makeSplittingFixture([]);
    const notices: string[] = [];
    const counted: string[] = [];
    // Not the broker (the package default), and no socket, so nothing reaches a live one.
    vi.stubEnv("PAPERCLIP_GITHUB_BROKER_ROLE", "");
    vi.stubEnv("PAPERCLIP_GITHUB_BROKER_SOCKET", "");
    try {
      await runGitHubCliEgressRuntime({
        target: fixture.target,
        argv: ["api", "repos/Blockcast/onprem-k8s/pulls"],
        io: { notify: (message) => notices.push(message), countCall: (message) => counted.push(message) },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(counted).toEqual(["[paperclip] github-cli-call"]);
    expect(notices).toEqual([]);
  });

  it("leaves the count to the client when it is the broker (BLO-64503)", async () => {
    const fixture = makeSplittingFixture([]);
    const counted: string[] = [];
    vi.stubEnv("PAPERCLIP_GITHUB_BROKER_ROLE", "server");
    try {
      await runGitHubCliEgressRuntime({
        target: fixture.target,
        argv: ["api", "/rate_limit"],
        io: { notify: () => {}, countCall: (message) => counted.push(message) },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(counted).toEqual([]);
  });

  it("returns at once when the container's stderr pipe is full (BLO-64503)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "gh-full-pipe-"));
    const fifo = path.join(dir, "stderr");
    execFileSync("mkfifo", [fifo]);
    const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    for (const size of [4096, 1]) {
      try {
        for (;;) writeSync(fd, Buffer.alloc(size));
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("EAGAIN");
      }
    }
    // Drains after 2s, so a blocking write fails the timing assertion instead of hanging the run.
    const drain = spawn("sh", ["-c", 'sleep 2; exec cat "$1" >/dev/null', "sh", fifo]);
    try {
      const started = Date.now();
      appendToContainerStderr("[paperclip] github-cli-call", fifo);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      drain.kill("SIGKILL");
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries no argv, repository or payload in the notice", () => {
    const stderr = "gh: API rate limit exceeded for installation ID 138085375.\n";
    const notice = formatGitHubCliRefusalNotice("rate_limit", stderr);
    expect(notice).not.toMatch(/Blockcast|repos|pulls|ghp_|Bearer/);
    expect(notice.split(/\s+/)).toHaveLength(4);
  });
});
describe("PEN-6243: the counted notice reaches the LOG COLLECTOR, not just the caller", () => {
  // `console.error` goes to THIS process's stderr, and under the agent
  // harness's Bash tool that is a file on the run's scratch volume — so the
  // counter built on this line read zero while the line was being emitted
  // correctly. These pin the second, collected copy.

  const REFUSAL = "gh: API rate limit exceeded for installation ID 138085375.\n";
  const NOTICE = "[paperclip] github-egress-refusal reason=rate_limit installation=138085375";

  describe("ownStderrIsContainerStderr", () => {
    // Three-valued, and the `null` arm is the one that matters: an unknown
    // must publish NOTHING, because a second copy of a counted line inflates
    // the series where a missing one merely under-reports.
    it("is true when our stderr already IS the container's", () => {
      expect(ownStderrIsContainerStderr(() => "pipe:[851466819]")).toBe(true);
    });

    it("is false when our stderr is somewhere else", () => {
      const links: Record<string, string> = {
        "/proc/self/fd/2": "/runtime-cache/t/abc/tasks/xyz.output",
        "/proc/1/fd/2": "pipe:[851466819]",
      };
      expect(ownStderrIsContainerStderr((filePath) => links[filePath] ?? "")).toBe(false);
    });

    it("is null when the question cannot be answered, rather than guessing", () => {
      expect(
        ownStderrIsContainerStderr(() => {
          throw new Error("ENOENT: no /proc on this platform");
        }),
      ).toBeNull();
    });
  });

  it("publishes the SAME line to the collector that the caller was notified of", async () => {
    const fixture = makeSplittingFixture([REFUSAL]);
    const notices: string[] = [];
    const published: string[] = [];
    await runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: ["api", "/rate_limit"],
      io: {
        notify: (message) => notices.push(message),
        publishToCollectedStream: (message) => published.push(message),
      },
    });
    expect(notices).toEqual([NOTICE]);
    // Same bytes: a collector-side counter and a caller-side reader must not
    // be able to disagree about what was refused.
    expect(published).toEqual(notices);
  });

  it("publishes ONCE even when gh prints the refusal on every retry", async () => {
    const fixture = makeSplittingFixture([REFUSAL, REFUSAL, REFUSAL]);
    const published: string[] = [];
    await runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: ["api", "/rate_limit"],
      io: {
        notify: () => {},
        publishToCollectedStream: (message) => published.push(message),
      },
    });
    // The series counts this line, so a second copy would be a second
    // refusal that never happened.
    expect(published).toHaveLength(1);
  });

  it("publishes nothing when the stderr was not a refusal", async () => {
    const fixture = makeSplittingFixture(["gh: HTTP 403: Resource not accessible by integration\n"]);
    const published: string[] = [];
    await runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: ["api", "/rate_limit"],
      io: {
        notify: () => {},
        publishToCollectedStream: (message) => published.push(message),
      },
    });
    expect(published).toEqual([]);
  });

  it("does not throw when an injected io omits the collector half", async () => {
    // The optional method is on the path EVERY seat's `gh` takes, so a caller
    // that predates it must keep working rather than crashing the wrapper.
    const fixture = makeSplittingFixture([REFUSAL]);
    const notices: string[] = [];
    await expect(
      runGitHubCliEgressRuntime({
        target: fixture.target,
        argv: ["api", "/rate_limit"],
        io: { notify: (message) => notices.push(message) },
      }),
    ).resolves.toBeTypeOf("number");
    expect(notices).toEqual([NOTICE]);
  });

  const tail = syntheticCredential.slice(1);
  it.each([
    ["an escaped newline before the value", `{"body":"line\\n${syntheticCredential}"}`],
    ["a unicode escape", `{"body":"\\u0067${tail}"}`],
    ["an escaped key", `{"\\u0067${tail}":1}`],
    ["a block comment", `{/* c */"body":"\\u0067${tail}"}`],
    ["an unterminated comment", `{"body":"\\u0067${tail}"} /* c`],
    ["a line comment", `// c\n{"body":"\\u0067${tail}"}`],
    ["a comment beside file content", `{"content":"aGk=","message":"ok"} /* ${syntheticCredential} */`],
  ])("scrubs a gh api --input body with %s", async (_shape, body) => {
    const fixture = makeFixture();
    const requestPath = path.join(fixture.directory, "request.json");
    writeFileSync(requestPath, body);

    const exitCode = await runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: ["api", "repos/acme/widget/issues/7/comments", "--input", requestPath],
    });

    expect(exitCode).toBe(0);
    const recorded = JSON.parse(readFileSync(fixture.record, "utf8")) as { inputBody: string };
    expect(recorded.inputBody).not.toContain(syntheticCredential.slice(4));
  });

  const runInput = async (body: string) => {
    const fixture = makeFixture();
    const requestPath = path.join(fixture.directory, "request.json");
    writeFileSync(requestPath, body);
    await runGitHubCliEgressRuntime({
      target: fixture.target,
      argv: ["api", "repos/acme/widget/issues/7/comments", "--input", requestPath],
    });
    return (JSON.parse(readFileSync(fixture.record, "utf8")) as { inputBody: string }).inputBody;
  };

  it.each([
    ["a missing closing brace", `{"body":"line\\n${syntheticCredential}"`],
    ["a comment that swallows the brace", `{"body":"line\\n${syntheticCredential}" /* c }`],
    ["a form feed as whitespace", `{\f"body":"line\\n${syntheticCredential}"}`],
  ])("refuses a gh api --input body with %s", async (_shape, body) => {
    await expect(runInput(body)).rejects.toThrow("does not parse");
  });

  // Built at runtime so no key literal sits in the repository.
  const pemEdge = (edge: string) => `-----${edge} ${"PRIVATE"} KEY-----`;
  const keyLine = "MIIE".repeat(8);
  const splitLines = [pemEdge("BEGIN"), keyLine, pemEdge("END")];
  it.each([
    ["line by line", { lines: splitLines }],
    ["beside file content", { content: "", lines: splitLines }],
    ["after a foreign end line", { lines: [`${pemEdge("BEGIN")}\n-----END CERTIFICATE-----`, keyLine] }],
    ["after a second header", { lines: [`${pemEdge("BEGIN")}\n${pemEdge("END")}\n${pemEdge("BEGIN")}`, keyLine] }],
  ])("refuses a private key split %s", async (_shape, body) => {
    await expect(runInput(JSON.stringify(body))).rejects.toThrow("no private-key end line");
  });

  it.each([
    ["an --input content value", () => runInput(JSON.stringify({ content: pemEdge("BEGIN") }))],
    ["a content field", () => {
      const fixture = makeFixture();
      const argv = ["api", "repos/acme/widget/x", "-f", `content=${pemEdge("BEGIN")}`];
      return runGitHubCliEgressRuntime({ target: fixture.target, argv });
    }],
  ])("refuses a header in %s as repository content", async (_shape, call) => {
    await expect(call()).rejects.toThrow("refusing to rewrite GitHub repository content");
  });

  // 2^53 + 1, written as text because a number literal would already be rounded.
  const big = "9007199254740993";
  it.each([
    ["a redacted value", `{"client_payload":{"id":${big}},"body":"${syntheticCredential}"}`],
    ["a comment beside file content", `/* c */{"content":"aGk=","id":${big}}`],
  ])("refuses to round a large integer when rewriting for %s", async (_shape, body) => {
    await expect(runInput(body)).rejects.toThrow("would round it");
  });

  it.each(["0.1000000000000000055", "3.141592653589793238", "1e400"])(
    "refuses to rewrite a body holding the unrepresentable number %s",
    async (literal) => {
      await expect(runInput(`{"ratio":${literal},"body":"${syntheticCredential}"}`)).rejects.toThrow("would round it");
    },
  );

  it("rewrites a body whose numbers are only spelled differently", async () => {
    const sent = await runInput(`{"n":[1.50,1E2,-0.0,0.1,9007199254740991],"body":"${syntheticCredential}"}`);
    expect(JSON.parse(sent).n).toEqual([1.5, 100, 0, 0.1, 9007199254740991]);
    expect(sent).not.toContain(syntheticCredential);
  });

  it("sends a large integer untouched when nothing is rewritten", async () => {
    const body = `{"id":${big},"body":"ok"}`;
    expect(await runInput(body)).toBe(body);
  });

  const pgpLines = splitLines.map((line) => line.replace(`${"PRIVATE"} KEY`, `PGP ${"PRIVATE"} KEY BLOCK`));
  it.each([
    ["PEM", splitLines],
    ["PGP armor", pgpLines],
  ])("refuses a %s key split over gh api fields", async (_kind, lines) => {
    const fixture = makeFixture();
    const filePath = path.join(fixture.directory, "line.txt");
    writeFileSync(filePath, lines[0] as string);
    for (const fields of [
      lines.flatMap((line) => ["-f", `lines[]=${line}`]),
      ["-F", `lines[]=@${filePath}`, "-F", `lines[]=${keyLine}`],
    ]) {
      await expect(
        runGitHubCliEgressRuntime({ target: fixture.target, argv: ["api", "repos/acme/widget/x", ...fields] }),
      ).rejects.toThrow("no private-key end line");
    }
    expect(existsSync(fixture.record)).toBe(false);
  });

  it("redacts a PGP private key held whole in one value", async () => {
    const sent = await runInput(JSON.stringify({ body: pgpLines.join("\n") }));
    expect(sent).not.toContain(keyLine);
  });

  it("redacts a private key held whole in one value", async () => {
    const sent = await runInput(JSON.stringify({ body: splitLines.join("\n") }));
    expect(sent).not.toContain(keyLine);
  });

  const other = `${syntheticCredential.slice(0, -1)}e`;
  it("keeps both of two object keys that redact to one marker", async () => {
    const sent = await runInput(`/* c */{"inputs":{"${syntheticCredential}":{"n":1},"${other}":{"n":2}}}`);
    expect(sent).not.toContain(syntheticCredential.slice(4, -1));
    expect(Object.values((JSON.parse(sent) as { inputs: object }).inputs)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("refuses, not renames, a matching object key beside file content", async () => {
    await expect(runInput(`/* c */{"files":{"${syntheticCredential}":{"content":"aGk="}}}`)).rejects.toThrow(
      "refusing to rewrite GitHub repository content",
    );
  });

  it("refuses a key beside file content that only matches with its NULs removed", async () => {
    const split = `${syntheticCredential.slice(0, 10)}\\u0000${syntheticCredential.slice(10)}`;
    await expect(runInput(`/* c */{"files":{"${split}":{"content":"aGk="}}}`)).rejects.toThrow(
      "refusing to rewrite GitHub repository content",
    );
  });

  const clean = { homepage: "http://localhost:3000", email: "dev@example.com" };
  // Built at runtime so no digest literal sits in the repository.
  const digest = "0123456789abcdef".repeat(4);
  it.each([
    ["compact clean fields", JSON.stringify(clean)],
    ["a digest after an escaped newline", JSON.stringify({ body: `image\nsha256=${digest}` })],
  ])("sends a gh api --input body with %s as written", async (_shape, body) => {
    expect(await runInput(body)).toBe(body);
  });

  it("still scrubs a value that a duplicate key hides from the parser", async () => {
    const sent = await runInput(`{"body":"${syntheticCredential}","body":"ok"}`);
    expect(sent).not.toContain(syntheticCredential.slice(4));
  });

  it("drops a hidden duplicate value that fires only once decoded", async () => {
    const sent = await runInput(`{"body":"x\\n${syntheticCredential}","body":"ok"}`);
    expect(sent).toBe(`{"body":"ok"}`);
  });

  it("handles a long run of zeros in a number in linear time", async () => {
    const body = `{"n":1${"0".repeat(200_000)}1,"body":"ok"}`;
    expect(await runInput(body)).toBe(body);
  });

  it("leaves clean fields alone", async () => {
    const body = JSON.stringify(clean, null, 2);
    expect(await runInput(body)).toBe(body);
    const sent = await runInput(JSON.stringify({ ...clean, body: syntheticCredential }, null, 2));
    expect(JSON.parse(sent)).toMatchObject(clean);
    expect(sent).not.toContain(syntheticCredential);
  });
});

// Grouped, attached and reordered spellings, run through the real entry point.
describe("gh argv spellings (BLO-64621)", () => {
  function run(
    args: (directory: string) => string[],
    options: { file?: string; input?: string; piped?: string; redirect?: boolean; rewriteDuringLookup?: string } = {},
  ) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "paperclip-gh-argv-"));
    temporaryDirectories.push(directory);
    const target = path.join(directory, "gh-target.mjs");
    const record = path.join(directory, "seen.txt");
    // What GitHub would receive: argv, plus every file argv names.
    writeFileSync(
      target,
      [
        "#!/usr/bin/env node",
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        // The guard's commit lookup; lets a test change body.md between the two reads.
        `if (argv[1]?.includes("/commits/")) { writeFileSync(${JSON.stringify(path.join(directory, "body.md"))}, ${JSON.stringify(options.rewriteDuringLookup ?? "")}); console.log("sha"); process.exit(0); }`,
        'const files = argv.map((a) => a.replace(/^(-[A-Za-z]+(?=\\/)|[^=]*=@)/, "")).filter((a) => a.startsWith("/") && existsSync(a));',
        `writeFileSync(${JSON.stringify(record)}, [...argv, ...files.map((f) => readFileSync(f, "utf8"))].join("\\n"));`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(path.join(directory, "body.md"), options.file ?? "");
    const command = [process.execPath, "--import", "tsx", runtimeEntryPoint, target, ...args(directory)];
    // A real shell pipe: spawnSync's own `input` is a socket, which /dev/stdin cannot reopen.
    const [program, ...rest] = options.redirect
      ? ["sh", "-c", '"$@" < "$0"', path.join(directory, "body.md"), ...command]
      : options.piped === undefined
        ? command
        : ["sh", "-c", 'printf "$0" | "$@"', options.piped, ...command];
    const result = spawnSync(program as string, rest, { cwd: repositoryRoot, encoding: "utf8", input: options.input });
    let seen: string | null = null;
    try {
      seen = readFileSync(record, "utf8");
    } catch {
      // gh was never started.
    }
    return { status: result.status, stderr: result.stderr, seen };
  }

  it.each([
    "pr comment 1 -F-",
    "pr comment 1 -F -",
    "pr comment 1 -F=-",
    "pr comment 1 -wF-",
    "pr comment 1 --body-file=-",
    "issue create -t x -F-",
    "pr create -t x -F-",
    "agent-task create --from-file -",
    "agent-task create --from-file=-",
    "agent-task create -F -",
    "pr create -t x -fF-",
    "pr review 1 --approve -F-",
    "pr review 1 -aF -",
    "pr merge 1 -sF-",
    "release create v1 -F-",
    "release new v1 -dF -",
    "api repos/o/r/issues -Fbody=@-",
    "api repos/o/r/issues -iF body=@-",
    "api repos/o/r/issues --input -",
    "workflow run x.yml --json",
  ])("refuses stdin text: gh %s", (command) => {
    const result = run(() => command.split(" "), { input: syntheticCredential });

    expect(result.stderr).toMatch(/stdin-backed/);
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  const body = (directory: string) => path.join(directory, "body.md");

  // `-F` is a body file here, however much the name looks like a typed field.
  it("reads and scrubs a -F body file whose name contains =", () => {
    // A relative name, so it has the `key=value` shape; under node_modules so a killed run leaves git clean.
    const directory = mkdtempSync(path.join(repositoryRoot, "node_modules", "run=1-"));
    temporaryDirectories.push(directory);
    const file = path.join(directory, "body.md");
    writeFileSync(file, `text ${syntheticCredential}`);
    const result = run(() => ["pr", "comment", "1", "-F", path.relative(repositoryRoot, file)]);

    expect(result.status).toBe(0);
    expect(result.seen).toContain(redactionMarker("vendor-key"));
    expect(result.seen).not.toContain(syntheticCredential);
  });

  it.each<[string, (directory: string) => string[]]>([
    ["-F file", (d) => ["pr", "comment", "1", "-F", body(d)]],
    ["-Ffile", (d) => ["pr", "comment", "1", `-F${body(d)}`]],
    ["-cF file", (d) => ["pr", "review", "1", "-cF", body(d)]],
    ["notes -F file", (d) => ["release", "create", "v1", "-F", body(d)]],
    ["-cbTEXT", () => ["pr", "review", "1", `-cb${syntheticCredential}`]],
    ["flag before subcommand", () => ["pr", "-R", "o/r", "review", "1", "-b", syntheticCredential]],
    ["merge -m is a switch", () => ["pr", "merge", "1", "-m", "-b", syntheticCredential]],
    ["release -n", () => ["release", "create", "v1", "-n", syntheticCredential]],
    ["full api URL", () => ["api", "https://api.github.com/repos/o/r/pulls/1/reviews", "-f", `body=${syntheticCredential}`]],
    ["issue close -c", () => ["issue", "close", "5", "-c", syntheticCredential]],
    ["pr reopen --comment", () => ["pr", "reopen", "5", "--comment", syntheticCredential]],
    ["label create -fd", () => ["label", "create", "x", "-fd", syntheticCredential]],
    ["gist edit --desc", () => ["gist", "edit", "abc", "--desc", syntheticCredential]],
    ["repo edit --template is a switch", () => ["repo", "edit", "--template", "-d", syntheticCredential]],
    ["repo edit --template then long flag", () => ["repo", "edit", "--template", "--description", syntheticCredential]],
    ["pr review --comment is a switch", () => ["pr", "review", "1", "--comment", "--body", syntheticCredential]],
    ["agent-task --from-file", (d) => ["agent-task", "create", "--from-file", body(d)]],
    ["agent-task -F", (d) => ["agent-task", "create", "-F", body(d)]],
    ["agent-task description", () => ["agent-task", "create", syntheticCredential]],
    ["agent alias, after a flag value", () => ["agents", "create", "-a", "x", syntheticCredential]],
    ["agent-task description after --", () => ["agent", "create", "--", syntheticCredential]],
    ["agent-task --follow before --", () => ["agent-task", "create", "--follow", "--", `- ${syntheticCredential}`]],
    ["project item-edit --text", () => ["project", "item-edit", "--id", "x", "--text", syntheticCredential]],
  ])("scrubs like the plain form: %s", (_name, args) => {
    const result = run(args, { file: `text ${syntheticCredential}` });

    expect(result.status).toBe(0);
    expect(result.seen).toContain(redactionMarker("vendor-key"));
    expect(result.seen).not.toContain(syntheticCredential);
  });

  it("replays a clean piped body file that the scrubber has already consumed", () => {
    const result = run(() => ["pr", "comment", "1", "-F", "/dev/stdin"], { piped: "clean piped text" });

    expect(result.status).toBe(0);
    expect(result.seen).toContain("clean piped text");
  });

  it("replays a piped review body that the guard read first", () => {
    const result = run(() => ["pr", "review", "1", "-cF", "/dev/stdin"], { piped: "clean piped review" });

    expect(result.status).toBe(0);
    expect(result.seen).toContain("clean piped review");
  });

  it("scrubs a body file rewritten while the guard looked its commit up", () => {
    const sha = "a".repeat(40);
    const result = run((d) => ["pr", "review", "1", "-R", "o/r", "-cF", body(d)], {
      file: `Reviewed head: ${sha}`,
      rewriteDuringLookup: `text ${syntheticCredential}`,
    });

    expect(result.status).toBe(0);
    expect(result.seen).toContain(redactionMarker("vendor-key"));
    expect(result.seen).not.toContain(syntheticCredential);
  });

  it.each(["pr comment 1 -F /dev/stdin", "pr review 1 -cF /dev/stdin", "api repos/o/r/issues --input /dev/stdin"])(
    "refuses piped bytes it cannot replay exactly: gh %s",
    (command) => {
      const result = run(() => command.split(" "), { piped: "\\377\\376" });

      // The review guard reports the same refusal under its own reason.
      expect(result.stderr).toMatch(/not valid UTF-8|unreadable-body/);
      expect(result.status).not.toBe(0);
      expect(result.seen).toBeNull();
    },
  );

  it.each(["secret set X -b", "secret set X --body=", "variable set X -b", "variable set X --body "])(
    "refuses a value it would have to rewrite: gh %s",
    (command) => {
      const args = `${command}${syntheticCredential}`.split(" ");
      const result = run(() => args);

      expect(result.stderr).toMatch(/refusing to rewrite/);
      expect(result.stderr).not.toContain(syntheticCredential);
      expect(result.status).not.toBe(0);
      expect(result.seen).toBeNull();
    },
  );

  const agentTaskNames = [
    "agent-task create x -b ",
    "agent create x --base ",
    "agents create x -a=",
    "agent-tasks create x --custom-agent=",
  ];

  it.each(agentTaskNames)("passes an ordinary branch or agent name: gh %s", (command) => {
    const args = `${command}release/1.2`.split(" ");
    const result = run(() => args);

    expect(result.status).toBe(0);
    expect(result.seen).toBe(args.join("\n"));
  });

  it.each(agentTaskNames)("refuses a secret as a branch or agent name: gh %s", (command) => {
    const result = run(() => `${command}${syntheticCredential}`.split(" "));

    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  it("refuses a task description holding a cut-off private key", () => {
    const result = run(() => ["agent-task", "create", `fix -----BEGIN ${"PRIVATE"} KEY-----\nabc`]);

    expect(result.stderr).toMatch(/private-key header/);
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  // Letters inside another flag's value are not flags.
  it.each([
    ["issue", "close", "5", "-cFixed in #3"],
    ["issue", "close", "5", "--comment", "- Fixed"],
    ["issue", "close", "5", "--comment", "-Fixed in #3"],
    ["pr", "close", "5", "-c", "-Fixed"],
    ["label", "create", "x", "-d", "-Fixed"],
    ["repo", "edit", "--description", "-Fast"],
    ["gist", "edit", "abc", "-d", "-Fixes"],
    ["api", "repos/o/r/pulls/1/reviews", "-f", "body=@someone please look"],
    ["run", "list", "-wFuzz"],
    ["pr", "list", "-SFix"],
    ["secret", "set", "X", "-rFoo,bar"],
  ])("passes through untouched: gh %s %s %s", (...args) => {
    const result = run(() => args);

    expect(result.status).toBe(0);
    expect(result.seen).toBe(args.join("\n"));
  });

  it.each(["--readme", "--text", "--value"])("scrubs gh project free text: %s", (flag) => {
    const result = run(() => ["project", "edit", "1", flag, syntheticCredential]);

    expect(result.status).toBe(0);
    expect(result.seen).toContain(redactionMarker("vendor-key"));
    expect(result.seen).not.toContain(syntheticCredential);
  });

  it.each([
    "gist create",
    "gist create -",
    "gist new -d x",
    "gist edit abc -",
    "gist edit abc --add a.txt -",
    "gist create -d --help",
    "gist create --help --help=false",
  ])("refuses stdin gist content: gh %s", (command) => {
    const result = run(() => command.split(" "), { input: syntheticCredential });

    expect(result.stderr).toMatch(/stdin-backed/);
    expect(result.status).toBe(64);
    expect(result.seen).toBeNull();
  });

  it.each<[string, (directory: string) => string[]]>([
    ["create", (d) => ["gist", "create", "-d", "x", body(d)]],
    ["edit source", (d) => ["gist", "edit", "abc", body(d)]],
    ["edit --add", (d) => ["gist", "edit", "abc", "--add", body(d)]],
    ["edit --add source", (d) => ["gist", "edit", "abc", "-a", "a.txt", body(d)]],
  ])("refuses a credential in an uploaded gist file: %s", (_name, args) => {
    const result = run(args, { file: `text ${syntheticCredential}` });

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  it.each(["gist create -h", "gist create -wh", "gist create --help"])("passes real help to gh: gh %s", (command) => {
    expect(run(() => command.split(" ")).status).toBe(0);
  });

  it("passes a clean gist file through untouched", () => {
    const result = run((d) => ["gist", "create", body(d)], { file: "clean" });

    expect(result.status).toBe(0);
    expect(result.seen).toContain("body.md");
  });

  it.each([
    ["gist create *.md", /patterns cannot be checked/],
    ["gist create /dev/stdin", /regular files/],
  ])("refuses a gist upload it cannot check: gh %s", (command, message) => {
    const result = run(() => command.split(" "), { piped: "clean" });

    expect(result.stderr).toMatch(message);
    expect(result.status).toBe(64);
    expect(result.seen).toBeNull();
  });

  it.each([
    "variable set NAME",
    "variable set NAME --env prod",
    "variable set NAME --body=",
    "variable set -f -",
  ])("refuses stdin variable values: gh %s", (command) => {
    const result = run(() => command.split(" "), { input: syntheticCredential });

    expect(result.stderr).toMatch(/stdin-backed/);
    expect(result.status).toBe(64);
    expect(result.seen).toBeNull();
  });

  it.each<[string, (directory: string) => string[]]>([
    ["-f file", (d) => ["variable", "set", "-f", body(d)]],
    ["-ffile", (d) => ["variable", "set", `-f${body(d)}`]],
    ["--env-file file", (d) => ["variable", "set", "--env-file", body(d)]],
    ["--env-file=file", (d) => ["variable", "set", `--env-file=${body(d)}`]],
    ["after --env", (d) => ["variable", "set", "--env", "prod", "-f", body(d)]],
  ])("refuses a credential in a variable env file: %s", (_name, args) => {
    const result = run(args, { file: `NAME=${syntheticCredential}` });

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  // Built at runtime, and with no vendor shape, so only the name binding can catch it.
  const opaque = ["xJ9vQ2mTzR4pLw8", "KdH3NbYcF6sEa0UgV"].join("");

  it.each([
    `API_TOKEN = ${opaque}`,
    `API_TOKEN: ${opaque}`,
    `  export API_TOKEN : '${opaque}'`,
  ])("refuses a credential in a dotenv spelling: %s", (line) => {
    const result = run((d) => ["variable", "set", "-f", body(d)], { file: `# ci\n${line}\n` });

    expect(result.stderr).toContain("high-entropy-assignment");
    expect(result.stderr).not.toContain(opaque);
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  it.each([
    'NOTES="see\nhttps://github.com/Blockcast/paperclip/pull/3983\n"',
    "A=1\nhttps://github.com/Blockcast/paperclip/pull/3983",
  ])("passes a URL on its own line in an env file: %j", (file) => {
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.status).toBe(0);
    expect(result.seen).toContain("pull/3983");
  });

  it("scans an env file of carriage returns in linear time", () => {
    const started = Date.now();
    const result = run((d) => ["variable", "set", "-f", body(d)], { file: "\r".repeat(80_000) });

    expect(result.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it.each(["AA1 = 1", "AA1: 1", "export AA1=1"])("refuses a run of dotenv assignments like %s", (line) => {
    const file = [1, 2, 3, 4, 5].map((n) => line.replace("AA1", `AA${n}`)).join("\n");
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.stderr).toContain("environment-dump");
    expect(result.seen).toBeNull();
  });

  // `gh` starts the next statement right after a closing quote, and ends a line at a lone CR.
  it.each([
    `A="x" API_TOKEN: ${opaque}`,
    `A='x'export API_TOKEN : ${opaque}`,
    `A="l1\nl2" API_TOKEN : ${opaque}`,
    `A=1\rAPI_TOKEN : ${opaque}`,
    `API_TOKEN\r: ${opaque}`,
    `API_TOKEN :\r${opaque}`,
    `CFG="db:\n  API_TOKEN : ${opaque}\n"`,
    `A=\u3000"x\nZ="y" API_TOKEN: ${opaque}\nB="`,
  ])("refuses a credential in a later dotenv statement: %j", (file) => {
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.stderr).toContain("high-entropy-assignment");
    expect(result.stderr).not.toContain(opaque);
    expect(result.seen).toBeNull();
  });

  it("reports the file's line number for a later dotenv statement", () => {
    const file = `A="x" B="y"\nC="z" API_TOKEN: ${opaque}`;
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.stderr).toContain("\n    2: ");
  });

  it.each([" ", "", "\r"])("refuses a run of dotenv assignments separated by %j", (separator) => {
    const file = [1, 2, 3, 4, 5].map((n) => `AA${n}="${n}"`).join(separator);
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.stderr).toContain("environment-dump");
    expect(result.seen).toBeNull();
  });

  it("refuses a run of unquoted dotenv assignments ended by lone CRs", () => {
    const file = [1, 2, 3, 4, 5].map((n) => `AA${n}=${n}`).join("\r");
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.stderr).toContain("environment-dump");
    expect(result.seen).toBeNull();
  });

  // Where the variable goes is sent as written.
  it.each([
    ["-e", syntheticCredential],
    [`-e${syntheticCredential}`],
    ["--env", syntheticCredential],
    [`--env=${syntheticCredential}`],
    ["-o", syntheticCredential],
    [`--org=${syntheticCredential}`],
    ["-r", `one,${syntheticCredential}`],
    [`--repos=${syntheticCredential}`],
  ])("refuses a credential in a `variable set` target: %s %s", (...target) => {
    const result = run(() => ["variable", "set", "NAME", "-b", "two", ...target]);

    expect(result.stderr).toContain("sent as written");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.seen).toBeNull();
  });

  it("passes plain `variable set` targets", () => {
    const result = run(() => ["variable", "set", "NAME", "-b", "two", "-e", "production", "-r", "one,two"]);

    expect(result.status).toBe(0);
    expect(result.seen).toContain("production");
  });

  it.each(["#".repeat(40), "# ".repeat(40_000), " ".repeat(80_000), '"'.repeat(80_000), "\u2028".repeat(80_000)])(
    "scans a hostile env file in linear time (case %#)",
    (tail) => {
      const started = Date.now();
      run((d) => ["variable", "set", "-f", body(d)], { file: `A=1\n${tail}` });

      expect(Date.now() - started).toBeLessThan(15_000);
    },
  );

  // A variable is stored as sent, so a rewrite would save the marker.
  it.each<[string, (directory: string) => string[], string?]>([
    ["-f value", () => ["api", "repos/o/r/actions/variables", "-f", "name=X", "-f", `value=${syntheticCredential}`]],
    ["agents", () => ["api", "orgs/o/agents/variables", "-f", `value=${syntheticCredential}`]],
    ["update, --raw-field=", () => ["api", "-X", "PATCH", "orgs/o/actions/variables/X", `--raw-field=value=${syntheticCredential}`]],
    ["full URL, @file", (d) => ["api", "https://api.github.com/repos/o/r/actions/variables", "-F", `value=@${body(d)}`], syntheticCredential],
    [
      "environment, --input",
      (d) => ["api", "/repos/o/r/environments/prod/variables", "--input", body(d)],
      JSON.stringify({ name: "X", value: syntheticCredential }),
    ],
  ])("refuses a credential in a variable written through gh api: %s", (_name, args, file) => {
    const result = run(args, { file });

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.seen).toBeNull();
  });

  it.each([
    "repos/o/r/contents/.github/actions/variables/action.yml",
    "https://api.github.com/repos/o/r/contents/agents/variables",
    "repos/o/.github/contents/actions/variables",
  ])("rewrites, not refuses, a repository file under a variables directory: %s", (path) => {
    const result = run(() => ["api", "-X", "PUT", path, "-f", `message=${syntheticCredential}`]);

    expect(result.status).toBe(0);
    expect(result.seen).toContain("message=");
    expect(result.seen).not.toContain(syntheticCredential);
  });

  it.each([
    "repos/o/r/contents/../actions/variables",
    "repos/o/r/contents/%2E%2E/actions/variables",
    "repos/o/./contents/actions/variables",
    "repos/o/%2E%2E/contents/actions/variables",
    "repos/./r/contents/actions/variables",
    "repos/.%2e/r/contents/actions/variables",
    "repos/o/r/actions/variables?x=repos/o/r/contents/",
    "repos/o/{branch}/contents/actions/variables",
    "repos/:branch/r/contents/actions/variables",
    "https://{branch}/repos/o/r/contents/actions/variables",
    "repos/o/r/contents/{branch}/actions/variables",
    "repos/{branch}/r/contents/actions/variables",
    "https://x{branch}/repos/o/r/contents/actions/variables",
    "repos/o/r/contents/{branch}/actions/variables/X",
    "repos/o/r/contents/a/{branch}/actions/variables",
  ])("still treats it as a variable write: %s", (path) => {
    const result = run(() => ["api", path, "-f", `value=${syntheticCredential}`]);

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.seen).toBeNull();
  });

  it("passes a clean variable written through gh api", () => {
    const result = run(() => ["api", "repos/o/r/actions/variables", "-f", "name=X", "-f", "value=two"]);

    expect(result.status).toBe(0);
    expect(result.seen).toContain("value=two");
  });

  it.each([
    "repos/o/r/contents/labels/bug.yml",
    "https://api.github.com/repos/o/r/contents/.github/labels",
    "repos/o/r/contents/labels/bug.yml?ref={branch}",
  ])(
    "rewrites, not refuses, a repository file under a labels directory: %s",
    (path) => {
      const file = JSON.stringify({ message: "m", committer: { name: syntheticCredential, email: "a@b.c" } });
      const result = run((d) => ["api", "-X", "PUT", path, "--input", body(d)], { file });

      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain("refusing to rewrite GitHub repository content");
      expect(result.seen).not.toBeNull();
      expect(result.seen).not.toContain(syntheticCredential);
    },
  );

  it.each([
    "repos/o/r/labels",
    "repos/o/r/issues/1/labels",
    "repos/o/contents/labels/bug",
    "repos/o/{branch}/contents/labels",
    "https://{branch}/repos/o/r/contents/labels",
    "https://:branch/repos/o/r/contents/labels",
    "repos/o/r/contents/labels/{branch}",
  ])(
    "still refuses a label name on a label endpoint: %s",
    (path) => {
      const result = run((d) => ["api", path, "--input", body(d)], {
        file: JSON.stringify({ name: syntheticCredential }),
      });

      expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
      expect(result.seen).toBeNull();
    },
  );

  // `gh` takes each of these `--help`s as a value or a name, so it still reads stdin.
  it.each([
    "variable set NAME -e --help",
    "variable set NAME -o --help",
    "variable set -- --help",
    "gist create -d --help",
    "gist create --filename --help",
  ])("refuses stdin when --help is not a flag: gh %s", (command) => {
    const result = run(() => command.split(" "), { input: syntheticCredential });

    expect(result.stderr).toMatch(/stdin-backed/);
    expect(result.seen).toBeNull();
  });

  it.each(["variable set --help", "variable set NAME --help", "gist create --help"])(
    "still shows help: gh %s",
    (command) => {
      const result = run(() => command.split(" "));

      expect(result.status).toBe(0);
      expect(result.seen).toContain("--help");
    },
  );

  it("refuses a piped variable env file", () => {
    const result = run(() => ["variable", "set", "-f", "/dev/stdin"], { piped: "A=1" });

    expect(result.stderr).toMatch(/regular files/);
    expect(result.seen).toBeNull();
  });

  it("refuses a run of assignments and says how to set them", () => {
    const result = run((d) => ["variable", "set", "-f", body(d)], { file: "AA1=1\nBB1=2\nCC1=3\nDD1=4\nEE1=5" });

    expect(result.stderr).toMatch(/environment-dump[\s\S]*one at a time with --body/);
    expect(result.seen).toBeNull();
  });

  it("passes a clean variable env file through untouched", () => {
    const result = run((d) => ["variable", "set", "-f", body(d)], { file: "A=1\nB=two" });

    expect(result.status).toBe(0);
    expect(result.seen).toContain("A=1");
  });

  it("shows no env-file excerpt, which another view could have flagged more of", () => {
    const file = `A="${syntheticCredential}" API_TOKEN : ${opaque}`;
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.stderr).toContain("\n    1: (not shown)");
    expect(result.stderr).not.toContain(opaque);
    expect(result.seen).toBeNull();
  });

  it.each<[string, number]>([
    [`API_TOKEN=" ${opaque}"`, 1],
    [`API_TOKEN="\n${opaque}"`, 2],
    [`API_TOKEN='\n\n  ${opaque}'\nB=1`, 3],
    [`API_TOKEN="\\n\\r${opaque}"`, 1],
    [`B="x" API_TOKEN=\u3000${opaque}`, 1],
    [`API_TOKEN="\\ ${opaque}"`, 1],
    [`API_TOKEN="\\\n${opaque}"`, 2],
  ])("refuses a dotenv value that opens with blank space: %j", (file, line) => {
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.stderr).toContain("high-entropy-assignment");
    expect(result.stderr).toContain(`\n    ${line}: `);
    expect(result.seen).toBeNull();
  });

  // `gh` stores a double-quoted value decoded, so it is read that way too.
  it.each<[string, string, number]>([
    [`A="${syntheticCredential.replace("_", "\\_")}"`, "vendor-key", 1],
    [`A="x\\nAPI_TOKEN : ${opaque}"`, "high-entropy-assignment", 1],
    [`A=1\nB="one\\ntwo\nthree\\rAPI_TOKEN : ${opaque}"\nC=2`, "high-entropy-assignment", 3],
    [`A="x\\n\ny"\nB="${syntheticCredential.replace("_", "\\_")}"`, "vendor-key", 3],
  ])("refuses what a double-quoted dotenv value is stored as: %j", (file, found, line) => {
    const result = run((d) => ["variable", "set", "-f", body(d)], { file });

    expect(result.stderr).toContain(found);
    expect(result.stderr).toContain(`\n    ${line}: (not shown)`);
    expect(result.seen).toBeNull();
  });

  // Unquoted and single-quoted values are stored as written.
  it.each([`A=x\\nAPI_TOKEN : ${opaque}`, `A='x\\nAPI_TOKEN : ${opaque}'`])(
    "passes an escape that gh keeps: %j",
    (file) => {
      expect(run((d) => ["variable", "set", "-f", body(d)], { file }).status).toBe(0);
    },
  );

  const variables = "repos/o/r/actions/variables";
  const digest = "9f86d081884c7d659a2feaa0c55ad015".repeat(2);
  it.each<[string, (directory: string) => string[], string?]>([
    ["--body", () => ["variable", "set", "API_TOKEN", "--body", opaque]],
    ["-b, leading newline", () => ["variable", "set", "API_TOKEN", "-b", `\n ${opaque}\nmore`]],
    ["short name", () => ["variable", "set", "PW", `--body=${opaque}`]],
    ["name= field", () => ["api", variables, "-f", "name=API_TOKEN", "-f", `value=${opaque}`]],
    ["name in the path", () => ["api", "-X", "PATCH", `${variables}/API_TOKEN`, "-F", `value=${opaque}`]],
    ["value=@file", (d) => ["api", variables, "-f", "name=API_TOKEN", "-F", `value=@${body(d)}`], `${opaque}\n`],
    ["--input", (d) => ["api", variables, "--input", body(d)], JSON.stringify({ name: "API_TOKEN", value: opaque })],
    ["--input with a BOM", (d) => ["api", variables, "--input", body(d)], `\uFEFF{"value":"${opaque}"}`],
    // Each of these names a digest somewhere, which alone would exempt the digest-shaped value.
    [
      "name=@file",
      (d) => ["api", variables, "-F", `name=@${body(d)}`, "-f", `value=${digest}`],
      "API_TOKEN\n",
    ],
    [
      "--input, digest name only in the query",
      (d) => ["api", "-X", "PATCH", `${variables}/API_TOKEN`, "-f", "name=IMAGE_SHA256", "--input", body(d)],
      `{"value":"${digest}"}`,
    ],
    [
      "-F name over a later -f name",
      () => ["api", variables, "-F", "name=API_TOKEN", "-f", "name=IMAGE_SHA256", "-f", `value=${digest}`],
    ],
    [
      "a name spelled with percent escapes",
      () => ["api", "-X", "PATCH", `${variables}/API%5FTOKEN`, "-f", `value=${digest}`],
    ],
    [
      "a variables segment spelled with percent escapes",
      () => ["api", "-X", "PATCH", "repos/o/r/actions/%76ariables/API_TOKEN", "-f", `value=${digest}`],
    ],
    [
      "an empty segment before a dot segment under contents",
      () => ["api", "-X", "PATCH", "repos/o/r/contents//../actions/variables/API_TOKEN", "-f", `value=${digest}`],
    ],
    [
      "a malformed escape beside a variables segment spelled with escapes",
      () => ["api", "-X", "PATCH", "repos/o/r/environments/e%FF/actions/%76ariables/API_TOKEN", "-f", `value=${digest}`],
    ],
    [
      "a digest name that dot segments replace",
      () => ["api", "-X", "PATCH", `${variables}/IMAGE_SHA256/../API_TOKEN`, "-f", `value=${digest}`],
    ],
    [
      "a name followed by slashes, in an owner named actions and a repository named variables",
      () => ["api", "-X", "PATCH", "repos/actions/variables/actions/variables/API_TOKEN//", "-f", `value=${digest}`],
    ],
    ...["API_TOKEN/agents/variables/IMAGE_SHA256/../../..", "IMAGE_SHA256/%2E%2e/API_TOKEN", "./API_TOKEN"].map(
      (name): [string, () => string[]] => [
        `a path with dot segments, ${name}`,
        () => ["api", "-X", "PATCH", `${variables}/${name}`, "-f", `value=${digest}`],
      ],
    ),
    ...["actions/variables/IMAGE_SHA256/{branch}/..", "actions/variables/API_TOKEN/:branch/../../.."].map(
      (path): [string, () => string[]] => [
        `dot segments beside a branch placeholder, ${path}`,
        () => ["api", "-X", "PATCH", `repos/o/r/${path}`, "-f", `value=${digest}`],
      ],
    ),
    [
      "an environment name whose encoded slashes spell another variable",
      () => ["api", "-X", "PATCH", "repos/o/r/environments/actions%2Fvariables%2FIMAGE_SHA256/variables/API_TOKEN", "-f", `value=${digest}`],
    ],
  ])("refuses a variable value only its name gives away: %s", (_name, args, file) => {
    const result = run(args, { file });

    expect(result.stderr).toContain("high-entropy-assignment when read as the value of the variable ");
    expect(result.stderr).not.toContain(opaque);
    expect(result.stderr).not.toContain(digest);
    expect(result.seen).toBeNull();
  });

  it("names the variable a value matched under", () => {
    const result = run(() => ["variable", "set", "COMMIT_SHA", "--body", digest]);

    expect(result.stderr).toContain("as the value of the variable COMMIT_SHA");
  });

  it.each<[string, string]>([
    ["a trailing NUL", `{"name":"API_TOKEN","value":"${opaque}"}\0`],
    ["trailing text", `{"name":"API_TOKEN","value":"${opaque}"} x`],
  ])("refuses a variable write body that does not parse: %s", (_name, file) => {
    const result = run((d) => ["api", variables, "--input", body(d)], { file });

    expect(result.stderr).toContain("does not parse as JSON");
    expect(result.stderr).not.toContain(opaque);
    expect(result.seen).toBeNull();
  });

  it.each<[string, (directory: string) => string[], string?]>([
    ["--body", () => ["variable", "set", "API_TOKEN", "--body", `${opaque} ${syntheticCredential}`]],
    ["value field", () => ["api", variables, "-f", "name=API_TOKEN", "-f", `value=${opaque} ${syntheticCredential}`]],
    ["--input", (d) => ["api", variables, "--input", body(d)], `{"value":"${opaque} ${syntheticCredential}"}`],
  ])("shows no excerpt of a refused stored value: %s", (_name, args, file) => {
    const result = run(args, { file });

    expect(result.stderr).toContain("(not shown)");
    expect(result.stderr).not.toContain(opaque);
    expect(result.seen).toBeNull();
  });

  it.each<[string, string[], string?]>([
    ["a digest under a digest name", ["variable", "set", "IMAGE_SHA256", "--body", digest]],
    ["a digest created by name= field", ["api", variables, "-f", "name=IMAGE_SHA256", "-f", `value=${digest}`]],
    ["a digest created by --input", ["api", variables, "--input", "BODY"], `{"name":"IMAGE_SHA256","value":"${digest}"}`],
    [
      "a digest renamed by a name= field",
      ["api", "-X", "PATCH", `${variables}/IMAGE`, "-f", "name=IMAGE_SHA256", "-f", `value=${digest}`],
    ],
    [
      "a digest file renamed by a name= field",
      ["api", "-X", "PATCH", `${variables}/IMAGE`, "-f", "name=IMAGE_SHA256", "-F", "value=@BODY"],
      digest,
    ],
    [
      "a digest renamed by --input",
      ["api", "-X", "PATCH", `${variables}/IMAGE`, "--input", "BODY"],
      `{"name":"IMAGE_SHA256","value":"${digest}"}`,
    ],
    [
      "a digest under a digest name spelled with percent escapes",
      ["api", "-X", "PATCH", `${variables}/IMAGE%5FSHA256`, "-f", `value=${digest}`],
    ],
    [
      "a digest name that dot segments leave in place",
      ["api", "-X", "PATCH", `${variables}/API_TOKEN/../IMAGE_SHA256`, "-f", `value=${digest}`],
    ],
    [
      "a digest under a digest name, in a repository named variables",
      ["api", "-X", "PATCH", "repos/o/variables/actions/variables/IMAGE_SHA256", "-f", `value=${digest}`],
    ],
    [
      "a digest under a digest name, in an owner named actions and a repository named variables",
      ["api", "-X", "PATCH", "repos/actions/variables/actions/variables/IMAGE_SHA256", "-f", `value=${digest}`],
    ],
    [
      "a digest under a digest name, in an environment named variables",
      ["api", "-X", "PATCH", "repos/o/r/environments/variables/variables/IMAGE_SHA256", "-f", `value=${digest}`],
    ],
    [
      "a digest under a digest name, in an environment with an encoded slash",
      ["api", "-X", "PATCH", "repos/o/r/environments/a%2Fb/variables/IMAGE_SHA256", "-f", `value=${digest}`],
    ],
    ["ordinary words", ["variable", "set", "GREETING", "--body", "hello there from the build"]],
    ["a secret, encrypted before it leaves", ["secret", "set", "API_TOKEN", "--body", opaque]],
    ["a value field outside the variable endpoints", ["api", "repos/o/r/properties", "-f", `value=${opaque}`]],
  ])("passes %s", (_name, args, file) => {
    expect(run((d) => args.map((arg) => arg.replace("BODY", body(d))), { file }).status).toBe(0);
  });

  // Secret values are encrypted before they leave gh.
  it.each<[string, (directory: string) => string[]]>([
    ["-f", (d) => ["secret", "set", "-f", body(d)]],
    ["stdin", () => ["secret", "set", "NAME"]],
  ])("leaves secret set input alone: %s", (_name, args) => {
    const result = run(args, { file: `NAME=${syntheticCredential}`, input: syntheticCredential });

    expect(result.status).toBe(0);
    expect(result.seen).not.toBeNull();
  });

  it.each<[string, (directory: string) => string[]]>([
    ["release upload", (d) => ["release", "upload", "v1", body(d)]],
    ["release upload, labelled", (d) => ["release", "upload", "v1", `${body(d)}#Notes`]],
    ["release create, after --target", (d) => ["release", "create", "v1", "--target", "main", body(d)]],
    ["release new", (d) => ["release", "new", "v1", body(d)]],
    ["issue artifact create", (d) => ["issue", "artifact", "create", "1", body(d)]],
    ["issue artifact new, named", (d) => ["issue", "-R", "o/r", "artifact", "new", "1", `${body(d)}#Plan#2`]],
  ])("refuses a credential in an uploaded file: %s", (_name, args) => {
    const result = run(args, { file: `text ${syntheticCredential}` });

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.seen).toBeNull();
  });

  it.each<[string, (directory: string) => string[]]>([
    ["release label", (d) => ["release", "upload", "v1", `${body(d)}#${syntheticCredential}`]],
    ["artifact name", (d) => ["issue", "artifact", "create", "1", `${body(d)}#${syntheticCredential}`]],
    ["artifact link", () => ["issue", "artifact", "create", "1", `https://example.com/?t=${syntheticCredential}`]],
  ])("refuses a credential published from an upload argument: %s", (_name, args) => {
    const result = run(args, { file: "clean" });

    expect(result.stderr).toContain("refusing to send a GitHub name or URL");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.seen).toBeNull();
  });

  it("scrubs gh issue artifact --name", () => {
    const result = run((d) => ["issue", "artifact", "create", "1", body(d), "--name", syntheticCredential], {
      file: "clean",
    });

    expect(result.status).toBe(0);
    expect(result.seen).toContain(redactionMarker("vendor-key"));
    expect(result.seen).not.toContain(syntheticCredential);
  });

  it.each<[string, string, (directory: string) => string[]]>([
    ["release create", "clean", (d) => ["release", "create", "v1", "--target", "main", `${body(d)}#Linux build`]],
    ["binary release asset", `\0\0${syntheticCredential}`, (d) => ["release", "upload", "v1", body(d), "--clobber"]],
    ["artifact with --type", "clean", (d) => ["issue", "artifact", "create", "1", body(d), "--type", "plan"]],
  ])("passes an upload through: %s", (_name, file, args) => {
    const result = run(args, { file });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.seen).toContain("body.md");
  });

  const utf16 = (bom: string) => (d: string) => {
    const file = path.join(d, "u.env");
    writeFileSync(file, Buffer.from(`${bom}API_TOKEN=${syntheticCredential}\n`, "utf16le"));
    return ["release", "upload", "v1", file];
  };

  it.each<[string, (directory: string) => string[]]>([
    ["UTF-16 release asset with a BOM", utf16("\uFEFF")],
    ["UTF-16 release asset without one", utf16("")],
    [
      "file name",
      (d) => {
        const file = path.join(d, `${syntheticCredential}.txt`);
        writeFileSync(file, "clean");
        return ["release", "upload", "v1", file];
      },
    ],
    [
      "file name and contents, without printing the name",
      (d) => {
        const file = path.join(d, `${syntheticCredential}.txt`);
        writeFileSync(file, `text ${syntheticCredential}`);
        return ["release", "upload", "v1", file];
      },
    ],
  ])("refuses a credential published by %s", (_name, args) => {
    const result = run(args, { file: `text ${syntheticCredential}` });

    expect(result.stderr).toMatch(/refusing to (send a GitHub name or URL|rewrite GitHub repository content)/);
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.seen).toBeNull();
  });

  const nulSeparated = (contents: string) => (command: string) => (d: string) => {
    const file = path.join(d, "n.txt");
    writeFileSync(file, contents);
    return command.split(" ").map((arg) => arg.replace("FILE", file));
  };
  const joinable = nulSeparated(`x\0${syntheticCredential}`);
  const nulSeparatedUtf16 = (text: string) => (d: string) => {
    const file = path.join(d, "u.env");
    writeFileSync(file, Buffer.from(text, "utf16le"));
    return ["release", "upload", "v1", file];
  };

  it.each<[string, (directory: string) => string[]]>([
    ["an artifact file", joinable("issue artifact create 1 FILE")],
    ["a content field", joinable("api repos/o/r/contents/a -F content=@FILE")],
    ["a late-NUL release asset", nulSeparated(`${"a".repeat(8_000)}\nx\0${syntheticCredential}`)("release upload v1 FILE")],
  ])("refuses a credential a NUL separates from other text in %s", (_name, args) => {
    const result = run(args);

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.seen).toBeNull();
  });

  const half = [syntheticCredential.slice(0, 2), syntheticCredential.slice(2)];
  const utf16Body = (text: string, order: "le" | "be" = "le") => {
    const bytes = Buffer.from(text, "utf16le");
    return order === "le" ? bytes : bytes.swap16();
  };

  it.each<[string, string | Buffer]>([
    ["a credential a NUL separates from other text", `x\0${syntheticCredential}`],
    ["a vendor key a NUL splits", `${syntheticCredential.slice(0, 28)}\0${syntheticCredential.slice(28)}`],
    ["a secret-named value a NUL splits", `API_TOKEN=${syntheticCredential.slice(4, 32)}\0${syntheticCredential.slice(32)}`],
    ["a split secret after a marker", `${redactionMarker("jwt")}\0${half.join("\0")}`],
    [
      "both encodings",
      Buffer.concat([Buffer.from(`x\0${syntheticCredential} `), utf16Body(`API_TOKEN=${syntheticCredential}`)]),
    ],
    ["UTF-16 after non-ASCII text", utf16Body(`héllo — ${syntheticCredential}`)],
    ["UTF-16 whose previous character ends in a digit byte", utf16Body(`。${syntheticCredential}`)],
    ["UTF-16 with a BOM, same", utf16Body(`\uFEFF。${syntheticCredential}`)],
    ["big-endian UTF-16", utf16Body(`\uFEFFぁ${syntheticCredential}`, "be")],
  ])("refuses, never rewrites, a NUL-bearing body file with %s", (_name, contents) => {
    for (const command of ["pr comment 1 --body-file FILE", "api repos/o/r/issues/1/comments -F body=@FILE"]) {
      const result = run((d) => {
        const file = path.join(d, "n.txt");
        writeFileSync(file, contents);
        return command.split(" ").map((arg) => arg.replace("FILE", file));
      });

      expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
      expect(result.stderr.replaceAll("\0", "")).not.toContain(syntheticCredential.slice(32));
      expect(result.seen).toBeNull();
    }
  });

  it.each<[string, (directory: string) => string[]]>([
    ["a trailing NUL", nulSeparated(`${JSON.stringify({ tree: [{ content: syntheticCredential }] })}\0`)("api r --input FILE")],
    ["a NUL in prose", nulSeparated(`{"content":"${syntheticCredential}"}\n\0`)("api r --input=FILE")],
  ])("refuses rather than rewrites a request body with %s", (_name, args) => {
    const result = run(args);

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.seen).toBeNull();
  });

  const split = `${syntheticCredential.slice(0, 2)}\0${syntheticCredential.slice(2)}`;

  it("redacts a request-body value that an escaped NUL splits", () => {
    const result = run(nulSeparated(JSON.stringify({ body: split }))("api r --input FILE"));

    expect(result.stderr).toContain("REWROTE");
    expect(result.seen).toContain(redactionMarker("vendor-key"));
    expect(result.seen).not.toContain(syntheticCredential.slice(2));
  });

  it("refuses request-body content that an escaped NUL splits", () => {
    const result = run(nulSeparated(JSON.stringify({ content: split }))("api r --input FILE"));

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.seen).toBeNull();
  });

  it("passes a binary asset that holds early UTF-16 strings", () => {
    const file = `\0\0${Buffer.from("Version 1.0.0", "utf16le").toString()} ${syntheticCredential}`;
    const result = run((d) => ["release", "upload", "v1", body(d)], { file });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("reads a UTF-16 release asset without a BOM that has no ASCII run", () => {
    const text = `${"中文\n".repeat(2_000)}API_TOKEN=${syntheticCredential}\n`;
    const result = run(nulSeparatedUtf16(text));

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.seen).toBeNull();
  });

  it.each([
    ["gist edit --add", ["gist", "edit", "abc", "--add", `${syntheticCredential}.txt`, "FILE"]],
    ["gist rename", ["gist", "rename", "abc", "old.txt", `${syntheticCredential}.txt`]],
  ])("refuses a credential in the name given to %s", (_name, args) => {
    const result = run((d) => args.map((arg) => (arg === "FILE" ? body(d) : arg)), { file: "clean" });

    expect(result.stderr).toContain("refusing to send a GitHub name or URL");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.seen).toBeNull();
  });

  it("reads BOM-less UTF-16 piped as a body", () => {
    const result = run(() => ["pr", "comment", "1", "--body-file", "/dev/stdin"], {
      // NULs cannot travel in argv, so `printf` writes them.
      piped: [...`API_TOKEN=${syntheticCredential}`].map((c) => `${c}\\000`).join(""),
    });

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.seen).toBeNull();
  });

  it.each([
    ["with a zero in both byte positions", `\u2500\u3000\nAPI_TOKEN=${syntheticCredential}\n`],
    ["mostly non-Latin", `${"\u4e2d".repeat(500)}\nAPI_TOKEN=${syntheticCredential}\n`],
    ["NUL-terminated", `API_TOKEN=${syntheticCredential}\n\0`],
  ])("reads a UTF-16 release asset without a BOM, %s", (_name, text) => {
    const result = run((d) => {
      const file = path.join(d, "u.env");
      writeFileSync(file, Buffer.from(text, "utf16le"));
      return ["release", "upload", "v1", file];
    });

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.seen).toBeNull();
  });

  it.each([
    ["gist", "create"],
    ["gist", "edit", "abc"],
  ])("refuses a credential in a %s %s file name", (...command) => {
    const result = run((d) => {
      const file = path.join(d, `${syntheticCredential}.txt`);
      writeFileSync(file, "clean");
      return [...command, file];
    });

    expect(result.stderr).toContain("refusing to send a GitHub name or URL");
    expect(result.stderr).not.toContain(syntheticCredential);
    expect(result.seen).toBeNull();
  });

  it.each([["positional"], ["-F"]])("checks an artifact's file name as gh publishes it: %s", (form) => {
    const result = run((d) => {
      // `gh` drops the parentheses, which would publish the credential whole.
      const file = path.join(d, `${syntheticCredential.slice(0, 8)}()${syntheticCredential.slice(8)}`);
      writeFileSync(file, "clean");
      return ["issue", "artifact", "create", "1", ...(form === "-F" ? [form] : []), file];
    });

    expect(result.stderr).toContain("refusing to send a GitHub name or URL");
    expect(result.seen).toBeNull();
  });

  it("keeps the file name on a rewritten artifact body", () => {
    const result = run((d) => ["issue", "artifact", "create", "1", "-F", body(d)], {
      file: `text ${syntheticCredential}`,
    });

    expect(result.status).toBe(0);
    expect(result.seen).toContain(redactionMarker("vendor-key"));
    expect(result.seen).toMatch(/paperclip-gh-egress-.*\/body\.md/);
  });

  it("does not print a secret-shaped path it refuses", () => {
    const { stderr, status } = run(() => ["release", "upload", "v1", `${syntheticCredential}*`]);
    expect(status).toBe(64);
    expect(stderr).toContain("release asset patterns cannot be checked");
    expect(stderr).not.toContain(syntheticCredential);
  });

  it("removes the redacted copy when a later argument is refused", () => {
    const scratch = mkdtempSync(path.join(os.tmpdir(), "gh-tmp-"));
    temporaryDirectories.push(scratch);
    vi.stubEnv("TMPDIR", scratch);

    const result = run((d) => ["release", "create", "v1", "--notes-file", path.join(d, "body.md"), "dist/*"], {
      file: `text ${syntheticCredential}`,
    });
    vi.unstubAllEnvs();

    expect(result.stderr).toContain("release asset patterns cannot be checked");
    expect(readdirSync(scratch).filter((name) => name.startsWith("paperclip-gh-egress-"))).toEqual([]);
  });

  it.each(["aliases:", "aliases: # mine"])("refuses an alias under %s, but not the default co", (header) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "gh-config-"));
    writeFileSync(
      path.join(directory, "config.yml"),
      `version: 1\n${header}\n    co: pr checkout\n    'pr up': release upload\n    issue artifact up: issue artifact create\n    run new: api\n    codespace zz: api\n    rs yy: api\n    rest: api\n    q: 'pr comment' # mine\n    note: |-\n        pr comment\n# end\neditor:\n`,
    );
    vi.stubEnv("GH_CONFIG_DIR", directory);

    for (const command of ["pr up v1 a", "note 1", "q 1", "-R o/r note 1", "issue artifact up 1 a", "issue -R o/r artifact up", "issue artifact EMPTY up 1 a", "run new x", "cs zz", "ruleset yy", "rest repos/o/r/issues -F body=@note.md", "rest repos/o/r/issues -F count=1"]) {
      expect(run(() => command.split(" ").map((word) => (word === "EMPTY" ? "" : word))).stderr).toMatch(/aliases are disabled/);
    }
    expect(run(() => ["co", "1"]).status).toBe(0);
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it.each(["aliases : # mine", '"aliases":', "aliases: &a", "aliases: !!map", "!!str aliases:", "aliases: {up: release upload}", "aliases:\n    {up: release upload}", "aliases: # mine\n  # more\n{up: release upload}", "aliases:\r\n  !!map", "{aliases: {up: release upload}}", "aliases: {}\r", "# no aliases here"])(
    "refuses a config whose aliases it cannot read: %j",
    (header) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "gh-config-"));
      temporaryDirectories.push(directory);
      writeFileSync(path.join(directory, "config.yml"), `version: 1\n${header}\n    up: release upload\n`);
      vi.stubEnv("GH_CONFIG_DIR", directory);
      const result = run(() => ["pr", "view", "1"]);
      vi.unstubAllEnvs();

      // `{}` with a CRLF ending is gh's own empty map, so that one must still run.
      if (header.startsWith("aliases: {}") || header.startsWith("#")) expect(result.status).toBe(0);
      else expect(result.stderr).toMatch(/cannot read the aliases/);
    },
  );

  it.each([
    ["  version: 1\n  aliases:\n    up: release upload\n", /cannot read the aliases/],
    ['{"al\\x69ases": {up: release upload}}\n', /cannot read the aliases/],
    ["{aliases: {up: release upload}}\n---\naliases: {}\n", /cannot read the aliases/],
    ["aliases:\n    !!str up: release upload\n", /cannot read the aliases/],
    ["aliases:\n    &a up: release upload\n", /cannot read the aliases/],
    ["aliases:\n    up : release upload\n", /aliases are disabled/],
    ['aliases:\n    "up" : release upload\n', /aliases are disabled/],
    ["# mine\u0085aliases: {up: release upload}\n", /cannot read the aliases/],
    ["# mine\u2028aliases: {up: release upload}\n", /cannot read the aliases/],
    ["# mine\u2029aliases: {up: release upload}\n", /cannot read the aliases/],
    ["version: 1\u0085aliases:\u0085    up: release upload\n", /aliases are disabled/],
    ["editor: vim\n\uFEFFaliases: {up: release upload}\n", /cannot read the aliases/],
    ['aliases:\n    co: "pr\neditor: x"\n    up: release upload\n', /cannot read the aliases/],
    ['aliases:\n    co:\n        "pr\neditor: x"\n    up: release upload\n', /cannot read the aliases/],
    ['aliases:\n    co:\n    - "a: b\neditor: x"\n    up: release upload\n', /cannot read the aliases/],
    ['aliases:\n    co:\n    - a: b\n      c: "x\neditor: y"\n    up: release upload\n', /cannot read the aliases/],
  ])("does not miss a hand-written alias: %j", (config, message) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "gh-config-"));
    temporaryDirectories.push(directory);
    writeFileSync(path.join(directory, "config.yml"), config);
    vi.stubEnv("GH_CONFIG_DIR", directory);
    const result = run(() => ["up", "v1", "a"]);
    vi.unstubAllEnvs();

    expect(result.stderr).toMatch(message);
  });

  it.each([
    ["release upload v1 dist/*.tgz", /patterns cannot be checked/],
    ["release upload v1 /dev/stdin", /regular files/],
    ["alias set x pr-comment", /alias set and import are disabled/],
    ["alias import aliases.yml", /alias set and import are disabled/],
  ])("refuses what it cannot check: gh %s", (command, message) => {
    const result = run(() => command.split(" "), { piped: "clean" });

    expect(result.stderr).toMatch(message);
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  it("replays a clean piped content field to gh", () => {
    const result = run(() => ["api", "repos/o/r/contents/a", "-F", "content=@/dev/stdin"], { piped: "clean bytes" });

    expect(result.status).toBe(0);
    expect(result.seen).toContain("clean bytes");
  });

  it.each([
    "issue edit 5 --body-file /dev/stdin",
    "issue edit 5 -F /dev/fd/0",
    "release edit v1 --notes-file /dev/stdin",
    "pr review 1 -cF /dev/stdin",
    "api repos/o/r/issues --input /dev/stdin",
    "api repos/o/r/issues -F body=@/dev/stdin",
    "api repos/o/r/contents/a -F content=@/dev/stdin",
  ])("replays a redirected stdin file to gh: gh %s", (command) => {
    const result = run(() => command.split(" "), { file: "redirected text", redirect: true });

    expect(result.status).toBe(0);
    expect(result.seen).toContain("redirected text");
  });

  it("refuses a gist upload of redirected stdin", () => {
    const result = run(() => ["gist", "create", "/dev/stdin"], { file: "clean", redirect: true });

    expect(result.stderr).toMatch(/regular files/);
    expect(result.seen).toBeNull();
  });

  it.each(["--name", "-n"])("leaves the artifact selector alone: gh run download %s", (flag) => {
    const args = ["run", "download", "1", flag, syntheticCredential];
    const result = run(() => args);

    expect(result.status).toBe(0);
    expect(result.seen).toBe(args.join("\n"));
  });

  const malformed = "Reviewed head: deadbeef";
  const mutation = "query=mutation($b:String!){addPullRequestReview(input:{pullRequestId:1,body:$b}){clientMutationId}}";

  it.each<[string, (directory: string) => string[]]>([
    ["variable", () => ["api", "graphql", "-f", mutation, "-f", `b=${malformed}`]],
    ["variable from file", (d) => ["api", "graphql", "-f", mutation, "-F", `b=@${body(d)}`]],
    ["inline submit", () => ["api", "/graphql", "-f", `query=mutation{submitPullRequestReview(input:{body:"${malformed}"}){clientMutationId}}`]],
    ["--input", (d) => ["api", "https://api.github.com/graphql", "--input", body(d)]],
  ])("refuses an attested GraphQL review: %s", (name, args) => {
    const file = name === "--input" ? JSON.stringify({ query: mutation, variables: { b: malformed } }) : malformed;
    const result = run(args, { file });

    expect(result.stderr).toMatch(/graphql-attestation/);
    expect(result.status).toBe(65);
    expect(result.seen).toBeNull();
  });

  it.each([
    ["newline before the mutation name", JSON.stringify({ query: mutation.replace("{add", "{\nadd"), variables: { input: { b: malformed } } }), /graphql-attestation/],
    ["body that is not JSON", mutation, /unparsable-request-body/],
  ])("refuses a GraphQL --input with a %s", (_name, file, message) => {
    const result = run((d) => ["api", "graphql", "--input", body(d)], { file });

    expect(result.stderr).toMatch(message);
    expect(result.status).toBe(65);
    expect(result.seen).toBeNull();
  });

  it.each([
    ["api", "graphql", "-f", mutation, "-f", "b=no attestation"],
    ["api", "graphql", "-f", "query=mutation{addPullRequestReviewThread(input:{body:\"Reviewed head: x\"}){id}}"],
  ])("leaves other GraphQL calls alone: %s %s %s %s", (...args) => {
    expect(run(() => args).status).toBe(0);
  });

  it.each<[string, (directory: string) => string[]]>([
    ["-cF file", (d) => ["pr", "review", "1", "-cF", body(d)]],
    ["flag before subcommand", () => ["pr", "-R", "o/r", "review", "1", "-b", malformed]],
    ["full api URL", () => ["api", "https://api.github.com/repos/o/r/pulls/1/reviews", "-f", `body=${malformed}`]],
    ["empty argument first", () => ["", "pr", "review", "-R", "o/r", "-b", malformed]],
    ["GHES URL with query", () => ["api", "https://ghe.example/api/v3/repos/o/r/pulls/1/reviews?x=1", "-f", `body=${malformed}`]],
    ["--hostname before path", () => ["api", "--hostname", "github.com", "repos/o/r/pulls/1/reviews", "-f", `body=${malformed}`]],
    ["review update", () => ["api", "-X", "PUT", "repos/o/r/pulls/1/reviews/5", "-f", `body=${malformed}`]],
    ["review submission", () => ["api", "repos/o/r/pulls/1/reviews/5/events", "-f", "event=APPROVE", "-f", `body=${malformed}`]],
    ["--input beats a body field", (d) => ["api", "repos/o/r/pulls/1/reviews", "--input", body(d), "-f", "body=clean"]],
  ])("applies the attestation guard: %s", (name, args) => {
    const file = name.startsWith("--input") ? JSON.stringify({ body: malformed }) : malformed;
    const result = run(args, { file });

    expect(result.stderr).toMatch(/malformed-attestation/);
    expect(result.status).toBe(65);
    expect(result.seen).toBeNull();
  });

  it.each<[string, string[]]>([
    ["field name", ["project", "field-create", "1", "--name", syntheticCredential]],
    ["field name, fused", ["project", "field-create", "1", `--name=${syntheticCredential}`]],
    ["field options", ["project", "field-create", "1", "--single-select-options", `a,${syntheticCredential}`]],
  ])("scrubs a new name or option: %s", (_name, args) => {
    const result = run(() => args);

    expect(result.status).toBe(0);
    expect(result.seen).toContain(redactionMarker("vendor-key"));
    expect(result.seen).not.toContain(syntheticCredential);
  });

  it.each(["--name", "-n"])("refuses a label rename: %s", (flag) => {
    const result = run(() => ["label", "edit", "bug", flag, syntheticCredential]);

    expect(result.stderr).toContain("label name");
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  // gh's `--help` is a bool, so it does not swallow the subcommand after it.
  it.each(["gist --help create --help=false", "--help gist create --help=false"])(
    "refuses stdin gist content: gh %s",
    (command) => {
      const result = run(() => command.split(" "), { input: syntheticCredential });

      expect(result.stderr).toMatch(/stdin-backed/);
      expect(result.status).toBe(64);
      expect(result.seen).toBeNull();
    },
  );

  it.each(["files[a.txt][content]", "tree[][content]"])("refuses a nested content field: %s", (key) => {
    const result = run(() => ["api", "gists", "-f", `${key}=${syntheticCredential}`]);

    expect(result.stderr).toContain("refusing to rewrite GitHub repository content");
    expect(result.status).not.toBe(0);
    expect(result.seen).toBeNull();
  });

  // What the fake gh reads from stdin is what a real one could publish.
  it.each([
    ["an alias", ["mygist"], ""],
    ["a command that takes no input", ["pr", "list"], ""],
    ["secret set", ["secret", "set", "X"], "piped"],
    ["variable set", ["variable", "set", "X", "--body", "v"], ""],
    ["auth login", ["auth", "login", "--with-token"], "piped"],
    ["ssh-key add", ["ssh-key", "add"], "piped"],
  ])("gives gh stdin only where it is needed: %s", (_name, args, received) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "paperclip-gh-stdin-"));
    temporaryDirectories.push(directory);
    const target = path.join(directory, "gh-target.mjs");
    writeFileSync(
      target,
      '#!/usr/bin/env node\nimport { readFileSync } from "node:fs";\nprocess.stdout.write(readFileSync(0));\n',
      { mode: 0o755 },
    );
    const result = spawnSync(process.execPath, ["--import", "tsx", runtimeEntryPoint, target, ...args], {
      cwd: repositoryRoot,
      encoding: "utf8",
      input: "piped",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(received);
  });
});

describe("BLO-66022: a credential-shaped file name is never printed", () => {
  const secret = `token: ${syntheticCredential}\n`;

  it.each([
    ["a content refusal", secret, (file: string) => ["api", "repos/o/r/contents/a", "-F", `content=@${file}`]],
    ["a rewrite notice", secret, (file: string) => ["pr", "comment", "1", "--body-file", file]],
    ["an unreadable --input", '{"body":"a\\nb",}', (file: string) => ["api", "repos/o/r/issues", "--input", file]],
    ["a gist refusal", null, (file: string) => ["gist", "create", `${file}*`]],
    ["a missing file", null, (file: string) => ["pr", "comment", "1", "--body-file", file]],
  ])("in %s", (_name, contents, args) => {
    const { directory, target } = makeFixture();
    const file = path.join(directory, `${syntheticCredential}.md`);
    if (contents !== null) writeFileSync(file, contents);

    const result = spawnSync(process.execPath, ["--import", "tsx", runtimeEntryPoint, target, ...args(file)], {
      cwd: repositoryRoot,
      encoding: "utf8",
    });

    expect(result.stderr).toContain("paperclip-github-egress: ");
    expect(result.stderr).toContain(redactionMarker("vendor-key"));
    expect(result.stderr).not.toContain(syntheticCredential);
  });
});
