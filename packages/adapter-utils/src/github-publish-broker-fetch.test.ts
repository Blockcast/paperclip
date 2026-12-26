import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { callerGhRepo } from "./github-publish-broker-client.js";
import { startBrokerFetchProxy } from "./github-publish-broker-fetch.js";

const run = promisify(execFile);
const dir = mkdtempSync(path.join(os.tmpdir(), "broker-fetch-"));
const seen: { url: string; authorization?: string; cookie?: string }[] = [];
const logged: string[] = [];
let upstream: Server;
let proxy: Server;
let port: number;
let env: NodeJS.ProcessEnv;

const git = (args: string[], cwd = dir) => run("/usr/bin/git", args, { cwd, env });

beforeAll(async () => {
  // The token reader refuses a file on the shared volume, which some pods also use for TMPDIR.
  vi.stubEnv("PAPERCLIP_HOME", `${dir}/no-home`);
  const base = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  env = base;
  await git(["init", "-q", "-b", "main", "src"]);
  await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one"], `${dir}/src`);
  await git(["clone", "-q", "--bare", "src", "o/r"]);

  // Stands in for github.com: real `git http-backend`, recording what reached it.
  upstream = createServer((req, res) => {
    seen.push({ url: req.url!, authorization: req.headers.authorization, cookie: req.headers.cookie });
    const url = new URL(req.url!, "http://stub");
    const cgi = spawn("/usr/bin/git", ["http-backend"], {
      env: {
        ...base,
        GIT_PROJECT_ROOT: dir,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"],
        CONTENT_LENGTH: req.headers["content-length"],
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"],
        GIT_PROTOCOL: req.headers["git-protocol"] as string | undefined,
      },
    });
    req.pipe(cgi.stdin);
    const chunks: Buffer[] = [];
    cgi.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    cgi.on("close", () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(out.subarray(0, split).toString().split("\r\n").map((l) => l.split(": ")));
      res.writeHead(Number.parseInt(headers.Status ?? "200", 10), headers);
      res.end(out.subarray(split + 4));
    });
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  writeFileSync(`${dir}/token`, "stub-token\n");
  proxy = await startBrokerFetchProxy({
    port: 0,
    tokenFile: `${dir}/token`,
    origin: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    log: (line) => logged.push(line),
  });
  port = (proxy.address() as AddressInfo).port;
  // What the Job manifest sets in the agent container.
  env = {
    ...base,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.http://127.0.0.1:${port}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: "url.https://github.com/.pushInsteadOf",
    GIT_CONFIG_VALUE_1: "https://github.com/",
  };
});

afterAll(() => {
  vi.unstubAllEnvs();
  proxy?.close();
  upstream?.close();
  rmSync(dir, { recursive: true, force: true });
});

const status = (url: string, method = "GET", headers: Record<string, string> = {}, body?: string) =>
  new Promise<number>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: url, method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on("error", reject)
      .end(body);
  });

describe("broker fetch door (BLO-65807)", () => {
  it("logs a requested repository name without a key-shaped value", async () => {
    // Assembled at runtime, so no key-shaped literal sits in the source.
    const key = ["gh", `p_${"Ab1c".repeat(10)}`].join("");
    logged.length = 0;
    await status(`/o/${key}/info/refs?service=git-upload-pack`);
    expect(logged.join("\n")).toContain("/o/");
    expect(logged.join("\n")).not.toContain(key);
  });

  it("lets the agent's own git clone and fetch, adding the credential the agent does not hold", async () => {
    await git(["clone", "-q", "https://github.com/o/r", "co"]);
    await git(["fetch", "-q", "origin", "main"], `${dir}/co`);
    expect((await git(["log", "-1", "--format=%s", "FETCH_HEAD"], `${dir}/co`)).stdout.trim()).toBe("one");
    // The checkout records github.com, so a brokered push and `gh` still find the repository.
    expect((await git(["config", "remote.origin.url"], `${dir}/co`)).stdout.trim()).toBe("https://github.com/o/r");
    expect(callerGhRepo(`${dir}/co`, env)).toBe("o/r");
    const expected = `Basic ${Buffer.from("x-access-token:stub-token").toString("base64")}`;
    expect(seen.map((r) => r.authorization)).toEqual(seen.map(() => expected));
    expect(seen.length).toBeGreaterThan(1);
  });

  it("forwards nothing but upload-pack from a local client", async () => {
    const before = seen.length;
    expect(await status("/o/r/info/refs?service=git-receive-pack")).toBe(403);
    expect(await status("/o/r/git-receive-pack", "POST")).toBe(403);
    expect(await status("/o/r/info/refs?service=git-upload-pack&service=git-receive-pack")).toBe(403);
    expect(await status("/o/../info/refs?service=git-upload-pack")).toBe(403);
    expect(await status("/api/v3/repos/o/r")).toBe(403);
    expect(await status("/o/r/git-upload-pack")).toBe(403);
    expect(await status("/o/r/info/refs?service=git-upload-pack", "GET", { host: "attacker.example" })).toBe(403);
    expect(await status("/o/r/info/refs?service=git-upload-pack", "GET", { origin: "https://x.example" })).toBe(403);
    expect(seen.length).toBe(before);
  });

  it("sends nothing upstream for a GET that carries a body (request smuggling)", async () => {
    const before = seen.length;
    const smuggled = "GET /o/r/info/refs?service=git-receive-pack HTTP/1.1\r\nHost: x\r\n\r\n";
    const url = "/o/r/info/refs?service=git-upload-pack";
    expect(await status(url, "GET", { "transfer-encoding": "chunked" }, smuggled)).toBe(403);
    expect(await status(url, "GET", { "content-length": String(smuggled.length) }, smuggled)).toBe(403);
    expect(seen.length).toBe(before);
  });

  it("does not send a caller's cookie upstream", async () => {
    await status("/o/r/info/refs?service=git-upload-pack", "GET", { cookie: "a=1", authorization: "Basic zzz" });
    expect(seen.at(-1)).toMatchObject({ cookie: undefined });
    expect(seen.at(-1)!.authorization).not.toBe("Basic zzz");
  });
});
