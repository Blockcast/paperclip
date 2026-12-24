/**
 * @fileoverview Worker-tier reverse proxy for the API/worker HA split.
 *
 * When PAPERCLIP_NODE_ROLE=api the process runs the API-tier stub
 * pluginWorkerManager (see services/plugin-worker-manager-stub.ts), which
 * throws on startWorker/stopWorker/call. Plugin lifecycle and bridge routes
 * that reach those methods therefore 503 on the API tier — every
 * worker-backed plugin fails to activate.
 *
 * This module forwards that small, explicit set of worker-dependent plugin
 * routes to the worker tier's internal Service. The worker pod runs the
 * identical server binary with a real pluginWorkerManager, so it handles the
 * request end-to-end (DB writes + worker spawn + events) on the correct pod.
 *
 * The allowlist is deliberately tight (see WORKER_DEPENDENT_PLUGIN_ROUTES):
 * read routes work fine on the API tier against the shared DB and must NOT
 * be proxied. A future worker-dependent route has to be added here
 * explicitly.
 */

import { Readable } from "node:stream";
import type { Request, RequestHandler, Response as ExpressResponse, Router } from "express";
import { logger } from "../middleware/logger.js";
import { urlForLog } from "../middleware/http-log-policy.js";
import { requestHost, VALIDATED_HOST_HEADER } from "../middleware/private-hostname-guard.js";
import { assertBoardOrgAccess } from "./authz.js";
import {
  initWorkerTierProxyRouteSeries,
  recordWorkerTierProxyFailure,
  type WorkerTierProxyHop,
} from "../services/metrics.js";

/**
 * Plugin routes whose handlers reach pluginWorkerManager.{startWorker,
 * stopWorker,call} and therefore cannot run on the API tier. Paths are
 * relative to the plugin router mount (the router is mounted under /api).
 */
export const WORKER_DEPENDENT_PLUGIN_ROUTES: ReadonlyArray<{
  method: "get" | "post" | "put" | "delete";
  path: string;
  preProxyAuth?: "board-org";
  /** Long-lived response (SSE) — skip the request timeout, stream the body. */
  streaming?: boolean;
  /**
   * Plugin-scoped API routes can run operator actions such as ccrotate
   * relogin. Those handlers are still request/response, but some valid flows
   * take longer than the generic proxy timeout.
   */
  timeoutProfile?: "plugin-api";
}> = [
  // Static paths first so they are matched before parameterized ones.
  { method: "post", path: "/plugins/install" },
  { method: "post", path: "/plugins/tools/execute" },
  // Lifecycle — enable/disable/upgrade/uninstall all drive worker start/stop.
  { method: "post", path: "/plugins/:pluginId/enable" },
  { method: "post", path: "/plugins/:pluginId/disable" },
  { method: "post", path: "/plugins/:pluginId/upgrade" },
  { method: "delete", path: "/plugins/:pluginId" },
  // Config save triggers restartWorker; config/test issues a validateConfig RPC.
  { method: "post", path: "/plugins/:pluginId/config" },
  { method: "post", path: "/plugins/:pluginId/config/test" },
  // Manual job trigger dispatches into the worker.
  { method: "post", path: "/plugins/:pluginId/jobs/:jobId/trigger" },
  // Webhook deliveries dispatch into the plugin worker via handleWebhook.
  { method: "post", path: "/plugins/:pluginId/webhooks/:endpointKey" },
  // UI bridge — getData/performAction RPCs and the SSE push channel.
  { method: "post", path: "/plugins/:pluginId/bridge/data", preProxyAuth: "board-org" },
  { method: "post", path: "/plugins/:pluginId/bridge/action" },
  { method: "post", path: "/plugins/:pluginId/data/:key" },
  { method: "post", path: "/plugins/:pluginId/actions/:key" },
  { method: "get", path: "/plugins/:pluginId/bridge/stream/:channel", streaming: true },
  // Plugin-declared scoped API routes (manifest.apiRoutes). The dispatcher
  // at routes/plugins.ts:`router.use("/plugins/:pluginId/api", …)` calls
  // `workerManager.isRunning(plugin.id)` and 503s with `Plugin worker is
  // not running` when the worker isn't local — which is ALWAYS the case
  // on the API tier (the stub manager hardcodes `isRunning: () => false`).
  // Real incident 2026-05-19: the UI's ccrotate pool view hit
  // `/api/plugins/kkroo.ccrotate/api/snapshot?companyId=…` and got that
  // 503 even though the worker had activated successfully on paperclip-0.
  //
  // The splat (`*splat`, express 5 syntax) captures the trailing inner
  // path so one entry per method covers every plugin's apiRoutes manifest.
  // The dispatcher on the worker tier still validates the inner path
  // against the manifest and 404s if the plugin didn't declare it.
  { method: "get", path: "/plugins/:pluginId/api/*splat", timeoutProfile: "plugin-api" },
  { method: "post", path: "/plugins/:pluginId/api/*splat", timeoutProfile: "plugin-api" },
  { method: "put", path: "/plugins/:pluginId/api/*splat", timeoutProfile: "plugin-api" },
  { method: "delete", path: "/plugins/:pluginId/api/*splat", timeoutProfile: "plugin-api" },
];

