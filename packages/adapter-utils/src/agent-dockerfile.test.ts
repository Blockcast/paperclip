import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const dockerfileAgent = readFileSync(path.join(repoRoot, "Dockerfile.agent"), "utf8");
const dockerfileToolchain = readFileSync(path.join(repoRoot, "Dockerfile.agent-toolchain"), "utf8");
const dockerfileRuntime = readFileSync(path.join(repoRoot, "Dockerfile.runtime"), "utf8");
const dockerfileServer = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");

describe("paperclip agent Dockerfile", () => {
  it("strips inherited local ccrotate before installing agent tooling", () => {
    const stripIndex = dockerfileToolchain.indexOf("rm -f /usr/local/bin/ccrotate");
    const firstAptInstallIndex = dockerfileToolchain.indexOf("apt-get install -y --no-install-recommends");

    expect(stripIndex).toBeGreaterThan(-1);
    expect(firstAptInstallIndex).toBeGreaterThan(-1);
    expect(stripIndex).toBeLessThan(firstAptInstallIndex);
    expect(dockerfileToolchain).toContain("find /usr/local/lib/node_modules -maxdepth 2");
  });

  it("fails the image build if ccrotate is still on the final node-user PATH", () => {
    const userNodeIndex = dockerfileToolchain.lastIndexOf("USER node");
    const finalAssertion = dockerfileToolchain.slice(userNodeIndex);

    expect(userNodeIndex).toBeGreaterThan(-1);
    expect(finalAssertion).toContain("command -v ccrotate");
    expect(finalAssertion).toContain("local ccrotate CLI leaked into paperclip-agent image");
    expect(finalAssertion).toContain("exit 1");
  });

  it("checks the yq download against a pinned SHA-256 before using it", () => {
    expect(dockerfileToolchain).toMatch(/^ARG YQ_SHA256=[0-9a-f]{64}$/m);
    expect(dockerfileToolchain).toMatch(
      /-o \/usr\/local\/bin\/yq \\\n\s*&& printf '%s  %s\\n' "\$\{YQ_SHA256\}" \/usr\/local\/bin\/yq \| sha256sum -c - \\\n\s*&& chmod \+x \/usr\/local\/bin\/yq/,
    );
  });

  it("bakes the full Go toolchain (go, gofmt, tinygo) onto PATH", () => {
    // Go + gofmt symlinked into /usr/local/bin (on PATH for the node user).
    // Pinned to the 1.26 line (>= 1.26.10 clears stdlib CVE-2026-111943,
    // BLO-62463); older go.mod lines still build. 1.25.6 carried Critical
    // CVE-2025-68121 (BLO-56939).
    expect(dockerfileToolchain).toContain("ARG GO_VERSION=1.26.12");
    expect(dockerfileToolchain).toContain("ln -s /usr/local/go/bin/go /usr/local/bin/go");
    expect(dockerfileToolchain).toContain("ln -s /usr/local/go/bin/gofmt /usr/local/bin/gofmt");

    // TinyGo (WASM / embedded Go). Pinned + self-checked so a broken
    // version/URL fails the image build instead of shipping a toolchain gap.
    expect(dockerfileToolchain).toContain("ARG TINYGO_VERSION=");
    expect(dockerfileToolchain).toMatch(/tinygo_\$\{TINYGO_VERSION\}_amd64\.deb/);
    expect(dockerfileToolchain).toContain("tinygo version");

    // tinygo shells out to `go`, so its install must come after the Go block.
    expect(dockerfileToolchain.indexOf("ARG GO_VERSION=")).toBeLessThan(
      dockerfileToolchain.indexOf("ARG TINYGO_VERSION="),
    );
  });

  it("gives mvn a pinned JDK 17 and leaves java on the Debian JRE", () => {
    expect(dockerfileToolchain).toMatch(/^ARG TEMURIN17_SHA256=[0-9a-f]{64}$/m);
    expect(dockerfileToolchain).toContain(
      `"\${TEMURIN17_SHA256}" | sha256sum -c -`,
    );
    expect(dockerfileToolchain).toContain("install -y --no-install-recommends maven");
    // The build proves both versions, and that an inherited JAVA_HOME does not change mvn's.
    expect(dockerfileToolchain).toContain(
      "JAVA_HOME=/usr mvn -version | grep -F 'Java version: 17.'",
    );
    expect(dockerfileToolchain).toContain(`java -version 2>&1 | grep -F 'version "21.'`);
  });

  it("keeps Go's toolchain, module and build caches out of the image layers", () => {
    const goSteps = dockerfileToolchain
      .replace(/^\s*#.*\n/gm, "")
      .split(/^(?=[A-Z]+ )/m)
      .filter((step) => step.startsWith("RUN ") && /\bgo (install|build)\b/.test(step));

    expect(goSteps).toHaveLength(3);
    for (const step of goSteps) {
      const goCalls = [...step.matchAll(/\bgo (mod|get|install|build|version -m)\b/g)];
      const home = step.indexOf("HOME=/tmp/go-home");

      expect(home).toBeGreaterThan(-1);
      expect(home).toBeLessThan(goCalls[0]!.index);
      expect(step.search(/rm -rf [^&]*\/tmp\/go-home/)).toBeGreaterThan(goCalls.at(-1)!.index);
    }
  });

  it("keeps runtime CLIs pinned in the content-addressed image", () => {
    expect(dockerfileRuntime).toContain("ARG RUNTIME_BASE_IMAGE=");
    expect(dockerfileRuntime).toContain("FROM ${RUNTIME_BASE_IMAGE}");
    expect(dockerfileRuntime).toContain("ARG CLAUDE_CODE_VERSION=2.1.322");
    expect(dockerfileRuntime).toContain("ARG CODEX_CLI_VERSION=0.167.0");
    expect(dockerfileRuntime).toContain("ARG OPENCODE_AI_VERSION=1.19.6");
    expect(dockerfileRuntime).toContain("ARG GEMINI_CLI_VERSION=0.50.0");
    expect(dockerfileRuntime).not.toContain("@latest");
  });

  it.each([
    ["GO_SHA256", "/tmp/go.tgz", "tar "],
    ["TINYGO_SHA256", "/tmp/tinygo.deb", "apt-get update"],
    ["RUSTUP_INIT_SHA256", "/tmp/rustup-init", "chmod +x /tmp/rustup-init"],
    ["KUBECTL_SHA256", "/usr/local/bin/kubectl", "chmod +x /usr/local/bin/kubectl"],
    ["BUN_SHA256", "/tmp/bun.zip", "unzip "],
    ["PROTOC_SHA256", "/tmp/protoc.zip", "unzip "],
  ])("checks the download against a pinned %s before using it", (arg, file, next) => {
    const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(dockerfileToolchain).toMatch(new RegExp(`^ARG ${arg}=[0-9a-f]{64}$`, "m"));
    const check = `&& printf '%s  %s\\n' "\${${arg}}" ${file} | sha256sum -c - \\`;
    expect(dockerfileToolchain).toMatch(
      new RegExp(`-o ${literal(file)} \\\\\n\\s*${literal(check)}\n\\s*&& ${literal(next)}`),
    );
  });

  it("installs server adapters and stable dependencies before the changing app payload", () => {
    const installIndex = dockerfileServer.indexOf(
      "npm install --prefix /opt/paperclip-bundled-adapters",
    );
    const dependencyCopyIndex = dockerfileServer.lastIndexOf(
      "COPY --chown=node:node --from=deps /app /app",
    );
    const appCopyIndex = dockerfileServer.lastIndexOf(
      "COPY --chown=node:node --from=build --exclude=node_modules --exclude=**/node_modules /app /app",
    );

    expect(installIndex).toBeGreaterThan(-1);
    expect(dependencyCopyIndex).toBeGreaterThan(installIndex);
    expect(appCopyIndex).toBeGreaterThan(-1);
    expect(dependencyCopyIndex).toBeLessThan(appCopyIndex);
    expect(dockerfileServer).not.toContain("COPY --chown=node:node --from=build /app /app");
    expect(dockerfileServer).not.toContain("find /app -name node_modules");
  });

  it("keeps the bundled adapter tree root-owned so the agent cannot rewrite the egress scrubber", () => {
    // PEN-3715. The five GitHub wrappers are one-line execs into
    // /opt/paperclip-bundled-adapters/.../github-{cli,mcp}-egress-runtime.js.
    // Every other absolute path in that chain is root-owned; when the tree was
    // chowned to node:node the agent could rewrite the scrub logic that
    // PEN-2527's threat model names it as the adversary of.
    //
    // Comments are stripped before scanning. Measured: this changes no verdict
    // today — no prose below matches the owner-spec pattern — so it is
    // defensive, not load-bearing. It is here so that a future comment naming
    // the path cannot quietly satisfy a scan that is supposed to be reading
    // directives.
    const directivesOnly = (dockerfile: string): string =>
      dockerfile
        .split("\n")
        .filter((line) => !/^\s*#/.test(line))
        .join("\n");

    // Scanning is per shell command, not per physical line. The two steps are
    // in tension and both are load-bearing:
    //   - Join `\`-continuations FIRST. Every RUN in these four files is a
    //     continuation chain, and the line this fix deleted was itself a
    //     wrapped `  && chown -R node:node /opt/paperclip-bundled-adapters`.
    //     Without the join, re-adding it one wrap over is invisible to a
    //     same-line matcher.
    //   - Split the joined text on `&&`/`||`/`;` AFTER. The join puts a whole
    //     RUN chain on one line, so without the split an unrelated
    //     `chown ... /paperclip` in one command pairs with the tree path named
    //     in another and reports a defect that is not there.
    //     Dockerfile.runtime:96-98 has exactly that shape today.
    const shellCommands = (dockerfile: string): string[] =>
      directivesOnly(dockerfile)
        .replace(/\\\n\s*/g, " ")
        .split(/&&|\|\||;|\n/);

    // `node` and `1000` are one uid under two spellings, and the owner spec is
    // matched adjacent to `chown` so that both `RUN chown -R node:node` and
    // `COPY --chown=1000:1000` count while an unrelated `--from=node:20` on a
    // root-owned COPY does not.
    //
    // Known ceiling, so the next reader does not assume this is exhaustive:
    // the path is matched literally, so `chown -R node:node ${ADAPTER_DIR}` or
    // any other build-ARG indirection is invisible here no matter how the owner
    // is spelled. Catching that would mean teaching the matcher to expand ARGs,
    // which is more machinery than the risk justifies — every form that
    // actually occurs in these files names the path literally.
    const ownerIsUid1000 = /\bchown\b(?:=|\s+)(?:-\S+\s+)*(?:node|1000)\b/;
    const handsTreeToUid1000 = (command: string): boolean =>
      ownerIsUid1000.test(command) && command.includes("/opt/paperclip-bundled-adapters");

    // The matcher must be shown to fire before the negative assertions below
    // mean anything: a regression pin that has never noticed is documentation.
    // Each of these is Dockerfile.runtime:98 as it stood before PEN-3715,
    // respelled. The original same-line `node:node` regex caught only the two
    // where `chown` and the path share a physical line (the first and the
    // last); the four in between evaded it, and two of those are the house
    // idiom — every RUN in these files is a `\`-continuation chain, and
    // deploy/helm/paperclip/templates/statefulset.yaml spells the same uid
    // numerically (`chown 1000:1000`) in seven places.
    for (const reintroduction of [
      "RUN chown -R node:node /opt/paperclip-bundled-adapters",
      "RUN chown -R node:node \\\n  /opt/paperclip-bundled-adapters",
      "RUN chown -R 1000:1000 /opt/paperclip-bundled-adapters",
      "RUN chown -R node /opt/paperclip-bundled-adapters",
      "COPY --chown=1000:1000 --from=server /opt/paperclip-bundled-adapters /opt/paperclip-bundled-adapters",
      "RUN mkdir -p /opt/paperclip-bundled-adapters \\\n  && chown -R node:node /opt/paperclip-bundled-adapters",
    ]) {
      expect(shellCommands(reintroduction).some(handsTreeToUid1000)).toBe(true);
    }

    // ...and must stay quiet on the shapes that are correct, so the widening
    // above cannot later be "simplified" into a matcher that fails real files.
    for (const legitimate of [
      // Dockerfile.runtime: chowns the PVC home while naming the tree in an
      // earlier command of the same RUN chain. The `&&` split keeps this green.
      "RUN mkdir -p /paperclip /opt/paperclip-bundled-adapters \\\n  && chown -R node:node /paperclip",
      "COPY --chown=root:root --from=server /opt/paperclip-bundled-adapters /opt/paperclip-bundled-adapters",
      "RUN chown -R root:root /opt/paperclip-bundled-adapters",
      "COPY --chown=node:node --from=server /app /app",
    ]) {
      expect(shellCommands(legitimate).some(handsTreeToUid1000)).toBe(false);
    }

    // No stage may hand the tree to uid 1000, in any of the four images that
    // compose the agent filesystem. The chain is
    // Dockerfile.runtime -> Dockerfile.agent-toolchain -> Dockerfile.agent,
    // with the tree's contents arriving from Dockerfile (the server image) via
    // `COPY --from=server`. The toolchain image is the easy one to omit — it
    // has no `chown` today and never names the tree — but it sits between the
    // image that creates the directory inode and the image that ships to the
    // agent, so a `chown` added there lands in the final agent image by
    // inheritance and reopens exactly the rename(2) exposure this test exists
    // to pin. Scanning it costs one line; omitting it costs the whole guard.
    // `.filter(...)` rather than `.some(...)` so a failure prints the command.
    expect(shellCommands(dockerfileAgent).filter(handsTreeToUid1000)).toEqual([]);
    expect(shellCommands(dockerfileToolchain).filter(handsTreeToUid1000)).toEqual([]);
    expect(shellCommands(dockerfileRuntime).filter(handsTreeToUid1000)).toEqual([]);
    expect(shellCommands(dockerfileServer).filter(handsTreeToUid1000)).toEqual([]);

    const agent = directivesOnly(dockerfileAgent);
    const runtime = directivesOnly(dockerfileRuntime);
    const server = directivesOnly(dockerfileServer);

    // The agent image copies the contents root-owned...
    expect(agent).toContain(
      "COPY --chown=root:root --from=server /opt/paperclip-bundled-adapters /opt/paperclip-bundled-adapters",
    );

    // ...and the server image produces them root-owned and not group/other
    // writable in the first place, then proves it against the real tree rather
    // than only pinning the instruction that was supposed to do it. Ownership
    // and mode are proved by one `find`, because `chmod -R go-w` is otherwise
    // only text-pinned and the two halves of "the agent cannot write here"
    // should not be held to different standards by the same commit.
    //
    // Two details that look like noise and are not. `! -type l` exempts
    // symlinks from the MODE arm: a symlink's own mode is always 0777 on Linux
    // and is never consulted for access control, so `chmod -R go-w` skips them
    // and nothing can clear those bits — without the exemption this expression
    // cannot pass over any npm tree, which populates node_modules/.bin with
    // exactly these links. And `offender=` before `test` makes a failed `find`
    // abort the build; `test -z "$(find ...)"` discards find's exit status and
    // reads an empty-because-errored substitution as success. Both are
    // executed against a real fixture tree below, not merely pinned here.
    //
    // The `|| { echo ...; false; }` arm names the offending inode. It is
    // pinned, not just tolerated: `-print` writes into the command
    // substitution, so dropping the echo returns the guard to failing the
    // whole RUN with no indication of which path tripped it. `false` is part
    // of the pin too — an `echo` alone exits 0 and would turn the guard into
    // a warning that passes the build.
    const ownedByRootAndNotGroupOtherWritable =
      'offender="$(find /opt/paperclip-bundled-adapters \\( ! -user root -o \\( ! -type l -a -perm /022 \\) \\) -print -quit)" \\\n  && { test -z "$offender" || { echo "PEN-3715: agent-writable inode in bundled adapter tree: $offender" >&2; false; }; }';
    expect(server).toContain("chown -R root:root /opt/paperclip-bundled-adapters");
    expect(server).toContain("chmod -R go-w /opt/paperclip-bundled-adapters");
    expect(server).toContain(ownedByRootAndNotGroupOtherWritable);

    // The directory's own inode is the other half: a root-owned file inside a
    // node-owned directory is still replaceable by rename(2), and so is a file
    // inside a root-owned but world-writable one. The runtime image creates the
    // directory, so it must create it and leave it to root while still chowning
    // the PVC home to node — and assert the resulting inode on both axes, since
    // a base image that already shipped it node-owned or loosely-moded would
    // satisfy every text pin here. Deliberately the same check as the server
    // image above: one idiom, asserted wherever the tree is produced.
    //
    // The sharing is narrower than it looks, so do not read this assertion as
    // second coverage of the server image's behaviour. At this call site
    // `mkdir -p` has just created the directory and nothing has populated it,
    // so `find` reaches exactly one inode — the directory. The tree-walking
    // half of the expression, and the symlink exemption in particular, is
    // exercised only at the server call site and by the fixture run below.
    expect(runtime).toContain("mkdir -p /paperclip /paperclip/.local/bin /opt/paperclip-bundled-adapters");
    expect(runtime).toContain(ownedByRootAndNotGroupOtherWritable);

    // The PVC home must stay node-owned — this fix must not have over-corrected
    // into a root-owned /paperclip. `/paperclip` is pinned as a whole path
    // token so `/paperclip-bundled-adapters` cannot satisfy it, but not to
    // end-of-line: the multi-argument
    // `chown -R node:node /paperclip /opt/paperclip-bundled-adapters` is
    // already caught by the negative matcher above, so pinning the newline here
    // would add no coverage and would fail on a benign trailing edit.
    expect(runtime).toMatch(/\bchown -R node:node \/paperclip(?![\w./-])/);
  });

  it("runs the root-ownership guard against a real tree instead of only pinning its text", () => {
    // The assertions above pin the guard as a STRING and never evaluate it, so
    // they assert that the command was written, not that it can succeed. That
    // gap shipped a guard that could never pass: `-perm /022` matches symlinks
    // (always mode 0777 on Linux), `chmod -R go-w` deliberately skips symlinks,
    // and `npm install` puts eight of them in node_modules/.bin — so the RUN
    // aborted and the server image stopped building. Nothing caught it: pr.yml
    // runs `pnpm build`, not `docker build`, so the expression first executes
    // after merge on trunk.
    //
    // So: extract the guard out of the Dockerfile we actually ship and RUN it
    // over a fixture tree shaped like the real one.
    //
    // One substitution is unavoidable. The guard's ownership arm is `! -user
    // root`, and these tests do not run as root, so a fixture built here would
    // trip that arm on every entry and the mode arm could never be observed in
    // isolation. Re-anchoring it to the current uid makes the ownership arm
    // vacuously satisfied — which is the point: it isolates the MODE arm, the
    // half that was broken. The mode arm's text is used verbatim, uid 0
    // included, so a regression there still fails here.
    const guard = (() => {
      // Comment lines are dropped first: the prose above the RUN discusses
      // `offender=` by name, and a scan that reads prose as a directive is the
      // failure mode the sibling test's `directivesOnly` already guards against.
      const lines = dockerfileServer.split("\n").filter((line) => !/^\s*#/.test(line));
      const start = lines.findIndex((line) =>
        line.includes('offender="$(find /opt/paperclip-bundled-adapters'),
      );
      expect(start, "server Dockerfile no longer carries the find guard").toBeGreaterThan(-1);
      // Both physical lines — the assignment AND the `test` that reads it.
      // Taking only the first would leave the `test -z` half written out here
      // instead of read from the file, so a regression in it would not fail.
      return lines
        .slice(start, start + 2)
        .join("\n")
        .replace(/^\s*&&\s*/, "")
        .replace(/\s*\\\n\s*&&\s*/g, " && ")
        .trim();
    })();

    // Guard against the substitution silently not applying — a renamed
    // predicate would otherwise leave this suite testing an unmodified
    // expression that passes for the wrong reason.
    expect(guard).toContain("! -user root");
    expect(guard).toContain('test -z "$offender"');
    // One invocation shape for every control. stderr is always piped rather
    // than discarded so control 7 can prove the diagnostic arm RESOLVES
    // $offender rather than merely being present in the file; the other
    // controls simply do not read it. A second stderr-capturing helper was the
    // obvious alternative and is the worse one — it would be this function with
    // one `stdio` field changed, free to drift from it, and exercised by a
    // single control. Piping unconditionally costs nothing here: the guard
    // writes at most one line, and a piped stderr is no more visible in the
    // runner's output than an ignored one.
    const runGuardWith = (script: string, dir: string): { status: number; stderr: string } => {
      try {
        execFileSync("sh", ["-c", script.replace("/opt/paperclip-bundled-adapters", dir)], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        return { status: 0, stderr: "" };
      } catch (error) {
        const failure = error as { status?: number; stderr?: Buffer };
        return { status: failure.status ?? 1, stderr: String(failure.stderr ?? "") };
      }
    };
    const selfUid = process.getuid?.() ?? 0;
    const runGuard = (dir: string): { status: number; stderr: string } =>
      runGuardWith(guard.replace("! -user root", `! -uid ${selfUid}`), dir);
    // The ownership arm, re-anchored so it FIRES instead of being vacuous.
    // `selfUid + 1` rather than a named uid such as 65534: the fixture is
    // created by this process, so every entry carries selfUid, and "nothing
    // here can match" is then arithmetic rather than an assumption about which
    // uids happen to be unused on the runner.
    const runGuardOwnershipArm = (dir: string): { status: number; stderr: string } =>
      runGuardWith(guard.replace("! -user root", `! -uid ${selfUid + 1}`), dir);

    const root = mkdtempSync(path.join(tmpdir(), "pen3715-guard-"));
    try {
      // A minimal npm tree: the .bin symlink is the shape that broke the build.
      mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
      mkdirSync(path.join(root, "node_modules/tsx"), { recursive: true });
      writeFileSync(path.join(root, "node_modules/tsx/cli.mjs"), "export {};\n");
      symlinkSync("../tsx/cli.mjs", path.join(root, "node_modules/.bin/tsx"));
      writeFileSync(path.join(root, "package.json"), "{}\n");
      // Every mode below is pinned, because mkdirSync and writeFileSync create
      // at the AMBIENT UMASK (0o777/0o666 minus it) while the clean-tree
      // controls assert the absence of group/other write. Measured: under
      // umask 002 the fixture is built 775/664, and controls 1 and 4 invert.
      // That failure is safe in direction — a looser umask only adds writable
      // bits, so `-perm /022` matches more and 2/3/5 cannot false-pass — but
      // it is not harmless: the suite goes red claiming the guard rejects a
      // clean tree, the symlink exemption this block exists to prove is never
      // exercised, and the presenting symptom invites loosening the GUARD
      // rather than fixing the fixture. mkdtempSync needs no pin; mkdtemp(3)
      // always creates 0700 irrespective of umask. The shipped tree gets these
      // same modes from `chmod -R go-w`, so pinning them matches the artifact.
      chmodSync(path.join(root, "node_modules"), 0o755);
      chmodSync(path.join(root, "node_modules/.bin"), 0o755);
      chmodSync(path.join(root, "node_modules/tsx"), 0o755);
      chmodSync(path.join(root, "node_modules/tsx/cli.mjs"), 0o644);
      chmodSync(path.join(root, "package.json"), 0o644);

      // 1. A clean tree carrying a .bin symlink must PASS. This is the control
      //    that fails if `! -type l` is ever dropped as redundant.
      expect(runGuard(root).status).toBe(0);

      // 2. A group-writable regular file must still be caught...
      const groupWritable = path.join(root, "leaky.js");
      writeFileSync(groupWritable, "\n");
      chmodSync(groupWritable, 0o664);
      expect(runGuard(root).status).not.toBe(0);
      rmSync(groupWritable);

      // 3. ...and so must a world-writable directory, which is the rename(2)
      //    exposure the whole fix exists to close.
      const worldWritableDir = path.join(root, "wide");
      mkdirSync(worldWritableDir);
      chmodSync(worldWritableDir, 0o777);
      expect(runGuard(root).status).not.toBe(0);
      rmSync(worldWritableDir, { recursive: true });

      // 4. Clean again, so 2 and 3 are shown to be the cause of their failures.
      expect(runGuard(root).status).toBe(0);

      // 5. A `find` that cannot run must FAIL, not pass. `test -z "$(find ...)"`
      //    reports success here — an errored substitution is empty — which is
      //    vacuous in exactly the base-image-swap scenario the guard is for.
      //    The `offender=` assignment adopts find's exit status instead.
      expect(runGuard(path.join(root, "does-not-exist")).status).not.toBe(0);

      // 6. The OWNERSHIP arm must be live. Controls 1-5 all re-anchor it to
      //    our own uid to isolate the mode arm, which makes it vacuous there
      //    by design (see the substitution note above) — so none of them would
      //    notice if `! -user root` were dropped from the `\( ... -o ... \)`
      //    grouping. Re-anchored to a uid the fixture cannot carry, it must
      //    report the very tree control 1 passes. That closes the one
      //    restructuring the `expect(guard).toContain(...)` sanity pins above
      //    would still accept: a rewrite that keeps the substring but
      //    detaches it from the -o alternation.
      expect(runGuardOwnershipArm(root).status).not.toBe(0);

      // 7. The failure must NAME the offender, not merely be non-zero. Every
      //    control above asserts on exit status alone and never reads stderr,
      //    so none of them would notice the `echo` being dropped — and the
      //    guard would be back to aborting the whole RUN with no indication of
      //    which inode tripped it, which is what cost a round trip the first
      //    time it fired. The `ownedByRootAndNotGroupOtherWritable` pin proves
      //    the echo was written; only executing it proves `$offender` is in
      //    scope where it runs, which is the half a pin cannot establish. One
      //    invocation answers both halves, so the status and the diagnostic
      //    are read from the SAME run rather than from two runs assumed to be
      //    alike. Placed last so it cannot perturb 1-6, and it removes its own
      //    file regardless.
      const named = path.join(root, "named.js");
      writeFileSync(named, "\n");
      chmodSync(named, 0o664);
      try {
        const fired = runGuard(root);
        expect(fired.status).not.toBe(0);
        expect(fired.stderr).toContain(named);
      } finally {
        rmSync(named);
      }
      expect(runGuard(root).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("builds the UI concurrently with the serial server/plugin chain", () => {
    const sdkBuildIndex = dockerfileServer.indexOf(
      "RUN pnpm --filter @paperclipai/plugin-sdk build",
    );
    const concurrentBuildIndex = dockerfileServer.indexOf(
      "pnpm --filter @paperclipai/ui build & ui_pid=$!",
    );
    const serverBuildIndex = dockerfileServer.indexOf(
      "pnpm --filter @paperclipai/server build;",
    );
    const waitIndex = dockerfileServer.indexOf('wait "$ui_pid"');

    expect(sdkBuildIndex).toBeGreaterThan(-1);
    expect(concurrentBuildIndex).toBeGreaterThan(sdkBuildIndex);
    expect(serverBuildIndex).toBeGreaterThan(concurrentBuildIndex);
    expect(waitIndex).toBeGreaterThan(serverBuildIndex);
  });

  it("keeps the per-commit agent image as a toolchain overlay", () => {
    expect(dockerfileAgent).toContain("ARG TOOLCHAIN_IMAGE=");
    expect(dockerfileAgent).toContain("COPY --chown=node:node --from=server /app /app");
    expect(dockerfileAgent).not.toContain("apt-get");
    expect(dockerfileAgent).not.toContain("ARG GO_VERSION=");
    expect(dockerfileAgent).not.toContain("RUN ");
  });

  it("makes the pinned headless shell win `google-chrome` on the agent PATH (PEN-4682)", () => {
    // The image ships the shim into the one directory both k8s adapters force
    // to PATH[0] (IMAGE_WRAPPER_BIN_DIR, PEN-3713/PEN-3925), so a browser left
    // on the /paperclip PVC cannot outrank it. Without this, `google-chrome`
    // resolved to a stale puppeteer Chrome 149 symlink on the shared PVC that
    // hangs under --user-data-dir instead of rendering.
    expect(dockerfileToolchain).toContain(
      "ln -sfn /usr/local/bin/google-chrome /usr/local/libexec/paperclip/bin/google-chrome",
    );

    // It must come from the TOOLCHAIN, not Dockerfile.agent: that file is
    // asserted above to be a pure COPY overlay with no RUN. Dockerfile.agent's
    // `COPY --from=server` of the same directory merges rather than replaces,
    // so the shim survives — the PEN-4682 control in docker-agent.yml measures
    // that on the built image rather than trusting the merge semantics here.
    expect(dockerfileAgent).not.toContain("libexec/paperclip/bin/google-chrome");

    // After the pin, so the link target exists when the RUN verifies it.
    expect(dockerfileToolchain.indexOf("ARG CHROME_HEADLESS_SHELL_VERSION=")).toBeLessThan(
      dockerfileToolchain.indexOf("/usr/local/libexec/paperclip/bin/google-chrome"),
    );

    // The canary must resolve the browser through PATH. Reading $CHROME_BIN
    // directly measures a binary the agent does not reach by name, which is
    // exactly how this defect survived a green smoke test.
    const smoke = readFileSync(
      path.join(repoRoot, "scripts/smoke/agent-browser-screenshot.sh"),
      "utf8",
    );
    expect(smoke).toContain('command -v "$browser_name"');
    expect(smoke).toContain("89504e470d0a1a0a");
  });

  it("tracks the resolved MMTP FFmpeg image in the stable toolchain", () => {
    expect(dockerfileToolchain).toContain("ARG FFMPEG_IMAGE=");
    expect(dockerfileToolchain).toContain("FROM ${FFMPEG_IMAGE} AS ffmpeg-publisher");
    expect(dockerfileToolchain).toContain("COPY --from=ffmpeg-publisher");
    expect(dockerfileToolchain).toContain(
      "sh /tmp/copy-publisher-libs.sh /publisher /usr/lib/x86_64-linux-gnu /usr/local/lib /usr/local/bin/ff*",
    );
    expect(dockerfileToolchain).not.toContain(
      "COPY --from=registry.blockcast.net/blockcast/pim-multicast-gateway/ffmpeg-publisher:stable",
    );
  });

  it("copies from the publisher only the libraries ldd reports missing, transitively", () => {
    const root = mkdtempSync(path.join(tmpdir(), "publisher-libs-"));
    try {
      const [bin, dest, local, publisher] = ["bin", "dest", "local", "publisher"].map((d) => path.join(root, d));
      const subdirs = ["usr/lib/sub dir/libp.so.3", "usr/local/lib/plugin", "usr/local/lib/x86_64-linux-gnu", "opt/only-in-publisher", "opt/links"].map((d) => `${publisher}/${d}`);
      for (const dir of [bin, dest, local, ...subdirs]) {
        mkdirSync(dir, { recursive: true });
      }
      // liba is needed by the binary; libb only shows up once liba is in place.
      writeFileSync(
        `${bin}/ldd`,
        `#!/bin/sh
if [ ! -e "${dest}/liba.so.1" ]; then echo "	liba.so.1 => not found"
elif [ ! -e "${local}/libb.so.2" ]; then echo "	libb.so.2 => not found"
elif [ ! -e "${dest}/libp.so.3" ]; then echo "	libp.so.3 => not found"
elif [ ! -e "${local}/libl.so.4" ] && [ ! -e "${dest}/libl.so.4" ]; then echo "	libl.so.4 => not found"
elif [ ! -e "${dest}/libd.so.6" ]; then echo "	libd.so.6 => not found"
elif [ -n "$WANT_PRIVATE" ]; then echo "	libq.so.5 => not found"
else echo "	libc.so.6 => /lib/libc.so.6"; fi
`,
      );
      writeFileSync(`${bin}/ldconfig`, "#!/bin/sh\n");
      chmodSync(`${bin}/ldd`, 0o755);
      chmodSync(`${bin}/ldconfig`, 0o755);
      writeFileSync(`${publisher}/usr/lib/sub dir/libp.so.3.0`, "private");
      // find meets the unusable directory of the same name first; the search goes on past it.
      symlinkSync("../libp.so.3.0", `${publisher}/usr/lib/sub dir/libp.so.3/libp.so.3`);
      writeFileSync(`${publisher}/usr/local/lib/libb.so.2`, "b");
      writeFileSync(`${publisher}/usr/lib/libunused.so.1`, "u");
      writeFileSync(`${publisher}/usr/lib/libb.so.2`, "distro");
      // Nested under /usr/local/lib but not on the loader path, so /usr/lib wins.
      writeFileSync(`${publisher}/usr/local/lib/plugin/liba.so.1`, "plugin");
      writeFileSync(`${publisher}/usr/lib/liba.so.1`, "a");
      // Links the loader rejects: ".." after a missing directory, and a slash after a file.
      writeFileSync(`${publisher}/usr/local/lib/liba.bad`, "bad");
      symlinkSync("nosuchdir/../liba.bad", `${publisher}/usr/local/lib/liba.so.1`);
      symlinkSync("../liba.bad/", `${publisher}/usr/local/lib/x86_64-linux-gnu/liba.so.1`);
      writeFileSync(`${publisher}/usr/local/lib/plugin/libq.so.5`, "q");
      // Absolute links, to the file or to a directory on the way, resolve inside the publisher.
      symlinkSync("/opt/links/current/libl.so.4", `${publisher}/usr/local/lib/libl.so.4`);
      symlinkSync("/opt/only-in-publisher", `${publisher}/opt/links/current`);
      writeFileSync(`${publisher}/opt/only-in-publisher/libl.so.4`, "linked");
      writeFileSync(`${publisher}/usr/lib/libl.so.4`, "distro");
      // A link from /usr/local/lib to a distro file lands where apt can replace it.
      // Surplus ".." stops at the publisher root, as it would at the publisher's own "/".
      symlinkSync(`${"../".repeat(20)}usr/lib/libd.so.6.0`, `${publisher}/usr/local/lib/libd.so.6`);
      writeFileSync(`${publisher}/usr/lib/libd.so.6.0`, "d");
      const run = (wantPrivate = "") =>
        execFileSync("sh", [path.join(repoRoot, "scripts/copy-publisher-libs.sh"), publisher, dest, local, "ffmpeg"], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WANT_PRIVATE: wantPrivate },
          stdio: "pipe",
        });

      run();
      expect(readFileSync(`${dest}/liba.so.1`, "utf8")).toBe("a");
      expect(readFileSync(`${local}/libb.so.2`, "utf8")).toBe("b");
      expect(readFileSync(`${dest}/libp.so.3`, "utf8")).toBe("private");
      expect(() => readFileSync(`${dest}/libunused.so.1`)).toThrow();
      expect(readFileSync(`${local}/libl.so.4`, "utf8")).toBe("linked");
      expect(readFileSync(`${dest}/libd.so.6`, "utf8")).toBe("d");

      // A private /usr/local library fails the build rather than being copied anywhere.
      expect(() => run("1")).toThrow(/cannot satisfy libq\.so\.5/);
      expect(() => readFileSync(`${local}/libq.so.5`)).toThrow();

      // A link dangling inside the publisher is skipped, as its loader would.
      rmSync(`${local}/libl.so.4`);
      rmSync(`${publisher}/opt/only-in-publisher/libl.so.4`);
      run();
      expect(readFileSync(`${dest}/libl.so.4`, "utf8")).toBe("distro");

      // A library the publisher does not have must fail the build, not loop.
      rmSync(`${local}/libb.so.2`);
      rmSync(`${publisher}/usr/local/lib/libb.so.2`);
      rmSync(`${publisher}/usr/lib/libb.so.2`);
      expect(run).toThrow(/cannot satisfy libb\.so\.2/);

      // A failed ldd must not read as "nothing missing", and its reason must reach the log.
      writeFileSync(`${bin}/ldd`, "#!/bin/sh\necho loader-said-why\nexit 1\n");
      expect(run).toThrow(/loader-said-why/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pins and smoke tests a local headless screenshot browser", () => {
    expect(dockerfileToolchain).toContain("ARG CHROME_HEADLESS_SHELL_VERSION=158.0.8127.107");
    expect(dockerfileToolchain).toContain(
      "ARG CHROME_HEADLESS_SHELL_SHA256=a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af",
    );
    expect(dockerfileToolchain).toContain("sha256sum -c -");
    expect(dockerfileToolchain).toContain("/usr/local/bin/google-chrome");
    expect(dockerfileToolchain).toContain("paperclip-browser-smoke");
  });

  it("keeps the npm download cache out of the toolchain image layers", () => {
    expect(dockerfileToolchain).toMatch(
      /^RUN --mount=type=cache,target=\/root\/\.npm,sharing=locked \\\n  npm i -g --cache \/root\/\.npm \\\n    @pro-vi\/designer@/m,
    );
  });

  it("derives stable image tags from their declared inputs", () => {
    const script = path.join(repoRoot, "scripts/container-base-tag.sh");
    const tagScript = readFileSync(script, "utf8");
    const runtimeBaseImage = `harbor.blockcast.net/docker-hub/library/node@sha256:${"c".repeat(64)}`;
    const runtimeTagFor = (base: string, aptEpoch: string) =>
      execFileSync("bash", [script, "runtime", base], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, APT_EPOCH: aptEpoch },
      }).trim();
    const runtimeTag = runtimeTagFor(runtimeBaseImage, "2026-W48");
    const changedRuntimeBaseTag = runtimeTagFor(`harbor.blockcast.net/docker-hub/library/node@sha256:${"d".repeat(64)}`, "2026-W48");
    // BLO-58805: a new ISO week must roll the tag so Debian security fixes land.
    const changedAptEpochTag = runtimeTagFor(runtimeBaseImage, "2026-W49");
    const runtimeImage = `harbor.blockcast.net/paperclip/paperclip-runtime:${runtimeTag}`;
    const ffmpegImage = `registry.blockcast.net/blockcast/pim-multicast-gateway/ffmpeg-publisher@sha256:${"a".repeat(64)}`;
    const toolchainTag = execFileSync("bash", [script, "agent-toolchain", runtimeImage, ffmpegImage], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    const changedFfmpegTag = execFileSync(
      "bash",
      [script, "agent-toolchain", runtimeImage, ffmpegImage.replace(/a/g, "b")],
      { cwd: repoRoot, encoding: "utf8" },
    ).trim();

    expect(runtimeTag).toMatch(/^runtime-[a-f0-9]{20}$/);
    expect(changedRuntimeBaseTag).not.toBe(runtimeTag);
    expect(changedAptEpochTag).not.toBe(runtimeTag);
    expect(tagScript).toContain("scripts/smoke/opencode-responses-replay.mjs");
    expect(tagScript).toContain("scripts/copy-publisher-libs.sh");
    expect(toolchainTag).toMatch(/^toolchain-[a-f0-9]{20}$/);
    expect(changedFfmpegTag).not.toBe(toolchainTag);
  });
});
