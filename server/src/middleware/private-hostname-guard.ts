import { isIPv6 } from "node:net";
import type { Request, RequestHandler } from "express";

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "[::1]"; // URL.hostname keeps IPv6 brackets
}

// Browsers do not let a page set a `Sec-` header, so a server-side hop can carry the host here.
export const VALIDATED_HOST_HEADER = "sec-paperclip-validated-host";

/** `req.host` reads X-Forwarded-Host only from a peer that `TRUST_PROXY` trusts. */
export function requestHost(req: Request): string | undefined {
  return req.header(VALIDATED_HOST_HEADER)?.trim() || req.host?.trim();
}

function extractHostname(req: Request): string | null {
  const raw = requestHost(req);
  if (!raw) return null;

  try {
    return new URL(`http://${raw}`).hostname.trim().toLowerCase();
  } catch {
    return raw.trim().toLowerCase();
  }
}

// Host headers are matched as URL.hostname, which brackets and compresses IPv6.
export function canonicalHostname(value: string): string {
  const bare = value.replace(/^\[(.*)\]$/, "$1");
  return isIPv6(bare) && !bare.includes("%") ? new URL(`http://[${bare}]`).hostname : value;
}

function normalizeAllowedHostnames(values: string[]): string[] {
  const unique = new Set<string>();
  for (const value of values) {
    const trimmed = canonicalHostname(value.trim().toLowerCase());
    if (!trimmed) continue;
    unique.add(trimmed);
  }
  return Array.from(unique);
}

export function resolvePrivateHostnameAllowSet(opts: { allowedHostnames: string[]; bindHost: string }): Set<string> {
  const configuredAllow = normalizeAllowedHostnames(opts.allowedHostnames);
  const bindHost = canonicalHostname(opts.bindHost.trim().toLowerCase());
  const allowSet = new Set<string>(configuredAllow);

  if (bindHost && bindHost !== "0.0.0.0" && bindHost !== "[::]") {
    allowSet.add(bindHost);
  }
  allowSet.add("localhost");
  allowSet.add("127.0.0.1");
  allowSet.add("[::1]");
  // The worker tier is dialled by its Service name or pod IP, which a rebound page cannot send as Host.
  // Without these, the previous release's API and follower pods get 403 during a rolling upgrade.
  const podIp = process.env.PAPERCLIP_POD_IP?.trim().toLowerCase();
  const internalHost = process.env.PAPERCLIP_INTERNAL_HOSTNAME?.trim().toLowerCase();
  if (podIp) allowSet.add(canonicalHostname(podIp));
  if (internalHost) allowSet.add(internalHost);
  return allowSet;
}

function blockedHostnameMessage(hostname: string): string {
  return (
    `Hostname '${hostname}' is not allowed for this Paperclip instance. ` +
    `If you want to allow this hostname, please run pnpm paperclipai allowed-hostname ${hostname}`
  );
}

/** The guard's rule for callers that have no Express request, such as a WebSocket upgrade. */
export function isAllowedPrivateHost(host: string | undefined, allowSet: Set<string>): boolean {
  if (!host || !URL.canParse(`http://${host}`)) return false;
  const { hostname } = new URL(`http://${host}`);
  return isLoopbackHostname(hostname) || allowSet.has(hostname);
}

export function privateHostnameGuard(opts: {
  enabled: boolean;
  allowedHostnames: string[];
  bindHost: string;
}): RequestHandler {
  if (!opts.enabled) {
    return (_req, _res, next) => next();
  }

  const allowSet = resolvePrivateHostnameAllowSet({
    allowedHostnames: opts.allowedHostnames,
    bindHost: opts.bindHost,
  });

  return (req, res, next) => {
    const hostname = extractHostname(req);
    const wantsJson = req.path.startsWith("/api") || req.accepts(["json", "html", "text"]) === "json";

    if (!hostname) {
      const error = "Missing Host header. If you want to allow a hostname, run pnpm paperclipai allowed-hostname <host>.";
      if (wantsJson) {
        res.status(403).json({ error });
      } else {
        res.status(403).type("text/plain").send(error);
      }
      return;
    }

    if (isLoopbackHostname(hostname) || allowSet.has(hostname)) {
      next();
      return;
    }

    const error = blockedHostnameMessage(hostname);
    if (wantsJson) {
      res.status(403).json({ error });
    } else {
      res.status(403).type("text/plain").send(error);
    }
  };
}
