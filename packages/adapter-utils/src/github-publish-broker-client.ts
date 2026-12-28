// PEN-4933 / PEN-3183 D1: the agent-side half of the publish broker.
//
// This runs at uid 1000, in a container that holds no GitHub credential. It
// hands a tool invocation to the broker over a unix socket and relays the
// child's stdio back, so that from the caller's point of view `git push` still
// behaves like `git push` — it prints what git prints, and exits with what git
// exits with.
//
// Nothing here is a security control. The agent can edit, replace or simply not
// call this module, and that is fine: the boundary is the credential, which
// lives in a container this uid cannot read into. An agent that bypasses this
// client reaches `/usr/bin/git` with no token and fails to authenticate, which
// is precisely the outcome PEN-3183 §5 asks for. Do not add integrity checks
// here (§8 prohibits them, and §3 says why they cannot work).

import { spawnSync } from "node:child_process";
import net from "node:net";
import type { Readable, Writable } from "node:stream";

import { scrubGitHubEgressText } from "./github-egress-scrub.js";
import { splitGitGlobals } from "./github-publish-broker-policy.js";

import {
  BROKER_REPO_PATTERN,
  ClientFrameKind,
  createFrameReader,
  encodeFrame,
  encodePublishBrokerRequest,
  MAX_FRAME_BYTES,
  ServerFrameKind,
  type BrokeredTool,
  type PublishBrokerExit,
  type PublishBrokerRepoChanges,
} from "./github-publish-broker-protocol.js";

/**
 * Environment variable naming the broker socket.
 *
 * Read from the environment, which the agent controls — see the header. Unset
 * means "no broker in this deployment", which is the pre-PEN-4933 arrangement
 * and the shape every developer checkout and CI job has. Each door therefore
 * falls back to running the real binary locally when this is absent, and that
 * fallback is safe for exactly one reason: where there is no broker there is
 * also no credential to withhold.
 */
export const BROKER_SOCKET_ENV = "PAPERCLIP_GITHUB_BROKER_SOCKET";

/**
 * Marks the process that IS the broker.
 *
 * The three egress runtimes forward to the broker unless this is set, so the
 * broker's own children (which are those same runtimes) must not forward again.
 * A loop here would be an immediate, total outage of all three doors rather
 * than a subtle fault, which is why it is a plain env marker and not something
 * cleverer: it is set by the broker on the child it spawns, one hop, and both
 * ends of that hop are in this repository.
 */
export const BROKER_ROLE_ENV = "PAPERCLIP_GITHUB_BROKER_ROLE";
export const BROKER_ROLE_SERVER = "server";

/** True when this process is the broker, and must therefore run the tool itself. */
export function isBrokerServerProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BROKER_ROLE_ENV] === BROKER_ROLE_SERVER;
}

/**
 * The broker socket this process should use, or null to run locally.
 *
 * Returns null inside the broker even when the socket variable is set, so that
 * a stray inherited value cannot make the broker dial itself.
 */
export function brokerSocketPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isBrokerServerProcess(env)) return null;
  const value = env[BROKER_SOCKET_ENV];
  return value && value.length > 0 ? value : null;
}

/** SSH hosts that are never an alias of github.com. */
const OTHER_FORGES = new Set(["gitlab.com", "bitbucket.org", "ssh.dev.azure.com"]);

/** `owner/name` on github.com, `sshHost` for a possible SSH alias of it, `false` on another host, `undefined` for no repository. */
type RemoteRepo = string | { sshHost: string } | false | undefined;

