import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  addedLinesFromPatch,
  classifyForcePush,
  classifyGitInvocation,
  commitsForRefUpdate,
  formatRefusal,
  type GitAliasBypass,
  GitEgressInputError,
  GitEgressScanError,
  gitGlobalOptions,
  parsePrePushInput,
  scanAnnotatedTags,
  scanCommit,
  scanPrePushUpdates,
  splitAliasExpansion,
  TAG_PEEL_LIMIT,
  type GitPushFinding,
  type GitReader,
} from "./github-git-egress-shim.js";
import { ENVIRONMENT_DUMP_MIN_RUN, scrubGitHubEgressText } from "./github-egress-scrub.js";
import { IDENTIFIER_CLASS_DECISION_URL } from "./security-decision-records.js";

/**
 * An environment dump, assembled rather than pasted.
 *
 * Every fixture in this file is built from parts on purpose. A literal
 * credential here would be committed, and CI scans the COMMIT RANGE with
 * gitleaks — so a literal would trip the secret gate inside the very pull
 * request that adds a secret-containment control, and could then only be
 * cleared by rewriting the commit rather than by deleting the line.
 */
function environmentDump(): string {
  return ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHOES"]
    .map((name, index) => `${name}=value-${index}`)
    .join("\n");
}

/** A vendor-key-shaped token, assembled for the same reason as the dump above. */
function vendorKey(): string {
  return `${["gh", "p"].join("")}_${"Ab3".repeat(9)}`;
}

/** A raw commit object, as `cat-file commit` prints it. */
function commitObject(message: string): string {
  return `tree ${"c".repeat(40)}\nauthor T <t@example.invalid> 1700000000 +0000\n\n${message}`;
}

/** A git reader backed by a fixed map, so no repository is needed. */
function fakeGit(responses: Record<string, string | null>): GitReader {
  return (args: string[]) => {
    const key = args.join(" ");
    return key in responses ? responses[key]! : null;
  };
}

describe("classifyGitInvocation", () => {
  it("finds a bare push", () => {
    const result = classifyGitInvocation(["push", "origin", "main"]);
    expect(result.isPush).toBe(true);
    expect(result.subcommand).toBe("push");
  });

  it("is not fooled by a global option that takes a separate value", () => {
    // The regression this guards: treating `-c` as a valueless flag makes
    // `foo=bar` read as the subcommand, and the push sails past the guard.
    for (const argv of [
      ["-c", "foo=bar", "push"],
      ["-C", "/tmp/repo", "push"],
      ["--git-dir", "/tmp/repo/.git", "push"],
      ["--work-tree", "/tmp/repo", "push"],
    ]) {
      expect(classifyGitInvocation(argv).isPush, argv.join(" ")).toBe(true);
    }
  });

  it("handles the self-contained --opt=value spelling", () => {
    expect(classifyGitInvocation(["--git-dir=/tmp/r/.git", "push"]).isPush).toBe(true);
  });

  it("does not classify unrelated subcommands as a push", () => {
    for (const sub of ["status", "commit", "fetch", "log", "diff"]) {
      expect(classifyGitInvocation([sub]).isPush, sub).toBe(false);
    }
  });

  it("resolves an alias that expands to a push", () => {
    const resolve = (name: string) => (name === "yolo" ? "push --force" : null);
    expect(classifyGitInvocation(["yolo"], resolve).isPush).toBe(true);
  });

  it("resolves a chain of aliases, and stops rather than looping forever", () => {
    const chain: Record<string, string> = { a: "b", b: "c", c: "push" };
    expect(classifyGitInvocation(["a"], (n) => chain[n] ?? null).isPush).toBe(true);

    const cyclic: Record<string, string> = { x: "y", y: "x" };
    expect(classifyGitInvocation(["x"], (n) => cyclic[n] ?? null).isPush).toBe(false);
  });

  it("does not try to parse a shell alias", () => {
    // Assembled from parts on purpose. scripts/check-no-git-push.mjs scans
    // string literals in this tree for those two words together, and the
    // `paperclip:allow-git-push` marker that opts a line out asserts an
    // operator-approved push path exists. This is a test fixture and no such
    // path exists, so spending that escape hatch here would put a false claim
    // inside a security control.
    const shellAlias = `!git ${"push"} --all`;
    expect(classifyGitInvocation(["sh"], () => shellAlias).isPush).toBe(false);
  });

  it("sees a bypass through every quoting form git dequotes", () => {
    // Git does NOT split an alias on whitespace — it runs `split_cmdline()`,
    // which applies shell quoting. Splitting on /\s+/ left `"--no-verify"` with
    // its quotes attached, matched nothing, and pushed unscanned.
    //
    // Every form below was measured against git 2.47.3 as a REAL bypass: with
    // `-c core.hooksPath=<h> -c 'alias.q=<form>' q origin HEAD:refs/heads/t`
    // the push exited 0, the hook did not run, and the ref landed on the bare
    // remote. They are regression cases, not hypotheses.
    const forms: Array<[string, string, GitAliasBypass["reason"]]> = [
      ["bare", "push --no-verify", "no-verify"],
      ["double-quoted", 'push "--no-verify"', "no-verify"],
      ["single-quoted", "push '--no-verify'", "no-verify"],
      ["split across a quote boundary", 'push "--no-ver"ify', "no-verify"],
      ["backslash-escaped", "push \\-\\-no-verify", "no-verify"],
      ["bare hooks path", "-c core.hooksPath=/tmp/empty push", "hooks-path"],
      ["quoted hooks path", '-c "core.hooksPath=/tmp/empty" push', "hooks-path"],
    ];
    for (const [label, expansion, reason] of forms) {
      const result = classifyGitInvocation(["q"], (name) =>
        name === "q" ? expansion : null,
      );
      expect(result.aliasBypass, label).toMatchObject({ alias: "q", reason });
    }
  });

  it("splits an alias only on the whitespace git splits on", () => {
    const jsWhitespace = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code))
      .filter((char) => /\s/.test(char));
    for (const char of jsWhitespace) {
      const joined = `a${char}b`;
      expect(splitAliasExpansion(joined), `U+${char.charCodeAt(0).toString(16)}`)
        .toEqual(" \t\n\r".includes(char) ? ["a", "b"] : [joined]);
    }
  });

  it("fails closed on an alias it cannot tokenise", () => {
    // Git rejects an unclosed quote outright (`fatal: bad alias.q string:
    // unclosed quote`), so nothing publishes either way — but the guard must
    // not make its safety depend on git's parser agreeing with ours.
    const result = classifyGitInvocation(["q"], (name) =>
      name === "q" ? 'push "--no-verify' : null,
    );
    expect(result.aliasBypass).toMatchObject({ alias: "q", reason: "unquotable" });
  });

  it("does not refuse an ordinary alias that merely contains quotes", () => {
    // Failing closed on the presence of a quote would reject legitimate
    // aliases; it is an unparseable expansion that is refused, not a quoted one.
    const result = classifyGitInvocation(["p"], (name) =>
      name === "p" ? 'push "origin" main' : null,
    );
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toBeNull();
  });

  it("detects the hook-skipping flag", () => {
    expect(classifyGitInvocation(["push", "--no-verify"]).hasNoVerify).toBe(true);
    expect(classifyGitInvocation(["push"]).hasNoVerify).toBe(false);
  });

  it.each([["--no-veri"], ["--no-verif"]])(
    "detects the hook-skipping flag spelled as the abbreviation %s",
    (flag) => {
      // Git's parse-options accepts any UNAMBIGUOUS long-option abbreviation, so
      // these are `--no-verify` to git while matching no literal spelling.
      // Measured against git 2.47.3: `git -c core.hooksPath=<h> push --no-veri
      // origin HEAD:refs/heads/t` printed no hook output and landed the ref on
      // the remote, while the same push without the flag ran the hook and was
      // refused. `--no-veri` is the shortest that works — `--no-ver` and
      // shorter are ambiguous with `--no-verbose` and git rejects them.
      expect(classifyGitInvocation(["push", flag]).hasNoVerify).toBe(true);
    },
  );

  it.each([["--no-ver"], ["--no-ve"], ["--no-v"], ["--no"], ["--n"]])(
    "refuses %s too, though git rejects it as ambiguous",
    (flag) => {
      // Refusing a spelling git will not accept costs nothing — no command git
      // would have run is turned away — and it keeps the test "could this be
      // that flag?" rather than an enumeration that a future git could outgrow.
      expect(classifyGitInvocation(["push", flag]).hasNoVerify).toBe(true);
    },
  );

  it("does not mistake the end-of-options separator for the flag", () => {
    // `--` is a prefix of nothing meaningful and must not trip the length floor.
    expect(classifyGitInvocation(["push", "--"]).hasNoVerify).toBe(false);
  });

  it("does not mistake --verify for --no-verify", () => {
    expect(classifyGitInvocation(["push", "--verify"]).hasNoVerify).toBe(false);
  });

  it("detects an abbreviated hook-skipping flag inside an alias expansion", () => {
    // The alias leg had the same gap: `alias.q = push --no-veri` pushed
    // unscanned against git 2.47.3.
    const result = classifyGitInvocation(["q"], (name) =>
      name === "q" ? "push --no-veri" : null,
    );
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toMatchObject({ alias: "q", reason: "no-verify" });
  });

  it("does not treat `push -n` as a hook bypass, because it is --dry-run", () => {
    // For `push`, `-n` is --dry-run, not --no-verify (see the subcommand's own
    // `-h` output). Refusing
    // it would reject a safe command while giving a false reason, and it is
    // harmless twice over: verified against git 2.47.3, the pre-push hook still
    // runs under --dry-run, and a dry run publishes nothing even if it did not.
    expect(classifyGitInvocation(["push", "-n"]).hasNoVerify).toBe(false);
  });

  it("reports a caller-supplied core.hooksPath override, however it is spelled", () => {
    // Each of these overrode a guard injected at the FRONT of argv when
    // measured against git 2.47.3, because git takes the last value for a key.
    const cases: Array<[string, string[]]> = [
      ["-c", ["-c", "core.hooksPath=/tmp/empty", "push"]],
      ["case-folded key", ["-c", "CORE.HOOKSPATH=/tmp/empty", "push"]],
      ["--config-env=", ["--config-env=core.hooksPath=HP", "push"]],
      ["--config-env separate", ["--config-env", "core.hooksPath=HP", "push"]],
    ];
    for (const [label, argv] of cases) {
      const result = classifyGitInvocation(argv);
      expect(result.isPush, label).toBe(true);
      expect(result.hooksPathOverride, label).not.toBeNull();
    }
  });

  it("leaves hooksPathOverride null for unrelated config", () => {
    const result = classifyGitInvocation(["-c", "user.name=someone", "push"]);
    expect(result.isPush).toBe(true);
    expect(result.hooksPathOverride).toBeNull();
  });

  it("still sees the push when an alias expansion leads with its own global options", () => {
    // Reading only the expansion's first word classifies this as a `-c`
    // subcommand, so the guard is never injected and the alias pushes freely.
    // Measured as a working bypass against git 2.47.3.
    const resolve = (name: string) =>
      name === "sneaky" ? "-c core.hooksPath=/tmp/empty push" : null;
    const result = classifyGitInvocation(["sneaky"], resolve);
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toMatchObject({ alias: "sneaky", reason: "hooks-path" });
  });

  it("reports an alias whose expansion skips the hook", () => {
    const resolve = (name: string) => (name === "yolo" ? "push --no-verify" : null);
    const result = classifyGitInvocation(["yolo"], resolve);
    expect(result.isPush).toBe(true);
    // argv itself carries no --no-verify; the bypass is only in the expansion,
    // and git applies it after the command line, so injection cannot beat it.
    expect(result.hasNoVerify).toBe(false);
    expect(result.aliasBypass).toMatchObject({ alias: "yolo", reason: "no-verify" });
  });

  it("carries a bypass found part-way along an alias chain", () => {
    const chain: Record<string, string> = { a: "-c core.hooksPath=/tmp/empty b", b: "push" };
    const result = classifyGitInvocation(["a"], (n) => chain[n] ?? null);
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toMatchObject({ alias: "a", reason: "hooks-path" });
  });

  it("ignores a bypass on an alias that never reaches a push", () => {
    // `git amend` skipping commit-msg hooks is not this guard's business, and
    // refusing it would break unrelated tooling.
    const resolve = (name: string) => (name === "amend" ? "commit --amend --no-verify" : null);
    const result = classifyGitInvocation(["amend"], resolve);
    expect(result.isPush).toBe(false);
    expect(result.aliasBypass).toBeNull();
  });

  it("reports no alias bypass for an ordinary push alias", () => {
    const resolve = (name: string) => (name === "p" ? "push --force-with-lease" : null);
    const result = classifyGitInvocation(["p"], resolve);
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toBeNull();
  });

  it("resolves an alias the invocation defines on its own command line", () => {
    // The hole this closes, measured end to end against git 2.47.3:
    //   git -c alias.yolo='push --no-verify' yolo origin HEAD:refs/heads/t
    // pushed to the remote with the pre-push hook never running. A separate
    // `git config --get alias.yolo` run beside it exits 1 with no output, so a
    // lookup in another process cannot see the definition at all — consulting
    // only `resolveAlias` classified `yolo` as not-a-push, left argv untouched,
    // and git then expanded the alias itself. The definition is therefore read
    // out of argv rather than looked up. No resolver is passed here on purpose.
    const result = classifyGitInvocation(["-c", "alias.yolo=push --no-verify", "yolo"]);
    expect(result.isPush).toBe(true);
    // argv itself carries no --no-verify; only the expansion does.
    expect(result.hasNoVerify).toBe(false);
    expect(result.aliasBypass).toMatchObject({ alias: "yolo", reason: "no-verify" });
  });

  it("resolves a command-line alias that expands to an ordinary push", () => {
    // The other half of the same hole, and the half that is not a refusal:
    // classifying this as a push is what makes the wrapper inject the guard.
    // Verified against git 2.47.3 — with `-c core.hooksPath=` injected the hook
    // ran and aborted the push; without it the push went through unscanned.
    const result = classifyGitInvocation(["-c", "alias.p=push", "p", "origin", "main"]);
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toBeNull();
    expect(result.subcommandIndex).toBe(2);
  });

  it("reads a command-line alias however git would spell it", () => {
    const cases: Array<[string, string[], Record<string, string>]> = [
      ["-c", ["-c", "alias.yolo=push", "yolo"], {}],
      // Section and variable names are both case-insensitive in git config;
      // `-c alias.YOLO=` and `-c ALIAS.yolo=` each define what `git yolo` runs.
      ["case-folded name", ["-c", "alias.YOLO=push", "yolo"], {}],
      ["case-folded section", ["-c", "ALIAS.yolo=push", "yolo"], {}],
      ["--config-env=", ["--config-env=alias.yolo=A_PUSH", "yolo"], { A_PUSH: "push" }],
      ["--config-env separate", ["--config-env", "alias.yolo=A_PUSH", "yolo"], { A_PUSH: "push" }],
    ];
    for (const [label, argv, env] of cases) {
      expect(classifyGitInvocation(argv, undefined, env).isPush, label).toBe(true);
    }
  });

  it("takes the LAST command-line definition of an alias, as git does", () => {
    // `git -c alias.d=status -c alias.d='push --no-verify' config --get-all
    // alias.d` prints both, and git runs the last. Taking the first would read
    // this invocation as a `status` and wave the push through.
    const result = classifyGitInvocation([
      "-c",
      "alias.d=status",
      "-c",
      "alias.d=push --no-verify",
      "d",
    ]);
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toMatchObject({ reason: "no-verify" });
  });

  it("prefers a command-line definition over one in config, as git does", () => {
    const result = classifyGitInvocation(
      ["-c", "alias.p=push --no-verify", "p"],
      () => "status",
    );
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toMatchObject({ reason: "no-verify" });
  });

  it("carries command-line definitions made inside an alias expansion", () => {
    // `alias.outer = -c alias.inner=push inner` reaches a push in git 2.47.3:
    // the expansion's own `-c` defines an alias git then resolves. Scanning the
    // expansion for its subcommand but discarding what it DEFINES loses the
    // chain one hop early.
    const result = classifyGitInvocation(["-c", "alias.outer=-c alias.inner=push inner", "outer"]);
    expect(result.isPush).toBe(true);
  });

  it("does not treat a command-line alias to a non-push as a push", () => {
    const result = classifyGitInvocation(["-c", "alias.st=status --short", "st"]);
    expect(result.isPush).toBe(false);
    expect(result.aliasBypass).toBeNull();
  });

  it("refuses an alias chain deeper than the hop limit rather than passing it", () => {
    // Measured against git 2.47.3 with `alias.a1=a2 … alias.a5=push`: hops 0-3
    // walk a1→a5 and resolution ends with `isPush` still false, so `buildGitArgv`
    // returned argv untouched, no `core.hooksPath` was injected, and git then
    // expanded the whole chain to a push that ran no hook —
    // `git a1 origin HEAD:refs/heads/deep5` landed the ref on the remote. The
    // same chain WITH the guard's `-c` did run the hook, which is what makes the
    // missing injection the hole rather than the depth.
    const chain: Record<string, string> = {
      a1: "a2",
      a2: "a3",
      a3: "a4",
      a4: "a5",
      a5: "push",
    };
    const result = classifyGitInvocation(["a1", "origin", "HEAD:refs/heads/deep5"], (name) =>
      chain[name] ?? null,
    );
    // The refusal does not depend on `isPush`: whether it reaches a push is
    // exactly the question resolution ran out of budget to answer.
    expect(result.aliasBypass).toMatchObject({ alias: "a1", reason: "alias-depth" });
    expect(result.aliasBypass?.chain).toEqual(["a1", "a2", "a3", "a4", "a5"]);
  });

  it("resolves a chain that reaches a push within the hop limit without refusing", () => {
    const chain: Record<string, string> = { a1: "a2", a2: "a3", a3: "a4", a4: "push" };
    const result = classifyGitInvocation(["a1"], (name) => chain[name] ?? null);
    expect(result.isPush).toBe(true);
    expect(result.aliasBypass).toBeNull();
  });

  it("does not refuse a deep chain that ends in something git would not resolve", () => {
    // Running out of hops is only a refusal when the chain is still LIVE. A tail
    // git cannot resolve either is genuinely not a push, and refusing it would
    // reject a command that publishes nothing.
    const chain: Record<string, string> = { b1: "b2", b2: "b3", b3: "b4", b4: "status" };
    const result = classifyGitInvocation(["b1"], (name) => chain[name] ?? null);
    expect(result.isPush).toBe(false);
    expect(result.aliasBypass).toBeNull();
  });

  it("ignores a --config-env alias naming a variable that is not set", () => {
    // git would fail the invocation outright; there is no expansion to parse,
    // and inventing one would refuse a push over a definition that never
    // existed.
    expect(classifyGitInvocation(["--config-env=alias.yolo=NOPE", "yolo"], undefined, {}).isPush).toBe(
      false,
    );
  });
});

