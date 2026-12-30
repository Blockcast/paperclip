import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  brokerChildEnv,
  createPublishBrokerServer,
  formatBrokerOutcomeLine,
  toSingleLogLine,
  MAX_OUTCOME_DETAIL_CHARS,
  OUTCOME_DETAIL_TRUNCATION_MARKER,
  prepareBrokeredInvocation,
  type PublishBrokerServer,
  type PublishBrokerServerOptions,
} from "./github-publish-broker.js";
import { createReviewAttestationGuardIo } from "./github-cli-egress-runtime.js";
import { redactionMarker } from "./github-egress-scrub.js";
import { callerGhRepo, runPublishBrokerClient } from "./github-publish-broker-client.js";
import {
  ClientFrameKind,
  encodeFrame,
  encodePublishBrokerRequest,
  parsePublishBrokerRequest,
  PUBLISH_BROKER_PROTOCOL_VERSIONS,
  ServerFrameKind,
} from "./github-publish-broker-protocol.js";

// PEN-4933 / PEN-3183 D1.
//
// The row asks for a test that fails if "the broker is made to emit a token
// rather than perform the publish". That is asserted two ways here, because
// neither alone is enough:
//
//  - STRUCTURALLY, by pinning the set of frames the broker can send. A broker
//    that returns a credential has to return it as SOMETHING, and the three
//    kinds below are all there are. Adding a fourth reds this.
//  - BEHAVIOURALLY, end to end over a real socket: the brokered child receives
//    a token in its environment (so the publish really is performed with
//    credentials) while the client receives only what that child wrote to its
//    own stdio — and the refusals keep the child from being one that prints it.

// Derived at runtime rather than written as a literal: a token-shaped literal
// in a blob is exactly what the egress door this change is about refuses to
// publish, and deriving it is what the repository's other fixtures do.
const TOKEN = ["gh", "s"].join("") + "_" + Buffer.from("pen4933-broker-fixture").toString("hex");

let workdir: string;
let wrapperDir: string;
let workspaceRoot: string;
let server: PublishBrokerServer | null = null;
/**
 * Everything the broker wrote to its OWN stderr, i.e. everything that reaches
 * Loki. PEN-5185 is about this array's contents, in both directions: what must
 * appear in it (an outcome per connection) and what must never (child bytes).
 */
let logged: string[] = [];

function writeFakeTool(name: string, body: string): void {
  const file = path.join(wrapperDir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(file, 0o755);
}

beforeEach(() => {
  workdir = mkdtempSync(path.join(os.tmpdir(), "broker-test-"));
  wrapperDir = path.join(workdir, "bin");
  workspaceRoot = path.join(workdir, "workspace");
  mkdirSync(wrapperDir, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  spawnSync("/usr/bin/git", ["init", "-q", workspaceRoot]);
  logged = [];
});

afterEach(async () => {
  await server?.close();
  server = null;
  rmSync(workdir, { recursive: true, force: true });
});

async function start(
  log?: (message: string) => void,
  /**
   * Override the spawn. Only needed to reach a SYNCHRONOUS spawn throw, which
   * a real `spawn` produces for ERR_INVALID_ARG_* and which no fixture binary
   * can trigger — the ENOENT path is asynchronous and is covered by deleting
   * the wrapper instead.
   */
  spawnChild?: PublishBrokerServerOptions["spawnChild"],
): Promise<string> {
  const socketPath = path.join(workdir, "broker.sock");
  server = await createPublishBrokerServer({
    socketPath,
    workspaceRoot,
    wrapperDir,
    // Production uses BROKER_PRIVATE_DIR, which is root-owned here. The point
    // of the setting is only that it is NOT the shared /tmp; see the constant.
    privateDir: path.join(workdir, "private"),
    env: { PATH: process.env.PATH, HOME: workdir, GH_TOKEN: TOKEN, GITHUB_TOKEN: TOKEN },
    log: log ?? ((message: string) => logged.push(message)),
    ...(spawnChild ? { spawnChild } : {}),
  });
  return socketPath;
}

/** A writable that appends every chunk to `sink`. */
function collect(sink: Buffer[]): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      sink.push(Buffer.from(chunk));
      callback();
    },
  });
}

async function call(socketPath: string, tool: "git" | "gh" | "github-mcp-server", argv: string[]) {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const stdin = new PassThrough();
  stdin.end();
  const code = await runPublishBrokerClient({
    socketPath,
    tool,
    argv,
    cwd: workspaceRoot,
    stdin,
    stdout: collect(stdout),
    stderr: collect(stderr),
  });
  return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
}

/**
 * Drive the socket directly, with no client library, and return everything the
 * broker sent back.
 *
 * ⚠ The `data` listener is load-bearing, not decoration. A `net.Socket` with no
 * consumer stays paused, so it never reads the broker's FIN, never emits
 * `close`, and `server.close()` in `afterEach` hangs — which reads as a broken
 * broker rather than a test that forgot to listen.
 */
async function rawExchange(socketPath: string, send: (sock: net.Socket) => void): Promise<string> {
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const sock = net.createConnection(socketPath, () => send(sock));
    sock.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    sock.on("close", () => resolve());
    sock.on("error", reject);
  });
  return Buffer.concat(chunks).toString("utf8");
}