/** Non-streaming proxied requests abort after this long. */
const PROXY_REQUEST_TIMEOUT_MS = 120_000;
const PROXY_PLUGIN_API_REQUEST_TIMEOUT_MS = 150_000;
const PROXY_STREAM_STARTUP_RETRY_BUDGET_MS = 30_000;
const PROXY_GET_RETRY_INITIAL_MS = 250;
const PROXY_GET_RETRY_MAX_MS = 2_000;

const boardOrgAccessProxyGuard: RequestHandler = (req, _res, next) => {
  try {
    assertBoardOrgAccess(req);
    next();
  } catch (err) {
    next(err);
  }
};

export interface WorkerTierProxyOptions {
  requestTimeoutMs?: number;
  pluginApiRequestTimeoutMs?: number;
}

/**
 * Hop-by-hop headers (RFC 7230 §6.1) plus headers that must be recomputed by
 * the fetch layer. Never forwarded in either direction.
 */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  // Drop accept-encoding so the worker replies identity-encoded — we stream
  // the body straight through and never re-encode.
  "accept-encoding",
  // PLUGIN_HOLDER_FORWARDED_HEADER (BLO-47803). Only a follower worker may set
  // it, so a client-supplied copy is dropped rather than relayed.
  "x-paperclip-plugin-holder-forwarded",
]);

function forwardRequestHeaders(req: Request): Headers {
  const { headers } = req;
  const out = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    out.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  // The `host` header is stripped above so fetch addresses the worker
  // Service correctly. But the worker tier runs the private-hostname guard,
  // which would reject the internal Service name, so hand it the host this
  // tier's own guard checked.
  const checkedHost = requestHost(req);
  if (checkedHost) {
    out.set(VALIDATED_HOST_HEADER, checkedHost);
  } else {
    out.delete(VALIDATED_HOST_HEADER);
  }
  // x-forwarded-host is still pinned to a single value for the worker's
  // board-mutation origin check.
  const forwardedHost = Array.isArray(headers["x-forwarded-host"])
    ? headers["x-forwarded-host"][0]
    : headers["x-forwarded-host"];
  const validatedHost = (forwardedHost ?? headers["host"])?.split(",")[0]?.trim();
  if (validatedHost) {
    out.set("x-forwarded-host", validatedHost);
  } else {
    out.delete("x-forwarded-host");
  }
  return out;
}

function hasRequestBody(req: Request): boolean {
  return req.method !== "GET" && req.method !== "HEAD";
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("aborted"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true },
    );
  });
}