describe("gitGlobalOptions", () => {
  it("returns the options that precede the subcommand", () => {
    expect(gitGlobalOptions(["-C", "/repo", "-c", "alias.p=push", "p", "origin"])).toEqual([
      "-C",
      "/repo",
      "-c",
      "alias.p=push",
    ]);
    expect(gitGlobalOptions(["push", "origin"])).toEqual([]);
    expect(gitGlobalOptions([])).toEqual([]);
  });
});

describe("parsePrePushInput", () => {
  it("parses git's ref-update lines and ignores blank ones", () => {
    const [a, b] = ["a".repeat(40), "b".repeat(40)];
    const updates = parsePrePushInput(
      `refs/heads/main ${a} refs/heads/main ${b}\n\nrefs/heads/x ${b} refs/heads/x ${a}\n`,
    );
    expect(updates).toHaveLength(2);
    expect(updates[0]).toEqual({
      localRef: "refs/heads/main",
      localSha: a,
      remoteRef: "refs/heads/main",
      remoteSha: b,
    });
  });

  it("parses new tags, deletions and SHA-256 object ids", () => {
    const [oid, zero] = ["c".repeat(40), "0".repeat(40)];
    const [oid256, zero256] = ["d".repeat(64), "0".repeat(64)];
    const updates = parsePrePushInput(
      [
        `refs/tags/v1 ${oid} refs/tags/v1 ${zero}`,
        `(delete) ${zero} refs/heads/x ${oid}`,
        `refs/heads/y ${oid256} refs/heads/y ${zero256}`,
      ].join("\n"),
    );
    expect(updates.map((u) => [u.localSha, u.remoteSha])).toEqual([
      [oid, zero],
      [zero, oid],
      [oid256, zero256],
    ]);
  });

  it.each(["HEAD", "-x", "abc123", "A".repeat(40), "a".repeat(41), "a".repeat(63)])(
    "throws when either sha field is %s",
    (bad) => {
      const good = "a".repeat(40);
      for (const [local, remote] of [
        [bad, good],
        [good, bad],
      ]) {
        const input = `refs/heads/x ${local} refs/heads/x ${remote}\nrefs/heads/y ${good} refs/heads/y ${good}\n`;
        expect(() => parsePrePushInput(input)).toThrow(GitEgressInputError);
      }
    },
  );

  it("keeps a local name that holds spaces, and whitespace that is part of a ref name", () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(40));
    const topic = "refs/heads/topic\u00a0x\u00a0";
    expect(parsePrePushInput(`HEAD^{/fix a thing} ${a} refs/heads/x ${b}\n${topic} ${c} ${topic} ${d}\n`)).toEqual([
      { localRef: "HEAD^{/fix a thing}", localSha: a, remoteRef: "refs/heads/x", remoteSha: b },
      { localRef: topic, localSha: c, remoteRef: topic, remoteSha: d },
    ]);
  });

  it("returns nothing for empty input", () => {
    expect(parsePrePushInput("")).toEqual([]);
  });

  it("throws on a non-empty line it cannot parse rather than scanning it as nothing", () => {
    // Not expected from git — the format is fixed. It is closed anyway because skipping was the one
    // fail-open shape left in the module, and the worst kind: `runPrePushHook`
    // treats an empty update list as a PASS, so a line that silently failed to
    // parse would publish its ref unscanned rather than merely under-report.
    expect(() => parsePrePushInput("refs/heads/main aaa refs/heads/main")).toThrow(
      GitEgressInputError,
    );
  });
});

