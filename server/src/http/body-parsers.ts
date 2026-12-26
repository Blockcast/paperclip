// Shared request body-parser stack, mounted by createApp on BOTH the API tier
// and the worker tier. Kept in its own express-only module (no DB / app deps)
// so it can be unit-tested in isolation.
//
// Why three parsers, all capturing rawBody:
//   - Provider webhooks (Slack, Linear) sign the EXACT request bytes. The
//     API->worker reverse proxy forwards req.rawBody verbatim so the HMAC
//     signature still verifies on the worker tier. Anything that re-serializes
//     the parsed body (JSON.stringify(req.body)) corrupts the signed bytes.
//   - Slack interactivity (button clicks) is application/x-www-form-urlencoded
//     (`payload=<urlencoded-json>`), so express.urlencoded is required or
//     req.body stays {} and the interactivity handler (which reads
//     req.body.payload) never fires.
//   - The express.raw catch-all guarantees req.rawBody is captured for every
//     non-multipart content-type. Without it, a future webhook arriving with a
//     content-type neither json nor urlencoded handles would fall through with
//     no rawBody and silently re-break signature verification. Multipart is
//     excluded so route-scoped parsers such as Multer can consume its stream.
//     body-parser 2.x skips already-consumed streams via onFinished.isFinished
//     (NOT a req._body flag), so the catch-all only acts when json/urlencoded
//     did not — it never double-parses or clobbers a parsed req.body.

import type { IncomingMessage } from "node:http";
import express from "express";
import {
  DEFAULT_JSON_BODY_LIMIT,
  PORTABLE_JSON_BODY_LIMIT,
} from "./body-limits.js";
import { COMPANY_IMPORT_API_PATH } from "../routes/company-import-paths.js";
import { rejectRawNulInBody } from "./raw-nul-guard.js";
import { HttpError } from "../errors.js";

/** Stash the exact request bytes so downstream code can verify provider HMACs. */
function captureRawBody(
  req: express.Request,
  _res: express.Response,
  buf: Buffer,
): void {
  (req as unknown as { rawBody: Buffer }).rawBody = buf;
}

/** Match the previous wildcard behavior while leaving multipart streams unread. */
function shouldCaptureRawBody(req: IncomingMessage): boolean {
  const expressRequest = req as express.Request;
  return Boolean(expressRequest.is("*/*")) && !expressRequest.is("multipart/*");
}

// Parser errors hold the request body (`err.body`, and quoted in a parse
// message), so a client error travels on as status plus a safe message only.
function safeParserErrors(parser: express.RequestHandler): express.RequestHandler {
  return (req, res, next) => {
    parser(req, res, (err?: unknown) => {
      const { status, type, message } = (err ?? {}) as { status?: number; type?: string; message?: string };
      if (!status || status >= 500) return next(err);
      next(new HttpError(status, type === "entity.parse.failed" ? "Malformed request body" : String(message)));
    });
  };
}

/**
 * Mount the body-parser middleware stack on `app`. Order matters:
 *   1. company-import path gets a larger JSON limit (mounted first, path-scoped)
 *   2. global JSON
 *   3. global urlencoded (form bodies → req.body, e.g. Slack interactivity)
 *   4. raw catch-all (captures rawBody for any other non-multipart content-type)
 *   5. raw-NUL guard (400 instead of 500 when a parsed string holds 0x00)
 * Every parser captures req.rawBody via the same verify hook.
 *
 * The NUL guard is mounted HERE, not per route, because the set of text columns
 * an agent write can reach is open-ended -- see http/raw-nul-guard.ts. It runs
 * last so it sees whatever req.body the parsers above produced, and it is a
 * no-op for the raw catch-all's Buffer body.
 */
export function registerBodyParsers(app: express.Express): void {
  app.use(
    COMPANY_IMPORT_API_PATH,
    safeParserErrors(express.json({ limit: PORTABLE_JSON_BODY_LIMIT, verify: captureRawBody })),
  );
  app.use(safeParserErrors(express.json({ limit: DEFAULT_JSON_BODY_LIMIT, verify: captureRawBody })));
  app.use(
    safeParserErrors(
      express.urlencoded({
        extended: false,
        limit: DEFAULT_JSON_BODY_LIMIT,
        verify: captureRawBody,
      }),
    ),
  );
  app.use(
    safeParserErrors(
      express.raw({
        type: shouldCaptureRawBody,
        limit: DEFAULT_JSON_BODY_LIMIT,
        verify: captureRawBody,
      }),
    ),
  );
  app.use(rejectRawNulInBody());
}