async function fetchWithStartupRetry(
  targetUrl: string,
  init: RequestInit,
  retry: boolean,
  // Logged in place of `targetUrl`, which carries the caller-supplied query
  // string. REQUIRED, and ordered ahead of the optional `retryBudgetMs` so it
  // can be: the compiler is what stops a new caller from reintroducing the
  // leak (PEN-2996), rather than a runtime placeholder nothing can test. It
  // deliberately has no default — defaulting to `targetUrl` would make the
  // leak silently reappear for any caller that forgot to pass it.
  targetUrlForLog: string,
  retryBudgetMs?: number,
): Promise<Response> {
  let attempt = 0;
  let backoffMs = PROXY_GET_RETRY_INITIAL_MS;
  const startedAtMs = Date.now();
  while (true) {
    try {
      return await fetch(targetUrl, init);
    } catch (err) {
      const signal = init.signal instanceof AbortSignal ? init.signal : null;
      if (!retry || signal?.aborted) throw err;
      attempt += 1;
      const remainingBudgetMs = retryBudgetMs === undefined
        ? Number.POSITIVE_INFINITY
        : retryBudgetMs - (Date.now() - startedAtMs);
      if (remainingBudgetMs <= 0) throw err;
      const nextRetryMs = Math.min(backoffMs, remainingBudgetMs);
      logger.warn(
        { err, targetUrl: targetUrlForLog, method: init.method, attempt, nextRetryMs },
        "worker-tier proxy: worker tier fetch failed; retrying idempotent request",
      );
      await sleep(nextRetryMs, signal ?? new AbortController().signal);
      backoffMs = Math.min(backoffMs * 2, PROXY_GET_RETRY_MAX_MS);
    }
  }
}

/**
 * BLO-47803. True only for failures that prove the request never reached the
 * target (nothing listening, no route, connect timed out), so serving it
 * locally cannot execute a POST twice. A reset after connecting is NOT one.
 */
const CONNECT_PHASE_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function isConnectPhaseError(err: unknown): boolean {
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === "string" && CONNECT_PHASE_ERROR_CODES.has(cause.code);
}

/**
 * Build an Express handler that reverse-proxies the request to the worker
 * tier at `workersInternalUrl`.
 */