describe("commitsForRefUpdate", () => {
  const zero = "0".repeat(40);

  it("excludes the remote tip AND everything already published when the remote has the ref", () => {
    // PEN-3907. This was a bare `old..new` two-dot range, which re-reported
    // every commit a rebase pulled in from upstream: measured 43 commits in
    // range on one force-push, 4 flagged and all 4 already on `origin/master`.
    // `remoteSha` stays in the exclusion set because the pre-push hook's view
    // of the remote is authoritative and can be AHEAD of the local
    // remote-tracking ref; `--remotes` is what removes the upstream commits.
    const seen: string[][] = [];
    const runGit: GitReader = (args) => {
      seen.push(args);
      return "c1\nc2\n";
    };
    const commits = commitsForRefUpdate(
      { localRef: "r", localSha: "new", remoteRef: "r", remoteSha: "old" },
      runGit,
    );
    expect(seen[0]).toEqual(["rev-list", "new", "--not", "old", "--remotes"]);
    expect(commits).toEqual(["c1", "c2"]);
  });

  it("narrows both arms the same way, so a fresh branch name is not a softer path", () => {
    // The asymmetry this removes was not enforcing anything: an author refused
    // by the strict arm could push the identical commits under a branch name
    // the remote does not have and take the lenient one. Pinning both arms to
    // the same exclusion keeps that from silently coming back.
    const armFor = (remoteSha: string): string[] => {
      const seen: string[][] = [];
      commitsForRefUpdate(
        { localRef: "r", localSha: "new", remoteRef: "r", remoteSha },
        (args) => {
          seen.push(args);
          return "";
        },
      );
      return seen[0];
    };

    expect(armFor(zero)).toContain("--remotes");
    expect(armFor("old")).toContain("--remotes");
  });

  it("excludes everything already published when the ref is new", () => {
    // Without `--not --remotes` a new branch re-reports the repository's whole
    // history, which would refuse pushes over material that is already public.
    const seen: string[][] = [];
    const runGit: GitReader = (args) => {
      seen.push(args);
      return "c1\n";
    };
    commitsForRefUpdate(
      { localRef: "r", localSha: "new", remoteRef: "r", remoteSha: zero },
      runGit,
    );
    expect(seen[0]).toEqual(["rev-list", "new", "--not", "--remotes"]);
  });

  it("treats a branch deletion as publishing nothing", () => {
    const commits = commitsForRefUpdate(
      { localRef: "", localSha: zero, remoteRef: "r", remoteSha: "old" },
      () => {
        throw new Error("git must not be consulted for a deletion");
      },
    );
    expect(commits).toEqual([]);
  });

  it("refuses rather than reporting an empty range when rev-list fails", () => {
    // The regression this guards: returning [] on a failed read makes the push
    // look like it publishes nothing, so it proceeds entirely unscanned. A
    // `maxBuffer` overflow reaches here, which makes the largest pushes the
    // likeliest to slip through.
    expect(() =>
      commitsForRefUpdate(
        { localRef: "r", localSha: "new", remoteRef: "r", remoteSha: "old" },
        () => null,
      ),
    ).toThrow(GitEgressScanError);
  });
});

describe("addedLinesFromPatch", () => {
  it("strips the marker from added lines and drops everything else", () => {
    const patch = ["--- a/f", "+++ b/f", "@@ -0,0 +1 @@", "+ADDED=1", "-REMOVED=1", " CONTEXT=1"].join(
      "\n",
    );
    expect(addedLinesFromPatch(patch)).toBe("ADDED=1");
  });

  it("keeps an added content line whose own text begins with ++", () => {
    // Skipping every `+++` line to drop the `+++ b/path` header also discarded
    // added CONTENT beginning `++`, which git emits as `+++...`. Reproduced
    // against git 2.47.3: committing a file whose first line is `++<token>`
    // produced the patch line `+++<token>`, and it was dropped before the
    // scrubber ever saw it. The vendor-key and JWT detectors are `\b`-anchored
    // substring matches rather than line-anchored, so dropping the line drops
    // the whole detection.
    //
    // Position, not spelling, separates the two: `+++` is a header only before
    // the first `@@` of a file block.
    const patch = [
      "diff --git a/leak.txt b/leak.txt",
      "--- /dev/null",
      "+++ b/leak.txt",
      "@@ -0,0 +1,2 @@",
      "+++MARKER=1",
      "+normal line",
    ].join("\n");
    expect(addedLinesFromPatch(patch)).toBe("++MARKER=1\nnormal line");
  });

  it("still drops the +++ file header when content in the same patch starts with ++", () => {
    const patch = [
      "diff --git a/a.txt b/a.txt",
      "+++ b/a.txt",
      "@@ -0,0 +1 @@",
      "+plain",
      "diff --git a/b.txt b/b.txt",
      "+++ b/b.txt",
      "@@ -0,0 +1 @@",
      "+++ two-plus-space",
    ].join("\n");
    // Neither `+++ b/a.txt` nor `+++ b/b.txt` is content; the last line is, and
    // it survives even though it is spelled exactly like a header.
    expect(addedLinesFromPatch(patch)).toBe("plain\n@@\n++ two-plus-space");
  });

  it("keeps a line-anchored detector working through a diff", () => {
    // THE regression this function exists for. The environment-dump detector
    // anchors on `^[A-Z][A-Z0-9_]{2,}=`; in a raw patch every added line starts
    // with `+`, so the anchor never matches and the PEN-2526 class goes
    // undetected. Scanning the raw patch below must find nothing; scanning the
    // normalised text must find the dump.
    const patch = environmentDump()
      .split("\n")
      .map((line) => `+${line}`)
      .join("\n");
    const findings = scanCommit(
      "deadbeefcafe0000",
      fakeGit({
        "cat-file commit deadbeefcafe0000": commitObject("add config\n"),
        "log -1 --encoding=UTF-8 --format=%B deadbeefcafe0000": "add config\n",
        "show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv deadbeefcafe0000": patch,
      }),
    );
    expect(findings.map((f) => f.where)).toEqual(["content"]);
    expect(findings[0]!.classes).toContain("environment-dump");
  });

  it.each([
    ["two hunks", "@@ -20,0 +25 @@"],
    ["two files", "diff --git a/b.sh b/b.sh\n--- a/b.sh\n+++ b/b.sh\n@@ -0,0 +1 @@"],
  ])("does not join added lines from %s into one environment dump", (_name, boundary) => {
    const lines = environmentDump().split("\n").map((line) => `+${line}`);
    const oneBlock = ["@@ -10,0 +11,5 @@", ...lines];
    const split = ["@@ -10,0 +11,4 @@", ...lines.slice(0, 4), boundary, ...lines.slice(4)];

    const scan = (patch: string[]) => scrubGitHubEgressText(addedLinesFromPatch(patch.join("\n")));
    expect(scan(split).classes).toEqual([]);
    expect(scan(oneBlock).classes).toEqual(["environment-dump"]);
  });
});

const commitObject = (message: string) => `tree 0\n\n${message}`;

