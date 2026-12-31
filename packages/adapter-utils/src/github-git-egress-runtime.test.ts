import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  runRepositoryPrePush,
  BAKED_HOOKS_DIR,
  buildGitArgv,
  DEFAULT_GIT_BINARY,
  DEFAULT_HOOKS_DIR,
  GitEgressRuntimeError,
  gitBinary,
  hooksDirectory,
  makeGitReader,
  readerEnv,
  readStdin,
  repoGatesOnDco,
  type HookStdin,
  runGitEgressRuntime,
  runPrePushHook,
} from "./github-git-egress-runtime.js";
import { classifyForcePush, commitsForRefUpdate, scanCommit, type GitReader } from "./github-git-egress-shim.js";

// Every fixture repo is registered here when created and removed when the file
// finishes, so test runs do not leave throwaway repos behind in $TMPDIR (BLO-44941).
const tempDirs = new Set<string>();
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}
// Removed concurrently, and off the event loop. The serial `rmSync` form this
// replaces blocked the single thread for the whole teardown, and PEN-6455
// measured a >10s overrun of the 10s hook default that evicted #3583 from the
// merge queue. Local measurement could NOT reproduce that cost -- 45 fixture
// repos of 5 commits each tear down in 291ms, 2.4x this suite's fixture count
// -- so the budget now declared in this package's vitest.config.ts is the
// load-bearing fix and this is hardening. It is worth having anyway: the one
// hypothesis that survives that measurement is pathologically slow unlinks on
// a contended CI filesystem, and that is exactly the case a parallel removal
// across libuv's threadpool improves. A per-test drain is NOT available as an
// alternative -- the `beforeAll` blocks below register fixtures that later
// tests in their describe still read.
afterAll(async () => {
  await Promise.all([...tempDirs].map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

const HOOKS = "/hooks";

/**
 * The deployment precondition every push test depends on: the seed has written
 * an executable `pre-push` into the hooks directory.
 *
 * Spelled out rather than defaulted, because a push with no hook installed is
 * now a refusal — see the "fails closed when the hook is missing" test. Tests
 * that are not about that case assert the precondition holds.
 */
const PRESENT = { hooksDir: HOOKS, hookPresent: () => true };
const DCO = { requiresSignoff: () => true };

/** Real git, or null when this environment has none to drive. */
const GIT = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0 ? "git" : null;

/**
 * Is the REAL git binary present, as opposed to whatever `git` is on PATH?
 *
 * Separate from {@link GIT} because on a deployed agent image `git` on PATH is
 * this very wrapper, and the force-push tests must drive the binary the wrapper
 * execs — spawning the wrapper with an argv this module already built makes the
 * second pass refuse its own injected `core.hooksPath`.
 */
const REAL_GIT =
  existsSync(DEFAULT_GIT_BINARY) &&
  spawnSync(DEFAULT_GIT_BINARY, ["--version"], { encoding: "utf8" }).status === 0;

/**
 * The spawned-entrypoint tests need git at DEFAULT_GIT_BINARY specifically, not
 * merely on PATH: the hook's own reader hardcodes that path, because the
 * `PAPERCLIP_GIT_EGRESS_GIT` override was removed as an escape hatch (see
 * `hooksDirectory`). Checking PATH instead would let those tests run with a git
 * the hook cannot reach, and a scan that cannot read git refuses — which would
 * look like the regression passing.
 */
const SPAWNED_GIT =
  spawnSync(DEFAULT_GIT_BINARY, ["--version"], { encoding: "utf8" }).status === 0;

/** `buildGitArgv` with the guard's own hooks path taken back out, for tests about everything else. */
function unguarded(argv: string[], options: Parameters<typeof buildGitArgv>[1]): string[] {
  const out = buildGitArgv(argv, options);
  const at = out.findIndex((token, i) => token === "-c" && out[i + 1] === `core.hooksPath=${HOOKS}`);
  return at < 0 ? out : [...out.slice(0, at), ...out.slice(at + 2)];
}

describe("buildGitArgv", () => {
  it("points a push at the hooks directory that holds the guard", () => {
    expect(buildGitArgv(["push", "origin", "main"], { ...PRESENT })).toEqual([
      "-c",
      `core.hooksPath=${HOOKS}`,
      "push",
      "origin",
      "main",
    ]);
  });

  it("puts the injected option before the subcommand", () => {
    // git only accepts global options ahead of the subcommand; appending it
    // would make git treat it as a push argument and the hook would not run.
    const argv = buildGitArgv(["push"], { ...PRESENT });
    expect(argv.indexOf("-c")).toBeLessThan(argv.indexOf("push"));
  });

  it("leaves every non-push invocation completely untouched", () => {
    // Scoping the injection matters: a hooks directory holding only `pre-push`
    // silently disables a repository's pre-commit and commit-msg hooks, so this
    // must not be set globally. `commit` is excluded from this list on purpose
    // — it takes `--signoff`, below — and NOT because the hooks path reaches it.
    for (const argv of [["status"], ["fetch", "origin"], ["shortlog", "-s"]]) {
      expect(unguarded(argv, { ...PRESENT })).toEqual(argv);
    }
  });

  it("signs off a commit, so the DCO gate on magma/frr cannot be lost to a typo", () => {
    // BLO-42063: the gate reads each commit's own message and there is no
    // remediation-commit path, so one unsigned commit blocks the PR until the
    // branch is force-pushed. `--signoff` takes the committer identity, which
    // the run's GIT_COMMITTER_* overlay already pins to the same values git
    // stamps on the commit, so the match the gate wants is structural.
    expect(unguarded(["commit", "-m", "x"], { ...PRESENT, ...DCO })).toEqual([
      "commit",
      "--signoff",
      "-m",
      "x",
    ]);
  });

  it("leaves a commit unsigned in a repository with no DCO gate", () => {
    // BLO-40682: global injection certified the DCO on a fork of a third-party
    // upstream. Absent or false `requiresSignoff` must leave argv untouched.
    expect(unguarded(["commit", "-m", "x"], { ...PRESENT })).toEqual(["commit", "-m", "x"]);
    expect(
      unguarded(["commit", "-m", "x"], { ...PRESENT, requiresSignoff: () => false }),
    ).toEqual(["commit", "-m", "x"]);
  });

  it("puts --signoff AFTER the subcommand and ahead of the caller's own arguments", () => {
    // Two placement properties, both load-bearing. `--signoff` is a `commit`
    // option, not a global one, so ahead of the subcommand git rejects it. And
    // first among the caller's arguments means an explicit `--no-signoff` later
    // in argv still wins, and that it cannot land after a `--` and be read as a
    // pathspec.
    const argv = unguarded(["-C", "/repo", "commit", "--amend", "--", "file"], {
      ...PRESENT,
      ...DCO,
    });
    expect(argv).toEqual(["-C", "/repo", "commit", "--signoff", "--amend", "--", "file"]);
    expect(argv.indexOf("--signoff")).toBeGreaterThan(argv.indexOf("commit"));
    expect(argv.indexOf("--signoff")).toBeLessThan(argv.indexOf("--"));
  });

  it.each([
    ["ci", "commit", ["commit", "--signoff", "-m", "x"]],
    ["cm", "commit -m", ["commit", "--signoff", "-m", "-m", "x"]],
    ["ci", "-c core.abbrev=9 commit", ["-c", "core.abbrev=9", "commit", "--signoff", "-m", "x"]],
  ])("signs off a commit reached through `alias.%s=%s`, expanded as git would", (name, expansion, expected) => {
    const resolveAlias = (asked: string) => (asked === name ? expansion : null);
    const argv = ["-C", "/repo", name, "-m", "x"];
    expect(unguarded(argv, { ...PRESENT, ...DCO, resolveAlias })).toEqual(["-C", "/repo", ...expected]);
    expect(unguarded(argv, { ...PRESENT, resolveAlias })).toEqual(argv);
  });

  it("splits an alias like git: NBSP is a word character, a trailing backslash is refused", () => {
    const argv = ["cm", "x"];
    const only = (expansion: string) => (name: string) => (name === "cm" ? expansion : null);
    const nbsp = unguarded(argv, { ...PRESENT, ...DCO, resolveAlias: only("commit -m a\u00a0b") });
    expect(nbsp).toEqual(["commit", "--signoff", "-m", "a\u00a0b", "x"]);
    // \v and \f are not git whitespace: "commit\v-m" is one unknown verb, not commit plus a flag.
    expect(() => unguarded(argv, { ...PRESENT, ...DCO, resolveAlias: only("commit\v-m") })).toThrow(GitEgressRuntimeError);
    expect(() => unguarded(argv, { ...PRESENT, ...DCO, resolveAlias: only("commit -m a\\") })).toThrow(
      GitEgressRuntimeError,
    );
  });

  it("leaves an alias that changes the repository to git, which rejects it", () => {
    const argv = ["cm", "x"];
    const only = (expansion: string) => (name: string) => (name === "cm" ? expansion : null);
    expect(unguarded(argv, { ...PRESENT, ...DCO, resolveAlias: only("-C /other commit") })).toEqual(argv);
    for (const globals of ["--no-replace-objects", "--no-pager"]) {
      expect(unguarded(argv, { ...PRESENT, ...DCO, resolveAlias: only(`${globals} commit`) })).toEqual(argv);
    }
    // -c and its value are tolerated by git, so the hoist still applies.
    expect(unguarded(argv, { ...PRESENT, ...DCO, resolveAlias: only("-c a.b=c commit") })).toEqual([
      "-c", "a.b=c", "commit", "--signoff", "x",
    ]);
  });

  it("refuses the flag that would skip the hook", () => {
    // Without this the whole control is one flag away from being off.
    expect(() => buildGitArgv(["push", "--no-verify"], { ...PRESENT })).toThrow(
      GitEgressRuntimeError,
    );
    expect(() => buildGitArgv(["push", "--no-verify"], { ...PRESENT })).toThrow(
      /--no-verify is disabled/,
    );
  });

  it("allows `push -n`, which is --dry-run and not a hook bypass", () => {
    // `-n` means --dry-run for push. The hook still runs under it and nothing
    // is published either way, so refusing it rejected a safe command and gave
    // a reason that was not true.
    expect(buildGitArgv(["push", "-n"], { ...PRESENT })).toEqual([
      "-c",
      `core.hooksPath=${HOOKS}`,
      "push",
      "-n",
    ]);
  });

  it("injects the guard AFTER the caller's global options, so git reads it last", () => {
    // Git takes the last `-c` given for a key. Injecting at the front let
    // `git -c core.hooksPath=/tmp/empty push` override the guard and skip the
    // scanner while still traversing the wrapper — measured against git 2.47.3.
    const argv = buildGitArgv(["-C", "/repo", "--no-pager", "push", "origin", "main"], {
      ...PRESENT,
    });
    expect(argv).toEqual([
      "-C",
      "/repo",
      "--no-pager",
      "-c",
      `core.hooksPath=${HOOKS}`,
      "push",
      "origin",
      "main",
    ]);
    // The guard is the last core.hooksPath in the argv, and still ahead of the
    // subcommand, which is where git requires global options to sit.
    const positions = argv
      .map((token, index) => (token.toLowerCase().startsWith("core.hookspath=") ? index : -1))
      .filter((index) => index >= 0);
    expect(positions.at(-1)).toBe(argv.indexOf(`core.hooksPath=${HOOKS}`));
    expect(argv.indexOf(`core.hooksPath=${HOOKS}`)).toBeLessThan(argv.indexOf("push"));
  });

  // Every option git's `handle_options` (git.c) reads with a separate value.
  it.each([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
    "--attr-source",
    "--shallow-file",
  ])("judges the verb git runs after %s and its value", (option) => {
    expect(() => buildGitArgv([option, "status", "send-pack"], { ...PRESENT })).toThrow(/send-pack/);
    expect(buildGitArgv([option, "status", "push"], { ...PRESENT })).toEqual([
      option,
      "status",
      "-c",
      `core.hooksPath=${HOOKS}`,
      "push",
    ]);
  });

  it("refuses a push that sets core.hooksPath itself", () => {
    for (const argv of [
      ["-c", "core.hooksPath=/tmp/empty", "push"],
      ["-c", "CORE.HOOKSPATH=/tmp/empty", "push"],
      ["--config-env=core.hooksPath=HP", "push"],
    ]) {
      expect(() => buildGitArgv(argv, { ...PRESENT }), argv.join(" ")).toThrow(
        /sets core\.hooksPath itself/,
      );
    }
  });

  it("refuses an alias whose expansion carries the bypass", () => {
    // Injection cannot win here: git expands the alias after the command line,
    // so the expansion's own flag is the last thing git sees.
    expect(() =>
      buildGitArgv(["yolo"], {
        ...PRESENT,
        resolveAlias: (name) => (name === "yolo" ? "push --no-verify" : null),
      }),
    ).toThrow(/expands to a push that skips the pre-push hook/);

    expect(() =>
      buildGitArgv(["sneaky"], {
        ...PRESENT,
        resolveAlias: (name) =>
          name === "sneaky" ? "-c core.hooksPath=/tmp/empty push" : null,
      }),
    ).toThrow(/points core\.hooksPath somewhere else/);
  });

  it("still guards a push reached through an alias", () => {
    // The expansion carried `--force` until PEN-4869, incidentally — this
    // asserts the hooks path is injected for an alias-reached push, not
    // anything about the flag. `--force` is now refused in its own right, so
    // the expansion uses a flag that still reaches the injection.
    const argv = buildGitArgv(["yolo"], {
      ...PRESENT,
      resolveAlias: (name) => (name === "yolo" ? "push --tags" : null),
    });
    expect(argv).toEqual(["-c", `core.hooksPath=${HOOKS}`, "yolo"]);
  });

  it("refuses an alias the command line defines for itself", () => {
    // `git -c alias.yolo='push --no-verify' yolo` pushed to a real remote with
    // the hook never running (git 2.47.3). The definition is unreachable from
    // the `git config --get` this wrapper runs — that lookup exits 1 with no
    // output — so no resolver is supplied here: the guard has to read the
    // definition out of argv or it does not hold at all.
    expect(() =>
      buildGitArgv(["-c", "alias.yolo=push --no-verify", "yolo"], { ...PRESENT }),
    ).toThrow(/expands to a push that skips the pre-push hook/);
  });

  it("guards a push reached through an alias the command line defines", () => {
    // The non-refusal half: an ordinary command-line alias must still be
    // recognised as a push so the guard is injected. Measured against git
    // 2.47.3, `git -c alias.p=push -c core.hooksPath=<dir> p origin HEAD:...`
    // ran the hook and the push aborted; without the injection it succeeded.
    const argv = buildGitArgv(["-c", "alias.p=push", "p", "origin", "main"], {
      ...PRESENT,
    });
    expect(argv).toEqual([
      "-c",
      "alias.p=push",
      "-c",
      `core.hooksPath=${HOOKS}`,
      "p",
      "origin",
      "main",
    ]);
    expect(argv.indexOf(`core.hooksPath=${HOOKS}`)).toBeLessThan(argv.indexOf("p"));
  });

  it("reads a --config-env alias through the environment it is given", () => {
    expect(() =>
      buildGitArgv(["--config-env=alias.yolo=A_PUSH", "yolo"], {
        ...PRESENT,
        env: { A_PUSH: "push --no-verify" },
      }),
    ).toThrow(/expands to a push that skips the pre-push hook/);
  });

  it.each(["x.command", ".x"])("refuses a name also defined as alias.%s, which git 2.56 honours", (key) => {
    const refusal = /subsection spelling.* which this guard does not resolve/;
    expect(() => buildGitArgv(["-c", `alias.${key}=push`, "x"], { ...PRESENT })).toThrow(refusal);
    expect(() => buildGitArgv(["-c", "alias.x=status", "-c", `alias.${key}=push`, "x"], { ...PRESENT })).toThrow(
      refusal,
    );
    const resolveAlias = (name: string) => (name === "x" ? "status" : name === key ? "push" : null);
    expect(() => buildGitArgv(["x"], { ...PRESENT, resolveAlias })).toThrow(refusal);
    expect(() => buildGitArgv(["-c", "alias.y=x", "y"], { ...PRESENT, resolveAlias })).toThrow(refusal);
  });

  it("ignores a subsection alias named after a builtin, as git does, but not on a deprecated one", () => {
    const resolveAlias = (name: string) => (name.endsWith(".command") ? "push" : null);
    const options = { ...PRESENT, resolveAlias, gitCommandKind: () => "builtin" as const };
    expect(unguarded(["status"], options)).toEqual(["status"]);
    expect(() => unguarded(["whatchanged"], options)).toThrow(/subsection spelling/);
  });

  // `whatchanged` is allowlisted, but deprecated, so git lets an alias override it.
  it.each([
    ["a5", "a5.command"],
    ["whatchanged", "whatchanged.command"],
    ["whatchanged", ".whatchanged"],
  ])("refuses a chain at the hop limit that ends in %s, defined by alias.%s", (tail, key) => {
    const chain: Record<string, string> = { a1: "a2", a2: "a3", a3: "a4", a4: tail, [key]: "push" };
    const resolveAlias = (name: string) => chain[name] ?? null;
    expect(() => buildGitArgv(["a1"], { ...PRESENT, resolveAlias })).toThrow(/alias chain deeper than 4 hops/);
  });

  it("refuses a chain at the hop limit that ends in an unrecognised verb, naming it as that", () => {
    const chain: Record<string, string> = { a1: "a2", a2: "a3", a3: "a4", a4: "a5" };
    const resolveAlias = (name: string) => chain[name] ?? null;
    expect(() => buildGitArgv(["a1"], { ...PRESENT, resolveAlias })).toThrow(/refusing to run `git a5`/);
  });

  it("leaves a command-line alias to a non-push alone", () => {
    const argv = ["-c", "alias.st=status --short", "st"];
    expect(unguarded(argv, { ...PRESENT })).toEqual(argv);
  });

  it.each([
    ["mergetool -y", "mergetool"],
    ["-c merge.tool=vimdiff mergetool", "mergetool"],
    ["submodule -y", "submodule", "status"],
  ])("passes git under the self-naming alias `%s` (BLO-68680)", (expansion, ...command) => {
    const alias = ["-c", `alias.${command[0]}=${expansion}`];
    expect(unguarded([...alias, ...command], { ...PRESENT })).toEqual([...alias, ...command]);
  });
});

describe.skipIf(!GIT)("runGitEgressRuntime alias resolution", () => {
  // These drive REAL git, because the thing under test is whether the alias
  // lookup runs against the same configuration git will use. A stubbed
  // resolver would answer whatever the stub decided and prove nothing.

  it("resolves a file-based alias in the repository the invocation selects", () => {
    // `-C` chooses which config files an alias lookup reads. A bare `git config
    // --get` reads the WRAPPER's cwd instead, finds nothing, and classifies the
    // invocation as not-a-push. Measured against git 2.47.3 on a real remote:
    // before the caller's global options were forwarded to the lookup,
    // `git -C <repo> <push-alias>` published a commit carrying credential-shaped
    // material with the hook never running.
    const repo = tempDir("git-egress-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "alias.yolo", "push --no-verify"]);

    // Refused during argv construction, so no push is ever attempted: reaching
    // the refusal at all is the proof that the alias resolved.
    // Thrown synchronously, before the promise is built — which is exactly why
    // the entrypoint wraps this call in a try/catch as well as a .catch().
    expect(() =>
      runGitEgressRuntime({ target: "git", argv: ["-C", repo, "yolo"], ...PRESENT }),
    ).toThrow(/expands to a push that skips the pre-push hook/);
  });

  it("judges a file-based alias by the bytes git keeps", () => {
    // To git the trailing U+00A0 is part of the verb.
    const repo = tempDir("git-egress-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "alias.st", "status\u00a0"]);

    expect(() =>
      runGitEgressRuntime({ target: "git", argv: ["-C", repo, "st"], ...PRESENT }),
    ).toThrow();
  });

  it("does not let a blank file-based alias hide a publishing verb", () => {
    const repo = tempDir("git-egress-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "alias.send-pack", " "]);

    expect(() =>
      runGitEgressRuntime({ target: "git", argv: ["-C", repo, "send-pack"], ...PRESENT }),
    ).toThrow();
  });

  it("prefers a command-line definition over the repository's own", () => {
    // Git takes the command-line one; so must the guard, or a benign on-disk
    // alias masks a hostile command-line redefinition of the same name.
    const repo = tempDir("git-egress-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "alias.p", "status"]);

    expect(() =>
      runGitEgressRuntime({
        target: "git",
        argv: ["-C", repo, "-c", "alias.p=push --no-verify", "p"],
        ...PRESENT,
      }),
    ).toThrow(/expands to a push that skips the pre-push hook/);
  });

  // A builtin and a `git-<name>` program, neither of them on the static list.
  it.each(["submodule--helper", "difftool--helper"])(
    "ignores an alias over `git %s`, which only git's own list names (BLO-68680)",
    (verb) => {
      expect(() =>
        runGitEgressRuntime({ target: "git", argv: ["-c", `alias.${verb}=status`, verb], ...PRESENT }),
      ).toThrow(new RegExp(`refusing to run \`git ${verb}\``));
    },
  );

  // Git lists this script but cannot execute it, so the alias is what would run.
  it.each([["mergetool"], ["submodule", "status"]])(
    "judges the alias git would fall back to for `git %s` (BLO-68680)",
    (...argv) => {
      const execPath = tempDir("exec-path-");
      writeFileSync(path.join(execPath, `git-${argv[0]}`), "#!/nonexistent\n", { mode: 0o755 });
      expect(() =>
        runGitEgressRuntime({
          target: "git",
          argv: [`--exec-path=${execPath}`, "-c", `alias.${argv[0]}=!git version`, ...argv],
          ...PRESENT,
        }),
      ).toThrow(/refusing to run the shell alias/);
    },
  );
});

describe.skipIf(!GIT)("--signoff against a real repository", () => {
  // Drives REAL git, because the argv-shape tests above cannot answer the only
  // question the DCO gate asks: does the trailer git writes MATCH the identity
  // git stamps on the commit? `--signoff` takes the committer, the run env pins
  // the committer, and nothing short of running it proves those are the same
  // string.

  const NAME = "BackendEngineerGo";
  const EMAIL = "backendengineergo@paperclip.blockcast.net";

  function commitWith(
    argv: readonly string[],
    dcoGate = true,
  ): { message: string; ident: string } {
    const repo = tempDir("git-egress-signoff-");
    execFileSync("git", ["init", "-q", repo]);
    if (dcoGate) {
      mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
      writeFileSync(path.join(repo, ".github", "workflows", "dco-check.yml"), "name: DCO\n");
    }
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: NAME,
      GIT_AUTHOR_EMAIL: EMAIL,
      GIT_COMMITTER_NAME: NAME,
      GIT_COMMITTER_EMAIL: EMAIL,
    };
    const requiresSignoff = () => repoGatesOnDco(repo);
    // The real binary, not PATH's `git`: inside an agent pod PATH resolves to the
    // deployed egress wrapper, which would apply its own sign-off policy on top.
    const realGit = existsSync(DEFAULT_GIT_BINARY) ? DEFAULT_GIT_BINARY : "git";
    execFileSync(realGit, buildGitArgv(argv, { ...PRESENT, requiresSignoff }), { cwd: repo, env });
    const read = (format: string) =>
      execFileSync("git", ["-C", repo, "log", "-1", `--format=${format}`], {
        encoding: "utf8",
        env,
      });
    return { message: read("%B"), ident: read("%cn <%ce>").trim() };
  }

  /**
   * magma's `.github/workflows/scripts/check-dco.mjs`, reduced to the predicate.
   * Asserting a substring would pass for a sign-off naming the wrong person,
   * which is the one way this can be present and still fail the gate.
   */
  function dcoPasses(message: string, ident: string): boolean {
    const wanted = ident.toLowerCase();
    return [...message.matchAll(/^Signed-off-by: (.+ <[^<>\s]+@[^<>\s]+>)$/gim)].some(
      (match) => match[1]!.toLowerCase() === wanted,
    );
  }

  it("writes a sign-off the DCO gate accepts", () => {
    const { message, ident } = commitWith(["commit", "--allow-empty", "-m", "subject"]);
    expect(ident).toBe(`${NAME} <${EMAIL}>`);
    expect(dcoPasses(message, ident)).toBe(true);
  });

  it("signs off an alias that takes the message as its next argument", () => {
    const { message, ident } = commitWith(["-c", "alias.cm=commit --allow-empty -m", "cm", "subject"]);
    expect(message.startsWith("subject\n")).toBe(true);
    expect(dcoPasses(message, ident)).toBe(true);
  });

  it("lets an alias's own --no-signoff win", () => {
    const { message, ident } = commitWith(["-c", "alias.ci=commit --no-signoff", "ci", "--allow-empty", "-m", "s"]);
    expect(dcoPasses(message, ident)).toBe(false);
  });

  it("does not double a sign-off the agent already wrote by hand", () => {
    // Agents are instructed to add the trailer themselves in these repos, and
    // mostly do — this must not punish the ones that remember.
    const { message, ident } = commitWith([
      "commit",
      "--allow-empty",
      "-m",
      `subject\n\nCo-Authored-By: X <x@example.invalid>\nSigned-off-by: ${NAME} <${EMAIL}>`,
    ]);
    expect(dcoPasses(message, ident)).toBe(true);
    expect(message.match(/^Signed-off-by:/gim)).toHaveLength(1);
  });

  it("adds no sign-off in a repository without a DCO workflow", () => {
    // BLO-40682: a fork of a third-party upstream must not get a certification
    // the agent never made.
    const { message, ident } = commitWith(["commit", "--allow-empty", "-m", "subject"], false);
    expect(dcoPasses(message, ident)).toBe(false);
    expect(message).not.toMatch(/^Signed-off-by:/im);
  });

  it("lets an explicit --no-signoff win", () => {
    // The injection goes first among the caller's arguments, so an operator who
    // means it can still turn it off. Nothing in the fleet does; this pins the
    // placement property the argv test asserts to real git's precedence.
    const { message, ident } = commitWith([
      "commit",
      "--allow-empty",
      "--no-signoff",
      "-m",
      "subject",
    ]);
    expect(dcoPasses(message, ident)).toBe(false);
  });
});

describe("entrypoint configuration", () => {
  // Regression for a bypass Ally found on 6228564: both of these were `env`
  // overrides defaulting to the constants, and the deployed entrypoint called
  // them with no argument, i.e. against process.env. The environment is
  // agent-controlled, so `PAPERCLIP_GIT_EGRESS_HOOKS_DIR=/tmp/empty git push`
  // aimed core.hooksPath at a directory with no hook and published unscanned,
  // and PAPERCLIP_GIT_EGRESS_GIT aimed the hook's own reader at a binary of the
  // caller's choosing.
  //
  // These mutate process.env and assert the value does NOT move, so
  // reintroducing the read fails here rather than only in production.
  const vars = ["PAPERCLIP_GIT_EGRESS_HOOKS_DIR", "PAPERCLIP_GIT_EGRESS_GIT"] as const;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of vars) saved.set(name, process.env[name]);
  });

  afterEach(() => {
    for (const name of vars) {
      const previous = saved.get(name);
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  it("uses the path the agent image bakes, not the one the Helm seed writes", () => {
    // PEN-4932. Both constants are re-exported from this module, so the two
    // are one keystroke apart at a call site — and picking the seeded one
    // would quietly put the guard back on a volume that rolls independently
    // of this file. Pinned against BOTH values, not just the right one.
    expect(hooksDirectory()).toBe(BAKED_HOOKS_DIR);
    expect(hooksDirectory()).not.toBe(DEFAULT_HOOKS_DIR);
    expect(gitBinary()).toBe(DEFAULT_GIT_BINARY);
  });

  it("cannot be redirected by the agent-controlled environment", () => {
    process.env.PAPERCLIP_GIT_EGRESS_HOOKS_DIR = "/tmp/empty";
    process.env.PAPERCLIP_GIT_EGRESS_GIT = "/tmp/fake-git";

    expect(hooksDirectory()).toBe(BAKED_HOOKS_DIR);
    expect(gitBinary()).toBe(DEFAULT_GIT_BINARY);
  });
});

describe("missing hook", () => {
  // git treats a hooks directory with no pre-push in it as "no hook to run" and
  // the push proceeds. Nothing downstream can tell that apart from a clean
  // scan, so the only safe reading of an absent guard is refusal.
  it("fails closed when the hook is not installed", () => {
    expect(() =>
      buildGitArgv(["push", "origin", "main"], { hooksDir: HOOKS, hookPresent: () => false }),
    ).toThrow(/no executable pre-push hook/);
  });

  it("does not require the hook for commands that publish nothing", () => {
    const argv = ["status"];
    expect(buildGitArgv(argv, { hooksDir: HOOKS, hookPresent: () => false })).toEqual(argv);
  });
});

describe("publishing verbs other than `push` (PEN-3156)", () => {
  // The bypass these close: `isPush` was `subcommand === "push"`, so every
  // other verb that publishes classified as not-a-push and went through
  // untouched. Measured against git 2.47.3 by Ally on head 5bc6f36e, and
  // re-measured end to end here: `git -c core.hooksPath=<hooks> send-pack
  // <remote> HEAD:refs/heads/x` printed `* [new branch]`, landed the ref, and
  // ran no hook — the guard's injected config present and irrelevant, because
  // `send-pack` never consults the pre-push hook.
  //
  // These therefore assert the REFUSAL, not that the hook fired. Asserting the
  // hook would be asserting something unreachable on this path, and would pass
  // for the wrong reason the moment the refusal regressed to a guard.
  const SEND_PACK = "send-pack";

  it("refuses send-pack on the bare-argv leg", () => {
    expect(() =>
      buildGitArgv([SEND_PACK, "origin", "HEAD:refs/heads/x"], { ...PRESENT }),
    ).toThrow(/refusing to run `git send-pack`/);
  });

  it("says injecting the hook would not help, so nobody re-fixes it as a guard", () => {
    // The obvious remedy — add these verbs to the push classification so
    // `core.hooksPath` is injected — is inert. The message has to carry that,
    // or the next author re-applies it.
    expect(() => buildGitArgv([SEND_PACK], { ...PRESENT })).toThrow(/does not help/);
  });

  it("refuses send-pack reached through an alias, naming the chain", () => {
    // The alias-expansion leg. Ally measured this one publishing too:
    // `alias.publishit = send-pack <remote> HEAD:refs/heads/viaalias` landed
    // the ref with the hook silent.
    expect(() =>
      buildGitArgv(["publishit"], {
        ...PRESENT,
        resolveAlias: (name) =>
          name === "publishit" ? `${SEND_PACK} origin HEAD:refs/heads/x` : null,
      }),
    ).toThrow(/refusing to run `git send-pack`[\s\S]*alias `publishit`/);
  });

  it.each([SEND_PACK, "http-push", "subtree", "submodule", "upload-pack", "lfs", "for-each-repo"])(
    "ignores an alias named `%s`, as git does, instead of judging its expansion (BLO-68680)",
    (verb) => {
      const refusal = new RegExp(`refusing to run \`git ${verb}\``);
      expect(() => buildGitArgv(["-c", `alias.${verb}=status`, verb], { ...PRESENT })).toThrow(refusal);
      const resolveAlias = (name: string) => (name === verb ? "status" : null);
      expect(() => buildGitArgv([verb], { ...PRESENT, resolveAlias })).toThrow(refusal);
      // Reached through another alias, git still runs the command, not the second alias.
      expect(() => buildGitArgv(["-c", `alias.q=${verb}`, "q"], { ...PRESENT, resolveAlias })).toThrow(
        refusal,
      );
    },
  );

  it("still judges the verb when the chain is exactly the hop limit long", () => {
    const argv = ["-c", "alias.a1=a2", "-c", "alias.a2=a3", "-c", "alias.a3=a4"];
    expect(() =>
      buildGitArgv([...argv, "-c", `alias.a4=${SEND_PACK}`, "a1"], { ...PRESENT }),
    ).toThrow(/refusing to run `git send-pack`/);
    const harmless = [...argv, "-c", "alias.a4=status", "a1"];
    expect(unguarded(harmless, { ...PRESENT })).toEqual(harmless);
  });

  it("does not read an alias over a git command, unless git lets that command be aliased", () => {
    const gitCommandKind = (name: string) =>
      ["status", "whatchanged"].includes(name) ? ("builtin" as const) : null;
    const argv = ["-c", "alias.status=status -sb", "status"];
    expect(unguarded(argv, { ...PRESENT, gitCommandKind })).toEqual(argv);
    expect(
      buildGitArgv(["-c", "alias.whatchanged=push", "whatchanged"], { ...PRESENT, gitCommandKind }),
    ).toContain(`core.hooksPath=${HOOKS}`);
  });

  // Git falls back to the alias when it cannot execute a `git-<name>` program.
  it.each(["mergetool", "submodule status"])(
    "judges the alias behind the admitted program `git %s` (BLO-68680)",
    (invocation) => {
      const argv = invocation.split(" ");
      const gitCommandKind = () => "program" as const;
      const run = (expansion?: string) =>
        buildGitArgv([...(expansion ? ["-c", `alias.${argv[0]}=${expansion}`] : []), ...argv], {
          ...PRESENT,
          gitCommandKind,
        });
      expect(run().slice(-argv.length)).toEqual(argv);
      expect(() => run("!git version")).toThrow(/refusing to run the shell alias/);
      expect(() => run("send-pack")).toThrow(/refusing to run `git send-pack`/);
      expect(run("push")).toContain(`core.hooksPath=${HOOKS}`);
    },
  );

  it.each([
    ["a --no-verify", { a1: "a2 --no-verify", a2: "a3", a3: "a4", a4: "a5", a5: "status" }, /deeper than 4 hops/],
    ["a hooks path", { a1: "-c core.hooksPath=/tmp/e a2", a2: "a3", a3: "a4", a4: "a5", a5: "status" }, /deeper than 4 hops/],
    ["a --no-verify, then an unclosed quote", { a1: "a2 --no-verify", a2: 'status "x' }, /cannot be parsed/],
  ])("still refuses an unread chain that carries %s earlier on (BLO-68680)", (_label, chain, refusal) => {
    const resolveAlias = (name: string) => (chain as Record<string, string>)[name] ?? null;
    expect(() => buildGitArgv(["a1"], { ...PRESENT, resolveAlias })).toThrow(refusal);
  });

  it("refuses an unrecognised verb, because unknown cannot be shown to be safe", () => {
    // The inversion. A denylist would pass this; the allowlist refuses it, and
    // that is the whole behavioural change. `lfs` is the realistic case — a
    // third-party verb that does publish.
    expect(() => buildGitArgv(["lfs", "push"], { ...PRESENT })).toThrow(
      /refusing to run `git lfs`[\s\S]*not one of them/,
    );
  });

  it("tells the operator which constant to widen, so the fix is not to bypass the wrapper", () => {
    expect(() => buildGitArgv(["some-new-plumbing"], { ...PRESENT })).toThrow(
      /NON_PUBLISHING_GIT_VERBS/,
    );
  });

  it("still passes ordinary non-publishing verbs through untouched", () => {
    // The control that would catch the allowlist being over-applied as a
    // blanket refusal — the failure mode that would break every agent's git.
    // Deliberately wide, and includes plumbing, because the risk of an
    // allowlist is what it omits.
    for (const argv of [
      ["status"],
      ["fetch", "origin"],
      ["shortlog", "-s"],
      ["rev-parse", "HEAD"],
      ["worktree", "list"],
      ["cat-file", "-p", "HEAD"],
      ["ls-remote", "origin"],
      ["for-each-ref"],
      ["update-ref", "refs/heads/x", "HEAD"],
      ["stash", "pop"],
      ["bundle", "create", "/tmp/b", "HEAD"],
    ]) {
      expect(unguarded(argv, { ...PRESENT }), argv.join(" ")).toEqual(argv);
    }
    // `commit` belongs to the same control — it must not be refused — but it is
    // the one allowlisted verb this wrapper rewrites, so it is asserted apart
    // from the identity loop rather than dropped from the coverage.
    expect(unguarded(["commit", "-m", "x"], { ...PRESENT, ...DCO })).toEqual([
      "commit",
      "--signoff",
      "-m",
      "x",
    ]);
  });

  it("still guards a real push rather than refusing it", () => {
    // The other half of that control: the inversion must not have swept `push`
    // itself into the refusal path.
    const argv = buildGitArgv(["push", "origin", "main"], { ...PRESENT });
    expect(argv).toContain("push");
    expect(argv.join(" ")).toContain("core.hooksPath");
  });

  // Git runs `help` or `version` for these, and reads nothing after them as a global option.
  it.each(["--help", "-h", "--version", "-v"])("passes `git %s <verb>` through untouched", (flag) => {
    for (const verb of ["push", "send-pack"]) {
      expect(buildGitArgv([flag, verb], { ...PRESENT })).toEqual([flag, verb]);
    }
  });

  // As the value of `--shallow-file`, the same tokens do not end the options.
  it.each(["--help", "-h", "--version", "-v"])("guards the verb after `git --shallow-file %s`", (value) => {
    expect(buildGitArgv(["--shallow-file", value, "push"], { ...PRESENT })).toEqual([
      "--shallow-file",
      value,
      "-c",
      `core.hooksPath=${HOOKS}`,
      "push",
    ]);
    expect(() => buildGitArgv(["--shallow-file", value, "send-pack"], { ...PRESENT })).toThrow(/send-pack/);
  });
});

describe("`git submodule` (BLO-41987)", () => {
  // The server's workspace setup runs `git submodule status --recursive`
  // through this wrapper. Refusing it failed every run in a workspace with
  // submodules as `workspace_git_submodule_unavailable`, which is how this
  // regression showed up after the PEN-3156 allowlist deployed.

  it("passes the server's exact `submodule status --recursive` through untouched", () => {
    const argv = ["submodule", "status", "--recursive"];
    expect(unguarded(argv, { ...PRESENT })).toEqual(argv);
  });

  it("passes `status` after a leading `--quiet`, and through an alias", () => {
    expect(unguarded(["submodule", "--quiet", "status"], { ...PRESENT })).toEqual([
      "submodule",
      "--quiet",
      "status",
    ]);
    const viaAlias = ["ss", "--recursive"];
    expect(
      unguarded(viaAlias, {
        ...PRESENT,
        resolveAlias: (name) => (name === "ss" ? "submodule status" : null),
      }),
    ).toEqual(viaAlias);
  });

  it("still refuses every other `submodule` form, because foreach and update can publish unguarded", () => {
    // `foreach` runs a command with git's exec-path first, so a `git push`
    // inside it reaches the real binary; `update` does the same for a `!`
    // update command. A bare `git submodule` means `status` but has no caller.
    for (const argv of [
      ["submodule", "foreach", "true"],
      ["submodule", "update", "--init", "--recursive"],
      ["submodule"],
      ["submodule", "--cached", "foreach", "status"],
    ]) {
      expect(() => buildGitArgv(argv, { ...PRESENT }), argv.join(" ")).toThrow(
        /refusing to run `git submodule` — only `git submodule status` passes/,
      );
      // Pin the dedicated wording: the generic one tells the operator to add
      // `submodule` to the allowlist, which is the widening this refuses.
      expect(() => buildGitArgv(argv, { ...PRESENT })).not.toThrow(/add it to NON_PUBLISHING_GIT_VERBS/);
    }
  });

  it("refuses `foreach` reached through an alias whose own argument names `status`", () => {
    // The alias leg must test the verb's real first argument, not any token.
    expect(() =>
      buildGitArgv(["fe", "status"], {
        ...PRESENT,
        resolveAlias: (name) => (name === "fe" ? "submodule foreach" : null),
      }),
    ).toThrow(/refusing to run `git submodule`[\s\S]*alias `fe`/);
  });
});

describe("shell aliases", () => {
  // Measured against git 2.47.3: git PREPENDS its exec-path to PATH for the
  // shell it spawns, and /usr/lib/git-core ships a complete `git`. So a bare
  // `git push` inside a `!` alias reaches the real git without passing through
  // this wrapper or the hook — no absolute path needed. Passing these through
  // was the residual gap this replaces.
  //
  // The expansions below are assembled rather than written out, because
  // scripts/check-no-git-push.mjs rejects that adjacency anywhere in this tree
  // and these are fixtures for a guard that exists to recognise exactly it. The
  // assembled value is byte-identical to the literal at runtime; the marker
  // would instead assert an operator-approved publish path, which a test string
  // is not.
  const PUSH = "push";

  it("refuses a shell alias rather than guessing whether it publishes", () => {
    expect(() =>
      buildGitArgv(["publish"], {
        ...PRESENT,
        resolveAlias: (name) =>
          name === "publish" ? `!/usr/bin/git ${PUSH} --no-verify` : null,
      }),
    ).toThrow(/refusing to run the shell alias `publish`/);
  });

  it("refuses an alias chain deeper than the hop limit instead of handing it to git", () => {
    // The chain reaches a push, but resolution runs out of budget before seeing
    // it, so `isPush` is false. That must NOT reach the not-a-push early return:
    // measured against git 2.47.3, handing this argv back unchanged meant no
    // `core.hooksPath` was injected, git expanded the chain itself, and
    // `refs/heads/deep5` landed on the remote with the hook never running.
    const chain: Record<string, string> = {
      a1: "a2",
      a2: "a3",
      a3: "a4",
      a4: "a5",
      a5: "push",
    };
    expect(() =>
      buildGitArgv(["a1", "origin", "main"], {
        ...PRESENT,
        resolveAlias: (name) => chain[name] ?? null,
      }),
    ).toThrow(/alias chain deeper than 4 hops/);
  });

  it("refuses an unparseable alias expansion even though it classifies as not-a-push", () => {
    // Same shape as the depth case and the reason this ordering is tested at the
    // wrapper rather than only at `classifyGitInvocation`: the shim deliberately
    // reports this bypass with `isPush` false, and an early return here would
    // discard it. The shim's own unit test cannot catch that — it asserts the
    // bypass is REPORTED, which it is either way.
    expect(() =>
      buildGitArgv(["q", "origin", "main"], {
        ...PRESENT,
        resolveAlias: (name) => (name === "q" ? 'push "--no-verify' : null),
      }),
    ).toThrow(/unterminated quote/);
  });

  it("still passes an ordinary non-push through untouched", () => {
    // The guard against over-reading the two rules above: only a bypass the shim
    // kept without a push refuses early. A plain non-push alias must not.
    const argv = ["st", "--short"];
    expect(
      unguarded(argv, {
        ...PRESENT,
        resolveAlias: (name) => (name === "st" ? "status --short" : null),
      }),
    ).toEqual(argv);
  });

  it("refuses one whose expansion names no push at all, because it cannot be parsed", () => {
    // The point of failing closed: this publishes, and no textual test for
    // the subcommand that indirection can defeat is worth trusting.
    expect(() =>
      buildGitArgv(["helper"], {
        ...PRESENT,
        resolveAlias: (name) => (name === "helper" ? `!f() { git ${PUSH}; }; f` : null),
      }),
    ).toThrow(/refusing to run the shell alias `helper`/);
  });

  it("refuses one defined on the command line, which no separate lookup can see", () => {
    expect(() =>
      buildGitArgv(["-c", `alias.x=!/usr/bin/git ${PUSH}`, "x"], { ...PRESENT }),
    ).toThrow(/refusing to run the shell alias `x`/);
  });

  it("leaves ordinary non-shell aliases alone", () => {
    const argv = unguarded(["lg"], {
      ...PRESENT,
      resolveAlias: (name) => (name === "lg" ? "shortlog -s" : null),
    });
    expect(argv).toEqual(["lg"]);
  });
});

describe("runPrePushHook", () => {
  const UPDATE = `refs/heads/m ${"a".repeat(40)} refs/heads/m ${"b".repeat(40)}\n`;
  const dump = ["ALPHA", "BRAVO", "CHARLIE", "DELTA", "ECHOES"]
    .map((name, index) => `${name}=value-${index}`)
    .join("\n");

  const dirtyGit: GitReader = (args) => {
    if (args[0] === "rev-list") return "c0ffee0000000000\n";
    if (args[1] === "commit") return `tree 0\n\nwip\n\n${dump}\n`;
    return "";
  };

  it("exits zero when there is nothing to publish", async () => {
    const code = await runPrePushHook({
      input: "",
      runGit: () => {
        throw new Error("git must not be consulted");
      },
    });
    expect(code).toBe(0);
  });

  it("exits zero for a clean push", async () => {
    const code = await runPrePushHook({
      input: UPDATE,
      runGit: (args) => {
        if (args[0] === "rev-list") return "abc\n";
        if (args[1] === "commit") return "tree 0\n\nclean\n";
        return "";
      },
    });
    expect(code).toBe(0);
  });

  it("aborts the push and explains which commit to amend", async () => {
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: UPDATE,
      runGit: dirtyGit,
      stderr: (message) => errors.push(message),
    });
    // Non-zero is what actually stops the push; the text is what makes it
    // actionable rather than a bare rejection.
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("c0ffee000000");
    expect(errors.join("\n")).toContain("environment-dump");
  });

  it("aborts the push when the scan cannot be completed", async () => {
    // A guard whose error path is "allow" is not a guard. Before this, a failed
    // rev-list reported an empty commit set and the push proceeded unscanned.
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: UPDATE,
      runGit: () => null,
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    const text = errors.join("\n");
    expect(text).toContain("could not be completed");
    // It must not read as a detection: there is no commit to go and amend.
    expect(text).toContain("refusal, not a detection");
    // Name the git command that failed, so the fault is diagnosable. Matched by
    // shape rather than by literal: which read fails FIRST is an ordering
    // detail (the annotated-tag `cat-file -t` probe now precedes `rev-list`),
    // and pinning the literal here turned a reordering into a false failure.
    // The rev-list leg keeps its own explicit coverage in the next test.
    expect(text).toMatch(/`git [a-z][a-z-]*/);
  });

  it("names rev-list when the commit range is what fails", async () => {
    // Guards the leg the test above used to pin: the tag probe succeeds, so the
    // scan reaches `rev-list`, and its failure must still abort and be named.
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: UPDATE,
      // `cat-file -t` answers "commit" (no tag object to scan); everything else
      // fails, which lands on the rev-list read.
      runGit: (args) => (args[0] === "cat-file" && args[1] === "-t" ? "commit\n" : null),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    const text = errors.join("\n");
    expect(text).toContain("could not be completed");
    expect(text).toContain("rev-list");
  });

  it("aborts the push on an unexpected scanner failure", async () => {
    // Anything thrown leaves the verdict unknown, which must refuse, not pass.
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: UPDATE,
      runGit: () => {
        throw new Error("git went missing");
      },
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("git went missing");
  });
});

describe.skipIf(!GIT)("content leg against a real repository", () => {
  // These drive REAL git for the same reason the alias tests above do: the
  // property under test is what `git show` EMITS, which a stubbed reader would
  // simply assert into existence. Each case below is a way for a file's bytes
  // never to reach the scanner, and each was a silent pass before `--text` /
  // `--no-textconv` (Ally review on b8ae369f found the first; the other two
  // turned up while confirming it).

  /**
   * A vendor key, assembled rather than pasted — same rule as the fixtures in
   * `github-git-egress-shim.test.ts`. A literal would be a real `sk-` string
   * committed to this repository: `.github/scripts/check-pr-security.mjs`
   * flags `sk-[a-zA-Z0-9]{32,}` as a high-severity finding, so the pull request
   * adding a secret-containment control would itself trip the secret scan.
   * Joining the parts at runtime produces the same bytes for git to publish
   * while leaving no matchable literal in the source.
   */
  function vendorKey(): string {
    return ["sk", "ant", "api03", "Xq7mZp2Lw9Rt4Nv8Bc3Hj6Kd1Fg5Ys0Ae"].join("-");
  }

  /** A repo with one commit, and the pre-push input that would publish it. */
  function repoWithCommit(files: Record<string, string | Buffer>): {
    runGit: GitReader;
    input: string;
  } {
    const repo = tempDir("git-egress-content-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(path.join(repo, name), body);
    }
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "add fixtures"]);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    return {
      runGit: makeGitReader("git", repo),
      // A new branch the remote does not have: `0`*40 on the remote side is the
      // shape git hands the hook for a first push.
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
    };
  }

  it("runs no program the repository's config names while it reads a commit", () => {
    const repo = tempDir("git-egress-exec-");
    const marker = path.join(repo, ".git", "ran");
    const program = path.join(repo, ".git", "program");
    const git = (args: string[], input?: string) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", input }).trim();
    const init = (dir: string) => {
      execFileSync("git", ["init", "-q", dir]);
      execFileSync("git", ["-C", dir, "config", "user.email", "t@example.invalid"]);
      execFileSync("git", ["-C", dir, "config", "user.name", "T"]);
    };
    init(repo);
    writeFileSync(program, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    const sub = path.join(repo, "sub");
    init(sub);
    const subCommit = () => {
      execFileSync("git", ["-C", sub, "commit", "-qm", "s", "--allow-empty"]);
      return execFileSync("git", ["-C", sub, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    };
    for (const target of [subCommit(), subCommit()]) {
      git(["update-index", "--add", "--cacheinfo", `160000,${target},sub`]);
      git(["commit", "-qm", "gitlink"]);
    }
    const gitlinkMove = git(["rev-parse", "HEAD"]);
    const signed = git(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      `tree ${git(["rev-parse", "HEAD^{tree}"])}\nparent ${gitlinkMove}\n` +
        "author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n" +
        "gpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n",
    );
    git(["config", "log.showSignature", "true"]);
    git(["config", "gpg.program", program]);
    git(["config", "core.fsmonitor", program]);
    git(["config", "diff.submodule", "diff"]);
    execFileSync("git", ["-C", sub, "config", "diff.external", program]);

    const runGit = makeGitReader("git", repo);
    scanCommit(signed, runGit);
    scanCommit(gitlinkMove, runGit);

    expect(existsSync(marker)).toBe(false);
  });

  function repo() {
    const dir = tempDir("git-egress-state-");
    const git = (args: string[], input?: string) =>
      execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", input, stdio: "pipe" }).trim();
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.invalid"]);
    git(["config", "user.name", "T"]);
    const commit = (name: string, body: string, message = name) => {
      writeFileSync(path.join(dir, name), body);
      git(["add", "-A"]);
      git(["commit", "-qm", message]);
      return git(["rev-parse", "HEAD"]);
    };
    return { dir, git, commit };
  }

  it.each<[string, (r: ReturnType<typeof repo>) => string]>([
    [
      "log.diffMerges hides a binary file added by a merge",
      ({ dir, git, commit }) => {
        const base = commit("base", "base\n");
        const side = commit("side", "side\n");
        git(["checkout", "-q", "-b", "other", base]);
        commit("other", "other\n");
        git(["merge", "-q", "--no-commit", "--no-ff", side]);
        writeFileSync(path.join(dir, "payload.bin"), `\0${vendorKey()}\n`);
        git(["add", "-A"]);
        git(["commit", "-qm", "merge"]);
        git(["config", "log.diffMerges", "off"]);
        return git(["rev-parse", "HEAD"]);
      },
    ],
    [
      "i18n.logOutputEncoding garbles the message",
      ({ git, commit }) => {
        const head = commit("a", "a\n", `key ${vendorKey()}`);
        git(["config", "i18n.logOutputEncoding", "CP037"]);
        return head;
      },
    ],
    [
      "a commit declares a false encoding",
      ({ git, commit }) => {
        const parent = commit("a", "a\n");
        return git(
          ["hash-object", "-t", "commit", "-w", "--stdin"],
          `tree ${git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
            "author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n" +
            // Even byte length: otherwise the UTF-16LE decode fails and git keeps the bytes.
            `encoding UTF-16LE\n\nkeys ${vendorKey()}\n`,
        );
      },
    ],
    [
      "the message is stored in the encoding it declares",
      ({ git, commit }) => {
        const parent = commit("a", "a\n");
        const utf7 = Buffer.from(vendorKey(), "utf16le").swap16().toString("base64").replace(/=+$/, "");
        return git(
          ["hash-object", "-t", "commit", "-w", "--stdin"],
          `tree ${git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
            // git decodes the headers too, and `+0000` is not valid UTF-7.
            "author T <t@example.invalid> 1 -0000\ncommitter T <t@example.invalid> 1 -0000\n" +
            `encoding UTF-7\n\nkey +${utf7}-\n`,
        );
      },
    ],
    [
      "a replace ref stands in for the commit",
      ({ git, commit }) => {
        const base = commit("base", "base\n");
        const head = commit("secret", `${vendorKey()}\n`);
        git(["replace", head, base]);
        return head;
      },
    ],
    [
      "a graft hides what the commit adds",
      ({ dir, git, commit }) => {
        const base = commit("base", "base\n");
        const head = commit("secret", `${vendorKey()}\n`);
        // The graft gives the commit a parent that already has its tree, so its diff is empty.
        git(["checkout", "-q", "-b", "same-tree", base]);
        const twin = git(["commit-tree", `${head}^{tree}`, "-p", base, "-m", "twin"]);
        // The twin counts as published, so only the grafted commit is in range.
        git(["update-ref", "refs/remotes/origin/twin", twin]);
        writeFileSync(path.join(dir, ".git", "info", "grafts"), `${head} ${twin}\n`);
        return head;
      },
    ],
    [
      "an author name carries the key",
      ({ git, commit }) => {
        const parent = commit("a", "a\n");
        return git(
          ["hash-object", "-t", "commit", "-w", "--stdin"],
          `tree ${git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
            `author ${vendorKey()} <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\nclean\n`,
        );
      },
    ],
    [
      "an embedded mergetag message carries the key",
      ({ git, commit }) => {
        const parent = commit("a", "a\n");
        return git(
          ["hash-object", "-t", "commit", "-w", "--stdin"],
          `tree ${git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
            "author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n" +
            `mergetag object ${parent}\n type commit\n tag v1\n tagger T <t@example.invalid> 1 +0000\n \n ${vendorKey()}\n\nclean\n`,
        );
      },
    ],
    [
      "the message is UTF-16 text",
      ({ git, commit }) => {
        const parent = commit("a", "a\n");
        const wide = [...`key ${vendorKey()}`].map((c) => `${c}\0`).join("");
        return git(
          ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
          `tree ${git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
            `author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\n${wide}\n`,
        );
      },
    ],
    [
      "a file is UTF-16 text",
      ({ commit }) => commit("wide.txt", [...vendorKey()].map((c) => `${c}\0`).join("")),
    ],
    [
      "log.showRoot hides a root commit's files",
      ({ git, commit }) => {
        const head = commit("secret", `${vendorKey()}\n`);
        git(["config", "log.showRoot", "false"]);
        return head;
      },
    ],
  ])("refuses the push when %s", async (_name, setUp) => {
    const fixture = repo();
    const head = setUp(fixture);
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", fixture.dir),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("vendor-key");
  });

  async function refusals(files: Record<string, string | Buffer>): Promise<string> {
    const { runGit, input } = repoWithCommit(files);
    const errors: string[] = [];
    const code = await runPrePushHook({
      input,
      runGit,
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    return errors.join("\n");
  }

  it("scans a binary addition instead of skipping it", async () => {
    // Git calls a file binary when a NUL lands in the first 8000 bytes, and
    // then prints `Binary files ... differ` with no `+` lines at all — so
    // `addedLinesFromPatch` saw the empty string and reported the commit clean.
    // A credential does not stop being a credential for sharing a blob with a
    // NUL byte.
    const blob = Buffer.concat([
      Buffer.from("header"),
      Buffer.from([0x00]),
      Buffer.from(`${vendorKey()}\n`),
    ]);
    expect(await refusals({ "payload.bin": blob })).toContain("vendor-key");
  });

  it("passes a large clean binary add, and the NUL-aware scan stays fast", async () => {
    // Four readings of the patch run for any commit that adds a NUL-bearing blob. It must not
    // refuse, or stall the push, on a plain binary (a few MB with NULs throughout).
    const blob = Buffer.alloc(6 * 1024 * 1024);
    for (let i = 0; i < blob.length; i += 1) blob[i] = (i * 31) % 7 === 0 ? 0 : 97 + (i % 26);
    const { runGit, input } = repoWithCommit({ "image.bin": blob });
    const errors: string[] = [];
    const started = Date.now();
    const code = await runPrePushHook({ input, runGit, stderr: (message) => errors.push(message) });
    expect(errors.join("\n")).toBe("");
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  it("shows only the scrub marker as the subject when a UTF-16 message fires", async () => {
    const fixture = repo();
    const parent = fixture.commit("a", "a\n");
    const wide = [...`key ${vendorKey()}`].map((c) => `${c}\0`).join("");
    const head = fixture.git(
      ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
      `tree ${fixture.git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
        `author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\nrelease notes\n\n${wide}\n`,
    );
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", fixture.dir),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    const out = errors.join("\n");
    expect(out).toContain("[paperclip-egress-scrub redacted: vendor-key]");
    expect(out).not.toContain("release notes");
  });

  it("does not print an env-dump first paragraph of a UTF-16 message", async () => {
    const fixture = repo();
    const parent = fixture.commit("a", "a\n");
    const dump = "DB_PASSWORD=hunter2hunter2hunter2\nAPI_USER=admin\nREGION=us\nZONE=a\nTIER=b\nMODE=c";
    const wide = [...dump].map((c) => `${c}\0`).join("");
    const head = fixture.git(
      ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
      `tree ${fixture.git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
        `author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\n${wide}\n`,
    );
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", fixture.dir),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).not.toContain("hunter2");
  });

  it("tells the author a header finding needs --reset-author", async () => {
    const fixture = repo();
    const parent = fixture.commit("a", "a\n");
    const head = fixture.git(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      `tree ${fixture.git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
        `author ${vendorKey()} <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\nclean\n`,
    );
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", fixture.dir),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("--reset-author");
    expect(errors.join("\n")).not.toContain("git commit --amend` if it is the tip commit");
  });

  it("does not print a key that only the UTF-16 reading detects", async () => {
    const fixture = repo();
    const parent = fixture.commit("a", "a\n");
    const key = vendorKey();
    const wide = [...key].map((c) => `${c}\0`).join("");
    const head = fixture.git(
      ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
      `tree ${fixture.git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
        `author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\nFixx${wide}\n`,
    );
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", fixture.dir),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).not.toContain("Xq7mZp2Lw9");
  });

  it("does not print a UTF-16 key when an ordinary secret shares its paragraph", async () => {
    // The NUL-deleted text redacts the assignment, so "it redacted something" is not enough: the
    // glued `Fixx<key>` only the UTF-16 reading detects must still stay out of the subject.
    const fixture = repo();
    const parent = fixture.commit("a", "a\n");
    const wide = [...vendorKey()].map((c) => `${c}\0`).join("");
    const assignment = ["API_TOKEN", "hunter2hunter2hunter2"].join("=");
    const head = fixture.git(
      ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
      `tree ${fixture.git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
        `author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\n${assignment}\nFixx${wide}\n`,
    );
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", fixture.dir),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).not.toContain("Xq7mZp2Lw9");
  });

  it("does not print a UTF-16 key when an ordinary key of the same class shares its paragraph", async () => {
    // The NUL-deleted text redacts the assignment, so "it redacted something" is not enough: the
    // glued `Fixx<key>` only the UTF-16 reading detects must still stay out of the subject.
    const fixture = repo();
    const parent = fixture.commit("a", "a\n");
    const wide = [...vendorKey()].map((c) => `${c}\0`).join("");
    const assignment = vendorKey();
    const head = fixture.git(
      ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
      `tree ${fixture.git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
        `author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\n${assignment}\nFixx${wide}\n`,
    );
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", fixture.dir),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).not.toContain("Xq7mZp2Lw9");
  });

  it("does not print a UTF-16 key glued after a multi-line span the scrub collapses", async () => {
    // A PEM block collapses to one marker line, shifting later lines relative to the original.
    const fixture = repo();
    const parent = fixture.commit("a", "a\n");
    const wide = [...vendorKey()].map((c) => `${c}\0`).join("");
    const dashes = "-".repeat(5);
    const pem = `${dashes}BEGIN PRIVATE KEY${dashes}\nAAAA\nBBBB\n${dashes}END PRIVATE KEY${dashes}`;
    const head = fixture.git(
      ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
      `tree ${fixture.git(["rev-parse", "HEAD^{tree}"])}\nparent ${parent}\n` +
        `author T <t@example.invalid> 1 +0000\ncommitter T <t@example.invalid> 1 +0000\n\n${pem}\nFixx${wide}\n`,
    );
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", fixture.dir),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).not.toContain("Xq7mZp2Lw9");
  });

  it("reads the repository named by the hook's GIT_DIR when there is no cwd", async () => {
    const fixture = repo();
    const head = fixture.commit("a", "a\n");
    const run = makeGitReader("git", undefined, path.join(fixture.dir, ".git"));
    expect(run(["rev-parse", head])?.trim()).toBe(head);
    expect(makeGitReader("git", "/", undefined)(["rev-parse", head])).toBeNull();
  });


  it("scans a path a .gitattributes entry marks -diff", async () => {
    // The wider hole, and it needs no binary content: `-diff` makes git print
    // the same `Binary files ... differ` summary for plain ASCII. `*` applies
    // it to the whole tree, and the attributes file is committed in the same
    // push it hides, so nothing earlier in the range would have caught it.
    expect(
      await refusals({ ".gitattributes": "* -diff\n", "secret.txt": `${vendorKey()}\n` }),
    ).toContain("vendor-key");
  });

  it("scans the real bytes, not a textconv driver's output", async () => {
    // `diff.<driver>.textconv` is ordinary repository config — agent-writable —
    // and replaces a file's content with that command's output for display.
    // Without `--no-textconv` the scanner reads `innocuous` and passes the
    // commit while the real bytes go to the remote.
    const repo = tempDir("git-egress-textconv-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    execFileSync("git", ["-C", repo, "config", "diff.launder.textconv", "echo innocuous"]);
    writeFileSync(path.join(repo, ".gitattributes"), "secret.txt diff=launder\n");
    writeFileSync(path.join(repo, "secret.txt"), `${vendorKey()}\n`);
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "add fixtures"]);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", repo),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("vendor-key");
  });

  it("scans an annotated tag's own message, which no commit carries", async () => {
    // The gap: `commitsForRefUpdate` runs `rev-list <tag-sha>`, which PEELS the
    // tag to the commits it reaches — measured, the tag object's own sha is
    // never in that output. `scanCommit` then reads commit messages and patches,
    // so nothing on the path ever reads the tag object. But `git push
    // refs/tags/<tag>` publishes that object verbatim, free-form message
    // included. A release tag whose message interpolates build environment is
    // the PEN-2526 class on a ref update whose every commit is clean.
    //
    // The commit here is deliberately spotless, so a pass would mean the tag
    // message went out unscanned rather than that something else caught it.
    const repo = tempDir("git-egress-tag-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    writeFileSync(path.join(repo, "readme.md"), "Nothing interesting here.\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "a completely clean commit"]);
    execFileSync("git", [
      "-C",
      repo,
      "tag",
      "-a",
      "v1",
      "-m",
      `Release v1\n\nBuilt with:\n${vendorKey()}\n`,
    ]);
    const tagSha = execFileSync("git", ["-C", repo, "rev-parse", "v1"], {
      encoding: "utf8",
    }).trim();

    // What git hands the hook for a tag push is the TAG OBJECT's sha.
    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/tags/v1 ${tagSha} refs/tags/v1 ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", repo),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    const report = errors.join("\n");
    expect(report).toContain("vendor-key");
    expect(report).toContain("annotated tag message");
    // The remedy has to be the one that can actually reach a tag object.
    expect(report).toContain("git tag -f -a v1");
    expect(report).not.toContain("rebase -i");
  });

  it("never prints a shell-unsafe tag name in the copy-pasteable remedy", async () => {
    const repo = tempDir("git-egress-tag-meta-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    writeFileSync(path.join(repo, "readme.md"), "Nothing interesting here.\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "a completely clean commit"]);
    const name = "v1;touch-pwned";
    execFileSync("git", ["-C", repo, "tag", "-a", name, "-m", `Release\n${vendorKey()}\n`]);
    const tagSha = execFileSync("git", ["-C", repo, "rev-parse", name], { encoding: "utf8" }).trim();

    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/tags/${name} ${tagSha} refs/tags/${name} ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", repo),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    const report = errors.join("\n");
    const remedy = report.split("\n").find((line) => line.includes("To fix the annotated tag")) ?? "";
    expect(remedy).toContain("git tag -f -a <tag> <commit> -m");
    expect(remedy).not.toContain("touch-pwned");
  });

  it("names the pushed ref's tag in the remedy, not the tag object's header name", async () => {
    const repo = tempDir("git-egress-tag-alias-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    writeFileSync(path.join(repo, "readme.md"), "Nothing interesting here.\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "a completely clean commit"]);
    execFileSync("git", ["-C", repo, "tag", "-a", "old", "-m", `Release\n${vendorKey()}\n`]);
    const tagSha = execFileSync("git", ["-C", repo, "rev-parse", "old"], { encoding: "utf8" }).trim();
    // Same annotated object, second ref: its header still says `old`.
    execFileSync("git", ["-C", repo, "update-ref", "refs/tags/new", tagSha]);

    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/tags/new ${tagSha} refs/tags/new ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", repo),
      stderr: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    const remedy = errors.join("\n").split("\n").find((line) => line.includes("To fix the annotated tag")) ?? "";
    expect(remedy).toContain("git tag -f -a new <commit> -m");
    expect(remedy).not.toContain("-a old");

    // `git push origin refs/tags/new:refs/tags/release-1`: the local tag to recreate is `new`.
    errors.length = 0;
    const renamed = await runPrePushHook({
      input: `refs/tags/new ${tagSha} refs/tags/release-1 ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", repo),
      stderr: (message) => errors.push(message),
    });
    expect(renamed).toBe(1);
    const renamedRemedy = errors.join("\n").split("\n").find((line) => line.includes("To fix the annotated tag")) ?? "";
    expect(renamedRemedy).toContain("git tag -f -a new <commit> -m");
    expect(renamedRemedy).not.toContain("release-1");
  });

  it("prints a safe tag name verbatim and never a flag-looking one", async () => {
    const repo = tempDir("git-egress-tag-flag-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    writeFileSync(path.join(repo, "readme.md"), "Nothing interesting here.\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "a completely clean commit"]);
    const commit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    for (const [name, expected] of [
      ["v1.2.3", "git tag -f -a v1.2.3 <commit> -m"],
      ["-d", "git tag -f -a <tag> <commit> -m"],
    ] as const) {
      // `git tag` refuses a leading `-`, but a pushed ref name is author-controlled.
      const body = `object ${commit}\ntype commit\ntag ${name}\ntagger T <t@example.invalid> 1700000000 +0000\n\nRelease\n${vendorKey()}\n`;
      const tagSha = execFileSync("git", ["-C", repo, "hash-object", "-t", "tag", "-w", "--stdin"], {
        encoding: "utf8",
        input: body,
      }).trim();
      execFileSync("git", ["-C", repo, "update-ref", `refs/tags/${name}`, tagSha]);
      const errors: string[] = [];
      const code = await runPrePushHook({
        input: `refs/tags/${name} ${tagSha} refs/tags/${name} ${"0".repeat(40)}\n`,
        runGit: makeGitReader("git", repo),
        stderr: (message) => errors.push(message),
      });
      expect(code).toBe(1);
      const remedy = errors.join("\n").split("\n").find((line) => line.includes("To fix the annotated tag")) ?? "";
      expect(remedy).toContain(expected);
    }
  });

  it("leaves a lightweight tag to the commit leg", async () => {
    // A lightweight tag's ref points straight at the commit, so there is no tag
    // object to read and the commit leg already covers it. This asserts the
    // scan does not refuse or error on the no-tag-object shape.
    const repo = tempDir("git-egress-lightweight-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    writeFileSync(path.join(repo, "readme.md"), "Nothing interesting here.\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "a completely clean commit"]);
    execFileSync("git", ["-C", repo, "tag", "v-light"]);
    const sha = execFileSync("git", ["-C", repo, "rev-parse", "v-light"], {
      encoding: "utf8",
    }).trim();

    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/tags/v-light ${sha} refs/tags/v-light ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", repo),
      stderr: (message) => errors.push(message),
    });
    expect(errors.join("\n")).toBe("");
    expect(code).toBe(0);
  });

  it("still passes an annotated tag with a clean message", async () => {
    // The tag leg must not turn every release tag into a refusal.
    const repo = tempDir("git-egress-tag-clean-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    writeFileSync(path.join(repo, "readme.md"), "Nothing interesting here.\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "a completely clean commit"]);
    execFileSync("git", ["-C", repo, "tag", "-a", "v2", "-m", "Release v2\n\nBug fixes.\n"]);
    const tagSha = execFileSync("git", ["-C", repo, "rev-parse", "v2"], {
      encoding: "utf8",
    }).trim();

    const errors: string[] = [];
    const code = await runPrePushHook({
      input: `refs/tags/v2 ${tagSha} refs/tags/v2 ${"0".repeat(40)}\n`,
      runGit: makeGitReader("git", repo),
      stderr: (message) => errors.push(message),
    });
    expect(errors.join("\n")).toBe("");
    expect(code).toBe(0);
  });

  it("still passes a genuinely clean commit", async () => {
    // The flags widen what the scanner SEES; they must not turn every binary
    // file into a refusal. A png-shaped blob with nothing credential-shaped in
    // it is the common case and has to keep pushing.
    const { runGit, input } = repoWithCommit({
      "logo.bin": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
      "readme.md": "Hello, world.\n",
    });
    const errors: string[] = [];
    const code = await runPrePushHook({
      input,
      runGit,
      stderr: (message) => errors.push(message),
    });
    expect(errors.join("\n")).toBe("");
    expect(code).toBe(0);
  });
});

describe("readStdin", () => {
  /**
   * A stand-in for the pipe git supplies, typed as `HookStdin` so the test
   * exercises the same overloads production does rather than an `any` cast.
   */
  function fakePipe(): {
    stream: HookStdin;
    emitData: (chunk: string) => void;
    emitEnd: () => void;
  } {
    const data: ((chunk: string) => void)[] = [];
    const end: (() => void)[] = [];
    const stream: HookStdin = {
      isTTY: false,
      setEncoding() {},
      on(event: "data" | "end" | "error", listener: unknown) {
        if (event === "data") data.push(listener as (chunk: string) => void);
        if (event === "end") end.push(listener as () => void);
        return stream;
      },
    };
    return {
      stream,
      emitData: (chunk) => data.forEach((listener) => listener(chunk)),
      emitEnd: () => end.forEach((listener) => listener()),
    };
  }

  // The hook's stdin is the only description it gets of what the push
  // publishes. "Could not read it" and "git said there is nothing to push" must
  // not be the same value, because the second is a legitimate pass.
  it("refuses a TTY rather than reporting an empty ref list", async () => {
    // Resolving "" here was a fail-open one layer above `runPrePushHook`:
    // `parsePrePushInput("")` yields zero updates, which is a pass.
    const tty: HookStdin = { isTTY: true, setEncoding() {}, on: () => tty };
    await expect(readStdin(tty)).rejects.toThrow(/TTY/);
  });

  it("still reads a piped ref-update list", async () => {
    // The control for the test above: the refusal must be scoped to a TTY and
    // must not break the pipe git actually supplies.
    const pipe = fakePipe();
    const read = readStdin(pipe.stream);
    pipe.emitData("refs/heads/m a refs/heads/m b\n");
    pipe.emitEnd();
    await expect(read).resolves.toBe("refs/heads/m a refs/heads/m b\n");
  });

  it("reads an EMPTY pipe as an empty ref list, which is a pass", async () => {
    // Git runs the pre-push hook with zero bytes on the pipe for an
    // "Everything up-to-date" push — measured against git 2.47.3. Refusing that
    // would fail every no-op push, so the TTY refusal above must not widen into
    // "empty stdin refuses".
    const pipe = fakePipe();
    const read = readStdin(pipe.stream);
    pipe.emitEnd();
    await expect(read).resolves.toBe("");
    expect(await runPrePushHook({ input: "", runGit: () => null })).toBe(0);
  });
});

describe.skipIf(!SPAWNED_GIT)("pre-push hook bootstrap, spawned as git spawns it", () => {
  // `runPrePushHook` is covered directly above, but nothing drove the module as
  // an ENTRYPOINT, and that is where the fail-open was: the bootstrap decided
  // whether to run at all by comparing `process.argv[1]` against
  // `import.meta.url`. Those differ whenever the package is reached through a
  // symlink, and a bootstrap that does not run exits 0 — which git reads as a
  // hook that passed. Everything below the bootstrap was already fail-closed;
  // the bootstrap was not.
  //
  // These tests spawn the compiled entrypoint the way the seeded hook does, so
  // a regression shows up as a push that is allowed rather than as a unit that
  // returns the wrong number.

  let built: string;
  let linked: string;

  beforeAll(async () => {
    // Compile rather than run the TypeScript directly: Node's strip-only mode
    // rejects this module's parameter property. `transpileModule` skips type
    // checking, which keeps the test independent of whether `@types/node` is
    // installed in the sandbox.
    const ts = (await import("typescript")).default;
    const out = tempDir("git-egress-boot-");
    // Walk the runtime's relative-import graph rather than listing its modules.
    // This was a hardcoded array of three names, and PEN-4518 added a fourth
    // (`github-git-hooks-path`) — the staged boot directory then threw
    // ERR_MODULE_NOT_FOUND, and all three end-to-end assertions below failed
    // with a message that looked nothing like a scan result. The deployed hook
    // is immune, because it runs out of a whole-directory `tsc` dist and
    // nothing stages it file by file; this list was the only enumeration, and
    // an enumeration that has to agree with a graph is exactly the drift this
    // ticket is about.
    const staged = new Set<string>();
    const stage = (name: string) => {
      if (staged.has(name)) return;
      staged.add(name);
      const source = readFileSync(path.join(import.meta.dirname, `${name}.ts`), "utf8");
      const js = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      writeFileSync(path.join(out, `${name}.js`), js);
      for (const [, dep] of source.matchAll(/from\s+"\.\/([\w.-]+)\.js"/g)) stage(dep);
    };
    stage("github-git-egress-runtime");
    built = path.join(out, "github-git-egress-runtime.js");

    // The shape the finding names: the package directory is a symlink, as it is
    // under a pnpm store layout or workspace hoisting. `argv[1]` is then the
    // link path while `import.meta.url` is the realpath.
    const linkRoot = tempDir("git-egress-link-");
    symlinkSync(out, path.join(linkRoot, "adapter-utils"));
    linked = path.join(linkRoot, "adapter-utils", "github-git-egress-runtime.js");
  });

  /**
   * Spawn the entrypoint exactly as the seeded `pre-push` hook does.
   *
   * `cwd` is load-bearing, not incidental: git runs the hook inside the
   * repository being pushed, and the hook's reader inherits that directory.
   * Spawning from the test runner's cwd instead made every scan fail to read
   * the commit — and a failed scan ALSO refuses, with a message that also
   * begins "refusing to publish". The refusal assertions below therefore pin
   * the detection wording specifically, or they would pass without the
   * scanner ever having looked at the commit.
   */
  function hook(
    entrypoint: string,
    input: string,
    cwd: string,
  ): { status: number | null; stderr: string } {
    const result = spawnSync(process.execPath, [entrypoint, "--pre-push-hook", "origin", "url"], {
      input,
      cwd,
      encoding: "utf8",
    });
    return { status: result.status, stderr: result.stderr };
  }

  /** A commit carrying credential-shaped material, and the hook stdin for it. */
  function dirtyPush(): { repo: string; input: string } {
    const repo = tempDir("git-egress-boot-repo-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    // Derived, not a literal: an embedded token would trip the repository's own
    // secret scan, which reads the commit range rather than the worktree.
    writeFileSync(path.join(repo, "config.txt"), `key = ghp_${"A".repeat(24)}\n`);
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "add config"]);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    return {
      repo,
      input: `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
    };
  }

  /**
   * The detection wording, distinct from the scan-failure wording. Asserting
   * this is what makes these tests non-vacuous.
   */
  const DETECTED = "credential-shaped material found";

  it("refuses credential-bearing input when run from the real path", () => {
    // The positive control. Without it, the symlink assertion below could pass
    // because the scanner refuses everything, or because the fixture is wrong.
    const { repo, input } = dirtyPush();
    const { status, stderr } = hook(built, input, repo);
    expect(status).not.toBe(0);
    expect(stderr).toContain(DETECTED);
    expect(stderr).not.toContain("could not be completed");
  });

  it("refuses the same input when the package is reached through a symlink", () => {
    // The regression. Before the fix this exited 0 with EMPTY stderr, and a
    // real `git push` through it landed the commit on the remote.
    const { repo, input } = dirtyPush();
    const { status, stderr } = hook(linked, input, repo);
    expect(status).not.toBe(0);
    expect(stderr).toContain(DETECTED);
    expect(stderr).not.toContain("could not be completed");
  });

  it("does not refuse a clean push through the symlinked path", () => {
    // Entering the hook on argv alone must not turn the bootstrap into a
    // blanket refusal: the common case still has to push.
    const repo = tempDir("git-egress-boot-clean-");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    writeFileSync(path.join(repo, "readme.md"), "Hello, world.\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "clean"]);
    const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const { status, stderr } = hook(
      linked,
      `refs/heads/topic ${head} refs/heads/topic ${"0".repeat(40)}\n`,
      repo,
    );
    // The baked hooks dir does not exist outside the image, so the delegate-missing
    // warning is expected here; anything else on stderr is a regression.
    expect(stderr.replace(/^paperclip-github-egress: paperclip-delegate is missing.*\n/m, "").trim()).toBe("");
    expect(status).toBe(0);
  });
});

describe("PEN-3907: a force-push after a rebase reports only the author's own commits", () => {
  // The unit test beside this one pins the ARGV. This one pins what the argv
  // MEANS: that `--not <remoteSha> --remotes` actually excludes upstream
  // commits in real git, which a fake GitReader cannot establish. Without it a
  // flag combination that silently matched nothing would look identical to a
  // correct one.
  const git = (repo: string, ...args: string[]): string =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

  it.skipIf(!GIT)("excludes commits already published upstream", () => {
    const root = tempDir("git-egress-rebase-");
    const upstream = path.join(root, "up.git");
    const work = path.join(root, "work");

    execFileSync("git", ["init", "-q", "--bare", "-b", "master", upstream]);
    execFileSync("git", ["clone", "-q", upstream, work]);
    git(work, "config", "user.name", "t");
    git(work, "config", "user.email", "t@t.invalid");

    writeFileSync(path.join(work, "f"), "base\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "base");
    git(work, "push", "-q", "origin", "HEAD:master");

    // The author's branch, pushed once. This sha is what the remote holds.
    git(work, "checkout", "-qb", "feat");
    writeFileSync(path.join(work, "g"), "mine\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "my work");
    git(work, "push", "-q", "origin", "feat");
    const remoteSha = git(work, "rev-parse", "feat");

    // Upstream moves on. These commits are PUBLIC; the author cannot amend them.
    git(work, "checkout", "-q", "master");
    for (const n of ["1", "2", "3"]) {
      writeFileSync(path.join(work, "f"), `base\nm${n}\n`);
      git(work, "commit", "-qam", `master ${n}`);
    }
    git(work, "push", "-q", "origin", "master");
    git(work, "fetch", "-q", "origin");

    // Rebase onto the new upstream — the force-push scenario.
    git(work, "checkout", "-q", "feat");
    git(work, "rebase", "-q", "origin/master");
    const localSha = git(work, "rev-parse", "feat");

    const commits = commitsForRefUpdate(
      { localRef: "refs/heads/feat", localSha, remoteRef: "refs/heads/feat", remoteSha },
      makeGitReader("git", work),
    );

    // Exactly the author's own rebased commit. The three upstream commits are
    // excluded, so the refusal's `git rebase -i <oldest>~1` suggestion can no
    // longer name a commit that is already published — the remedy is made safe
    // structurally rather than by editing the message.
    expect(commits).toEqual([localSha]);

    // The control: the old two-dot range over the same repository DID carry
    // them, so this asserts a behaviour change rather than an empty scenario.
    const twoDot = git(work, "rev-list", `${remoteSha}..${localSha}`).split("\n");
    expect(twoDot).toHaveLength(4);
    expect(twoDot).toContain(git(work, "rev-parse", "origin/master"));
    // Builds a two-remote-ref repository and rebases it, so it runs well over a
    // dozen git invocations. On an agent seat `git` on PATH is a node wrapper,
    // which puts this comfortably past the 5s default.
  }, 60_000);
});

describe("buildGitArgv worktree prune refusal (BLO-51647)", () => {
  it("refuses a repo-global prune, including behind global options", () => {
    for (const argv of [["worktree", "prune"], ["worktree", "prune", "-v"], ["-C", "/repo", "worktree", "prune", "--expire", "now"], ["worktree", "prune", "-n", "--no-dry-run"]]) {
      expect(() => buildGitArgv(argv, { ...PRESENT })).toThrow(/refusing to run `git worktree prune`/);
    }
  });

  it("refuses a prune when an alias is named worktree and git's list of builtins is not known", () => {
    expect(() => buildGitArgv(["worktree", "prune"], { ...PRESENT, resolveAlias: () => "status" })).toThrow(
      /refusing to run `git worktree prune`/,
    );
  });

  it.each([
    ["worktree prune", []],
    ["worktree", ["prune"]],
    ["worktree prune --dry-run", ["--no-dry-run"]],
  ])("refuses a prune reached through `alias.wp=%s`", (expansion, rest) => {
    expect(() => buildGitArgv(["-c", `alias.wp=${expansion}`, "wp", ...rest], { ...PRESENT })).toThrow(
      /refusing to run `git worktree prune`/,
    );
  });

  it("passes an aliased prune dry run through as typed", () => {
    const argv = ["-c", "alias.wp=worktree prune", "wp", "-n"];
    expect(buildGitArgv(argv, { ...PRESENT })).toEqual(["-c", "alias.wp=worktree prune", "-c", `core.hooksPath=${HOOKS}`, "wp", "-n"]);
  });

  it("passes a dry run and every other worktree verb through untouched", () => {
    for (const argv of [["worktree", "prune", "-n"], ["worktree", "prune", "--dry-run", "-v"], ["worktree", "prune", "--no-dry-run", "-n"], ["worktree", "list"], ["worktree", "remove", "/x"]]) {
      expect(buildGitArgv(argv, { ...PRESENT })).toEqual(["-c", `core.hooksPath=${HOOKS}`, ...argv]);
    }
  });
});

describe("buildGitArgv force-push refusal (PEN-4869)", () => {
  // Driven through `buildGitArgv`, the wrapper's own entry point, not through
  // `classifyForcePush`. PEN-3156 records a bypass where the classifier
  // correctly REPORTED a finding and the wrapper threw it away: the unit test
  // on the classifier passed throughout, and only driving the wrapper end to
  // end showed the refusal being discarded. The classifier has its own tests in
  // github-git-egress-shim.test.ts; these assert the wrapper acts on them.

  for (const [label, argv] of [
    ["--force", ["push", "--force", "origin", "main"]],
    ["-f", ["push", "-f", "origin", "main"]],
    ["a bundled -fu", ["push", "-fu", "origin", "main"]],
    ["an ambiguous --forc", ["push", "--forc", "origin", "main"]],
  ] as const) {
    it(`refuses ${label} and names the lease remedy`, () => {
      expect(() => buildGitArgv([...argv], { ...PRESENT })).toThrow(/blind force push/);
      // The remedy has to be complete enough to run, including how to obtain
      // the sha — prose that only says "use a lease" is what SKILL.md already
      // said, and it is the control that failed.
      expect(() => buildGitArgv([...argv], { ...PRESENT })).toThrow(
        /git reflog show origin\/<branch>/,
      );
      expect(() => buildGitArgv([...argv], { ...PRESENT })).toThrow(
        /--force-with-lease=refs\/heads\/<branch>:<expected-sha>/,
      );
    });
  }

  it("refuses a +-prefixed refspec, which carries no --force token", () => {
    expect(() => buildGitArgv(["push", "origin", "+main"], { ...PRESENT })).toThrow(
      /refspec `\+main` is force-prefixed/,
    );
    expect(() => buildGitArgv(["push", "origin", "--", "+main"], { ...PRESENT })).toThrow(
      /force-prefixed/,
    );
  });

  it("refuses --mirror, and does not offer a lease form it does not have", () => {
    expect(() => buildGitArgv(["push", "--mirror", "origin"], { ...PRESENT })).toThrow(
      /mirrors the local refs onto the remote/,
    );
  });

  it("refuses a bare --force-with-lease, explaining why a fetch defeats it", () => {
    expect(() => buildGitArgv(["push", "--force-with-lease", "origin", "main"], { ...PRESENT }))
      .toThrow(/lease with no expected sha/);
    expect(() =>
      buildGitArgv(["push", "--force-with-lease=refs/heads/main", "origin"], { ...PRESENT }),
    ).toThrow(/lease with no expected sha/);
  });

  // PEN-5830. The refusal's own remedy had the defect the refusal exists to
  // describe: it read the expected sha from `origin/<branch>` one command after
  // fetching it, so the lease equalled the ref it is compared against and could
  // never refuse. This is the most-read of the four instances — it prints on
  // every refused force push, to an author already mid-recovery — and it is the
  // one that contradicted itself, since the `bare-lease` wording a few lines
  // below states the rule the block broke. Asserted on every shape, because all
  // three wordings share the one `lease` constant.
  describe("the remedy's expected sha (PEN-5830)", () => {
    const shapes = [
      ["force-flag", ["push", "--force", "origin", "main"]],
      ["plus-refspec", ["push", "origin", "+main"]],
      ["bare-lease", ["push", "--force-with-lease", "origin", "main"]],
      ["mirror", ["push", "--mirror", "origin"]],
    ] as const;

    function refusal(argv: readonly string[]): string {
      try {
        buildGitArgv([...argv], { ...PRESENT });
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error(`expected a refusal for ${argv.join(" ")}`);
    }

    for (const [label, argv] of shapes) {
      it(`names a sha not derived from a just-fetched ref (${label})`, () => {
        const message = refusal(argv);
        // The source is the tracking ref's REFLOG — a push writes an `update by
        // push` entry, a fetch writes a different one — never the ref's current
        // value, which is the thing the lease is checked against.
        expect(message).toMatch(/git reflog show origin\/<branch>/);
        expect(message).toMatch(/update by push/);
        // A clone that never pushed has no such entry, and an author reading a
        // refusal will not read a source comment, so the fallback is rendered.
        // Reworded by PEN-5947; what is pinned here is that a fallback EXISTS,
        // with its content pinned in the PEN-5947 block below.
        expect(message).toMatch(/a fresh clone has none/);
        // The three ways of spelling "the ref the lease is compared against".
        // `@{u}` resolves to `origin/<branch>`, so it is the same hazard, and
        // it additionally dies on a worktree with no upstream configured.
        expect(message).not.toMatch(/git fetch origin\n/);
        expect(message).not.toMatch(/rev-parse origin\/<branch>/);
        expect(message).not.toMatch(/rev-parse @\{u\}/);
        // Inline derivation satisfies the wrapper's argv predicate while
        // reproducing the hazard, which is worse than being refused.
        expect(message).not.toMatch(/--force-with-lease=\S*:\$\(/);
        // `ls-remote` is admitted, but only on the comparison side.
        expect(message).toMatch(
          /git ls-remote origin refs\/heads\/<branch>\s+# still <expected-sha>\?/,
        );
        expect(message).toMatch(/--force-with-lease=refs\/heads\/<branch>:<expected-sha>/);
      });
    }

    it("emits a push the live classifier accepts, on every shape", () => {
      for (const [label, argv] of shapes) {
        const line = refusal(argv)
          .split("\n")
          .map((text) => text.trim())
          // paperclip:allow-git-push: reads the refusal's own remediation text; nothing here invokes git
          .find((text) => text.startsWith("git push "));
        expect(line, `${label} must carry a runnable push`).toBeDefined();
        // The real classifier, not a regex over the text: a remedy that the
        // wrapper would itself refuse sends an already-blocked author round the
        // same loop. `<branch>` and `<expected-sha>` are placeholders, which the
        // classifier does not resolve — it reads argv shape only.
        expect(classifyForcePush(line!.split(" ").slice(1)), label).toBeNull();
      }
    });

    it("mutation check: the stale shape would have failed these assertions", () => {
      // Guards the assertions above against passing vacuously. This is the text
      // that shipped before PEN-5830, and every clause that should reject it
      // does.
      const stale = [
        "    git fetch origin",
        "    git rev-parse origin/<branch>          # <expected-sha>",
        // paperclip:allow-git-push: the pre-PEN-5830 remediation text, asserted on; not an invocation
        "    git push --force-with-lease=refs/heads/<branch>:<expected-sha> origin <branch>",
      ].join("\n");
      expect(stale).not.toMatch(/git reflog show origin\/<branch>/);
      expect(stale).not.toMatch(/a fresh clone has none/);
      expect(stale).toMatch(/rev-parse origin\/<branch>/);
      // ...while still passing the one assertion the stale text DID satisfy,
      // which is why a pinned-lease check alone never caught this.
      expect(stale).toMatch(/--force-with-lease=refs\/heads\/<branch>:<expected-sha>/);
      expect(classifyForcePush(stale.split("\n")[2]!.trim().split(" ").slice(1))).toBeNull();
    });
  });

  // PEN-5947. PEN-5830 sourced the expected sha from the reflog, which is right
  // whenever a reflog exists. On this fleet it usually does not: `git clone`
  // writes no `update by push` entry, agent runs get fresh per-run clones, and
  // the previous run's output is gone — so the FALLBACK is the branch most
  // refused authors read. It used to say only "use the sha your last push
  // printed", which names nothing reachable once that output is gone, leaving a
  // live read of the branch as the easiest thing to reach for: the very defect
  // PEN-5830, PEN-5807, PEN-5055 and PEN-4869 exist to remove, arrived at by
  // following the remedy. These assertions pin the axis the fallback names
  // (recorded AT PUSH TIME) and the absence of every live-read spelling.
  //
  // PEN-6014 adds the second axis: WHOSE push the record has to be. Two of
  // the named sources record A push, not necessarily yours, and a co-author's
  // record is the one case the comparison cannot catch — their sha already IS
  // the branch head, so the STOP never fires. The two axes fail differently
  // (stale -> inert, someone else's -> wrong), so each is pinned separately.
  describe("the no-reflog fallback (PEN-5947)", () => {
    const shapes = [
      ["force-flag", ["push", "--force", "origin", "main"]],
      ["plus-refspec", ["push", "origin", "+main"]],
      ["bare-lease", ["push", "--force-with-lease", "origin", "main"]],
      ["mirror", ["push", "--mirror", "origin"]],
    ] as const;

    function refusal(argv: readonly string[]): string {
      try {
        buildGitArgv([...argv], { ...PRESENT });
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error(`expected a refusal for ${argv.join(" ")}`);
    }

    // The fallback is the run of comment continuation lines after the `reflog`
    // line. Scoping to it is the point: `ls-remote` is legitimately in the text
    // one line further down, on the COMPARISON side, so a whole-message search
    // for it cannot tell the admitted use from the forbidden one. This is the
    // region an author reads when the reflog came back empty.
    function fallbackOf(message: string): string {
      const lines = message.split("\n");
      const at = lines.findIndex((line) => line.trim().startsWith("git reflog show"));
      expect(at, "the refusal must carry a reflog line").toBeGreaterThanOrEqual(0);
      const out: string[] = [];
      for (const line of lines.slice(at + 1)) {
        if (!line.trim().startsWith("#")) break;
        out.push(line);
      }
      return out.join("\n");
    }

    // Every way of spelling "read the branch's head right now". Each returns the
    // value the lease is compared against, so a lease built from any of them
    // equals it by construction and can never refuse. `gh pr view --json
    // headRefOid` is listed because it is the obvious-looking fix and the
    // dangerous one: a richer API is not the property that makes a source safe,
    // and naming it would reintroduce the defect in a shape that looks fixed.
    const LIVE_READS: ReadonlyArray<readonly [string, RegExp]> = [
      ["ls-remote", /ls-remote/],
      ["rev-parse", /rev-parse/],
      ["@{u}", /@\{u\}/],
      ["gh pr view", /gh\s+pr\s+view/],
      ["headRefOid", /headRefOid/],
    ];

    for (const [label, argv] of shapes) {
      it(`names a recorded-at-push-time source, not a live read (${label})`, () => {
        const message = refusal(argv);
        const fallback = fallbackOf(message);

        // The fallback must exist and must say why the reflog can be empty —
        // otherwise an author in the common case does not know they are in it.
        expect(fallback, `${label} must render a fallback`).not.toEqual("");
        expect(fallback).toMatch(/a fresh clone has none/);

        // The axis, stated: WHEN the value was captured. This is the whole of
        // the rule, and it is what makes the named sources safe — not the tool
        // that produced them.
        expect(fallback).toMatch(/RECORDED WHEN YOU PUSHED/);
        expect(fallback).toMatch(/WHEN the value was captured/);
        // ...and at least one concrete source captured at that moment, so the
        // axis is reachable rather than an abstraction the author must apply.
        expect(fallback).toMatch(/Reviewed head:/);

        // The second axis (PEN-6014): WHOSE push that record has to be. The
        // PR/issue head and a review's `Reviewed head:` record A push, not
        // necessarily yours. If a co-author pushed after you, the newest such
        // record is THEIR sha — which already equals the branch head, so the
        // comparison below agrees, the STOP never fires, and the lease passes
        // and destroys their commit. This needs its own pin because it fails
        // in the opposite direction from a stale source: inert vs wrong.
        expect(fallback).toMatch(/OF YOUR OWN PUSH/);
        expect(fallback).toMatch(/CO-AUTHOR/);

        // No live-read spelling anywhere in the fallback.
        for (const [name, pattern] of LIVE_READS) {
          expect(fallback, `${label}: fallback must not name ${name}`).not.toMatch(pattern);
        }

        // `gh pr view` / `headRefOid` must not appear anywhere in the refusal at
        // all — unlike `ls-remote`, neither has an admitted use here.
        expect(message).not.toMatch(/gh\s+pr\s+view/);
        expect(message).not.toMatch(/headRefOid/);

        // The admitted `ls-remote` is still present, still on the comparison
        // side, so narrowing the fallback did not delete the contention check.
        expect(message).toMatch(
          /git ls-remote origin refs\/heads\/<branch>\s+# still <expected-sha>\?/,
        );
      });
    }

    it("emits a push the live classifier accepts, on every shape", () => {
      // Re-checked here rather than inherited from the PEN-5830 block: this
      // change rewrites lines inside the same `lease` constant the push line
      // lives in, and a remedy the wrapper would itself refuse sends an
      // already-blocked author round the same loop.
      for (const [label, argv] of shapes) {
        const line = refusal(argv)
          .split("\n")
          .map((text) => text.trim())
          // paperclip:allow-git-push: reads the refusal's own remediation text; nothing here invokes git
          .find((text) => text.startsWith("git push "));
        expect(line, `${label} must carry a runnable push`).toBeDefined();
        expect(classifyForcePush(line!.split(" ").slice(1)), label).toBeNull();
      }
    });

    // The three cases below assert against hand-written literals, NOT against
    // `forcePushRefusal`. So they prove the patterns DISCRIMINATE — that the
    // assertions above can fail, and are not vacuous — and they will NOT fail
    // if the function regresses. The function-level mutation evidence is the
    // recorded run in the PR body (restore the superseded text in the source,
    // watch the per-shape assertions above go red). Both kinds are worth
    // having; only the first is cheap enough to keep in the suite.
    it("pattern check: the PEN-5830 fallback fails these assertions", () => {
      // Guards against passing vacuously. This is the text that shipped between
      // PEN-5830 and PEN-5947: correct about the reflog, and silent about what
      // to do when there is not one beyond an output that no longer exists.
      const stale = [
        "    git reflog show origin/<branch>   # newest `update by push` = <expected-sha>, the sha YOU last pushed",
        "                                      #   (never pushed from this clone? use the sha your last push printed)",
      ].join("\n");
      const fallback = stale.split("\n").slice(1).join("\n");

      // It renders a fallback, so an existence check alone never caught this.
      expect(fallback).not.toEqual("");
      // But it states no axis and names no source captured at push time.
      expect(fallback).not.toMatch(/RECORDED WHEN YOU PUSHED/);
      expect(fallback).not.toMatch(/WHEN the value was captured/);
      expect(fallback).not.toMatch(/Reviewed head:/);
      expect(fallback).not.toMatch(/a fresh clone has none/);

      // The live-read pins pass against it too — the old text did not NAME a
      // live read, it just left one as the only thing an author could reach.
      // That is why the positive assertions above are the ones doing the work.
      for (const [, pattern] of LIVE_READS) {
        expect(fallback).not.toMatch(pattern);
      }
    });

    it("pattern check: the PEN-5947 fallback fails the ownership assertions", () => {
      // The text that shipped between PEN-5947 and PEN-6014 — the one this
      // change qualifies. Restoring it here is the mutation: it is correct
      // about the when-axis and silent about whose push the record has to be.
      const unqualified = [
        "                                      #   no entry? a fresh clone has none — the usual agent case. Then",
        "                                      #   <expected-sha> is a sha RECORDED WHEN YOU PUSHED: what the push",
        "                                      #   printed, the head the PR or issue captured from it, a review's",
        "                                      #   `Reviewed head:`. The axis is WHEN the value was captured, not",
        "                                      #   which tool read it — anything read off the branch now is the",
        "                                      #   head the lease is compared against, so it can never refuse.",
      ].join("\n");

      // It passes every PEN-5947 pin. That is the point: those assertions were
      // all satisfied by the defective text, so the ownership pins are a new
      // axis rather than a rewording of the old one.
      expect(unqualified).toMatch(/RECORDED WHEN YOU PUSHED/);
      expect(unqualified).toMatch(/WHEN the value was captured/);
      expect(unqualified).toMatch(/Reviewed head:/);
      expect(unqualified).toMatch(/a fresh clone has none/);
      for (const [, pattern] of LIVE_READS) {
        expect(unqualified).not.toMatch(pattern);
      }

      // ...and fails the ownership pins, which is what the shipped text adds.
      expect(unqualified).not.toMatch(/OF YOUR OWN PUSH/);
      expect(unqualified).not.toMatch(/CO-AUTHOR/);
    });

    it("pattern check: a fallback naming gh pr view --json headRefOid is rejected", () => {
      // The obvious-looking fix, and the one the issue singles out: it returns
      // the branch's current head, the same value `ls-remote` returns, so it is
      // the defect wearing an authoritative-looking shape.
      const tempting =
        "                                      #   no entry? gh pr view --json headRefOid gives <expected-sha>";
      let rejected = 0;
      for (const [, pattern] of LIVE_READS) {
        if (pattern.test(tempting)) rejected += 1;
      }
      expect(rejected, "the live-read pins must reject it").toBeGreaterThan(0);
    });
  });

  it("lets an explicit --force-with-lease=<ref>:<sha> through, hooks path injected", () => {
    const argv = [
      "push",
      "--force-with-lease=refs/heads/main:0123456789abcdef0123456789abcdef01234567",
      "origin",
      "main",
    ];
    expect(buildGitArgv(argv, { ...PRESENT })).toEqual([
      "-c",
      `core.hooksPath=${HOOKS}`,
      ...argv,
    ]);
  });

  it("leaves an ordinary push untouched", () => {
    const argv = ["push", "-u", "origin", "HEAD:refs/heads/topic"];
    expect(buildGitArgv(argv, { ...PRESENT })).toEqual(["-c", `core.hooksPath=${HOOKS}`, ...argv]);
  });

  it("refuses an ALIAS-carried force, where the flag is in the expansion", () => {
    // The wrapper sees `git p origin main`; git will run `git push --force
    // origin main`. Reading only the caller's half finds no force.
    expect(() =>
      buildGitArgv(["p", "origin", "main"], {
        ...PRESENT,
        resolveAlias: (name) => (name === "p" ? "push --force" : null),
      }),
    ).toThrow(/blind force push/);

    // Defined by the command line itself, which no separate `git config --get`
    // can see.
    expect(() =>
      buildGitArgv(["-c", "alias.p=push --force", "p", "origin", "main"], { ...PRESENT }),
    ).toThrow(/blind force push/);

    // Quoted the way git tokenises an alias — the shape that defeated a
    // whitespace split for `--no-verify`.
    expect(() =>
      buildGitArgv(["q", "origin", "main"], {
        ...PRESENT,
        resolveAlias: (name) => (name === "q" ? 'push "--force"' : null),
      }),
    ).toThrow(/blind force push/);
  });

  it("refuses a + refspec the caller supplies to a plain push alias", () => {
    expect(() =>
      buildGitArgv(["p", "origin", "+main"], {
        ...PRESENT,
        resolveAlias: (name) => (name === "p" ? "push" : null),
      }),
    ).toThrow(/force-prefixed/);
  });

  it("does not refuse a push whose +-leading token is an option VALUE", () => {
    // The rollout bound: a wrong answer must refuse a FORCE push, never an
    // ordinary one. PEN-4518 was a full fleet push outage originating here.
    const argv = ["push", "-o", "+weird", "origin", "main"];
    expect(buildGitArgv(argv, { ...PRESENT })).toEqual(["-c", `core.hooksPath=${HOOKS}`, ...argv]);
  });

  it("does not touch a non-push, whatever tokens it carries", () => {
    for (const argv of [
      ["status", "--force"],
      ["branch", "origin", "+main"],
      ["checkout", "-f"],
    ]) {
      expect(buildGitArgv(argv, { ...PRESENT })).toEqual(["-c", `core.hooksPath=${HOOKS}`, ...argv]);
    }
  });

  it("lets the scanner-bypass refusals win the message on a force push", () => {
    // `--no-verify` and a caller-supplied `core.hooksPath` are a different and
    // more urgent family — "you are evading the scan" rather than "this
    // destroys work" — so they are checked first and keep their wording even
    // when the same invocation also forces.
    expect(() => buildGitArgv(["push", "--force", "--no-verify"], { ...PRESENT })).toThrow(
      /--no-verify is disabled/,
    );
    expect(() =>
      buildGitArgv(["-c", "core.hooksPath=/tmp/empty", "push", "--force"], { ...PRESENT }),
    ).toThrow(/sets core\.hooksPath itself/);
  });

  it("refuses before the hook-presence check, so the caller error is reported", () => {
    expect(() =>
      buildGitArgv(["push", "--force", "origin", "main"], {
        hooksDir: HOOKS,
        hookPresent: () => false,
      }),
    ).toThrow(/blind force push/);
  });
});

describe.skipIf(!REAL_GIT)("force push against a real repository (PEN-4869)", () => {
  // Drives REAL git, because the argv-shape tests cannot answer the question
  // that decides whether this change is safe to ship fleet-wide: does the form
  // the refusal STEERS TO still perform the rewrite the author needed? A guard
  // that refuses the destructive command and also breaks the legitimate one is
  // an outage, not a control.
  //
  // Every git call here goes to DEFAULT_GIT_BINARY rather than to `git` on
  // PATH. On a deployed agent image `git` IS this wrapper, so spawning it with
  // an argv this module already built double-wraps the invocation and the
  // second pass refuses its own injected `core.hooksPath` — measured, exit 64
  // with `sets core.hooksPath itself`. The wrapper execs the real binary, so
  // that is what these tests push with.

  function git(cwd: string, ...args: string[]): string {
    return execFileSync(DEFAULT_GIT_BINARY, ["-C", cwd, ...args], { encoding: "utf8" });
  }

  /** A bare remote whose `main` holds two commits, and a clone sitting on it. */
  function remoteAndClone(): { remote: string; work: string; head: string } {
    const remote = path.join(tempDir("git-egress-"), "remote.git");
    execFileSync(DEFAULT_GIT_BINARY, ["init", "-q", "--bare", "-b", "main", remote]);
    const work = tempDir("git-egress-");
    execFileSync(DEFAULT_GIT_BINARY, ["init", "-q", "-b", "main", work]);
    git(work, "config", "user.email", "devops@paperclip.blockcast.net");
    git(work, "config", "user.name", "DevOps");
    writeFileSync(path.join(work, "a.txt"), "one\n");
    git(work, "add", "a.txt");
    git(work, "commit", "-qm", "one");
    writeFileSync(path.join(work, "a.txt"), "two\n");
    git(work, "commit", "-qam", "two");
    git(work, "remote", "add", "origin", remote);
    git(work, "push", "-q", "origin", "main");
    return { remote, work, head: git(work, "rev-parse", "HEAD").trim() };
  }

  it("the accepted lease form still performs the rewrite", () => {
    const { remote, work, head } = remoteAndClone();

    // Diverge: drop the tip and write a different commit in its place, so the
    // push genuinely is not a fast-forward and genuinely needs a force.
    git(work, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(path.join(work, "a.txt"), "two, rewritten\n");
    git(work, "commit", "-qam", "two, rewritten");
    const rewritten = git(work, "rev-parse", "HEAD").trim();
    expect(rewritten).not.toBe(head);

    // The hooks directory is empty, so git runs no pre-push hook — this test is
    // about the force semantics surviving the guard, not about the scanner.
    const hooksDir = tempDir("git-egress-hooks-");
    const argv = buildGitArgv(
      ["-C", work, "push", `--force-with-lease=refs/heads/main:${head}`, "origin", "main"],
      { hooksDir, hookPresent: () => true },
    );

    const pushed = spawnSync(DEFAULT_GIT_BINARY, argv, { encoding: "utf8" });
    expect(`${pushed.stdout}${pushed.stderr}`).toMatch(/forced update/);
    expect(pushed.status).toBe(0);
    expect(git(remote, "rev-parse", "refs/heads/main").trim()).toBe(rewritten);
  }, 60_000);

  it("a stale lease is refused by git, which is the protection being bought", () => {
    // The whole point of naming the sha: when another run has already pushed,
    // the lease fails instead of destroying what it pushed. This is the
    // PEN-4764 moment, reproduced.
    const { remote, work, head } = remoteAndClone();

    // Another run lands a commit on the branch first.
    const other = tempDir("git-egress-");
    execFileSync(DEFAULT_GIT_BINARY, ["clone", "-q", "-b", "main", remote, other]);
    git(other, "config", "user.email", "other@paperclip.blockcast.net");
    git(other, "config", "user.name", "Other");
    writeFileSync(path.join(other, "b.txt"), "theirs\n");
    git(other, "add", "b.txt");
    git(other, "commit", "-qm", "theirs");
    git(other, "push", "-q", "origin", "main");
    const winner = git(other, "rev-parse", "HEAD").trim();

    // Our run rewrites the tip, still holding the sha it read before they won.
    git(work, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(path.join(work, "a.txt"), "mine\n");
    git(work, "commit", "-qam", "mine");

    const hooksDir = tempDir("git-egress-hooks-");
    const argv = buildGitArgv(
      ["-C", work, "push", `--force-with-lease=refs/heads/main:${head}`, "origin", "main"],
      { hooksDir, hookPresent: () => true },
    );
    const pushed = spawnSync(DEFAULT_GIT_BINARY, argv, { encoding: "utf8" });

    expect(pushed.status).not.toBe(0);
    expect(`${pushed.stdout}${pushed.stderr}`).toMatch(/stale info/);
    // The commit a blind --force would have destroyed is still on the remote.
    expect(git(remote, "rev-parse", "refs/heads/main").trim()).toBe(winner);
  }, 60_000);

  it("refuses the blind force before any process is spawned", () => {
    // Through `runGitEgressRuntime`, the real entrypoint. Thrown synchronously,
    // before the promise is built, so nothing reaches the remote.
    const { remote, work } = remoteAndClone();
    const landed = git(remote, "rev-parse", "refs/heads/main").trim();

    expect(() =>
      runGitEgressRuntime({
        target: DEFAULT_GIT_BINARY,
        argv: ["-C", work, "push", "--force", "origin", "main"],
        ...PRESENT,
      }),
    ).toThrow(/blind force push/);

    expect(git(remote, "rev-parse", "refs/heads/main").trim()).toBe(landed);
  }, 60_000);
});

describe("the git door's own errors carry no key-shaped value (BLO-67020)", () => {
  // Assembled at runtime, so no key-shaped literal sits in the source.
  const key = ["gh", `p_${"Ab1c".repeat(10)}`].join("");
  const entry = fileURLToPath(new URL("./github-git-egress-runtime.ts", import.meta.url));

  const door = (args: string[], input = "") => {
    const env = { ...process.env };
    delete env.PAPERCLIP_GITHUB_BROKER_SOCKET;
    return spawnSync(process.execPath, ["--import", "tsx", entry, ...args], { env, input, encoding: "utf8" });
  };

  it("scrubs a refusal that quotes an argument", () => {
    const { status, stderr } = door([DEFAULT_GIT_BINARY, "-c", `core.hooksPath=${key}`, "push"]);
    expect(status).toBe(64);
    expect(stderr).toContain("sets core.hooksPath itself");
    expect(stderr).not.toContain(key);
  }, 60_000);

  it("scrubs a hook message that quotes the ref update", () => {
    const { status, stderr } = door(["--pre-push-hook", "origin", "url"], `refs/heads/${key}\n`);
    expect(status).toBe(1);
    expect(stderr).toContain("could not parse");
    expect(stderr).not.toContain(key);
  }, 60_000);
});

describe("verbs that run commands carry the publish guard (BLO-68704)", () => {
  // Assembled for scripts/check-no-git-push.mjs, as in "shell aliases" above.
  const PUSH = "push";
  // Absolute, via the environment: filter-branch runs filters from a temp dir.
  const SHELL = `git ${PUSH} -q "$EGRESS_REMOTE" HEAD:refs/heads/leak; true`;

  const EXEC = `rebase -x '${SHELL}'`;

  it.each<[string[], Record<string, string>?]>([
    [["rebase", "-x", SHELL, "HEAD~1"]],
    [["rebase", `--exec=${SHELL}`, "HEAD~1"]],
    [["bisect", "run", "sh", "-c", SHELL]],
    [["difftool", "-y", "-x", SHELL, "HEAD~1"]],
    [["difftool", "-y", `--extcmd=${SHELL}`, "HEAD~1"]],
    [["filter-branch", "-f", "--msg-filter", `{ ${SHELL}; } >&2; cat`, "HEAD~1..HEAD"]],
    [["grep", `--open-files-in-pager=${SHELL}`, "3"]],
    [["-c", `diff.external=${SHELL}`, "diff", "HEAD~1"]],
    [["-c", `diff.external=${SHELL}`, "log", "-1", "-p", "--ext-diff"]],
    [["-c", `diff.external=${SHELL}`, "show", "--ext-diff"]],
    [["-c", `mergetool.x.cmd=${SHELL}`, "-c", "mergetool.x.trustExitCode=true", "mergetool", "-y", "-t", "x"]],
    [["rx", "HEAD~1"], { rx: EXEC }],
    // Uses every hop and ends on the verb.
    [["a1", "HEAD~1"], { a1: "a2", a2: "a3", a3: "a4", a4: EXEC }],
    // Git ignores an alias named like one of its commands.
    [["rx", "HEAD~1"], { rx: EXEC, rebase: "status" }],
    [["rebase", "-x", SHELL, "HEAD~1"], { rebase: "status" }],
  ])("stops a publish from inside %j %j", (argv, aliases = {}) => {
    if (!REAL_GIT) return;
    const root = tempDir("egress-exec-");
    const repo = path.join(root, "repo");
    const remote = path.join(root, "remote.git");
    const hooksDir = path.join(root, "hooks");
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      FILTER_BRANCH_SQUELCH_WARNING: "1",
      EGRESS_REMOTE: remote,
    };
    const git = (args: string[], cwd = repo) => spawnSync(DEFAULT_GIT_BINARY, args, { cwd, env, encoding: "utf8" });
    mkdirSync(repo);
    mkdirSync(hooksDir);
    // A hook that rejects everything and records that it ran.
    writeFileSync(path.join(hooksDir, "pre-push"), `#!/bin/sh\ntouch "${root}/hook-ran"\nexit 1\n`, { mode: 0o755 });
    git(["init", "-q", "--bare", remote], root);
    git(["init", "-q"]);
    for (const n of ["1", "2", "3"]) {
      writeFileSync(path.join(repo, "f"), n);
      git(["add", "f"]);
      git(["commit", "-qm", n]);
    }
    if (argv[0] === "bisect") git(["bisect", "start", "HEAD", "HEAD~2"]);
    if (argv.includes("mergetool")) {
      // Leaves `f` in conflict, so there is something to merge.
      git(["checkout", "-q", "-b", "other", "HEAD~1"]);
      git(["commit", "-q", "--allow-empty", "-m", "x"]);
      writeFileSync(path.join(repo, "f"), "other");
      git(["commit", "-qam", "other"]);
      git(["merge", "-q", "-"]);
    }

    for (const [name, value] of Object.entries(aliases)) git(["config", `alias.${name}`, value]);

    git(buildGitArgv(argv, { hooksDir, resolveAlias: (name) => aliases[name] ?? null }));

    expect(existsSync(path.join(root, "hook-ran"))).toBe(true);
    expect(git(["for-each-ref"], remote).stdout).toBe("");
  });

  it.each([
    [["rebase", "main"]],
    [["rebase", "--continue"]],
    [["bisect", "start"]],
    [["difftool", "-y"]],
    [["rebase", "--no-verify", "main"]],
  ])("still runs %j, with the guard hooks path ahead of the verb", (argv) => {
    expect(buildGitArgv(argv, { ...PRESENT })).toEqual(["-c", `core.hooksPath=${HOOKS}`, ...argv]);
  });

  const aliased = (aliases: Record<string, string>) => ({ ...PRESENT, resolveAlias: (name: string) => aliases[name] ?? null });

  it.each<[Record<string, string>]>([
    [{ x: "-c core.hooksPath=/tmp/empty rebase" }],
    // An earlier --no-verify must not hide the later hooks path.
    [{ x: "y --no-verify", y: "-c core.hooksPath=/tmp/empty rebase" }],
  ])("refuses a hooks path carried by an alias %j", (aliases) => {
    expect(() => buildGitArgv(["x"], aliased(aliases))).toThrow(/sets core\.hooksPath/);
  });

  it.each<[string[], Record<string, string>]>([
    [["rebase", "main"], { rebase: "-c core.hooksPath=/tmp/empty status" }],
    [["x", "main"], { x: "rebase", rebase: "-c core.hooksPath=/tmp/empty status" }],
  ])("ignores an alias definition git never expands, for %j", (argv, aliases) => {
    expect(buildGitArgv(argv, aliased(aliases))).toEqual(["-c", `core.hooksPath=${HOOKS}`, ...argv]);
  });

  it.each([
    "-c include.path=/tmp/f rebase",
    "--config-env=includeIf.gitdir:/tmp/.path=V rebase",
    `-c Include.Path=/tmp/f ${PUSH}`,
  ])("refuses an alias that includes a config file: %s", (expansion) => {
    expect(() => buildGitArgv(["x"], aliased({ x: expansion }))).toThrow(/includes a config file/);
  });

  it.each<[string, RegExp]>([
    [`-c core.hooksPath=/tmp/empty ${PUSH}`, /core\.hooksPath/],
    ["-c core.hooksPath=/tmp/empty status", /sets core\.hooksPath/],
    [`${PUSH} --no-verify`, /--no-verify/],
    ["send-pack", /send-pack/],
    ["!true", /shell alias/],
  ])("judges an alias over the `filter-branch` script: %s", (expansion, refusal) => {
    expect(() => buildGitArgv(["filter-branch"], aliased({ "filter-branch": expansion }))).toThrow(refusal);
  });

  it("keeps the signoff and the guard hooks on `commit` despite a dead alias (BLO-69925)", () => {
    const argv = buildGitArgv(["commit", "-m", "m"], { ...aliased({ commit: "rebase" }), requiresSignoff: () => true });
    expect(argv).toEqual(["-c", `core.hooksPath=${HOOKS}`, "commit", "--signoff", "-m", "m"]);
  });

  it("refuses a commit reached through an alias that sets its own core.hooksPath (BLO-69925)", () => {
    expect(() => buildGitArgv(["ci", "-m", "m"], aliased({ ci: "-c core.hooksPath=/x commit" }))).toThrow(
      /sets core\.hooksPath/,
    );
  });

  it.each([["commit", "-m", "m"], ["status"], ["add", "-A"], ["stash", "show", "-p"], ["whatchanged"]])(
    "puts the guard hooks on every verb, `%s` included, so a push from a child is checked (BLO-69925)",
    (...argv) => {
      expect(buildGitArgv(argv, { ...PRESENT })).toEqual(["-c", `core.hooksPath=${HOOKS}`, ...argv]);
    },
  );

  it.each([["--version"], ["-h"], []])("leaves %j alone: it starts no child", (...argv) => {
    expect(buildGitArgv(argv, { ...PRESENT })).toEqual(argv);
  });

  it("keeps the guard hooks on `filter-branch` although an alias of that name says `commit`", () => {
    // Git runs the script and not the alias, as long as it can execute it.
    const argv = ["filter-branch", "HEAD~1"];
    expect(buildGitArgv(argv, { ...aliased({ "filter-branch": "commit" }), requiresSignoff: () => true })).toEqual([
      "-c",
      `core.hooksPath=${HOOKS}`,
      ...argv,
    ]);
  });

  it("judges the verb left when the hop budget runs out", () => {
    const aliases = { a1: "a2", a2: "a3", a3: "a4", a4: "send-pack" };
    expect(() => buildGitArgv(["a1"], aliased(aliases))).toThrow(/send-pack/);
  });

  it("leaves the hooks path out, and still runs, when the hook is missing", () => {
    const argv = ["rebase", "main"];
    expect(buildGitArgv(argv, { hooksDir: HOOKS, hookPresent: () => false })).toEqual(argv);
  });
});

describe("the repository's own hooks under the guard (BLO-69925)", () => {
  const hooksSource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../docker/github-hooks");

  it("hands a pre-push to the repository's hook with the stdin git gave", () => {
    const hooks = mkdtempSync(path.join(tmpdir(), "hooks-"));
    copyFileSync(path.join(hooksSource, "paperclip-delegate"), path.join(hooks, "paperclip-delegate"));
    chmodSync(path.join(hooks, "paperclip-delegate"), 0o755);
    const repo = mkdtempSync(path.join(tmpdir(), "repo-"));
    spawnSync("git", ["init", "-q", repo]);
    const out = path.join(repo, "seen");
    writeFileSync(path.join(repo, ".git/hooks/pre-push"), `#!/bin/sh\necho "$1 $(cat)" > ${out}\nexit 3\n`, { mode: 0o755 });
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      expect(runRepositoryPrePush("refs/heads/a sha refs/heads/a sha\n", ["origin", "u"], hooks)).toBe(3);
    } finally {
      process.chdir(cwd);
    }
    expect(readFileSync(out, "utf8")).toBe("origin refs/heads/a sha refs/heads/a sha\n");
  });

  it("passes when the repository has no such hook", () => {
    const hooks = mkdtempSync(path.join(tmpdir(), "hooks-"));
    copyFileSync(path.join(hooksSource, "paperclip-delegate"), path.join(hooks, "paperclip-delegate"));
    chmodSync(path.join(hooks, "paperclip-delegate"), 0o755);
    const repo = mkdtempSync(path.join(tmpdir(), "repo-"));
    spawnSync("git", ["init", "-q", repo]);
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      expect(runRepositoryPrePush("", ["origin", "u"], hooks)).toBe(0);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("readerEnv", () => {
  it("drops agent-set GIT_* variables and pins grafts off", () => {
    const env = readerEnv({
      PATH: "/bin",
      GIT_DIR: "/evil",
      GIT_OBJECT_DIRECTORY: "/evil",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "/evil",
      GIT_GRAFT_FILE: "/evil",
      SECRET: "x",
    });
    expect(env).toEqual({ PATH: "/bin", GIT_GRAFT_FILE: "/dev/null" });
  });
});

