// BLO-65807: how a brokered pod reads a private repository. The agent's own git talks to this
// loopback listener, which adds the credential and forwards `git-upload-pack` to github.com and
// nothing else. The broker runs no git and opens no checkout file for it, so nothing the agent
// wrote can run beside the token.

import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";

import { scrubGitHubEgressText } from "./github-egress-scrub.js";
import {
  DEFAULT_TOKEN_FILE,
  isTrustedLoopbackClient,
  PROXY_BIND_ADDRESS,
  readRotatingToken,
} from "./github-mcp-token-proxy.js";

/** Set by the Job manifest, which also points the agent's git at this port. */
export const BROKER_FETCH_PORT_ENV = "PAPERCLIP_GITHUB_BROKER_FETCH_PORT";

// `git-receive-pack` must never match: a push goes over the broker socket, where it is scanned.
const UPLOAD_PACK =
  /^\/[\w-][\w.-]*\/(?!\.{1,2}\/)[\w.-]+\/(?:(info\/refs\?service=git-upload-pack)|git-upload-pack)$/;

// Allowlists: the caller's own credentials and cookies never go out, and a redirect never comes back.
const REQUEST_HEADERS = ["accept", "content-encoding", "content-length", "content-type", "git-protocol", "user-agent"];
const RESPONSE_HEADERS = ["cache-control", "content-encoding", "content-length", "content-type"];

function pick(headers: NodeJS.Dict<string | string[]>, names: readonly string[]): Record<string, string | string[]> {
  return Object.fromEntries(names.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]!]])));
}

export function startBrokerFetchProxy(options: {
  port: number;
  tokenFile?: string;
  /** Overridden in tests. */
  origin?: string;
  log?: (message: string) => void;
}): Promise<Server> {
  const tokenFile = options.tokenFile || process.env.PAPERCLIP_GITHUB_TOKEN_FILE || DEFAULT_TOKEN_FILE;
  const origin = new URL(options.origin ?? "https://github.com");
  const send = origin.protocol === "https:" ? httpsRequest : httpRequest;
  // A prefix of its own: the soak queries partition on `paperclip-github-broker: `.
  const log = (message: string) =>
    (options.log ?? ((line) => process.stderr.write(`${line}\n`)))(`paperclip-github-broker-fetch: ${message}`);
  const refuse = (res: ServerResponse, status: number, reason: string) => {
    log(`refused ${status}: ${reason}`);
    res.writeHead(status, { "content-type": "text/plain" });
    res.end(`paperclip-github-broker-fetch: ${reason}\n`);
  };

  const server = createServer((req, res) => {
    const match = UPLOAD_PACK.exec(req.url ?? "");
    if (!isTrustedLoopbackClient(req) || !match || req.method !== (match[1] ? "GET" : "POST")) {
      return refuse(res, 403, "only git fetch from a local client is served here");
    }
    // Node writes a GET body upstream unframed, which reads as a second request under our token.
    if (match[1] && (req.headers["content-length"] ?? req.headers["transfer-encoding"]) !== undefined) {
      return refuse(res, 403, "a fetch advertisement request carries no body");
    }
    const token = readRotatingToken(tokenFile);
    if (!token.ok) return refuse(res, 503, token.reason);
    if (match[1]) log(scrubGitHubEgressText(req.url!).text);

    const authorization = `Basic ${Buffer.from(`x-access-token:${token.token}`).toString("base64")}`;
    const upstream = send(
      new URL(req.url!, origin),
      // No pooling: nothing one request leaves on a socket can reach the next.
      { agent: false, method: req.method, headers: { ...pick(req.headers, REQUEST_HEADERS), authorization } },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, pick(answer.headers, RESPONSE_HEADERS));
        answer.on("error", () => res.destroy());
        answer.pipe(res);
      },
    );
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      if (res.headersSent) res.destroy();
      else refuse(res, 502, `upstream request failed (${error.code ?? "unknown"})`);
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, PROXY_BIND_ADDRESS, () => resolve(server));
  });
}