describe("scanCommit", () => {
  const sha = "abcdef0123456789abcdef0123456789abcdef01";

  it("finds material in a commit message", () => {
    const findings = scanCommit(
      sha,
      fakeGit({
        [`cat-file commit ${sha}`]: commitObject(`wip\n\n${environmentDump()}\n`),
        [`log -1 --encoding=UTF-8 --format=%B ${sha}`]: `wip\n\n${environmentDump()}\n`,
        [`show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv ${sha}`]: "",
      }),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.where).toBe("message");
    expect(findings[0]!.shortCommit).toBe("abcdef012345");
    expect(findings[0]!.subject).toBe("wip");
  });

  it("redacts the subject it reports, so the refusal cannot republish the material", () => {
    // The subject of a one-line commit IS the text that fired the detector, so
    // reporting it verbatim carries the credential out of the control through
    // stderr and the run log — the disclosure shape this whole path exists to
    // stop. The finding must never hold the raw value.
    const token = vendorKey();
    const subject = `fix: drop ${token} from config`;
    const findings = scanCommit(
      sha,
      fakeGit({
        [`cat-file commit ${sha}`]: commitObject(`${subject}\n`),
        [`log -1 --encoding=UTF-8 --format=%B ${sha}`]: `${subject}\n`,
        [`show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv ${sha}`]: "",
      }),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.where).toBe("message");
    expect(findings[0]!.subject).not.toContain(token);
    expect(findings[0]!.subject).toContain("redacted: vendor-key");
    // The surrounding prose survives — the point is a recognisable subject, not
    // an opaque one.
    expect(findings[0]!.subject).toContain("fix: drop");
  });

  it("redacts a subject whose material only a line-anchored detector sees", () => {
    // Joined into one line the dump no longer matches, so the subject printed it.
    const subject = environmentDump().split("\n").join(" ");
    expect(scrubGitHubEgressText(subject).redacted).toBe(false);
    const findings = scanCommit(
      sha,
      fakeGit({
        [`cat-file commit ${sha}`]: commitObject(`${environmentDump()}\n`),
        [`log -1 --encoding=UTF-8 --format=%B ${sha}`]: `${environmentDump()}\n`,
        [`show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv ${sha}`]: "",
      }),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.subject).not.toContain("ECHOES=value-4");
    expect(findings[0]!.subject).toContain("redacted");
  });

  it("passes a commit that adds an RFC-XML draft reference (BLO-41262)", () => {
    // The same predicate gates both doors, so the gh-side false positive was
    // also a pre-push refusal: bumping a `<seriesInfo value='draft-…'/>`
    // reference is an ordinary edit and must push.
    const findings = scanCommit(
      sha,
      fakeGit({
        [`cat-file commit ${sha}`]: commitObject("docs: bump the multicast reference\n"),
        [`log -1 --encoding=UTF-8 --format=%B ${sha}`]: "docs: bump the multicast reference\n",
        [`show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv ${sha}`]:
          // Derived — see github-egress-scrub.test.ts on why.
          `+  <seriesInfo name='Internet-Draft' value='${["draft", "ramadan", "moq", "multicast", "00"].join("-")}'/>\n`,
      }),
    );
    expect(findings).toEqual([]);
  });

  it("passes a clean commit", () => {
    const findings = scanCommit(
      sha,
      fakeGit({
        [`cat-file commit ${sha}`]: commitObject("fix: tidy the readme\n"),
        [`log -1 --encoding=UTF-8 --format=%B ${sha}`]: "fix: tidy the readme\n",
        [`show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv ${sha}`]: "+Hello, world.\n",
      }),
    );
    expect(findings).toEqual([]);
  });

  it("refuses when a read it needs fails, rather than skipping that leg", () => {
    // Each read decides part of the verdict, so skipping one reports a commit
    // clean that was never inspected. `fakeGit` returns null for any key it is
    // not given, so each case below omits exactly one read.
    const complete: Record<string, string> = {
      [`cat-file commit ${sha}`]: commitObject("wip\n"),
      [`log -1 --encoding=UTF-8 --format=%B ${sha}`]: "wip\n",
      [`show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv ${sha}`]: "+clean\n",
    };
    for (const omitted of Object.keys(complete)) {
      const responses = { ...complete };
      delete responses[omitted];
      expect(() => scanCommit(sha, fakeGit(responses)), omitted).toThrow(GitEgressScanError);
    }
  });

  it("drops the carriage returns of a CRLF message from the subject", () => {
    const message = `wip\r\nmore\r\n\r\n${environmentDump()}\r\n`;
    const [finding] = scanCommit(
      sha,
      fakeGit({
        [`cat-file commit ${sha}`]: commitObject(message),
        [`log -1 --encoding=UTF-8 --format=%B ${sha}`]: message,
        [`show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv ${sha}`]: "",
      }),
    );
    expect(finding!.subject).toBe("wip more");
  });

  it("distinguishes an empty read from a failed one", () => {
    // git exits zero with no output for an empty message or an empty diff.
    // That is genuinely nothing to scan and must not be confused with a read
    // that failed, or every such commit would refuse its own push.
    const findings = scanCommit(
      sha,
      fakeGit({
        [`cat-file commit ${sha}`]: commitObject(""),
        [`log -1 --encoding=UTF-8 --format=%B ${sha}`]: "",
        [`show --format= --no-color --cc --unified=4 --inter-hunk-context=0 --text --no-textconv ${sha}`]: "",
      }),
    );
    expect(findings).toEqual([]);
  });
});

describe("scanPrePushUpdates", () => {
  it("reports a commit once even when two pushed refs both reach it", () => {
    const shared = "1111111111111111111111111111111111111111";
    const runGit: GitReader = (args) => {
      if (args[0] === "rev-list") return `${shared}\n`;
      if (args[1] === "commit") return commitObject(`shared\n\n${environmentDump()}\n`);
      return "";
    };
    const findings = scanPrePushUpdates(
      [
        { localRef: "a", localSha: "a1", remoteRef: "a", remoteSha: "a0" },
        { localRef: "b", localSha: "b1", remoteRef: "b", remoteSha: "b0" },
      ],
      runGit,
    );
    expect(findings).toHaveLength(1);
  });
});

describe("scanAnnotatedTags", () => {
  const zero = "0".repeat(40);
  const tagSha = "a".repeat(40);
  const commitSha = "b".repeat(40);

  function tagObject(message: string, name = "v1"): string {
    return [
      `object ${commitSha}`,
      "type commit",
      `tag ${name}`,
      "tagger T <t@example.invalid> 1700000000 +0000",
      "",
      message,
    ].join("\n");
  }

  it("reads a NUL-split key in a tag message", () => {
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: tagObject(`${vendorKey().slice(0, 12)}\0${vendorKey().slice(12)}\n`),
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings.map((finding) => finding.classes)).toEqual([["vendor-key"]]);
  });

  it("finds credential-shaped material in a tag object's own message", () => {
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: tagObject(`Release v1\n\n${environmentDump()}\n`),
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.where).toBe("tag-message");
    expect(findings[0]!.subject).toBe("tag v1");
    expect(findings[0]!.commit).toBe(tagSha);
  });

  it("finds credential-shaped material in the tagger line", () => {
    const raw = tagObject("clean").replace(/^tagger .*$/m, `tagger ${vendorKey()} <t@example.invalid> 1700000000 +0000`);
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: raw,
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings.map((f) => f.where)).toEqual(["tag-header"]);
  });

  it("finds credential-shaped material in a hand-built tag object's tag line", () => {
    const raw = tagObject("clean").replace(/^tag .*$/m, `tag ${vendorKey()}`);
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: raw,
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings.map((f) => f.where)).toEqual(["tag-header"]);
  });

  it("finds credential-shaped material in any other header line of a hand-built tag object", () => {
    const raw = tagObject("clean").replace(/^tagger /m, `foo ${vendorKey()}\ntagger `);
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: raw,
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings.map((f) => f.where)).toEqual(["tag-header"]);
  });

  it("scans a hand-built type line that is not a git object type", () => {
    const raw = tagObject("clean").replace(/^type .*$/m, `type ${vendorKey()}`);
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: raw,
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings.map((f) => f.where)).toEqual(["tag-header"]);
  });

  it("scans a header continuation line with its leading space stripped", () => {
    const raw = tagObject("clean").replace(/^tagger /m, `foo x\n ${"-".repeat(5)}BEGIN RSA PRIVATE KEY${"-".repeat(5)}\ntagger `);
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: raw,
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings.map((f) => f.where)).toEqual(["tag-header"]);
  });

  it("tells the author to fix the tagger identity when a tag-header is refused", () => {
    const text = formatRefusal([
      { commit: tagSha, shortCommit: tagSha.slice(0, 12), subject: "tag v1", where: "tag-header", classes: ["environment-dump"] },
    ]);
    expect(text).toContain("user.name");
  });

  it("finds UTF-16 text in a tag object's message", () => {
    const wide = [...`key ${vendorKey()}`].map((c) => `${c}\0`).join("");
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: tagObject(wide),
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings.map((f) => f.where)).toEqual(["tag-message"]);
  });

  it("does not scan the tagger header as message content", () => {
    // The header block carries an email address. Reporting it would refuse
    // every annotated tag on material the author did not write into the
    // message, so the split has to land after the header's blank line.
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: tagObject("Release v1\n\nJust a normal release.\n"),
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings).toEqual([]);
  });

  it("reads nothing for a lightweight tag", () => {
    // The ref points at a commit, so there is no tag object and the commit leg
    // already covers it.
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: commitSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({ [`cat-file -t ${commitSha}`]: "commit\n" }),
    );
    expect(findings).toEqual([]);
  });

  it("consults git for nothing on a tag deletion", () => {
    expect(
      scanAnnotatedTags(
        { localRef: "", localSha: zero, remoteRef: "refs/tags/v1", remoteSha: commitSha },
        () => {
          throw new Error("git must not be consulted for a deletion");
        },
      ),
    ).toEqual([]);
  });

  it("refuses rather than passing when the tag object cannot be read", () => {
    // Fail closed, for the same reason every other read on this path does: an
    // unreadable tag object is an unscanned tag object.
    expect(() =>
      scanAnnotatedTags(
        { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
        fakeGit({ [`cat-file -t ${tagSha}`]: "tag\n" }),
      ),
    ).toThrow(GitEgressScanError);
  });

  it("terminates on a tag object that points at itself", () => {
    // Git permits a tag pointing at a tag. A cyclic or malformed chain must not
    // spin the push forever.
    const selfReferential = [
      `object ${tagSha}`,
      "type tag",
      "tag loop",
      "tagger T <t@example.invalid> 1700000000 +0000",
      "",
      "nothing interesting",
    ].join("\n");
    expect(
      scanAnnotatedTags(
        { localRef: "refs/tags/loop", localSha: tagSha, remoteRef: "refs/tags/loop", remoteSha: zero },
        fakeGit({
          [`cat-file -t ${tagSha}`]: "tag\n",
          [`cat-file tag ${tagSha}`]: selfReferential,
        }),
      ),
    ).toEqual([]);
  });
  it("refuses a tag with no header `object` line, ignoring one in the message", () => {
    // Header has no valid object line; the message carries one. The walk must
    // neither follow it nor end quietly: the tail would be published unscanned.
    const other = "c".repeat(40);
    const raw = ["type commit", "tag v1", "tagger T <t@example.invalid> 1700000000 +0000", "", `object ${other}`].join("\n");
    expect(() =>
      scanAnnotatedTags(
        { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
        fakeGit({ [`cat-file -t ${tagSha}`]: "tag\n", [`cat-file tag ${tagSha}`]: raw }),
      ),
    ).toThrow(GitEgressScanError);
  });
  it("refuses when the peel budget runs out with a tag still unscanned", () => {
    // Exhaustion must fail closed, exactly as the alias hop limit does. A push
    // of the tag ref publishes every object in the chain, so returning the
    // findings gathered so far would report an unscanned tail clean.
    const chain = Array.from({ length: TAG_PEEL_LIMIT + 1 }, (_, index) =>
      // +1 so the first object is not the all-zero null sha, which reads as a
      // deletion and would return before the walk starts.
      (index + 1).toString(16).padStart(2, "0").repeat(20),
    );
    const responses: Record<string, string> = { [`cat-file -t ${commitSha}`]: "commit\n" };
    chain.forEach((objectSha, index) => {
      const next = chain[index + 1] ?? commitSha;
      responses[`cat-file -t ${objectSha}`] = "tag\n";
      responses[`cat-file tag ${objectSha}`] = [
        `object ${next}`,
        next === commitSha ? "type commit" : "type tag",
        `tag v${index}`,
        "tagger T <t@example.invalid> 1700000000 +0000",
        "",
        "nothing interesting",
      ].join("\n");
    });

    expect(() =>
      scanAnnotatedTags(
        { localRef: "refs/tags/v0", localSha: chain[0]!, remoteRef: "refs/tags/v0", remoteSha: zero },
        fakeGit(responses),
      ),
    ).toThrow(GitEgressScanError);
  });

  it("scans a chain that exactly fills the budget rather than refusing it", () => {
    // The budget is checked after the type read, so a chain of exactly
    // TAG_PEEL_LIMIT tags terminating in a commit is scanned to the end. The
    // material sits on the DEEPEST tag, so a loop that stopped one short would
    // return no findings and this would pass for the wrong reason.
    const chain = Array.from({ length: TAG_PEEL_LIMIT }, (_, index) =>
      // +1 so the first object is not the all-zero null sha, which reads as a
      // deletion and would return before the walk starts.
      (index + 1).toString(16).padStart(2, "0").repeat(20),
    );
    const responses: Record<string, string> = { [`cat-file -t ${commitSha}`]: "commit\n" };
    chain.forEach((objectSha, index) => {
      const deepest = index === chain.length - 1;
      const next = chain[index + 1] ?? commitSha;
      responses[`cat-file -t ${objectSha}`] = "tag\n";
      responses[`cat-file tag ${objectSha}`] = [
        `object ${next}`,
        deepest ? "type commit" : "type tag",
        `tag v${index}`,
        "tagger T <t@example.invalid> 1700000000 +0000",
        "",
        deepest ? `Release\n\n${environmentDump()}\n` : "nothing interesting",
      ].join("\n");
    });

    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v0", localSha: chain[0]!, remoteRef: "refs/tags/v0", remoteSha: zero },
      fakeGit(responses),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]!.commit).toBe(chain[chain.length - 1]);
  });

  it("redacts a tag name before it reaches the finding", () => {
    // The name is author-chosen free text and is interpolated into the
    // `git tag -f -a <name>` remedy, so it is the same disclosure path as a
    // commit subject.
    const token = vendorKey();
    const findings = scanAnnotatedTags(
      { localRef: "refs/tags/v1", localSha: tagSha, remoteRef: "refs/tags/v1", remoteSha: zero },
      fakeGit({
        [`cat-file -t ${tagSha}`]: "tag\n",
        [`cat-file tag ${tagSha}`]: tagObject(`Release\n\n${environmentDump()}\n`, `rel-${token}`),
        [`cat-file -t ${commitSha}`]: "commit\n",
      }),
    );
    expect(findings.map((finding) => finding.where)).toEqual(["tag-header", "tag-message"]);
    for (const { subject } of findings) {
      expect(subject).not.toContain(token);
      expect(subject).toContain("redacted: vendor-key");
    }
  });
});