/** Reads a remote URL as `gh` does. */
function githubRemoteRepo(url: string): RemoteRepo {
  const full = /^([a-z][a-z+]*):\/\/(?:[^/]*@)?([^/:]+)(?::\d*)?\/(.*)$/i.exec(url);
  const scp = /^(?!(?:file|ftps?):)(?:[^/:]*@)?([^/:@]+):(?!\/\/)(.*)$/.exec(url);
  const [host, path] = full ? [full[2], full[3]] : scp ? [scp[1], scp[2]] : [];
  if (!host || !/^\/*[^/]+\/[^/]+\/*$/.test(path!)) return undefined;
  const ssh = full ? /ssh/i.test(full[1]!) : true;
  const name = host.toLowerCase();
  if (name === "github.com" || name === "www.github.com" || (ssh && name === "ssh.github.com")) {
    return /^\/*([\w.-]+\/[\w.-]+?)(?:\.git)?\/*$/.exec(path!)?.[1];
  }
  return ssh && !OTHER_FORGES.has(name) ? { sshHost: host } : false;
}

/** `GH_REPO` as `owner/name`, or as given when it does not name a github.com repository. */
export function ghRepoFromEnv(value: string): string {
  const repo = githubRemoteRepo(value);
  return typeof repo === "string" ? repo : value.replace(/^(?:www\.)?github\.com\//i, "");
}

/** Whether `ssh` resolves `host` to github.com, asked as `gh` asks it. */
function isGithubSshAlias(host: string, env: NodeJS.ProcessEnv): boolean {
  if (host.startsWith("-")) return false; // `ssh` would read it as an option.
  const run = spawnSync("ssh", ["-G", host], { env, encoding: "utf8", timeout: 10_000 });
  return run.status === 0 && /^hostname (?:ssh\.)?github\.com$/im.test(run.stdout);
}

/**
 * The repository `gh` would pick for this checkout: `GH_REPO`, else the first
 * `gh-resolved` remote, else the first remote, ordered `upstream`, `github`,
 * `origin`, then the rest. `undefined` when that cannot be told, so a write is
 * never pointed at a guess. Resolved on the agent side so the broker never has
 * to open the checkout.
 */
export function callerGhRepo(cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const usable = (repo: string | undefined) => (repo && BROKER_REPO_PATTERN.test(repo) ? repo : undefined);
  // An unusable `GH_REPO` is not replaced by the checkout's: a write could land in the wrong repository.
  if (env.GH_REPO) return usable(ghRepoFromEnv(env.GH_REPO));
  // A brokered pod rewrites fetch URLs to the broker's loopback door through `GIT_CONFIG_*` (BLO-65807),
  // which would read here as another host.
  const { GIT_CONFIG_COUNT: _rewrites, ...recorded } = env;
  const git = (okStatuses: number[], ...args: string[]) => {
    const run = spawnSync("git", args, { cwd, env: recorded, encoding: "utf8", timeout: 10_000 });
    return run.status !== null && okStatuses.includes(run.status) ? run.stdout.split("\n") : undefined;
  };
  const listed = git([0], "remote", "-v");
  // Exit 1 is "no match".
  const chosen = git([0, 1], "config", "--get-regexp", "^remote\\..*\\.gh-resolved$");
  if (!listed || !chosen) return undefined;

  const remotes = new Map<string, RemoteRepo>();
  const settled = new Set<string>();
  for (const line of listed) {
    const [, name, url, kind] = /^(\S+)\t(\S+) \((fetch|push)\)/.exec(line) ?? [];
    if (!name || !url || settled.has(name)) continue;
    // As `gh`: the last push URL, and only when the fetch URL, listed first, names no repository.
    const repo = githubRemoteRepo(url);
    remotes.set(name, repo);
    if (kind === "fetch" && repo !== undefined) settled.add(name);
  }
  const rank = (name: string) => ["origin", "github", "upstream"].indexOf(name.toLowerCase());
  // A remote with no repository, or one on another host, is not a candidate.
  const names = [...remotes.keys()]
    .filter((name) => remotes.get(name) !== undefined && remotes.get(name) !== false)
    .sort((a, b) => rank(b) - rank(a));
  const resolved = new Map(chosen.map((line) => {
    const [key = "", value] = line.split(" ");
    return [key.slice("remote.".length, -".gh-resolved".length), value];
  }));
  const pick = names.find((name) => resolved.has(name)) ?? names[0];
  if (pick === undefined) return undefined;
  const value = resolved.get(pick);
  const repo = remotes.get(pick);
  if (!value || value === "base") return typeof repo === "string" ? repo : undefined;
  // `gh repo set-default` names only `owner/name`: the host is still the remote's.
  if (typeof repo === "object" && !isGithubSshAlias(repo.sshHost, env)) return undefined;
  return usable(value);
}

/** The broker finds the repository from `cwd` and `-C` alone, so an environment naming another would push the wrong one. */
function environmentNamesAnotherRepository(argv: readonly string[], cwd: string): boolean {
  const { GIT_DIR, GIT_COMMON_DIR, ...plain } = process.env;
  if (!GIT_DIR && !GIT_COMMON_DIR) return false;
  const chdir = splitGitGlobals(argv).directories.flatMap((directory) => ["-C", directory]);
  const args = [...chdir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"];
  const find = (env: NodeJS.ProcessEnv) => spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 10_000 });
  const named = find(process.env);
  // A lookup that failed or timed out says nothing about which repository is meant, so it refuses too.
  return named.status !== 0 || named.stdout !== find(plain).stdout;
}

/** Record in the checkout what a push from the broker's copy of it changed. Returns why it could not. */
function applyRepoChanges(changes: PublishBrokerRepoChanges): string | undefined {
  // These would point the writes at another repository or file than `cwd`'s.
  const { GIT_DIR: _dir, GIT_COMMON_DIR: _common, GIT_CONFIG: _config, ...env } = process.env;
  let failure: string | undefined;
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: changes.cwd, env, encoding: "utf8", timeout: 10_000 });
    if (result.status !== 0) failure ??= result.error?.message ?? result.stderr.trim().split("\n")[0];
  };
  for (const [ref, oid] of changes.refs) {
    if (oid === null) git("update-ref", "-d", ref);
    // The message is the one the force-push refusal tells authors to look for in the reflog.
    else git("update-ref", "-m", "update by push", ref, oid);
  }
  for (const [key, value] of changes.config) git("config", key, value);
  return failure;
}