describe("the broker performs the publish and never emits the credential", () => {
  it("has no frame kind that could carry a credential", () => {
    // Deliberately an EQUALITY. The structural guarantee is "the only thing
    // the broker can send back is the child's own stdio plus an exit status",
    // and that guarantee is only as true as this set is small.
    expect(Object.keys(ServerFrameKind).sort()).toEqual(["EXIT", "STDERR", "STDOUT"]);
    expect(Object.keys(ClientFrameKind).sort()).toEqual(["REQUEST", "STDIN", "STDIN_EOF"]);
  });

  it("versions each tool apart, so an image skew refuses only the push", () => {
    // The literals are the wire: 1 is what `master` speaks, and only `git` changed since.
    expect(PUBLISH_BROKER_PROTOCOL_VERSIONS).toEqual({ git: 2, gh: 1, "github-mcp-server": 1 });
    for (const [tool, v] of Object.entries(PUBLISH_BROKER_PROTOCOL_VERSIONS)) {
      const request = { tool: tool as keyof typeof PUBLISH_BROKER_PROTOCOL_VERSIONS, argv: [], cwd: "/w" };
      const sent = encodePublishBrokerRequest(request).subarray(5);
      expect(JSON.parse(sent.toString("utf8")).v).toBe(v);
      expect(parsePublishBrokerRequest(sent).v).toBe(v);
      const skewed = Buffer.from(JSON.stringify({ ...request, v: v === 1 ? 2 : 1 }));
      expect(() => parsePublishBrokerRequest(skewed)).toThrow("unsupported protocol version");
    }
  });

  it("gives the brokered child a token and the caller none", () => {
    const env = brokerChildEnv({ GH_TOKEN: TOKEN, PATH: "/usr/bin", PAPERCLIP_GITHUB_BROKER_SOCKET: "/s" }, {});
    expect(env.GH_TOKEN).toBe(TOKEN);
    // Cleared so a child cannot dial the broker from inside the broker.
    expect(env.PAPERCLIP_GITHUB_BROKER_SOCKET).toBeUndefined();
    expect(env.PAPERCLIP_GITHUB_BROKER_ROLE).toBe("server");
    // Nothing from the CALLER is here: the request carries no environment at
    // all, so this is an allowlist over the BROKER's own environment.
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("runs the shipped wrapper, never a path the request chose", () => {
    const prepared = prepareBrokeredInvocation({
      request: { v: PUBLISH_BROKER_PROTOCOL_VERSIONS.git, tool: "git", argv: ["push"], cwd: workspaceRoot },
      workspaceRoot,
      wrapperDir,
      env: {},
      realpath: (p) => p,
      privateDir: path.join(workdir, "private"),
    });
    expect(prepared.command).toBe(path.join(wrapperDir, "git"));
    expect(prepared.argv).toContain("protocol.allow=never");
    expect(prepared.env.GIT_DIR).toBe(prepared.cwd);
    prepared.cleanup();
  });

  it("bounds the directory walks a request's -C options cause", () => {
    let walks = 0;
    const prepare = (chdirs: number) => () =>
      prepareBrokeredInvocation({
        request: {
          v: PUBLISH_BROKER_PROTOCOL_VERSIONS.git,
          tool: "git",
          argv: [...Array<string[]>(chdirs).fill(["-C", "."]).flat(), "push"],
          cwd: workspaceRoot,
        },
        workspaceRoot,
        wrapperDir,
        env: {},
        realpath: (p) => {
          walks += 1;
          return path.resolve(p);
        },
        privateDir: path.join(workdir, "private"),
      });
    expect(prepare(100_000)).toThrow(/too many `-C` options/);
    // The request's own `cwd` and the root.
    expect(walks).toBe(2);
    expect(prepare(17)).toThrow(/too many `-C` options/);
    prepare(16)().cleanup();
  });

  const git = (argv: string[], cwd: string, realpath?: (p: string) => string) => () =>
    prepareBrokeredInvocation({
      request: { v: PUBLISH_BROKER_PROTOCOL_VERSIONS.git, tool: "git", argv, cwd },
      workspaceRoot,
      wrapperDir,
      env: {},
      realpath,
      privateDir: path.join(workdir, "private"),
    });

  it("refuses an oversized cwd or -C value before resolving it", () => {
    const walked: number[] = [];
    const realpath = (p: string) => {
      walked.push(p.length);
      return path.resolve(p);
    };
    const long = "x/../".repeat(100_000);
    expect(git(["push"], `${workspaceRoot}/${long}`, realpath)).toThrow(/working directory of 4096 bytes or more/);
    expect(git(["-C", long, "push"], workspaceRoot, realpath)).toThrow(/working directory of 4096 bytes or more/);
    expect(Math.max(...walked)).toBeLessThan(4096);
  });

  it("charges cwd and -C walks through links to the lookup budget", () => {
    // Short paths that are long to walk: a deep directory and a chain of links with long targets.
    const deep = path.join(workspaceRoot, ...Array<string>(300).fill("d"));
    mkdirSync(path.join(deep, "x"), { recursive: true });
    for (let i = 0; i < 39; i += 1) symlinkSync(`${"x/../".repeat(180)}l${i + 1}`, path.join(deep, `l${i}`));
    mkdirSync(path.join(deep, "l39"));
    // One walk of the chain fits the budget.
    git(["push"], `${deep}/l0`)().cleanup();
    expect(git([...Array<string[]>(16).fill(["-C", "../l0"]).flat(), "push"], `${deep}/l0`)).toThrow(
      /too many filesystem lookups/,
    );
    // Real filesystem walks: 13-27s when green, past the package's 30s on a loaded runner.
  }, 120_000);

  it.each(["git", "gh"] as const)("gives each %s run its own empty HOME and removes it", (tool) => {
    const privateDir = path.join(workdir, "private");
    const prepare = () =>
      prepareBrokeredInvocation({
        request: { v: PUBLISH_BROKER_PROTOCOL_VERSIONS[tool], tool, argv: tool === "git" ? ["push"] : ["pr", "list"], cwd: workspaceRoot },
        workspaceRoot,
        wrapperDir,
        env: {},
        realpath: (p) => p,
        privateDir,
      });
    const [first, second] = [prepare(), prepare()];
    const home = first.env.HOME!;
    expect(path.dirname(home)).toBe(privateDir);
    expect(second.env.HOME).not.toBe(home);
    expect(readdirSync(home)).toEqual([]);
    first.cleanup();
    second.cleanup();
    expect(readdirSync(privateDir)).toEqual([]);
  });

  it("gives gh a fresh config directory, so no alias survives an invocation", () => {
    const made: string[] = [];
    const prepared = prepareBrokeredInvocation({
      request: { v: PUBLISH_BROKER_PROTOCOL_VERSIONS.gh, tool: "gh", argv: ["pr", "list"], cwd: workspaceRoot },
      workspaceRoot,
      wrapperDir,
      env: {},
      realpath: (p) => p,
      makeTempDir: () => {
        const dir = path.join(workdir, `gh-config-${made.length}`);
        made.push(dir);
        return dir;
      },
    });
    expect(prepared.env.GH_CONFIG_DIR).toBe(made[0]);
  });

  // BLO-65680: a checkout owned by the child's own uid is one git's ownership check accepts.
  it("gives gh no git, so nothing a repository's config names runs", () => {
    const ran = path.join(workdir, "ran");
    spawnSync("/usr/bin/git", ["-C", workspaceRoot, "config", "core.fsmonitor", `touch '${ran}'; false`]);
    const { env } = prepareBrokeredInvocation({
      request: { v: PUBLISH_BROKER_PROTOCOL_VERSIONS.gh, tool: "gh", argv: ["pr", "list"], cwd: workspaceRoot },
      workspaceRoot,
      wrapperDir,
      env: { PATH: process.env.PATH },
      makeTempDir: () => path.join(workdir, "gh-config"),
    });
    const git = (childEnv: NodeJS.ProcessEnv, ...args: string[]) =>
      spawnSync("/usr/bin/git", args, { cwd: workspaceRoot, env: { ...childEnv, GIT_ALLOW_PROTOCOL: "file" } });

    for (const args of [["status"], ["remote", "-v"], ["init", "-q", "made"], ["clone", "-q", ".", "copy"]]) {
      const result = git(env, ...args);
      expect(result.status, args.join(" ")).toBe(128);
      expect(result.stderr.toString()).toContain("runs no git under gh");
    }
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(path.join(workspaceRoot, "made"))).toBe(false);
    expect(existsSync(path.join(workspaceRoot, "copy"))).toBe(false);

    // Control: the same config does run a program once git is allowed to read it.
    git({ PATH: process.env.PATH, HOME: workdir }, "status");
    expect(existsSync(ran)).toBe(true);
  });

  // BLO-64847: the broker's uid does not own the checkout, so `gh` there cannot ask git which repository it is.
  it("tells gh the repository and never asks git to trust the checkout", () => {
    const envFor = (tool: "git" | "gh") =>
      prepareBrokeredInvocation({
        request: { v: PUBLISH_BROKER_PROTOCOL_VERSIONS[tool], tool, argv: tool === "gh" ? ["pr", "review", "1"] : ["push"], cwd: workspaceRoot, repo: "acme/widget" },
        workspaceRoot,
        wrapperDir,
        env: {},
        realpath: (p) => p,
        makeTempDir: () => path.join(workdir, "gh-config"),
        privateDir: path.join(workdir, "private"),
      }).env;
    expect(envFor("gh").GH_REPO).toBe("acme/widget");
    expect(Object.values(envFor("gh"))).not.toContain("safe.directory");
    expect(envFor("git").GH_REPO).toBeUndefined();
  });

  it.each(["evil.example/acme/widget", "https://evil.example/w", "widget", ""])("refuses %j as a repository", (repo) => {
    const frame = encodePublishBrokerRequest({ tool: "gh", argv: [], cwd: "/w", repo });
    expect(() => parsePublishBrokerRequest(frame.subarray(5))).toThrow("owner/name");
  });

  it("resolves the caller's repository the way gh would", () => {
    const checkout = path.join(workdir, "checkout");
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      // In a brokered pod the `git` wrapper on PATH needs it.
      PAPERCLIP_GITHUB_BROKER_SOCKET: process.env.PAPERCLIP_GITHUB_BROKER_SOCKET,
    };
    const git = (...args: string[]) => spawnSync("git", ["-C", checkout, ...args], { env });
    spawnSync("git", ["init", "-q", checkout], { env });
    expect(callerGhRepo(checkout, env)).toBeUndefined();

    git("remote", "add", "fork", "git@github.com:me/fork.git");
    git("remote", "add", "elsewhere", "https://evil.example/github.com/x");
    expect(callerGhRepo(checkout, env)).toBe("me/fork");
    git("remote", "add", "origin", "https://someone@github.com/acme/widget.git");
    expect(callerGhRepo(checkout, env)).toBe("acme/widget");
    git("remote", "add", "upstream", "ssh://git@github.com/acme/up");
    expect(callerGhRepo(checkout, env)).toBe("acme/up");
    git("config", "remote.origin.gh-resolved", "base");
    expect(callerGhRepo(checkout, env)).toBe("acme/widget");
    git("config", "remote.origin.gh-resolved", "acme/chosen");
    expect(callerGhRepo(checkout, env)).toBe("acme/chosen");

    for (const value of ["github.com/a/b", "https://github.com/a/b.git", "git@github.com:a/b"]) {
      expect(callerGhRepo(checkout, { ...env, GH_REPO: value })).toBe("a/b");
    }
    expect(callerGhRepo(checkout, { ...env, GH_REPO: "ghe.example/a/b" })).toBeUndefined();
  });

  it.each([
    ["https://www.github.com/acme/widget", "acme/widget"],
    ["ssh://git@ssh.github.com:443/acme/widget", "acme/widget"],
    ["git://github.com/acme/widget.git", "acme/widget"],
    ["git+https://github.com/acme/widget", "acme/widget"],
    // May be an SSH alias of github.com: guessing `origin` could write to the wrong repository.
    ["work:acme/widget", undefined],
    ["ssh://git@gh-alias/acme/widget", undefined],
    ["https://ssh.github.com/acme/widget", "me/fork"],
    ["/srv/mirror.git", "me/fork"],
    ["https://me@corp.com@github.com/acme/widget", "acme/widget"],
    ["https://github.com/acme/widget//", "acme/widget"],
    ["g:acme/widget", undefined],
    // A repository on another host drops the remote, push URL included.
    ["https://gitlab.com/x/y", "me/fork", "https://github.com/acme/widget"],
    ["git@gitlab.com:x/y", "me/fork", "https://github.com/acme/widget"],
    ["git@bitbucket.org:x/y", "me/fork"],
    ["git@ssh.dev.azure.com:v3/org/project/repo", "me/fork"],
    // No repository in the fetch URL, so the push URL counts.
    ["file:/srv/mirror.git", "acme/widget", "https://github.com/acme/widget"],
    ["https://gitlab.com/group/sub/repo", "acme/widget", "https://github.com/acme/widget"],
  ])("with upstream at %s resolves %s", (url, expected, pushUrl?: string) => {
    const checkout = path.join(workdir, "checkout");
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      PAPERCLIP_GITHUB_BROKER_SOCKET: process.env.PAPERCLIP_GITHUB_BROKER_SOCKET,
    };
    const git = (...args: string[]) => spawnSync("git", ["-C", checkout, ...args], { env });
    spawnSync("git", ["init", "-q", checkout], { env });
    git("remote", "add", "origin", "https://github.com/me/fork");
    git("remote", "add", "upstream", url);
    if (pushUrl) git("remote", "set-url", "--push", "upstream", pushUrl);
    expect(callerGhRepo(checkout, env)).toBe(expected);
  });

  it("falls back to the push URL, and orders gh-resolved remotes by name like gh", () => {
    const checkout = path.join(workdir, "checkout");
    writeFakeTool("ssh", '[ "$2" = work ] && echo "hostname github.com" || echo "hostname $2"');
    const env = {
      PATH: `${wrapperDir}:${process.env.PATH}`,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      PAPERCLIP_GITHUB_BROKER_SOCKET: process.env.PAPERCLIP_GITHUB_BROKER_SOCKET,
    };
    const git = (...args: string[]) => spawnSync("git", ["-C", checkout, ...args], { env });
    spawnSync("git", ["init", "-q", checkout], { env });
    git("remote", "add", "origin", "/srv/mirror.git");
    git("remote", "set-url", "--push", "origin", "https://github.com/acme/widget");
    expect(callerGhRepo(checkout, env)).toBe("acme/widget");
    git("remote", "add", "aaa", "https://github.com/acme/aaa");
    git("config", "remote.aaa.gh-resolved", "base");
    git("config", "remote.origin.gh-resolved", "base");
    expect(callerGhRepo(checkout, env)).toBe("acme/widget");
    git("remote", "add", "upstream", "work:acme/aliased");
    git("config", "remote.upstream.gh-resolved", "acme/chosen");
    expect(callerGhRepo(checkout, env)).toBe("acme/chosen");
    // A host that is not github.com: the name alone would point the write at github.com.
    git("remote", "set-url", "upstream", "git@codeberg.org:acme/aliased");
    expect(callerGhRepo(checkout, env)).toBeUndefined();
    // The last push URL wins, as in `gh`.
    git("config", "--unset", "remote.upstream.gh-resolved");
    git("remote", "remove", "upstream");
    git("remote", "set-url", "--add", "--push", "origin", "/srv/other.git");
    expect(callerGhRepo(checkout, env)).toBe("acme/aaa");
  });

  it("gives the review guard the same repository for a URL-form GH_REPO", async () => {
    vi.stubEnv("GH_REPO", "https://github.com/acme/widget");
    try {
      await expect(createReviewAttestationGuardIo("/bin/false").resolveDefaultRepo()).resolves.toBe("acme/widget");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resolves nothing when a git lookup fails", () => {
    writeFakeTool("git", `[ "$1" = remote ] || exit 128\nprintf 'origin\\thttps://github.com/acme/widget (fetch)\\n'`);
    expect(callerGhRepo(workdir, { PATH: `${wrapperDir}:${process.env.PATH}` })).toBeUndefined();
  });

  it("end to end: the child publishes with the token, the caller sees only its output", async () => {
    // Stands in for the real `git` wrapper. It proves the child HAS the
    // credential (so the publish is really performed with one) without the
    // broker ever sending the credential itself.
    writeFakeTool("git", 'if [ -n "$GH_TOKEN" ]; then echo "authenticated"; else echo "no credential"; fi; echo "argv: $*"');
    const socketPath = await start();
    // The brokered push IS the unit under test, and the child it reaches is
    // the `writeFakeTool("git", ...)` shell script in a temp dir above — not
    // git, and not a remote. PEN-4933 / PEN-3183 D1.
    // paperclip:allow-git-push: brokered push under test; the child is a fake tool, not git.
    const result = await call(socketPath, "git", ["push", "origin", "HEAD"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("authenticated");
    expect(result.stdout).toContain("push origin HEAD");
    // The token value itself never crosses the socket.
    expect(result.stdout).not.toContain(TOKEN);
    expect(result.stderr).not.toContain(TOKEN);
  });

  it("end to end: relays stdin, stdout and a non-zero exit", async () => {
    writeFakeTool("gh", 'cat; echo "on stderr" >&2; exit 7');
    const socketPath = await start();
    const stdout: Buffer[] = [];
    const stdin = new PassThrough();
    stdin.write("body text");
    stdin.end();
    const code = await runPublishBrokerClient({
      socketPath,
      tool: "gh",
      argv: ["pr", "comment"],
      cwd: workspaceRoot,
      stdin,
      stdout: collect(stdout),
      stderr: collect([]),
    });
    expect(code).toBe(7);
    expect(Buffer.concat(stdout).toString("utf8")).toBe("body text");
  });

  it("survives a tool that closes its input while it is still arriving", async () => {
    // Still running: once a tool has exited, Node drops the pipe without an error.
    writeFakeTool("gh", "exec 0<&-; sleep 1");
    const socketPath = await start();
    const stdin = new PassThrough();
    stdin.end(Buffer.alloc(8 * 1024 * 1024));
    const run = runPublishBrokerClient({
      socketPath,
      tool: "gh",
      argv: ["pr", "comment"],
      cwd: workspaceRoot,
      stdin,
      stdout: collect([]),
      stderr: collect([]),
    });
    await expect(run).resolves.toBe(0);
  });

  it("end to end: refuses `git credential fill`, the shortest route back to the token", async () => {
    writeFakeTool("git", 'echo "SHOULD NOT RUN: $*"');
    const socketPath = await start();
    const result = await call(socketPath, "git", ["credential", "fill"]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain("SHOULD NOT RUN");
    expect(result.stderr).toMatch(/performs pushes/);
  });

  it("end to end: refuses `gh auth token`", async () => {
    writeFakeTool("gh", 'echo "$GH_TOKEN"');
    const socketPath = await start();
    const result = await call(socketPath, "gh", ["auth", "token"]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).not.toContain(TOKEN);
    expect(result.stderr).toMatch(/refusing `gh auth`/);
  });

  it("end to end: refuses a working directory outside the workspace", async () => {
    writeFakeTool("git", "echo ran");
    const socketPath = await start();
    const stderr: Buffer[] = [];
    const stdin = new PassThrough();
    stdin.end();
    const code = await runPublishBrokerClient({
      socketPath,
      tool: "git",
      argv: ["push"],
      cwd: wrapperDir, // inside the broker's reach, outside the workspace
      stdin,
      stdout: collect([]),
      stderr: collect(stderr),
    });
    expect(code).not.toBe(0);
    expect(Buffer.concat(stderr).toString("utf8")).toMatch(/outside the shared workspace/);
  });

  it("end to end: does not print a credential-shaped file name in a refusal", async () => {
    writeFakeTool("gh", "echo ran");
    const socketPath = await start();
    const name = ["ghp", "S7kq2Vt9Lm4Xb8Nd3Wp6Zc1Yr5Hj0TgAbCd"].join("_");
    const result = await call(socketPath, "gh", ["pr", "comment", "1", "--body-file", `/proc/self/${name}.md`]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/goes through \/proc/);
    expect(result.stderr).not.toContain(name);
  });
});

describe("a brokered review attestation is checked by the side holding the credential (BLO-64617)", () => {
  const head = "a".repeat(40);
  const runtime = fileURLToPath(new URL("./github-cli-egress-runtime.ts", import.meta.url));
  const tsx = pathToFileURL(
    path.join(path.dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/loader.mjs"),
  ).href;

  // The agent container as deployed: a `gh` with nothing to authenticate with,
  // in front of a broker whose own `gh` can look the commit up.
  async function submitReview(attested: string, checkout?: string) {
    const posted = path.join(workdir, "posted");
    writeFakeTool(
      "gh-credentialled",
      `case "$1 $2" in
  "api repos/acme/widget/commits/${head}") echo ${head} ;;
  api\\ *) echo "gh: No commit found for SHA (HTTP 422)" >&2; exit 1 ;;
  *) printf %s "$GH_REPO" > "${posted}" ;;
esac`,
    );
    writeFakeTool("gh-anonymous", 'echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4');
    writeFakeTool("gh", `exec "${process.execPath}" --import "${tsx}" "${runtime}" "${wrapperDir}/gh-credentialled" "$@"`);
    const socketPath = path.join(workdir, "review.sock");
    server = await createPublishBrokerServer({
      socketPath,
      workspaceRoot: checkout ?? process.cwd(),
      wrapperDir,
      privateDir: path.join(workdir, "private"),
      env: { PATH: process.env.PATH },
      log: () => {},
    });

    const repoFlag = checkout ? [] : ["--repo", "acme/widget"];
    const argv = ["pr", "review", "1", ...repoFlag, "--comment", "--body", `Reviewed head: ${attested}`];
    const agent = spawn(
      process.execPath,
      ["--import", tsx, runtime, path.join(wrapperDir, "gh-anonymous"), ...argv],
      { cwd: checkout, env: { PATH: process.env.PATH, PAPERCLIP_GITHUB_BROKER_SOCKET: socketPath }, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    agent.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await new Promise<number | null>((done) => agent.on("close", done));
    return { code, stderr, posted: existsSync(posted) };
  }

  it("posts a review whose head is a commit of the PR's repo", async () => {
    expect(await submitReview(head)).toEqual({ code: 0, stderr: "", posted: true });
  });

  it("posts a review without --repo from the agent's checkout", async () => {
    const checkout = path.join(workdir, "checkout");
    spawnSync("git", ["init", "-q", checkout]);
    spawnSync("git", ["-C", checkout, "remote", "add", "origin", "https://github.com/acme/widget"]);
    expect(await submitReview(head, checkout)).toEqual({ code: 0, stderr: "", posted: true });
    expect(readFileSync(path.join(workdir, "posted"), "utf8")).toBe("acme/widget");
  });

  it.each([
    ["names no commit in the repo", "b".repeat(40), "unreachable-attestation"],
    ["is not a SHA", "abc123", "malformed-attestation"],
  ])("still refuses a head that %s", async (_label, attested, reason) => {
    const result = await submitReview(attested);
    expect(result).toMatchObject({ code: 65, posted: false });
    expect(result.stderr).toContain(reason);
  });
});

// PEN-5185. The broker used to report every publish OUTCOME to the socket and
// write only its INPUTS to its own stderr, so §5.3's category (c) — child
// non-zero exits — was not quiet but structurally absent, along with spawn
// failures and the four protocol refusals.
//
// Each `it` below pins ONE clause of that fix. They are deliberately not folded
// together: a guard added without its own fixture passes the whole suite, and
// the point of this change is that a missing line is invisible.
describe("the broker's own stderr records how every connection ended", () => {
  /** Outcome lines only — the accept line is the denominator, not an outcome. */
  const outcomes = () => logged.filter((line) => /: (exit|spawn-failed|refused) /.test(line));

  describe("formatBrokerOutcomeLine", () => {
    it("names the outcome, the tool and the code", () => {
      expect(formatBrokerOutcomeLine({ outcome: "exit", tool: "git", code: 3 })).toBe(
        "paperclip-github-broker: exit git code=3",
      );
    });

    it("separates a refusal from a child exit that returned the same code", () => {
      // `refuse` defaults to 64 and a child may genuinely exit 64, so the code
      // cannot be the discriminator. The verb is.
      const refused = formatBrokerOutcomeLine({ outcome: "refused", tool: "gh", code: 64 });
      const exited = formatBrokerOutcomeLine({ outcome: "exit", tool: "gh", code: 64 });
      expect(refused).not.toBe(exited);
      expect(refused.startsWith("paperclip-github-broker: refused ")).toBe(true);
      expect(exited.startsWith("paperclip-github-broker: exit ")).toBe(true);
    });

    it("writes `-` for the tool when the connection was refused before a request parsed", () => {
      expect(formatBrokerOutcomeLine({ outcome: "refused", tool: null, code: 64 })).toBe(
        "paperclip-github-broker: refused - code=64",
      );
    });

    it("scrubs a credential out of the refusal detail before it reaches Loki", () => {
      // Several refusals interpolate caller argv, and the broker's stderr
      // outlives the pod. Derived, not a literal: a token-shaped literal in a
      // test file is what the egress door itself refuses to publish.
      const secret = ["gh", "p"].join("") + "_" + "A".repeat(36);
      const line = formatBrokerOutcomeLine({
        outcome: "refused",
        tool: "git",
        code: 64,
        detail: `refusing a push that sets git config itself (\`-c credential.helper=!f(){ echo ${secret}; }\`)`,
      });
      expect(line).not.toContain(secret);
      expect(line).toContain("paperclip-github-broker: refused git code=64");
    });

    it("collapses a detail to one physical line, so the partition can count lines", () => {
      const line = formatBrokerOutcomeLine({
        outcome: "refused",
        tool: "gh",
        code: 64,
        detail: "refusing this\nand also\n\nthat",
      });
      expect(line).not.toContain("\n");
      expect(line).toContain("detail=refusing this and also that");
    });

    it("omits the detail field entirely rather than emitting an empty one", () => {
      expect(formatBrokerOutcomeLine({ outcome: "exit", tool: "git", code: 0 })).not.toContain("detail=");
      expect(formatBrokerOutcomeLine({ outcome: "exit", tool: "git", code: 0, detail: "" })).not.toContain("detail=");
      // Whitespace-only too: the emptiness test is on the SCRUBBED text, and a
      // bare `detail=` would be an uncategorisable field rather than an absent
      // one. Testing `""` alone leaves this unpinned.
      expect(formatBrokerOutcomeLine({ outcome: "exit", tool: "git", code: 0, detail: " \n\t " })).not.toContain(
        "detail=",
      );
    });
  });

  it("(c) logs a child's non-zero exit — the category that was structurally absent", async () => {
    writeFakeTool("gh", "exit 7");
    const socketPath = await start();
    expect((await call(socketPath, "gh", ["pr", "list"])).code).toBe(7);
    expect(outcomes()).toEqual(["paperclip-github-broker: exit gh code=7"]);
  });

  it("(c) logs a child's zero exit too, so the panel has a denominator of outcomes", async () => {
    writeFakeTool("git", "echo ok");
    const socketPath = await start();
    // paperclip:allow-git-push: brokered push under test; the child is a fake tool, not git.
    expect((await call(socketPath, "git", ["push"])).code).toBe(0);
    expect(outcomes()).toEqual(["paperclip-github-broker: exit git code=0"]);
  });

  it("logs a spawn failure as its own class, not as an exit of 1", async () => {
    // No tool written, so exec fails: the tool never ran. Counting this as a
    // child exit would overstate (c) and hide a class §5.3 does not name.
    const socketPath = await start();
    expect((await call(socketPath, "gh", ["pr", "list"])).code).not.toBe(0);
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toContain("paperclip-github-broker: spawn-failed gh code=1");
    expect(outcomes()[0]).toContain("ENOENT");
    expect(outcomes()[0]).not.toContain("exit gh");
  });

  it("(b) logs a policy refusal exactly once — collapsed, not double-logged", async () => {
    writeFakeTool("gh", `echo "$GH_TOKEN"`);
    const socketPath = await start();
    expect((await call(socketPath, "gh", ["auth", "token"])).code).not.toBe(0);
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toContain("paperclip-github-broker: refused gh code=64");
    expect(outcomes()[0]).toContain("refusing `gh auth`");
    // The pre-PEN-5185 handler logged the message AND refused, so a refusal was
    // two Loki lines against one socket frame and no partition could balance.
    expect(logged.filter((l) => l.includes("refusing `gh auth`"))).toHaveLength(1);
  });

  // Assembled at runtime, so no key-shaped literal sits in the source.
  const keyShaped = ["gh", `p_${"Ab1c".repeat(10)}`].join("");

  it("keeps a key-shaped directory name out of the accept line", async () => {
    writeFakeTool("git", "exit 0");
    const socketPath = await start();
    const cwd = path.join(workspaceRoot, keyShaped);
    mkdirSync(cwd, { recursive: true });
    const stdin = new PassThrough();
    stdin.end();
    // paperclip:allow-git-push: brokered push under test; the child is a fake tool, not git.
    await runPublishBrokerClient({ socketPath, tool: "git", argv: ["push"], cwd, stdin, stdout: collect([]), stderr: collect([]) });
    const accept = logged.find((l) => l.startsWith("paperclip-github-broker: git in "));
    expect(accept).toBe(`paperclip-github-broker: git in ${path.join(workspaceRoot, redactionMarker("vendor-key"))}`);
  });

  it("redacts a key joined to a short flag in a refusal that quotes the argument", async () => {
    writeFakeTool("gh", "exit 0");
    const socketPath = await start();
    symlinkSync("/etc/hostname", path.join(workspaceRoot, keyShaped));
    const { code, stderr } = await call(socketPath, "gh", ["issue", "comment", "1", `-F${keyShaped}`]);
    expect(code).toBe(64);
    expect(stderr).toContain(`-F${redactionMarker("vendor-key")}`);
    expect(stderr).not.toContain(keyShaped);
    expect(outcomes()[0]).toContain(`-F${redactionMarker("vendor-key")}`);
    expect(logged.join("\n")).not.toContain(keyShaped);
  });

  it("(b) logs a PROTOCOL refusal — reached from call sites that never touched the policy module", async () => {
    const socketPath = await start();
    // Raw socket: the client always sends a well-formed REQUEST first, so this
    // half of (b) is unreachable through it. That is exactly why it was dark.
    const received = await rawExchange(socketPath, (sock) =>
      sock.write(encodeFrame(ClientFrameKind.STDIN, "stdin with no request")),
    );
    // The agent's copy is unchanged — this adds a log line, it does not move
    // the diagnostic off the socket.
    expect(received).toContain("stdin arrived before a request");
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toContain("paperclip-github-broker: refused - code=64");
    expect(outcomes()[0]).toContain("stdin arrived before a request");
  });

  it("(b) logs a second request on one connection, with the tool it already had", async () => {
    writeFakeTool("git", "echo ok");
    const socketPath = await start();
    // Already a complete frame -- do NOT wrap it in `encodeFrame` again, or the
    // broker refuses the first one as invalid JSON and this never reaches the
    // second-request branch at all.
    const request = encodePublishBrokerRequest({ tool: "git", argv: ["push"], cwd: workspaceRoot });
    const received = await rawExchange(socketPath, (sock) => {
      sock.write(request);
      sock.write(request);
    });
    expect(received).toContain("one publish per connection");
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toContain("paperclip-github-broker: refused git code=64");
    expect(outcomes()[0]).toContain("one publish per connection");
  });

  it("⛔ never writes the child's bytes to its own stderr, in any outcome", async () => {
    // The one way to get this change wrong. The broker's stderr reaches Loki,
    // which outlives `ttlSecondsAfterFinished: 300`, so teeing `git`/`gh`
    // output here would make a push URL's embedded token durable. Derived, not
    // a literal, for the same reason as TOKEN above.
    const leak = ["gh", "p"].join("") + "_" + Buffer.from("pen5185-child-stderr").toString("hex");
    // Assembled from fragments, and the scheme-and-userinfo prefix is split
    // across two of them on purpose. A contiguous remote URL carrying inline
    // credentials, written as one literal in this blob, is refused by the push
    // door itself under `credentialed-uri` — which is the same judgement this
    // test asserts the broker makes about its own log. (Describing the shape
    // in prose here trips it too; this comment is on its second wording.)
    const leakyRemote = ["https:/", "/x:", leak, "@github.com/o/r"].join("");
    writeFakeTool("gh", `echo "remote: ${leakyRemote}" >&2; exit 128`);
    const socketPath = await start();
    const result = await call(socketPath, "gh", ["pr", "list"]);
    // The agent still gets it: this is a diagnostic, and the socket never
    // leaves the pod.
    expect(result.stderr).toContain(leak);
    // Loki does not.
    expect(logged.join("\n")).not.toContain(leak);
    expect(logged.join("\n")).not.toContain("remote:");
    expect(outcomes()).toEqual(["paperclip-github-broker: exit gh code=128"]);
  });

  it("writes exactly one outcome line per connection, never two", async () => {
    writeFakeTool("gh", "exit 3");
    const socketPath = await start();
    await call(socketPath, "gh", ["pr", "list"]);
    await call(socketPath, "gh", ["pr", "list"]);
    expect(outcomes()).toEqual([
      "paperclip-github-broker: exit gh code=3",
      "paperclip-github-broker: exit gh code=3",
    ]);
    // Two accepts, two outcomes: the partition balances.
    expect(logged.filter((l) => /: gh in \//.test(l))).toHaveLength(2);
  });

  describe("the accept line and the outcome line balance", () => {
    /** Accept lines only — the denominator §5.3 tells a reader to compare. */
    const accepts = () => logged.filter((line) => /: (git|gh|github-mcp-server) in \//.test(line));

    it("logs no accept when spawn throws SYNCHRONOUSLY, because a refusal answers it", async () => {
      // Node throws ERR_INVALID_ARG_* synchronously from `spawn`, which unwinds
      // into the handler's catch -> refuse -> a `refused` outcome. Refusals are
      // excluded from the outcome sum, so an accept logged BEFORE the spawn
      // would leave an accept with no countable outcome and the report would
      // say "the broker died mid-publish" about a malformed request.
      writeFakeTool("git", "exit 0");
      const socketPath = await start(undefined, () => {
        throw new TypeError("ERR_INVALID_ARG_TYPE: synthetic synchronous spawn failure");
      });
      // paperclip:allow-git-push: brokered push under test; the child is a fake tool, not git.
      await call(socketPath, "git", ["push"]).catch(() => undefined);

      expect(accepts()).toHaveLength(0);
      const outs = outcomes();
      expect(outs).toHaveLength(1);
      expect(outs[0]).toMatch(/: refused /);
      expect(readdirSync(path.join(workdir, "private"))).toEqual([]);
      // 0 accepts, 0 countable outcomes (a refusal is not one) -> balanced.
    });

    it("logs an accept when spawn fails ASYNCHRONOUSLY, because spawn-failed answers it", async () => {
      // ENOENT arrives on child.on("error") AFTER spawn returns, so the accept
      // is real and `spawn-failed` is its countable outcome.
      writeFakeTool("git", "exit 0");
      const socketPath = await start();
      rmSync(path.join(wrapperDir, "git"), { force: true });
      // paperclip:allow-git-push: brokered push under test; the child is a fake tool, not git.
      await call(socketPath, "git", ["push"]).catch(() => undefined);

      expect(accepts()).toHaveLength(1);
      const outs = outcomes();
      expect(outs).toHaveLength(1);
      expect(outs[0]).toMatch(/: spawn-failed /);
    });

    it("logs one accept and one exit for an ordinary publish", async () => {
      writeFakeTool("git", "exit 0");
      const socketPath = await start();
      // paperclip:allow-git-push: brokered push under test; the child is a fake tool, not git.
      await call(socketPath, "git", ["push"]);
      expect(accepts()).toHaveLength(1);
      expect(outcomes()).toEqual(["paperclip-github-broker: exit git code=0"]);
    });
  });

  describe("an agent cannot forge a second log line", () => {
    // The accept line interpolates `cwd`, which the agent chose and which may
    // legitimately contain a newline. Once outcome lines became the durable
    // record of publish outcomes, an injected line was a forged OUTCOME --
    // from exactly the principal this boundary exists to constrain.
    // ⚠ `code=99`, not `code=0`. The fake `git` below really does exit 0, so a
    // forged payload of `exit git code=0` would be byte-identical to the
    // genuine outcome line and the assertion would catch the broker telling
    // the truth. 99 is a code nothing in this test can legitimately produce.
    const forged = "paperclip-github-broker: exit git code=99";

    it("collapses CR, LF and the unicode line separators", () => {
      expect(toSingleLogLine(`a\nb`)).toBe("a b");
      expect(toSingleLogLine(`a\r\nb`)).toBe("a b");
      expect(toSingleLogLine(`a\rb`)).toBe("a b");
      expect(toSingleLogLine(`a\u2028b`)).toBe("a b");
      expect(toSingleLogLine(`a\u2029b`)).toBe("a b");
      // A run collapses to ONE space, so a flood cannot pad a line either.
      expect(toSingleLogLine(`a\n\n\r\nb`)).toBe("a b");
    });

    it("leaves a line with no terminator untouched", () => {
      const clean = "paperclip-github-broker: git in /paperclip/work/repo";
      expect(toSingleLogLine(clean)).toBe(clean);
    });

    it("emits ONE physical line per log call when cwd carries a forged outcome", async () => {
      // A real directory, really named with a newline. The policy layer
      // resolves and confines it; it is INSIDE the workspace, so it is
      // accepted -- which is the point. The guard is not the confinement.
      const evil = path.join(workspaceRoot, `repo\n${forged}`);
      mkdirSync(evil, { recursive: true });
      writeFakeTool("git", "exit 0");
      const socketPath = await start();
      const stdin = new PassThrough();
      stdin.end();
      await runPublishBrokerClient({
        socketPath,
        tool: "git",
        argv: ["push"],
        cwd: evil,
        stdin,
        stdout: collect([]),
        stderr: collect([]),
      }).catch(() => undefined);

      expect(logged.length).toBeGreaterThan(0);
      for (const line of logged) {
        expect(line.includes("\n")).toBe(false);
        expect(line.includes("\r")).toBe(false);
      }
      // Without the guard the accept line would have split in two and the
      // second half would be an outcome line nobody wrote. Count the way a
      // Loki matcher does -- ANCHORED at the start of a physical line.
      const asLoki = logged.flatMap((line) => line.split(/\r?\n/));
      expect(asLoki).toHaveLength(logged.length); // nothing split
      expect(asLoki.filter((line) => line.startsWith(forged))).toHaveLength(0);
      // Exactly one real outcome, and it is the genuine exit 0.
      const realOutcomes = asLoki.filter((line) => /^paperclip-github-broker: (exit|spawn-failed|refused) /.test(line));
      expect(realOutcomes).toHaveLength(1);
      expect(realOutcomes[0]).toBe("paperclip-github-broker: exit git code=0");
    });

    it("applies the guard to a caller-supplied log, not only the default", async () => {
      // The guard sits where `log` is built, so a caller's own function is
      // wrapped too. If it ever moved to the call sites, this fails.
      const seen: string[] = [];
      const evil = path.join(workspaceRoot, `other\n${forged}`);
      mkdirSync(evil, { recursive: true });
      writeFakeTool("git", "exit 0");
      const socketPath = await start((message) => void seen.push(message));
      const stdin = new PassThrough();
      stdin.end();
      await runPublishBrokerClient({
        socketPath,
        tool: "git",
        argv: ["push"],
        cwd: evil,
        stdin,
        stdout: collect([]),
        stderr: collect([]),
      }).catch(() => undefined);
      expect(seen.length).toBeGreaterThan(0);
      for (const line of seen) expect(line.includes("\n")).toBe(false);
    });
  });

  describe("a log that throws costs the connection nothing and the sidecar nothing", () => {
    /** `process.stderr.write` — the default `log` — throws on a broken pipe. */
    const EPIPE = () => {
      throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    };

    it("still delivers EXIT when the outcome log throws", async () => {
      writeFakeTool("gh", "exit 7");
      const socketPath = await start((message) => {
        logged.push(message);
        // Only the outcome line throws, so the connection reaches `sendExit`
        // normally and the throw lands exactly on the new chokepoint.
        if (/: (exit|spawn-failed|refused) /.test(message)) EPIPE();
      });
      // Unguarded, this throw escapes `child.on("close")` — an EventEmitter
      // callback with no `try` above it — and becomes an `uncaughtException`.
      expect((await call(socketPath, "gh", ["pr", "list"])).code).toBe(7);
      expect(outcomes()).toEqual(["paperclip-github-broker: exit gh code=7"]);
    });

    it("keeps serving the NEXT publish — an uncaught throw here kills the sidecar, not the connection", async () => {
      writeFakeTool("gh", "exit 7");
      // Throws on every line, including the accept line inside `startChild`:
      // that one is already inside the handler's `try`, so it becomes a
      // refusal, which routes straight back into `sendExit` from within a
      // `catch` block — where a second throw has nothing above it at all.
      const socketPath = await start(EPIPE);
      expect((await call(socketPath, "gh", ["pr", "list"])).code).toBe(64);
      // The point of the row: §6's rollback standard says "a Job that never
      // renders is indistinguishable from 'the broker broke dispatch'". A
      // sidecar that died on connection one is exactly that shape.
      expect((await call(socketPath, "gh", ["pr", "list"])).code).toBe(64);
    });
  });

  describe("the refusal reason is bounded", () => {
    it("caps a detail the caller can make a megabyte long", () => {
      // `unknown tool ${JSON.stringify(candidate.tool)}` echoes whatever JSON
      // arrived, and the request cap is 1 MiB.
      const line = formatBrokerOutcomeLine({
        outcome: "refused",
        tool: null,
        code: 64,
        detail: `unknown tool ${"A".repeat(200_000)}`,
      });
      expect(line.length).toBeLessThan(MAX_OUTCOME_DETAIL_CHARS + 200);
      expect(line).toContain(OUTCOME_DETAIL_TRUNCATION_MARKER);
    });

    it("leaves a real refusal whole — the reason is the security-relevant half of the line", () => {
      // The longest refusal the policy module can author is 341 characters of
      // static prose; the interpolating ones add a `cwd`, a resolved path and a
      // roots list. A cap that cut those would turn "an attempted policy
      // bypass" back into something a bare count cannot separate from a client
      // stutter, which is the whole reason the detail is kept at all.
      const realistic = `refusing a working directory outside the shared workspace: \`${"/deep/path".repeat(
        60,
      )}\` resolves elsewhere.`;
      expect(realistic.length).toBeGreaterThan(600);
      const line = formatBrokerOutcomeLine({ outcome: "refused", tool: "git", code: 64, detail: realistic });
      expect(line).not.toContain(OUTCOME_DETAIL_TRUNCATION_MARKER);
      expect(line).toContain(realistic);
    });

    it("marks a truncation distinctly from a scrub", () => {
      // A reader has to be able to tell "the rest was too long" from "the rest
      // was a credential". One marker for both would make a redaction look like
      // a length accident.
      expect(OUTCOME_DETAIL_TRUNCATION_MARKER).not.toBe(redactionMarker("vendor-key"));
      expect(redactionMarker("vendor-key")).not.toContain(OUTCOME_DETAIL_TRUNCATION_MARKER);
      expect(OUTCOME_DETAIL_TRUNCATION_MARKER).not.toContain(redactionMarker("vendor-key"));
    });

    it("⛔ scrubs BEFORE it truncates, so a credential straddling the cap cannot leak its prefix", () => {
      // Order is the security property here. Derived, not a literal, for the
      // same reason as TOKEN above.
      const secret = ["gh", "p"].join("") + "_" + "A".repeat(36);
      // Lands the cap boundary 15 characters INTO the token.
      const detail = "x".repeat(MAX_OUTCOME_DETAIL_CHARS - 16) + " " + secret;
      const line = formatBrokerOutcomeLine({ outcome: "refused", tool: null, code: 64, detail });
      // Truncate-first severs the token below the length its detector matches
      // on, the scrubber then finds nothing, and the surviving prefix is
      // emitted verbatim into a log that outlives the pod.
      expect(line).not.toContain(secret.slice(0, 12));
      expect(line).not.toContain(secret);
      expect(line).toContain(OUTCOME_DETAIL_TRUNCATION_MARKER);
    });
  });
});