/**
 * Every `docs/...` pointer in a message that is NOT preceded by a scheme and
 * host — i.e. every pointer that only resolves for a reader standing in this
 * repository.
 *
 * PEN-4939: the defect was not that one path was wrong, it was that a path
 * relative to the DETECTOR'S checkout was printed to a reader in someone
 * else's. Asserting the one known URL would pass again the moment a third
 * message is written by hand, so the regression guard is shaped as "find any
 * relative one" rather than "check the two we fixed".
 */
const relativeDocsPointers = (message: string): string[] =>
  Array.from(message.matchAll(/(\S*)docs\/[A-Za-z0-9._\/-]+/g))
    .filter(([, prefix]) => !prefix.includes("//"))
    .map(([match]) => match);

describe("formatRefusal", () => {
  it("names the commit, the class, and a reachable remedy", () => {
    const message = formatRefusal([
      {
        commit: "f".repeat(40),
        shortCommit: "ffffffffffff",
        subject: "add fixture",
        where: "content",
        classes: ["environment-dump"],
      },
    ]);
    // A bare rejection is not actionable: the author has to be able to locate
    // the commit and know which remedy applies.
    expect(message).toContain("ffffffffffff");
    expect(message).toContain("environment-dump");
    expect(message).toContain("file content");
    expect(message).toContain("--amend");
    expect(message).toContain("content-addressed");
  });

  // PEN-3920 (D6): the false-positive advice on this door used to name exactly
  // one route - derive the value at runtime - which is unavailable for the
  // dominant real false positive, a label literal that has to be in the blob.
  // An author in that case was told to do something they cannot do, and that
  // is the failure mode that gets a control switched off.
  it("offers a route that exists when the value cannot leave the blob", () => {
    const message = formatRefusal([
      {
        commit: "a".repeat(40),
        shortCommit: "aaaaaaaaaaaa",
        subject: "convert rules shard to a block scalar",
        where: "content",
        classes: ["high-entropy-assignment"],
      },
    ]);
    // The runtime-derivation route is still named, because it is the right
    // answer for a test fixture.
    expect(message).toContain("derive it at runtime");
    // ...but it is no longer the ONLY one. The author must be told where the
    // identifier class is recorded and how to report a value that cannot move.
    expect(message).toContain("file against the detector");
    expect(message).toContain("Prometheus label matcher");
    // And the refusal must say WHY exoneration is name-anchored, so a reader
    // can tell "wrong name" from "wrong shape" without reading the source.
    expect(message).toContain("exonerated under the label name");

    // PEN-4939: the route must be openable from where the message is READ.
    // This door refuses a push to an arbitrary repository from inside an agent
    // container, and `docs/security/` exists only in the detector's own
    // repository, so the repo-relative path this used to print was a 404 for
    // the author it was printed to. That is the filing this row came from.
    expect(message).toContain(IDENTIFIER_CLASS_DECISION_URL);
    expect(IDENTIFIER_CLASS_DECISION_URL).toMatch(/^https:\/\//);
    // The surrounding advice says "this repository" meaning the AUTHOR'S, so
    // the message has to be explicit about whose repository holds the record.
    expect(message).toContain("the detector's own repository");
    // And this half is what catches the NEXT one: no `docs/` pointer anywhere
    // in the message may be relative. It fails here rather than in someone
    // else's repository, which is the only place the old form ever failed.
    expect(relativeDocsPointers(message)).toEqual([]);
  });

  // PEN-4428: the reporting ask is itself part of the control. Everyone who
  // reaches this sentence has judged a refused value harmless and the detector
  // disagreed, so the one reader who can cause harm by complying is the one
  // most likely to comply — and an issue tracker is more durable, more indexed
  // and more widely read than the push that was just refused. Every narrowing
  // decision in this family was derived from the binding name and the value's
  // shape, never from the literal, so the message must ask for those and say
  // plainly not to paste the value.
  it("asks for the binding name and the shape, never the refused value itself", () => {
    const message = formatRefusal([
      {
        commit: "c".repeat(40),
        shortCommit: "cccccccccccc",
        subject: "add recording rule",
        where: "content",
        classes: ["high-entropy-assignment"],
      },
    ]);
    expect(message).toContain("file against the detector");
    expect(message).toContain("Report the binding name");
    // The shape, spelled out — a reporter should not have to guess what
    // "shape" means to produce a usable report.
    expect(message).toContain("its length");
    expect(message).toContain("character classes");
    expect(message).toContain("digit run");
    // ...and the prohibition, stated rather than implied.
    expect(message).toContain("Do not paste the refused value");
    expect(message).not.toContain("quoting the refused value");
  });

  // PEN-6123: the advice above is written for the VALUE-level rule — it asks
  // for "the binding name and the value's shape" and describes exoneration
  // under a binding name. An `environment-dump` finding has neither: it is a
  // property of the LAYOUT of a region, matched on a run of consecutive
  // assignment lines whatever they hold. A reporter who follows those
  // sentences literally cannot describe what was refused.
  const dumpFinding = {
    commit: "d".repeat(40),
    shortCommit: "dddddddddddd",
    subject: "add kuttl write-boundary fixture",
    where: "content" as const,
    classes: ["environment-dump" as const],
  };

  it("does not ask an environment-dump reporter for a binding name", () => {
    const message = formatRefusal([dumpFinding]);

    // The value-level questions are the mis-route, and they are the whole
    // defect: there is no answer to them for this class.
    expect(message).not.toContain("Report the binding name");
    expect(message).not.toContain("exonerated under the label name");
    // What it must say instead: that the finding is about shape.
    expect(message).toContain("SHAPE, not about any one value");
    expect(message).toContain(String(ENVIRONMENT_DUMP_MIN_RUN));
    // ...and what a usable report for THIS class actually contains.
    expect(message).toContain("how many assignment lines the run has");
    expect(message).toContain("do not paste the run");
  });

  // Not vacuous: the generic advice and the finding line must still be there,
  // or the negative assertions above would pass on an empty message.
  it("still gives an environment-dump reporter the generic route", () => {
    const message = formatRefusal([dumpFinding]);
    expect(message).toContain("derive it at runtime");
    expect(message).toContain("environment-dump");
    expect(relativeDocsPointers(message)).toEqual([]);
  });

  // The layout edit that clears this rule — interleaving a comment between the
  // assignments — is a one-line change indistinguishable from ordinary style,
  // and PEN-6123 measured it clearing a genuinely secret-bearing sectioned
  // `.env` as well as the benign fixture that prompted the filing. Naming it
  // here would retire the detector in practice while leaving it switched on.
  it("never suggests the layout edit that evades the rule", () => {
    const message = formatRefusal([dumpFinding]).toLowerCase();
    for (const hint of [
      "blank line",
      "comment line",
      "interleav",
      "separate the assignments",
      "break up the run",
    ]) {
      expect(message).not.toContain(hint);
    }
  });

  // PEN-6123 review: gating the value-level blocks on `high-entropy-assignment`
  // also gated the don't-paste warning they contain, which PEN-4428 put there
  // as a property of the DOOR, not of that rule. These four classes reach the
  // message without either value-level block, so they need their own.
  it.each(["vendor-key", "jwt", "credentialed-uri", "private-key-block"] as const)(
    "warns a %s reporter not to paste the refused value",
    (cls) => {
      const message = formatRefusal([{ ...dumpFinding, classes: [cls] }]);
      expect(message).toContain("Do not paste the refused value");
      // The value-entropy ROUTE is correctly still withheld: exoneration under
      // a binding name is that rule's remedy and means nothing for these.
      expect(message).not.toContain("Report the binding name");
    },
  );

  // Control: the warning is not simply unconditional. Both classes that carry
  // their own don't-paste sentence must not also get the generic one, or the
  // message says it twice.
  it.each(["high-entropy-assignment", "environment-dump"] as const)(
    "does not duplicate the warning for %s, which carries its own",
    (cls) => {
      const message = formatRefusal([{ ...dumpFinding, classes: [cls] }]);
      expect(message).not.toContain("Do not paste the refused value into an issue");
      expect(message.toLowerCase()).toContain("paste");
    },
  );

  // The two classes must not bleed: a push carrying both gets both answers.
  it("gives each class its own advice when both fired", () => {
    const message = formatRefusal([
      dumpFinding,
      { ...dumpFinding, classes: ["high-entropy-assignment" as const] },
    ]);
    expect(message).toContain("SHAPE, not about any one value");
    expect(message).toContain("Report the binding name");
  });

  // The remedy was widened; the control was NOT. PEN-3920 section 5.3: the
  // env-backed overrides that once existed were removed BECAUSE they were an
  // escape hatch, and nothing here may reintroduce one. This test exists to
  // fail loudly if a later edit "helps" by offering a bypass.
  it("offers no allowlist, override or bypass", () => {
    const message = formatRefusal([
      {
        commit: "b".repeat(40),
        shortCommit: "bbbbbbbbbbbb",
        subject: "add alert rule",
        where: "content",
        classes: ["high-entropy-assignment"],
      },
    ]);
    expect(message).toContain("no allowlist or override by design");
    for (const bypass of [
      "PAPERCLIP_GIT_EGRESS_HOOKS_DIR",
      "PAPERCLIP_GIT_EGRESS_GIT",
      "--no-verify",
      "skip the check",
      "disable the hook",
    ]) {
      expect(message).not.toContain(bypass);
    }
  });

  it("points a multi-commit refusal at the oldest one", () => {
    const message = formatRefusal([
      {
        commit: "a".repeat(40),
        shortCommit: "aaaaaaaaaaaa",
        subject: "newer",
        where: "message",
        classes: ["environment-dump"],
      },
      {
        commit: "b".repeat(40),
        shortCommit: "bbbbbbbbbbbb",
        subject: "older",
        where: "message",
        classes: ["environment-dump"],
      },
    ]);
    // rev-list is newest-first, so the last finding is the oldest commit and is
    // the one an interactive rebase has to reach.
    expect(message).toContain("rebase -i bbbbbbbbbbbb~1");
  });

  it("does not reprint credential-shaped material carried in a subject", () => {
    // Second barrier. The findings this renderer receives from `scanCommit`
    // arrive scrubbed, so this constructs an UNSCRUBBED one on purpose: the
    // renderer is the only thing here that writes to a human-visible sink, and
    // it must not depend on every construction site having remembered.
    const token = vendorKey();
    const message = formatRefusal([
      {
        commit: "f".repeat(40),
        shortCommit: "ffffffffffff",
        subject: `fix: drop ${token} from config`,
        where: "message",
        classes: ["vendor-key"],
      },
    ]);
    expect(message).not.toContain(token);
    expect(message).toContain("redacted: vendor-key");
    expect(message).toContain("ffffffffffff");
  });

  it("does not reprint a credential-shaped tag name in the retag remedy", () => {
    const token = vendorKey();
    const message = formatRefusal([
      {
        commit: "a".repeat(40),
        shortCommit: "aaaaaaaaaaaa",
        subject: `tag rel-${token}`,
        where: "tag-message",
        classes: ["vendor-key"],
      },
    ]);
    expect(message).toContain("git tag -f -a");
    expect(message).not.toContain(token);
  });
});

describe("merge commits (BLO-46233)", () => {
  it("reads a combined hunk: only lines absent from every parent count as added", () => {
    const patch = [
      "diff --cc f",
      "--- a/f",
      "+++ b/f",
      "@@@ -3,1 -4,0 +4,2 @@@",
      " +from-parent-2",
      "+ from-parent-1",
      "++in-the-resolution",
      "+++starts-with-plus",
    ].join("\n");
    // The two one-parent lines are not scanned, but they are code in the result.
    expect(addedLinesFromPatch(patch)).toBe("@@\nin-the-resolution\n+starts-with-plus");
  });

  /**
   * Real git, because the defect lived in which `show` flag was passed and a
   * fake reader would only echo back whatever the test assumed it emits.
   */
  // Hermetic: a leaked GIT_DIR/GIT_INDEX_FILE would aim `update-ref` and
  // `commit --amend` at the outer repo, and global config (hooks, signing,
  // diff.noprefix) would change what runs and what `show` emits.
  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };

  function withMergedBranch(run: (git: (...args: string[]) => string, dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "egress-merge-"));
    const git = (...args: string[]): string => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv });
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout;
    };
    try {
      git("init", "-q", "-b", "master");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "test");
      // "Published" is modelled as a remote-tracking ref, which is all
      // `--remotes` reads. A real push would run this host's own pre-push hook
      // against the fixture's material.
      const publish = (branch: string) => git("update-ref", `refs/remotes/origin/${branch}`, branch);
      writeFileSync(join(dir, "a"), "base\n");
      git("add", "a");
      git("commit", "-qm", "base");
      publish("master");
      git("checkout", "-qb", "topic");
      writeFileSync(join(dir, "b"), "topic work\n");
      git("add", "b");
      git("commit", "-qm", "topic");
      publish("topic");
      // master gains the flagged material and publishes it first.
      git("checkout", "-q", "master");
      writeFileSync(join(dir, "a"), `base\n${environmentDump()}\n`);
      git("commit", "-qam", "master adds material");
      publish("master");
      git("checkout", "-q", "topic");
      git("merge", "-q", "--no-edit", "master");
      run(git, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function scanTopicPush(git: (...args: string[]) => string, dir: string): GitPushFinding[] {
    const reader: GitReader = (args) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv });
      return result.status === 0 ? result.stdout : null;
    };
    return scanPrePushUpdates(
      [
        {
          localRef: "refs/heads/topic",
          localSha: git("rev-parse", "HEAD").trim(),
          remoteRef: "refs/heads/topic",
          remoteSha: git("rev-parse", "origin/topic").trim(),
        },
      ],
      reader,
    );
  }

  /** Commit `template`, then fill in `filled`: as a plain commit, or inside a merge resolution. */
  function scanFillIn(template: string, filled: string, merge = false): string[] {
    let classes: string[] = [];
    withMergedBranch((git, dir) => {
      const commit = (name: string, content: string) => {
        writeFileSync(join(dir, name), content);
        git("add", name);
        git("commit", "-qm", name);
      };
      commit("env", template);
      git("update-ref", "refs/remotes/origin/topic", "HEAD");
      if (merge) {
        git("checkout", "-qb", "side");
        commit("c", "side work\n");
        git("update-ref", "refs/remotes/origin/side", "side");
        git("checkout", "-q", "topic");
        git("merge", "-q", "--no-ff", "--no-commit", "side");
      }
      commit("env", filled);
      classes = scanTopicPush(git, dir).flatMap((f) => f.classes);
    });
    return classes;
  }

  const filledValues = [...environmentDump().split("\n"), "FOXTROT=value-5"];
  const blank = (line: string) => line.replace(/=.*/, "=");

  it.each([
    ["a comment line", ["# section"], true],
    ["a blank and a comment line", ["", "# section"], true],
    ["an unchanged assignment", ["KEPT=1"], true],
    ["a line of code", ["run_step"], false],
    ["three unchanged assignments", ["A=1", "B=2", "C=3"], false],
    ["three comment lines", ["# a", "# b", "# c"], false],
    ["a comment line in a merge resolution", ["# section"], true, { merge: true }],
    ["a line of code in a merge resolution", ["run_step"], false, { merge: true }],
    ["a comment line in a CRLF file", ["# section"], true, { eol: "\r\n" }],
    ["a line of code in a CRLF file", ["run_step"], false, { eol: "\r\n" }],
  ] as [string, string[], boolean, { merge?: boolean; eol?: string }?][])(
    "scans assignments filled in around %s as the file reads",
    (_name, between, refused, { merge, eol = "\n" } = {}) => {
      // Three sections of two, so no changed block reaches the minimum run by itself.
      const file = (values: string[]): string =>
        [0, 2, 4].map((i) => values.slice(i, i + 2).join(eol)).join(["", ...between, ""].join(eol)) + eol;
      expect(scanFillIn(file(filledValues.map(blank)), file(filledValues), merge)).toEqual(
        refused ? ["environment-dump"] : [],
      );
    },
    60_000,
  );

  it.each([false, true])(
    "scans assignments filled in around unchanged ones that a removed line breaks up (merge: %s)",
    (merge) => {
      const [a, b, c, d, e] = filledValues as [string, string, string, string, string];
      const file = (lines: string[]) => lines.join("\n") + "\n";
      const template = file(["KEPT_ONE=1", "KEPT_TWO=2", "run_obsolete", "KEPT_THREE=3"]);
      const filled = file([a, b, c, "KEPT_ONE=1", "KEPT_TWO=2", "KEPT_THREE=3", d, e]);
      expect(scanFillIn(template, filled, merge)).toEqual(["environment-dump"]);
    },
    60_000,
  );

  it("counts unchanged comment lines toward the gap", () => {
    const [a, b, c, d, e] = filledValues as [string, string, string, string, string];
    const file = (lines: string[]) => lines.join("\n") + "\n";
    const template = file([...[a, b, c].map(blank), "# one", "# two", blank(d), blank(e)]);
    expect(scanFillIn(template, file([a, b, c, "# new", "# one", "# two", d, e]))).toEqual([]);
  }, 60_000);

  it("does not scan the text of unchanged comment lines", () => {
    const old = `# old key: ${vendorKey()}`;
    expect(scanFillIn(`${old}\nAAA=\n`, `${old}\nAAA=1\n`)).toEqual([]);
  }, 60_000);

  it("splits at a very long unchanged gap", () => {
    const patch = ["@@@ -1 -1 +1 @@@", ...Array<string>(200_000).fill(" +# c"), "++added"].join("\n");
    expect(addedLinesFromPatch(patch)).toBe("@@\nadded");
  });

  it("counts a blank context line printed empty (diff.suppressBlankEmpty)", () => {
    expect(addedLinesFromPatch("@@ -1 +1,3 @@\n+one\n\n+two")).toBe("one\n\ntwo");
  });

  // Assembled, so this file is not itself read as key material.
  const pem = (kind: "BEGIN" | "END", label = "PRIVATE KEY") => `-----${kind} ${label}-----`;
  const body = "Ab3+".repeat(16);
  const begin = pem("BEGIN");
  const end = pem("END");
  const pgp = pem("BEGIN", "PGP PRIVATE KEY BLOCK");

  it.each([
    ["into an empty block", [begin, end], [begin, body, end], true],
    ["over a placeholder", [begin, "REPLACE_ME", end], [begin, body, end], true],
    ["under published body lines", [begin, body, end], [begin, body, body, end], true],
    ["in an indented block", [`  ${begin}`, `  ${end}`], [`  ${begin}`, `  ${body}`, `  ${end}`], true],
    ["past a PGP armor blank line", [pgp, "", end], [pgp, "", body, end], true],
    ["past encryption headers", [begin, "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,00", "", end], [begin, "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,00", "", body, end], true],
    ["in a merge resolution", [begin, end], [begin, body, end], true, { merge: true }],
    ["in a CRLF file", [begin, end], [begin, body, end], true, { eol: "\r\n" }],
    ["as quoted literals", [`  "${begin}\\n" +`, `  "${end}\\n";`], [`  "${begin}\\n" +`, `  "${body}\\n" +`, `  "${end}\\n";`], true],
    ["as array items", [`  '${begin}',`, `  '${end}',`], [`  '${begin}',`, `  '${body}',`, `  '${end}',`], true],
    ["as Python byte literals under published ones", [`b"${begin}\\n"`, `b"${body}\\n"`], [`b"${begin}\\n"`, `b"${body}\\n"`, `b"${body}=="`], true],
    ["past quoted encryption headers", [`"${begin}\\n" +`, `"Proc-Type: 4,ENCRYPTED\\n" +`, `"DEK-Info: AES-128-CBC,00\\n" +`, `"\\n" +`, `"${end}\\n";`], [`"${begin}\\n" +`, `"Proc-Type: 4,ENCRYPTED\\n" +`, `"DEK-Info: AES-128-CBC,00\\n" +`, `"\\n" +`, `"${body}\\n" +`, `"${end}\\n";`], true],
    ["past a quoted PGP armor blank line", [`'${pgp}',`, "'Version: x',", "'',", `'${end}',`], [`'${pgp}',`, "'Version: x',", "'',", `'${body}',`, `'${end}',`], true],
    ...([
      ["a PHP concatenation", `"${body}\\n" .`],
      ["a VB concatenation", `"${body}" &`],
      ["a closing brace", `"${body}"}`],
      ["a trailing comment", `"${body}", // part 1`],
      ["a raw byte literal", `rb"${body}"`],
      ["a block comment", `"${body}", /* part 1 */`],
      ["a VB line continuation", `"${body}" & _`],
      ["a closing triple double quote", `${body}"""`],
      ["a closing triple single quote", `${body}'''`],
      ["a one-line triple-quoted literal", `"""${body}""",`],
      ["a C# verbatim literal", `@"${body}",`],
      ["a UTF-8 prefixed literal", `u8"${body}",`],
      ["a trailing SQL comment", `"${body}", -- part 1`],
      ["a closed block comment then a line comment", `"${body}", /* a */ // b`],
      ["a leading + concatenation", `+ "${body}\\n"`],
      ["a leading . concatenation", `. "${body}"`],
      ["a leading & concatenation", `& "${body}"`],
      ["a YAML list item", `- ${body}`],
      ["a leading # marker", `# ${body}`],
      ["a leading // marker", `// ${body}`],
      ["a leading -- marker", `-- ${body}`],
      ["a block-comment continuation", ` * ${body}`],
      ["a leading ; marker", `; ${body}`],
      ["a leading % marker", `% ${body}`],
      ["a doubled /// marker", `/// ${body}`],
      ["a doubled ## marker", `## ${body}`],
      ["a doubled ;; marker", `;; ${body}`],
      ["a doubled %% marker", `%% ${body}`],
    ].map(([form, line]) => [`as ${form}`, [`"${begin}",`, `"${end}",`], [`"${begin}",`, line, `"${end}",`], true])),
    ["past a marker-led quoted armor line", [`"${begin}",`, `"Proc-Type: 4,ENCRYPTED\\n"`, `"${end}",`], [`"${begin}",`, `+ "Proc-Type: 4,ENCRYPTED\\n"`, `+ "${body}"`, `"${end}",`], true],
    ["as a ../ relative path under a header constant", [`"${begin}",`], [`"${begin}",`, "../../packages/SomeModule2/dist/indexFile"], false],
    ["as a long marker-only line under a header constant", [`"${begin}",`], [`"${begin}",`, "+".repeat(200000) + "!", "/".repeat(200000) + "!"], false],
    ["after a lone marker line", [`"${begin}",`], [`"${begin}",`, "#", `+ "${body}"`], false],
    ["as a marker-led digest under a header constant", [`"${begin}",`], [`"${begin}",`, `- ${"ab3f".repeat(16)}`], false],
    ["before a trailing comment in a CRLF file", [`"${begin}",`, `"${end}",`], [`"${begin}",`, `"${body}", // part 1`, `"${end}",`], true, { eol: "\r\n" }],
    ["after code that follows a closed block comment", [`"${begin}",`], [`"${begin}",`, `"", /* default */ loadKey(),`, `"${body}",`], false],
    ["after code that follows chained block comments", [`"${begin}",`], [`"${begin}",`, `"", /* a */ /* b */ loadKey(),`, `"${body}",`], false],
    ["as quoted digests under a header constant", [`"${begin}",`], [`"${begin}",`, `"${"ab3f".repeat(16)}",`], false],
    ["far below the header", [begin, ...Array<string>(100).fill(body), end], [begin, ...Array<string>(100).fill(body), body, end], true],
    ["far below the header, in a merge resolution", [begin, ...Array<string>(100).fill(body), end], [begin, ...Array<string>(100).fill(body), body, end], true, { merge: true }],
    ["far below a header whose key has ended", [begin, end, ...Array<string>(20).fill("run();")], [begin, end, ...Array<string>(20).fill("run();"), body], false],
    // Deliberately not refused (BLO-67798): see the `addedLinesFromPatch` comment.
    ["past a kept comment", [begin, "# paste below", end], [begin, "# paste below", body, end], false],
    ["as a short final line", [begin, body, end], [begin, body, "Ab3+Ab3+==", end], false],
    ["as code under a header constant", [`const H = "${begin}";`], [`const H = "${begin}";`, "const next = 1;"], false],
    ["past a line of code", [`const H = "${begin}";`, "run();"], [`const H = "${begin}";`, "run();", body], false],
    ["after the END line", [begin, body, end], [begin, body, end, body], false],
  ] as [string, string[], string[], boolean, { merge?: boolean; eol?: string }?][])(
    "scans key body added %s",
    (_name, before, after, refused, { merge, eol = "\n" } = {}) => {
      const file = (lines: string[]) => lines.join(eol) + eol;
      expect(scanFillIn(file(before), file(after), merge)).toEqual(refused ? ["private-key-block"] : []);
    },
    60_000,
  );

  it("limits the wider reread to files whose changed lines look like key body", () => {
    withMergedBranch((git, dir) => {
      writeFileSync(join(dir, "other"), "one\n");
      git("add", "other");
      git("commit", "-qm", "other");
      writeFileSync(join(dir, "other"), "two\n");
      writeFileSync(join(dir, "hash"), `${body}\n`);
      git("add", "other", "hash");
      git("commit", "-qm", "both");
      const wide: string[] = [];
      scanCommit(git("rev-parse", "HEAD").trim(), (args) => {
        const { status, stdout } = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv });
        if (args.includes("--unified=200")) wide.push(stdout);
        return status === 0 ? stdout : null;
      });
      expect(wide).toHaveLength(1);
      expect(wide[0]).toContain("b/hash");
      expect(wide[0]).not.toContain("b/other");
    });
  }, 60_000);

  it("accepts merging master in when the material is already on master", () => {
    withMergedBranch((git, dir) => {
      expect(scanTopicPush(git, dir)).toEqual([]);
    });
  }, 60_000);

  it("still refuses material introduced in the merge's own resolution", () => {
    withMergedBranch((git, dir) => {
      writeFileSync(join(dir, "b"), `topic work\n${vendorKey()}\n`);
      git("add", "b");
      git("commit", "-q", "--amend", "--no-edit");
      const findings = scanTopicPush(git, dir);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.where).toBe("content");
      expect(findings[0]!.merge).toBe(true);
      expect(findings[0]!.classes).toContain("vendor-key");
      // Content master already published is not attributed to the merge.
      expect(findings[0]!.classes).not.toContain("environment-dump");
      expect(formatRefusal(findings)).toContain("--rebase-merges");
    });
  }, 60_000);

  // `--cc` ignores `--text`: these files print `Binary files differ` with no
  // `+` lines, so without the `-m` fallback the merge reads as clean.
  // `git log` stops a message at its first NUL, which `commit-tree` refuses but `hash-object` writes.
  it("reads a commit message past a NUL", () => {
    withMergedBranch((git, dir) => {
      const tree = git("rev-parse", "HEAD^{tree}").trim();
      const parent = git("rev-parse", "HEAD").trim();
      writeFileSync(
        join(dir, "raw"),
        `tree ${tree}\nparent ${parent}\nauthor T <t@example.invalid> 1700000000 +0000\n` +
          `committer T <t@example.invalid> 1700000000 +0000\n\nwip\n\0${vendorKey()}\n`,
      );
      const sha = git("hash-object", "-t", "commit", "-w", "--literally", "raw").trim();
      const reader: GitReader = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv }).stdout;
      expect(scanCommit(sha, reader).map(({ where, classes }) => ({ where, classes }))).toEqual([
        { where: "message", classes: ["vendor-key"] },
      ]);
    });
  }, 60_000);

  // Real git: a NUL in the subject, and an `encoding` header only `git log` converts (`+AGc-` is UTF-7 for `g`).
  // git converts the whole object, so a `+0000` timezone would stop the conversion.
  for (const [label, header, subject] of [
    ["a NUL in the subject", "", () => `${vendorKey().slice(0, 12)}\0${vendorKey().slice(12)}`],
    ["a message in another encoding", "encoding UTF-7\n", () => `+AGc-${vendorKey().slice(1)}`],
    ["another encoding with a NUL in the body", "encoding UTF-7\n", () => `+AGc-${vendorKey().slice(1)}\n\n\0`],
  ] as const) {
    it(`refuses ${label} without reprinting it`, () => {
      withMergedBranch((git, dir) => {
        const tree = git("rev-parse", "HEAD^{tree}").trim();
        writeFileSync(
          join(dir, "raw"),
          `tree ${tree}\nauthor T <t@example.invalid> 1700000000 -0000\n` +
            `committer T <t@example.invalid> 1700000000 -0000\n${header}\nwip ${subject()}\n`,
        );
        const sha = git("hash-object", "-t", "commit", "-w", "--literally", "raw").trim();
        const reader: GitReader = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv }).stdout;
        const [finding] = scanCommit(sha, reader);
        expect(finding?.classes).toEqual(["vendor-key"]);
        expect(finding!.subject).not.toContain(vendorKey().slice(1, 12));
      });
    }, 60_000);
  }

  // Real git: the scan has to survive how git cuts a UTF-16 file into patch lines.
  for (const [label, bytes] of [
    ["a UTF-16 file", () => Buffer.from(`\ufeffnote\n${vendorKey()}\n`, "utf16le")],
    ["a key split by a NUL", () => `${vendorKey().slice(0, 12)}\0${vendorKey().slice(12)}\n`],
  ] as const) {
    it(`refuses ${label}`, () => {
      withMergedBranch((git, dir) => {
        writeFileSync(join(dir, "z"), bytes());
        git("add", "z");
        git("commit", "-qm", "add z");
        const findings = scanTopicPush(git, dir);
        expect(findings.map(({ where, classes }) => ({ where, classes }))).toEqual([
          { where: "content", classes: ["vendor-key"] },
        ]);
      });
    }, 60_000);
  }

  for (const [label, attributes, prefix] of [
    ["a `-diff` attribute", "z -diff\n", ""],
    ["a NUL byte", null, "\0"],
  ] as const) {
    it(`still refuses a resolution that hides material behind ${label}`, () => {
      withMergedBranch((git, dir) => {
        writeFileSync(join(dir, "z"), `${prefix}${vendorKey()}\n`);
        git("add", "z");
        if (attributes) {
          writeFileSync(join(dir, ".gitattributes"), attributes);
          git("add", ".gitattributes");
        }
        git("commit", "-q", "--amend", "--no-edit");
        const findings = scanTopicPush(git, dir);
        expect(findings).toHaveLength(1);
        expect(findings[0]!.merge).toBe(true);
        expect(findings[0]!.classes).toContain("vendor-key");
      });
    }, 60_000);
  }
});