export interface PublishBrokerClientOptions {
  socketPath: string;
  tool: BrokeredTool;
  argv: string[];
  cwd: string;
  repo?: string;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  /** Injected for tests; production uses `net.connect`. */
  connect?: (socketPath: string) => net.Socket;
}

/**
 * Forward one invocation to the broker and relay its stdio.
 *
 * Resolves with the child's exit code. Rejects only when the broker could not
 * be reached or spoke something this client cannot parse — both of which the
 * callers turn into a non-zero exit with a diagnostic, never into a silent
 * fall-through to a local run. A door that quietly degrades to "no credential,
 * no error" is how a fleet-wide credential fault presented as `gh` doing
 * nothing on a pod that reported healthy (BLO-37977); this one says so.
 */
export function runPublishBrokerClient(options: PublishBrokerClientOptions): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  if (options.tool === "git" && environmentNamesAnotherRepository(options.argv, options.cwd)) {
    stderr.write(
      "paperclip-github-broker: refusing a push: GIT_DIR or GIT_COMMON_DIR names a different repository from this directory; unset it and run from the repository to publish\n",
    );
    return Promise.resolve(64);
  }

  return new Promise<number>((resolve, reject) => {
    const socket = (options.connect ?? ((p: string) => net.connect(p)))(options.socketPath);
    const read = createFrameReader();
    let settled = false;
    let exitCode: number | null = null;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };

    socket.on("error", (error: NodeJS.ErrnoException) => {
      // Input still arriving after EXIT fails to send; the exit code is already known.
      if (exitCode !== null) return;
      fail(
        new Error(
          `paperclip-github-broker: cannot reach the publish broker at ${options.socketPath} ` +
            `(${error.code ?? error.message}). The GitHub credential lives in the broker container, so ` +
            "this is a deployment fault, not something to work around by calling git or gh directly — " +
            "those have no credential to use.",
        ),
      );
    });

    socket.on("connect", () => {
      socket.write(encodePublishBrokerRequest({ tool: options.tool, argv: options.argv, cwd: options.cwd, repo: options.repo }));
      // Chunked against the frame cap rather than written whole: stdin on the
      // MCP door is an unbounded relay, and on `gh --body-file` it can be a
      // large file. The cap is a per-frame memory bound on the far side, not a
      // limit on how much may be sent.
      stdin.on("data", (chunk: Buffer | string) => {
        let buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        while (buffer.length > 0) {
          const slice = buffer.subarray(0, MAX_FRAME_BYTES);
          buffer = buffer.subarray(slice.length);
          if (!socket.write(encodeFrame(ClientFrameKind.STDIN, slice))) stdin.pause();
        }
      });
      socket.on("drain", () => stdin.resume());
      stdin.on("end", () => socket.write(encodeFrame(ClientFrameKind.STDIN_EOF, Buffer.alloc(0))));
      stdin.on("error", () => socket.write(encodeFrame(ClientFrameKind.STDIN_EOF, Buffer.alloc(0))));
    });

    socket.on("data", (chunk: Buffer) => {
      let frames;
      try {
        frames = read(chunk);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      for (const frame of frames) {
        switch (frame.kind) {
          case ServerFrameKind.STDOUT:
            stdout.write(frame.payload);
            break;
          case ServerFrameKind.STDERR:
            stderr.write(frame.payload);
            break;
          case ServerFrameKind.EXIT: {
            try {
              const parsed = JSON.parse(frame.payload.toString("utf8")) as PublishBrokerExit;
              exitCode = typeof parsed.code === "number" ? parsed.code : 1;
              const failure = parsed.changes && applyRepoChanges(parsed.changes);
              if (failure !== undefined) {
                stderr.write(`paperclip-github-broker: warning: could not record this push in the checkout: ${scrubGitHubEgressText(failure).text}\n`);
              }
            } catch {
              exitCode = 1;
            }
            break;
          }
          default:
            // An unknown frame kind is not a reason to carry on: the broker and
            // this client ship in the same image, so a kind neither recognises
            // means the two are not the pair they are supposed to be.
            fail(new Error(`paperclip-github-broker: unknown frame kind 0x${frame.kind.toString(16)} from the broker`));
            return;
        }
      }
    });

    socket.on("close", () => {
      if (settled) return;
      settled = true;
      if (exitCode === null) {
        // Fail closed. A connection that ends without an EXIT frame is a broker
        // that died mid-publish, and reporting success there would tell the
        // caller a push landed that may not have.
        reject(
          new Error(
            "paperclip-github-broker: the broker closed the connection without reporting an exit status; " +
              "treat the outcome of this command as unknown and check the remote before retrying.",
          ),
        );
        return;
      }
      resolve(exitCode);
    });
  });
}