function createWorkerProxyHandler(
  target: string | ((res: ExpressResponse) => string),
  streaming: boolean,
  requestTimeoutMs: number,
  {
    route,
    hop,
    extraHeaders = {},
    serveLocallyIfUnreachable = false,
  }: {
    /**
     * The allowlist path pattern this handler was registered for, used as the
     * `route` label on the failure counter and as log context. The PATTERN,
     * never `req.path`: `:pluginId` and `:endpointKey` are caller-supplied, and
     * interpolating them would turn a bounded label into unbounded cardinality
     * from an unauthenticated webhook route (PEN-4100).
     */
    route: string;
    /**
     * Which proxy hop this handler implements, for the `hop` label on the
     * failure counter. Fixed at registration, never derived from the request:
     * the two hops are two different registrations of the same route table,
     * and only the registering call site knows which one it is building
     * (PEN-5140).
     */
    hop: WorkerTierProxyHop;
    extraHeaders?: Record<string, string>;
    /**
     * BLO-47803: when the target cannot be connected to, hand the request to
     * the next matching route (the local handler) instead of replying 502.
     * Also turns off the GET startup retry, which would otherwise spin until
     * the request timeout against a dead holder.
     */
    serveLocallyIfUnreachable?: boolean;
  },
): RequestHandler {
  return async (req, res, next) => {
    const workersInternalUrl = typeof target === "string" ? target : target(res);
    const targetUrl = `${workersInternalUrl}${req.originalUrl}`;
    // The same URL with the query string dropped on untrusted webhook routes.
    // `req.originalUrl` is sender-authored on those routes, so interpolating
    // the raw one into a log payload re-opens the query half of the
    // BLO-29716 guard (PEN-2996). Scrub the relative part, THEN prepend the
    // origin — the route patterns are anchored at the path root and match
    // nothing against an absolute URL.
    const targetUrlForLog = `${workersInternalUrl}${urlForLog(req.originalUrl) ?? ""}`;
    const controller = new AbortController();

    // Set when the downstream client goes away before we finished
    // responding. Distinguishes an expected teardown (no need to log or
    // reply) from a real worker-tier failure (must log + 502).
    let clientDisconnected = false;
    res.on("close", () => {
      if (!res.writableFinished) clientDisconnected = true;
      controller.abort();
    });

    // Non-streaming requests get a hard timeout. Streaming (SSE) requests get
    // only a bounded startup retry budget; after the worker responds, the
    // stream itself stays open until the client disconnects.
    //
    // ponytail: a streaming request that has started has NO deadline, so a
    // worker that accepts the SSE connection and then goes silent produces no
    // abort, no catch, and no counter increment — the request just hangs and
    // the failure series stays quiet. Silence on this metric is therefore not
    // proof of health for the streaming routes. Upgrade path if that gap
    // matters: an idle-timeout on the piped stream (reset on each chunk),
    // which is the only shape that does not also kill a healthy long-lived
    // SSE connection.
    //
    // `timedOut` records WHY the abort fired. Without it every abort surfaces
    // as "Worker tier unreachable", which is false whenever the connection
    // succeeded and the worker was merely slow — and it sends the responder
    // hunting for a missing Service endpoint that was there the whole time.
    let timedOut = false;
    const timeout = streaming
      ? undefined
      : setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, requestTimeoutMs);

    try {
      const headers = forwardRequestHeaders(req);
      for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
      // Node's runtime fetch accepts string | Uint8Array bodies, but the global
      // DOM-flavored BodyInit type (from @types/node) omits Uint8Array; cast at
      // the fetch call site below.
      let body: string | Uint8Array | undefined;
      if (hasRequestBody(req)) {
        // Forward the EXACT bytes the client sent, captured by the
        // captureRawBody verify hook on the body parsers in app.ts. This
        // preserves the bytes a provider signed, so downstream HMAC
        // verification (Slack/Linear webhooks) matches. Re-serializing via
        // JSON.stringify(req.body) corrupts the signed bytes — it drops the
        // original form-urlencoded payload entirely (Slack interactivity) and
        // does not reproduce non-canonical JSON byte-for-byte. The
        // content-type is carried untouched by forwardRequestHeaders; we must
        // NOT override it. rawBody is present for the non-multipart requests
        // handled by the current proxy allowlist; the JSON.stringify fallback
        // is a defensive guard that should not fire in practice.
        const stashedRaw = (req as unknown as { rawBody?: Buffer }).rawBody;
        if (stashedRaw) {
          // Zero-copy Uint8Array view of the exact captured bytes. (Buffer is a
          // Uint8Array subclass but is not assignable to BodyInit directly.)
          body = new Uint8Array(
            stashedRaw.buffer,
            stashedRaw.byteOffset,
            stashedRaw.byteLength,
          );
        } else {
          body = JSON.stringify(req.body ?? {});
          headers.set("content-type", "application/json");
        }
      }

      const retryStartupRace = req.method === "GET" && !serveLocallyIfUnreachable;
      const retryBudgetMs = streaming
        ? readPositiveIntegerEnv(
          "PAPERCLIP_WORKER_PROXY_STREAM_STARTUP_RETRY_BUDGET_MS",
          PROXY_STREAM_STARTUP_RETRY_BUDGET_MS,
        )
        : undefined;
      const upstream = await fetchWithStartupRetry(targetUrl, {
        method: req.method,
        headers,
        // Uint8Array is a valid runtime fetch body; the DOM BodyInit type omits it.
        body: body as BodyInit | undefined,
        redirect: "manual",
        signal: controller.signal,
      }, retryStartupRace, targetUrlForLog, retryBudgetMs);

      if (upstream.status >= 500) {
        // The worker tier reached us but failed the operation. Forward it
        // verbatim, but log so the failure is visible from API-tier logs.
        logger.warn(
          { targetUrl: targetUrlForLog, method: req.method, status: upstream.status },
          "worker-tier proxy: worker tier returned a server error",
        );
      }

      res.status(upstream.status);
      for (const [name, value] of upstream.headers.entries()) {
        if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
        res.setHeader(name, value);
      }

      if (upstream.body) {
        await new Promise<void>((resolve, reject) => {
          const nodeStream = Readable.fromWeb(
            upstream.body as Parameters<typeof Readable.fromWeb>[0],
          );
          nodeStream.on("error", reject);
          res.on("error", reject);
          res.on("finish", resolve);
          nodeStream.pipe(res);
        });
      } else {
        res.end();
      }
    } catch (err) {
      // Client left before we finished — expected, nothing to report.
      if (clientDisconnected) return;
      if (serveLocallyIfUnreachable && !timedOut && !res.headersSent && isConnectPhaseError(err)) {
        logger.warn(
          { err, targetUrl: targetUrlForLog, method: req.method, route },
          "plugin holder forward: lease holder unreachable; serving locally",
        );
        next("route");
        return;
      }
      // `headersSent` is definitive proof the worker responded: those headers
      // were read off the upstream response above and forwarded. Counting
      // that as `unreachable` would send the responder hunting for a missing
      // Service endpoint that demonstrably answered — the same wrong-cause
      // chase this split exists to remove. It is reachable on the streaming
      // routes in particular, where `timeout` is undefined and `timedOut` can
      // never become true, so a worker that streams and then dies mid-body
      // lands here with no other way to be labelled.
      const failureReason = timedOut
        ? "timeout"
        : res.headersSent
        ? "mid_stream"
        : "unreachable";
      recordWorkerTierProxyFailure(failureReason, route, hop);
      logger.error(
        // `targetUrlForLog`, not `targetUrl`: the raw URL carries the
        // caller-supplied query string (PEN-2996). The failure split and the
        // requestTimeoutMs context from BLO-31945 are kept as-is. `route` is
        // the allowlist pattern, so the log and the counter agree on which
        // proxied route failed without re-deriving it from the URL.
        {
          err,
          targetUrl: targetUrlForLog,
          method: req.method,
          route,
          hop,
          reason: failureReason,
          requestTimeoutMs,
        },
        failureReason === "timeout"
          ? "worker-tier proxy: worker tier did not respond before the proxy timeout"
          : failureReason === "mid_stream"
          ? "worker-tier proxy: worker tier response failed after headers were flushed"
          : "worker-tier proxy: failed to relay request to worker tier",
      );
      if (!res.headersSent) {
        res
          .status(timedOut ? 504 : 502)
          .json({
            error: timedOut
              ? `Worker tier did not respond within ${requestTimeoutMs}ms — plugin operation could not be completed.`
              : "Worker tier unreachable — plugin operation could not be completed.",
          });
      } else {
        // Headers already flushed: the response is now a truncated stream.
        // Destroy the socket so the client sees a broken connection rather
        // than a clean end it would mistake for a complete response.
        res.destroy(err instanceof Error ? err : undefined);
      }
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
}

/**
 * Register reverse-proxy handlers for the worker-dependent plugin routes on
 * `router`. Must be called before the real plugin route handlers are
 * registered so Express matches the proxy first and the worker-bound
 * handlers never run on the API tier.
 */
export function registerWorkerTierProxyRoutes(
  router: Router,
  workersInternalUrl: string,
  options: WorkerTierProxyOptions = {},
): void {
  const defaultTimeoutMs = options.requestTimeoutMs ?? PROXY_REQUEST_TIMEOUT_MS;
  const pluginApiTimeoutMs =
    options.pluginApiRequestTimeoutMs ?? PROXY_PLUGIN_API_REQUEST_TIMEOUT_MS;

  for (const route of WORKER_DEPENDENT_PLUGIN_ROUTES) {
    const timeoutMs =
      route.timeoutProfile === "plugin-api" ? pluginApiTimeoutMs : defaultTimeoutMs;
    const handlers: RequestHandler[] = [];
    if (route.preProxyAuth === "board-org") {
      handlers.push(boardOrgAccessProxyGuard);
    }
    handlers.push(createWorkerProxyHandler(
      workersInternalUrl,
      route.streaming ?? false,
      timeoutMs,
      { route: route.path, hop: "worker" },
    ));
    router[route.method](
      route.path,
      ...handlers,
    );
  }
  // Materialize {reason, route} at zero for every proxied route, so a quiet
  // route reads as 0 rather than as an absent series (PEN-4100).
  initWorkerTierProxyRouteSeries(WORKER_DEPENDENT_PLUGIN_ROUTES.map((r) => r.path), "worker");
  logger.info(
    {
      workersInternalUrl,
      routeCount: WORKER_DEPENDENT_PLUGIN_ROUTES.length,
      requestTimeoutMs: defaultTimeoutMs,
      pluginApiRequestTimeoutMs: pluginApiTimeoutMs,
    },
    "worker-tier proxy: API tier will forward worker-dependent plugin routes",
  );
}

/**
 * Set on a request a follower worker has already forwarded to the scheduler
 * lease holder. The receiver always serves such a request itself, so a lease
 * that moves mid-flight costs one stale hop, never a forwarding loop.
 */
export const PLUGIN_HOLDER_FORWARDED_HEADER = "x-paperclip-plugin-holder-forwarded";

/**
 * Worker tier, `replicas > 1` (BLO-47803): forward the same worker-dependent
 * plugin routes from a follower worker pod to the scheduler lease holder.
 *
 * The `-workers` Service load-balances across every worker pod, but plugin
 * lifecycle changes propagate only in-process, and the plugin event outbox
 * runs on the lease holder only. Serving every plugin route on the holder
 * makes the holder's plugin set the one that answers webhooks, `api/*`,
 * bridge calls and SSE streams, whichever pod the Service picked.
 *
 * `resolveHolderUrl` returns null when this process should serve the request
 * itself: it is the holder, there is no lease, or the holder advertises no
 * address. Null is today's behaviour. A holder that cannot be connected to is
 * served locally too (see `serveLocallyIfUnreachable`).
 */
export function registerPluginHolderForwardRoutes(
  router: Router,
  resolveHolderUrl: () => Promise<string | null>,
  options: WorkerTierProxyOptions = {},
): void {
  const defaultTimeoutMs = options.requestTimeoutMs ?? PROXY_REQUEST_TIMEOUT_MS;
  const pluginApiTimeoutMs =
    options.pluginApiRequestTimeoutMs ?? PROXY_PLUGIN_API_REQUEST_TIMEOUT_MS;
  const decide: RequestHandler = async (req, res, next) => {
    if (req.headers[PLUGIN_HOLDER_FORWARDED_HEADER] !== undefined) return next("route");
    let url: string | null = null;
    try {
      url = await resolveHolderUrl();
    } catch (err) {
      logger.warn({ err }, "plugin holder forward: could not resolve the lease holder; serving locally");
    }
    if (!url) return next("route");
    res.locals.pluginHolderUrl = url;
    next();
  };
  for (const route of WORKER_DEPENDENT_PLUGIN_ROUTES) {
    const timeoutMs =
      route.timeoutProfile === "plugin-api" ? pluginApiTimeoutMs : defaultTimeoutMs;
    const handlers: RequestHandler[] = [decide];
    if (route.preProxyAuth === "board-org") handlers.push(boardOrgAccessProxyGuard);
    handlers.push(createWorkerProxyHandler(
      (res) => res.locals.pluginHolderUrl as string,
      route.streaming ?? false,
      timeoutMs,
      {
        route: route.path,
        hop: "holder",
        extraHeaders: { [PLUGIN_HOLDER_FORWARDED_HEADER]: "1" },
        // A holder that crashed keeps its lease row until the TTL lapses
        // (~45 s); serve locally rather than fail every call in that window.
        // ponytail: a black-holed address waits out undici's 10 s connect
        // timeout per request; add a shorter connect deadline (undici Agent)
        // if that window ever matters.
        serveLocallyIfUnreachable: true,
      },
    ));
    router[route.method](route.path, ...handlers);
  }
  initWorkerTierProxyRouteSeries(WORKER_DEPENDENT_PLUGIN_ROUTES.map((r) => r.path), "holder");
}