describe("classifyForcePush (PEN-4869)", () => {
  // Every shape below was measured against git 2.47.3 on a real
  // non-fast-forward push before it was encoded here; the expectation is what
  // git did, not what the flag is assumed to mean.

  for (const [label, args] of [
    ["--force", ["--force", "origin", "main"]],
    ["-f", ["-f", "origin", "main"]],
    ["-fu, a bundled cluster", ["-fu", "origin", "main"]],
    ["-uf, force last in the cluster", ["-uf", "origin", "main"]],
    ["-nf, bundled behind --dry-run", ["-nf", "origin", "main"]],
  ] as const) {
    it(`reports ${label} as a force flag`, () => {
      expect(classifyForcePush([...args])?.reason).toBe("force-flag");
    });
  }

  // `--forc` and shorter are AMBIGUOUS to git (`could be --force-with-lease or
  // --force-if-includes`) and rejected outright, so refusing them turns away no
  // command git would run — the same direction `isNoVerifyFlag` takes.
  for (const token of ["--f", "--fo", "--for", "--forc"]) {
    it(`reports the ambiguous abbreviation ${token} as a force flag`, () => {
      expect(classifyForcePush([token, "origin", "main"])?.reason).toBe("force-flag");
    });
  }

  it("reports a +-prefixed refspec, which carries no --force token at all", () => {
    // Measured: `git push origin +HEAD:refs/heads/ff` reported `forced update`.
    // This is the shape a `--force`-only matcher misses.
    expect(classifyForcePush(["origin", "+HEAD:refs/heads/ff"])).toEqual({
      reason: "plus-refspec",
      token: "+HEAD:refs/heads/ff",
    });
    expect(classifyForcePush(["origin", "+main"])?.reason).toBe("plus-refspec");
  });

  it("reports a +-prefixed refspec after the -- separator", () => {
    // Measured twice over: after `--`, `+HEAD:refs/heads/ff` still reported
    // `forced update`, and `-f` was read as a refspec (`src refspec -f does not
    // match any`). So `--` narrows the scan to positionals rather than ending
    // it, and a flag-spelled token after it is not a flag.
    expect(classifyForcePush(["origin", "--", "+main"])?.reason).toBe("plus-refspec");
    expect(classifyForcePush(["origin", "--", "-f"])).toBeNull();
  });

  it("reports --mirror and its abbreviations", () => {
    // Measured: `--mirror`, `--mir`, `--mi` and `--m` all reach --mirror.
    for (const token of ["--mirror", "--mirr", "--mir", "--mi", "--m"]) {
      expect(classifyForcePush([token, "origin"])?.reason).toBe("mirror");
    }
  });

  it("reports a bare --force-with-lease, which is NOT safe", () => {
    // Measured: a bare lease on a non-fast-forward push reported `forced
    // update`. The expectation is taken from the remote-tracking ref, which any
    // intervening `git fetch` advances — the PEN-4764 shape exactly.
    expect(classifyForcePush(["--force-with-lease", "origin", "main"])?.reason).toBe("bare-lease");
    // Abbreviated, which git accepts (measured).
    expect(classifyForcePush(["--force-with-l", "origin", "main"])?.reason).toBe("bare-lease");
  });

  it("reports --force-with-lease=<ref> with no expected sha", () => {
    // Same hazard as bare: without `:<expect>` the expectation still comes from
    // the remote-tracking ref.
    expect(classifyForcePush(["--force-with-lease=refs/heads/main", "origin"])?.reason).toBe(
      "bare-lease",
    );
    // A half-empty value is not the accepted form either.
    expect(classifyForcePush(["--force-with-lease=refs/heads/main:", "origin"])?.reason).toBe(
      "bare-lease",
    );
    expect(classifyForcePush(["--force-with-lease=:abc123", "origin"])?.reason).toBe("bare-lease");
  });

  it("admits an explicit --force-with-lease=<ref>:<sha>", () => {
    expect(
      classifyForcePush([
        "--force-with-lease=refs/heads/main:0123456789abcdef0123456789abcdef01234567",
        "origin",
        "main",
      ]),
    ).toBeNull();
    // Abbreviated, which git also accepts (measured:
    // `--force-with-l=refs/heads/main:deadbeef` parsed and failed only on the
    // object name).
    expect(
      classifyForcePush(["--force-with-l=refs/heads/main:abc1234", "origin", "main"]),
    ).toBeNull();
  });

  it("does not treat --force-if-includes as a force, nor as a lease substitute", () => {
    // Measured: a non-fast-forward push carrying ONLY --force-if-includes was
    // `rejected`. It is a safety add-on to --force-with-lease and a no-op
    // without one, so it neither forces nor licenses one.
    expect(classifyForcePush(["--force-if-includes", "origin", "main"])).toBeNull();
    expect(classifyForcePush(["--force-i", "origin", "main"])).toBeNull();
    // Alongside a bare lease it is still refused: the lease is the unsafe part.
    expect(
      classifyForcePush(["--force-with-lease", "--force-if-includes", "origin", "main"])?.reason,
    ).toBe("bare-lease");
    // Alongside an explicit lease it passes through untouched.
    expect(
      classifyForcePush([
        "--force-with-lease=refs/heads/main:abc1234",
        "--force-if-includes",
        "origin",
        "main",
      ]),
    ).toBeNull();
  });

  it("leaves an ordinary push alone", () => {
    for (const args of [
      ["origin", "main"],
      ["origin", "HEAD:refs/heads/topic"],
      ["--set-upstream", "origin", "topic"],
      ["-u", "origin", "topic"],
      ["--tags", "origin"],
      ["--dry-run", "origin", "main"],
      ["--no-force", "origin", "main"],
      ["--atomic", "--follow-tags", "origin", "main"],
      [],
    ]) {
      expect(classifyForcePush(args)).toBeNull();
    }
  });

  it("does not read a +-leading OPTION VALUE as a force refspec", () => {
    // The rollout hazard this guard must not have: refusing a push that carries
    // no force. Measured — `git push -o +weird origin main` sent `+weird` as
    // the push option, and `-ofoo` sent `foo`, so neither the separate value
    // nor the `f` inside the attached one is a force.
    expect(classifyForcePush(["-o", "+weird", "origin", "main"])).toBeNull();
    expect(classifyForcePush(["--push-option", "+weird", "origin", "main"])).toBeNull();
    expect(classifyForcePush(["--push-option=+weird", "origin", "main"])).toBeNull();
    expect(classifyForcePush(["-ofoo", "origin", "main"])).toBeNull();
    expect(classifyForcePush(["--repo", "+odd", "origin", "main"])).toBeNull();
    expect(classifyForcePush(["--receive-pack", "+odd", "origin", "main"])).toBeNull();
  });

  it("still sees a force that FOLLOWS a consumed option value", () => {
    expect(classifyForcePush(["-o", "x", "--force", "origin", "main"])?.reason).toBe("force-flag");
    expect(classifyForcePush(["-o", "x", "origin", "+main"])?.reason).toBe("plus-refspec");
    // `-of` is `--push-option=f`, so the `f` is a value and not a force — but a
    // real `-f` after it still is.
    expect(classifyForcePush(["-of", "-f", "origin", "main"])?.reason).toBe("force-flag");
  });

  it("deletions are out of scope: they remove a ref but destroy no commits", () => {
    expect(classifyForcePush(["origin", ":refs/heads/merged"])).toBeNull();
    expect(classifyForcePush(["--delete", "origin", "merged"])).toBeNull();
    expect(classifyForcePush(["-d", "origin", "merged"])).toBeNull();
  });
});

describe("classifyGitInvocation force reporting (PEN-4869)", () => {
  it("reports a force on a direct push", () => {
    expect(classifyGitInvocation(["push", "--force", "origin", "main"]).forcePush?.reason).toBe(
      "force-flag",
    );
  });

  it("reads the arguments git will hand an ALIAS-carried push", () => {
    // `git -c alias.p='push --force' p origin main` runs
    // `git push --force origin main`: the expansion's own arguments come first,
    // so a scan of only the caller's half sees no force at all.
    const viaConfig = classifyGitInvocation(["p", "origin", "main"], (name) =>
      name === "p" ? "push --force" : null,
    );
    expect(viaConfig.isPush).toBe(true);
    expect(viaConfig.forcePush?.reason).toBe("force-flag");

    // The command line defining its own alias, which no `git config --get`
    // beside it can see.
    expect(
      classifyGitInvocation(["-c", "alias.p=push --force", "p", "origin", "main"]).forcePush
        ?.reason,
    ).toBe("force-flag");

    // A `+` refspec supplied by the CALLER through a plain alias.
    expect(
      classifyGitInvocation(["p", "origin", "+main"], (name) => (name === "p" ? "push" : null))
        .forcePush?.reason,
    ).toBe("plus-refspec");

    // Quoted the way git tokenises an alias, the case that defeated a
    // whitespace split for `--no-verify`.
    expect(
      classifyGitInvocation(["q", "origin", "main"], (name) =>
        name === "q" ? 'push "--force"' : null,
      ).forcePush?.reason,
    ).toBe("force-flag");
  });

  it("reports nothing on anything that is not a push", () => {
    // The bound on the rollout risk: a wrong answer in the predicate can only
    // refuse a force push, because it is not consulted anywhere else.
    expect(classifyGitInvocation(["status", "--force"]).forcePush).toBeNull();
    expect(classifyGitInvocation(["log", "origin", "+main"]).forcePush).toBeNull();
    expect(classifyGitInvocation(["-c", "x=y"]).forcePush).toBeNull();
  });
});
