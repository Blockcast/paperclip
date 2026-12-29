import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  buildHttpLogProps,
  createHttpLogger,
  HTTP_LOG_REDACT_PATHS,
  maskInviteTokens,
  originAndPathForLog,
  shouldOmitRequestBodyFromLog,
  shouldSilenceHttpSuccessLog,
  upgradePathForLog,
  urlForLog,
} from "../middleware/http-log-policy.js";
import { registerBodyParsers } from "../http/body-parsers.js";

describe("shouldSilenceHttpSuccessLog", () => {
  it("silences cached 304 responses", () => {
    expect(shouldSilenceHttpSuccessLog("GET", "/api/issues/PAP-1383", 304)).toBe(true);
  });

  it("silences successful polling endpoints", () => {
    expect(shouldSilenceHttpSuccessLog("GET", "/api/health", 200)).toBe(true);
    expect(
      shouldSilenceHttpSuccessLog(
        "GET",
        "/api/companies/5cbe79ee-acb3-4597-896e-7662742593cd/heartbeat-runs",
        200,
      ),
    ).toBe(true);
    expect(
      shouldSilenceHttpSuccessLog(
        "GET",
        "/api/heartbeat-runs/b7044268-19b6-4b3a-a9f3-9c57dce70253/log?offset=1103894&limitBytes=256000",
        200,
      ),
    ).toBe(true);
    expect(
      shouldSilenceHttpSuccessLog(
        "GET",
        "/api/companies/5cbe79ee-acb3-4597-896e-7662742593cd/live-runs?minCount=3",
        200,
      ),
    ).toBe(true);
    expect(
      shouldSilenceHttpSuccessLog(
        "HEAD",
        "/api/companies/5cbe79ee-acb3-4597-896e-7662742593cd/sidebar-badges",
        200,
      ),
    ).toBe(true);
    expect(
      shouldSilenceHttpSuccessLog(
        "GET",
        "/api/companies/5cbe79ee-acb3-4597-896e-7662742593cd/issues?includeRoutineExecutions=true",
        200,
      ),
    ).toBe(true);
    expect(
      shouldSilenceHttpSuccessLog(
        "GET",
        "/api/companies/5cbe79ee-acb3-4597-896e-7662742593cd/activity",
        200,
      ),
    ).toBe(true);
  });

  it("silences successful static asset requests", () => {
    expect(shouldSilenceHttpSuccessLog("GET", "/", 200)).toBe(true);
    expect(shouldSilenceHttpSuccessLog("GET", "/index.html", 200)).toBe(true);
    expect(shouldSilenceHttpSuccessLog("GET", "/@fs/Users/dotta/paperclip/ui/src/main.tsx", 200)).toBe(true);
    expect(shouldSilenceHttpSuccessLog("GET", "/src/App.tsx?t=123", 200)).toBe(true);
    expect(shouldSilenceHttpSuccessLog("GET", "/site.webmanifest", 200)).toBe(true);
    expect(shouldSilenceHttpSuccessLog("GET", "/sw.js", 200)).toBe(true);
  });

  it("keeps normal successful application requests", () => {
    expect(shouldSilenceHttpSuccessLog("GET", "/api/issues/PAP-1383", 200)).toBe(false);
    expect(shouldSilenceHttpSuccessLog("PATCH", "/api/issues/PAP-1383", 200)).toBe(false);
  });

  it("keeps failing requests visible", () => {
    expect(shouldSilenceHttpSuccessLog("GET", "/api/health", 500)).toBe(false);
    expect(shouldSilenceHttpSuccessLog("GET", "/@fs/Users/dotta/paperclip/ui/src/main.tsx", 404)).toBe(false);
  });
});

// BLO-29716: plugin webhook rejections logged the whole inbound body at WARN.
// Slack's event envelope carries its verification token under a top-level
// `token`, so a live static credential was written to worker stdout on every
// rejected delivery (measured at 9/minute, 15 days running).
describe("shouldOmitRequestBodyFromLog", () => {
  it("omits the body for plugin webhook ingress", () => {
    expect(shouldOmitRequestBodyFromLog("/api/plugins/slack/webhooks/slack-events")).toBe(true);
  });

  it("omits it on the mount-relative path too, which is the form actually logged", () => {
    // httpLogger is app-wide but Express rewrites req.url while a mounted
    // router is handling the request; the WARN lines on BLO-29716 show
    // `/plugins/...`. A guard matching only the `/api` form would no-op.
    expect(shouldOmitRequestBodyFromLog("/plugins/slack/webhooks/slack-events")).toBe(true);
  });

  it("ignores the query string when matching", () => {
    expect(shouldOmitRequestBodyFromLog("/plugins/slack/webhooks/slack-events?companyId=abc")).toBe(true);
  });

  it("leaves ordinary routes logging their bodies", () => {
    expect(shouldOmitRequestBodyFromLog("/api/issues/BLO-1")).toBe(false);
    expect(shouldOmitRequestBodyFromLog("/api/plugins/slack")).toBe(false);
    expect(shouldOmitRequestBodyFromLog("/api/plugins/slack/config")).toBe(false);
    expect(shouldOmitRequestBodyFromLog(undefined)).toBe(false);
  });
});

// PEN-2996: this middleware is not the only place a request URL reaches a log
// line — the worker-tier proxy logs one too — so the rule is exported rather
// than reimplemented at each call site.
describe("urlForLog", () => {
  it("drops the query string on untrusted webhook routes", () => {
    expect(urlForLog("/api/plugins/slack/webhooks/slack-events?companyId=c1&token=shh"))
      .toBe("/api/plugins/slack/webhooks/slack-events");
  });

  it("keeps the query string everywhere else", () => {
    expect(urlForLog("/api/issues?cursor=abc")).toBe("/api/issues?cursor=abc");
  });

  it("passes undefined through so callers can log an absent URL as absent", () => {
    expect(urlForLog(undefined)).toBeUndefined();
  });

  it("does NOT match an absolute URL, which is why callers scrub before prepending an origin", () => {
    // The route patterns are anchored at the path root. Handing this an
    // already-absolute upstream URL would silently scrub nothing — the trap
    // the worker-tier proxy has to avoid when building its target URL.
    const absolute = "http://worker:3000/api/plugins/slack/webhooks/slack-events?token=shh";
    expect(urlForLog(absolute)).toBe(absolute);
  });
});

describe("upgradePathForLog", () => {
  // The credential a browser WebSocket client has no other way to send: the
  // `WebSocket` constructor cannot set an `Authorization` header, so the board
  // authenticates the live-events socket with `?token=` (PEN-3549).
  const WS_TOKEN_SENTINEL = "pcp_sentinel_agent_api_key_do_not_log";

  it("drops the query string by default — the allowlist is empty until a caller names a key", () => {
    const out = upgradePathForLog(`/api/companies/c1/live-events?token=${WS_TOKEN_SENTINEL}`);
    expect(out).not.toContain(WS_TOKEN_SENTINEL);
    expect(out).toBe("/api/companies/c1/live-events?redactedQueryKeys=1");
  });

  it("keeps the keys a caller names, and only those", () => {
    const out = upgradePathForLog(
      `/api/terminal?terminalSessionId=t1&cols=80&token=${WS_TOKEN_SENTINEL}`,
      ["terminalSessionId", "cols"],
    );
    expect(out).not.toContain(WS_TOKEN_SENTINEL);
    expect(out).toBe("/api/terminal?terminalSessionId=t1&cols=80&redactedQueryKeys=1");
  });

  // The whole point of the allowlist: a credential-bearing key nobody wrote
  // down in advance is dropped, where a denylist of `token` would have kept it.
  it("drops an unanticipated credential key an allowlist author never named", () => {
    const out = upgradePathForLog(
      `/api/terminal?terminalSessionId=t1&sessionSecret=${WS_TOKEN_SENTINEL}`,
      ["terminalSessionId", "cols", "rows"],
    );
    expect(out).not.toContain(WS_TOKEN_SENTINEL);
    expect(out).toBe("/api/terminal?terminalSessionId=t1&redactedQueryKeys=1");
  });

  it("reports how many keys it dropped, so an absent token reads differently from a scrubbed one", () => {
    expect(upgradePathForLog("/api/companies/c1/live-events")).toBe("/api/companies/c1/live-events");
    expect(upgradePathForLog("/api/companies/c1/live-events?token=x&trace=y"))
      .toBe("/api/companies/c1/live-events?redactedQueryKeys=2");
  });

  it("does not leak a repeated key's later values", () => {
    const out = upgradePathForLog(`/api/x?token=a&token=${WS_TOKEN_SENTINEL}`);
    expect(out).not.toContain(WS_TOKEN_SENTINEL);
    expect(out).toBe("/api/x?redactedQueryKeys=2");
  });

  it("passes undefined through so callers can log an absent URL as absent", () => {
    expect(upgradePathForLog(undefined)).toBeUndefined();
  });

  // An allowlisted value is non-credential by the call site's judgement, but
  // the client still chooses its bytes. Bounded for the same reason
  // `summarizeKeys` bounds a key: an unbounded caller-controlled string in a
  // log line is a volume and line-injection vector regardless of secrecy.
  it("bounds an allowlisted value a caller padded, and marks the truncation", () => {
    const long = "t".repeat(500);
    const out = upgradePathForLog(`/api/terminal?terminalSessionId=${long}`, [
      "terminalSessionId",
    ]);
    expect(out).toBeDefined();
    // URLSearchParams percent-encodes the ellipsis, so assert on the decoded form.
    const kept = new URLSearchParams(out!.split("?")[1]).get("terminalSessionId")!;
    expect(kept).toHaveLength(65); // 64 kept + the truncation marker
    expect(kept.endsWith("\u2026")).toBe(true);
    expect(out!.length).toBeLessThan(200);
  });

  it("leaves an allowlisted value inside the bound exactly as sent", () => {
    const out = upgradePathForLog("/api/terminal?cols=80&rows=24", ["cols", "rows"]);
    expect(out).toBe("/api/terminal?cols=80&rows=24");
  });

  // A newline in a log line is the injection shape the bound is partly for;
  // assert the encoded form never reaches the sink as a literal break.
  it("does not emit a literal newline from a caller-authored allowlisted value", () => {
    const out = upgradePathForLog("/api/terminal?cols=8%0Afake%20log%20line", ["cols"]);
    expect(out).not.toContain("\n");
  });

  it("drops everything from the first `?` when the URL will not parse", () => {
    // Nothing in an unparseable URL can be shown to be non-credential, so the
    // fallback keeps the path and discards the rest rather than passing it on.
    const out = upgradePathForLog(`//%%/not a url?token=${WS_TOKEN_SENTINEL}`);
    expect(out).not.toContain(WS_TOKEN_SENTINEL);
    expect(out).not.toContain("?");
  });

  it("is a different rule from urlForLog, which is the identity function on these paths", () => {
    // `urlForLog` is keyed on UNLOGGABLE_REQUEST_BODY_PATHS; no WS upgrade path
    // is on that list, which is why this helper has to exist at all.
    const raw = `/api/companies/c1/live-events?token=${WS_TOKEN_SENTINEL}`;
    expect(urlForLog(raw)).toBe(raw);
    expect(upgradePathForLog(raw)).not.toContain(WS_TOKEN_SENTINEL);
  });
});

const SENTINEL = "xoxb-sentinel-verification-token-do-not-log";
const QUERY_SENTINEL = "qs-sentinel-verification-token-do-not-log";
const slackBody = {
  token: SENTINEL,
  type: "event_callback",
  team_id: "T123",
  event: { type: "message", text: "hi" },
};
// This route reads `req.query.companyId`, so senders do put data in the query
// string on these URLs; a `?token=` there is the body leak one field over.
const slackQuery = { companyId: "c1", token: QUERY_SENTINEL };

describe("buildHttpLogProps — no credential reaches a rejection log line", () => {

  // Both statuses are exercised because customProps keys on `>= 400`, not on
  // 4xx. BLO-28659 moved the readiness guard from 400 to 503; if the guarantee
  // were coupled to one status code that change would have silently
  // reintroduced the leak. It must hold on whichever code the guard returns.
  for (const statusCode of [400, 503]) {
    it(`omits the Slack verification token on a ${statusCode} rejection`, () => {
      const props = buildHttpLogProps(
        { url: "/plugins/slack/webhooks/slack-events", body: slackBody, query: slackQuery },
        { statusCode },
      );

      expect(JSON.stringify(props)).not.toContain(SENTINEL);
      expect(JSON.stringify(props)).not.toContain(QUERY_SENTINEL);
      expect(props.reqBody).toBe("[OMITTED: untrusted webhook payload]");
      expect(props.reqQuery).toBe("[OMITTED: untrusted webhook query]");
    });

    it(`omits it on the ${statusCode} error-handler path as well`, () => {
      // The error handler stashes its own copy on res.__errorContext; that is
      // a second branch and needs the same guard.
      const props = buildHttpLogProps(
        { url: "/plugins/slack/webhooks/slack-events" },
        {
          statusCode,
          __errorContext: { error: { message: "boom" }, reqBody: slackBody, reqQuery: slackQuery },
        },
      );

      expect(JSON.stringify(props)).not.toContain(SENTINEL);
      expect(JSON.stringify(props)).not.toContain(QUERY_SENTINEL);
      expect(props.reqBody).toBe("[OMITTED: untrusted webhook payload]");
      expect(props.reqQuery).toBe("[OMITTED: untrusted webhook query]");
    });
  }

  it("is not Slack-specific: an arbitrarily-named credential is omitted too", () => {
    // The point of omitting rather than denylisting. `x_partner_signing_key`
    // is on no list and never will be, because the next plugin invents it.
    const props = buildHttpLogProps(
      {
        url: "/plugins/acme/webhooks/inbound",
        body: { x_partner_signing_key: SENTINEL, nested: { also_secret: SENTINEL } },
      },
      { statusCode: 503 },
    );

    expect(JSON.stringify(props)).not.toContain(SENTINEL);
  });

  it("keeps the rejection debuggable — size and shape, never values", () => {
    const props = buildHttpLogProps(
      { url: "/plugins/slack/webhooks/slack-events", body: slackBody, query: slackQuery, params: { pluginId: "slack" } },
      { statusCode: 503 },
    );

    expect(props.reqBodyKeys).toEqual(["event", "team_id", "token", "type"]);
    expect(props.reqBodyBytes).toBe(Buffer.byteLength(JSON.stringify(slackBody), "utf8"));
    expect(props.reqQueryKeys).toEqual(["companyId", "token"]);
    // Route params are ours (pluginId/endpointKey from the path), not the sender's.
    expect(props.reqParams).toEqual({ pluginId: "slack" });
  });

  it("bounds the length of each summarized key, since key names are sender-authored too", () => {
    const longKey = "k".repeat(500);
    const props = buildHttpLogProps(
      { url: "/plugins/acme/webhooks/inbound", body: { [longKey]: 1 }, query: { [longKey]: "v" } },
      { statusCode: 503 },
    );

    expect(JSON.stringify(props)).not.toContain(longKey);
    expect((props.reqBodyKeys as string[])[0]).toHaveLength(65); // 64 chars + ellipsis
    expect((props.reqQueryKeys as string[])[0]).toHaveLength(65);
  });

  it("still logs and redacts bodies and queries on non-webhook routes", () => {
    const props = buildHttpLogProps(
      {
        url: "/api/auth/sign-in/email",
        body: { email: "a@b.co", password: "hunter2" },
        query: { cursor: "abc", access_token: "t" },
      },
      { statusCode: 400 },
    );

    expect(props.reqBody).toEqual({ email: "a@b.co", password: "[REDACTED]" });
    expect(props.reqQuery).toEqual({ cursor: "abc", access_token: "[REDACTED]" });
  });

  it("logs nothing extra for a successful response", () => {
    expect(buildHttpLogProps({ url: "/plugins/slack/webhooks/slack-events", body: slackBody }, { statusCode: 200 })).toEqual({});
  });
});

// The seam the unit tests above cannot see: does the object pino-http actually
// hands customProps match what buildHttpLogProps expects, and does the whole
// emitted line — message, serialized `req`, custom props — stay clean? Drive
// the real wiring over a real Express request instead of hand-built literals.
describe("httpLogger over a real webhook rejection", () => {
  function captureLogger() {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    return { logger: pino({ level: "debug" }, sink), lines };
  }

  function buildApp(logger: pino.Logger, statusCode: number) {
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(logger));
    // Mounted the way app.ts mounts the API so req.url is rewritten to the
    // mount-relative form at response time, exactly as in production.
    const api = express.Router();
    api.post("/plugins/:pluginId/webhooks/:endpointKey", (_req, res) => {
      res.status(statusCode).json({ error: "rejected" });
    });
    api.post("/issues", (_req, res) => {
      res.status(400).json({ error: "bad" });
    });
    app.use("/api", api);
    return app;
  }

  async function httpLine(lines: string[]) {
    await vi.waitFor(() => {
      expect(lines.some((line) => line.includes('"res":'))).toBe(true);
    });
    return JSON.parse(lines.find((line) => line.includes('"res":'))!) as Record<string, any>;
  }

  for (const statusCode of [400, 503]) {
    it(`emits no sender value anywhere in the ${statusCode} line`, async () => {
      const { logger, lines } = captureLogger();

      await request(buildApp(logger, statusCode))
        .post(`/api/plugins/slack/webhooks/slack-events?companyId=c1&token=${QUERY_SENTINEL}`)
        .send(slackBody)
        .expect(statusCode);

      const entry = await httpLine(lines);
      const emitted = lines.join("");
      expect(emitted).not.toContain(SENTINEL);
      expect(emitted).not.toContain(QUERY_SENTINEL);

      expect(entry.reqBody).toBe("[OMITTED: untrusted webhook payload]");
      expect(entry.reqBodyKeys).toEqual(["event", "team_id", "token", "type"]);
      expect(entry.reqQuery).toBe("[OMITTED: untrusted webhook query]");
      expect(entry.reqQueryKeys).toEqual(["companyId", "token"]);
      expect(entry.reqParams).toEqual({ pluginId: "slack", endpointKey: "slack-events" });
      // The message and pino-http's own serialized `req` carry the URL too;
      // both must drop the query string, and the message is the
      // mount-relative form the field evidence on BLO-29716 showed.
      expect(entry.msg).toMatch(new RegExp(`^POST /plugins/slack/webhooks/slack-events ${statusCode}`));
      expect(entry.req.url).toBe("/api/plugins/slack/webhooks/slack-events");
      expect(entry.req.query).toBe("[OMITTED: untrusted webhook query]");
    });
  }

  it("leaves non-webhook routes logging their query and redacted body", async () => {
    const { logger, lines } = captureLogger();

    await request(buildApp(logger, 503))
      .post("/api/issues?cursor=abc")
      .send({ title: "x", password: "hunter2" })
      .expect(400);

    const entry = await httpLine(lines);
    // Untouched route: the message keeps its query string as before.
    expect(entry.msg).toBe("POST /issues?cursor=abc 400");
    expect(entry.req.url).toBe("/api/issues?cursor=abc");
    expect(entry.reqQuery).toEqual({ cursor: "abc" });
    expect(entry.reqBody).toEqual({ title: "x", password: "[REDACTED]" });
  });

  it("reports an unparsed webhook body by its byte length, with no index keys", async () => {
    const { logger, lines } = captureLogger();
    const app = express();
    registerBodyParsers(app);
    app.use(createHttpLogger(logger));
    app.post("/api/plugins/:pluginId/webhooks/:endpointKey", (_req, res) => {
      res.status(400).json({ error: "bad" });
    });
    const body = `marker ${SENTINEL} é`;

    await request(app)
      .post("/api/plugins/slack/webhooks/slack-events")
      .set("content-type", "text/plain")
      .send(body)
      .expect(400);

    const entry = await httpLine(lines);
    expect(entry.reqBodyBytes).toBe(Buffer.byteLength(body));
    expect(entry).not.toHaveProperty("reqBodyKeys");
    expect(lines.join("")).not.toContain(SENTINEL);
  });

  it("does not enumerate the indices of an unparsed body", () => {
    const body = Buffer.from(SENTINEL);
    const keys = vi.spyOn(Object, "keys");
    const entries = vi.spyOn(Object, "entries");
    try {
      for (const originalUrl of ["/api/issues", "/api/plugins/slack/webhooks/slack-events"]) {
        buildHttpLogProps({ originalUrl, body }, { statusCode: 400 });
      }
      expect(keys.mock.calls.map(([value]) => value)).not.toContain(body);
      expect(entries.mock.calls.map(([value]) => value)).not.toContain(body);
    } finally {
      keys.mockRestore();
      entries.mockRestore();
    }
  });

  // Both routes into `reqBody`: straight from `req`, and via the error context.
  for (const [statusCode, viaErrorContext] of [[400, false], [500, true]] as const) {
    it(`logs only the size of an unparsed body on a ${statusCode}`, async () => {
      const { logger, lines } = captureLogger();
      const app = express();
      registerBodyParsers(app);
      app.use(createHttpLogger(logger));
      app.post("/api/issues", (req, res) => {
        if (viaErrorContext) (res as any).__errorContext = { reqBody: req.body };
        res.status(statusCode).json({ error: "bad" });
      });
      const body = `password=${SENTINEL}`;

      await request(app).post("/api/issues").set("content-type", "text/plain").send(body).expect(statusCode);

      const entry = await httpLine(lines);
      expect(entry.reqBody).toBe(`[OMITTED: ${body.length} unparsed bytes]`);
      expect(lines.join("")).not.toContain(SENTINEL);
    });
  }
});

describe("httpLogger request header redaction", () => {
  for (const statusCode of [200, 400]) {
    it(`keeps credential headers out of the ${statusCode} line`, async () => {
      const lines: string[] = [];
      const sink = new Writable({
        write(chunk, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      app.use(createHttpLogger(pino({ redact: HTTP_LOG_REDACT_PATHS }, sink)));
      app.post("/api/invites/x/accept", (_req, res) => {
        res.status(statusCode).json({});
      });

      await request(app)
        .post("/api/invites/x/accept")
        .set("authorization", "Bearer made-up-bearer")
        .set("X-OpenClaw-Token", "made-up-openclaw-token")
        .set("X-OpenClaw-Auth", "made-up-openclaw-auth")
        .expect(statusCode);

      await vi.waitFor(() => expect(lines.join("")).toContain('"res":'));
      expect(lines.join("")).not.toContain("made-up");
      expect(lines.join("")).toContain('"x-openclaw-token":"[Redacted]"');
    });
  }
});

describe("httpLogger header allowlist", () => {
  // No pino `redact` here: the allowlist must hold on its own.
  for (const statusCode of [200, 401]) {
    it(`masks unlisted request and response headers on a ${statusCode}`, async () => {
      const lines: string[] = [];
      const sink = new Writable({
        write(chunk, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      app.use(createHttpLogger(pino(sink)));
      let seenCookie: string | undefined;
      app.post("/api/auth/sign-in/email", (req, res) => {
        seenCookie = req.headers.cookie;
        res.cookie("session", "made-up-set-cookie");
        res.setHeader("location", "/cb?code=made-up-location");
        res.status(statusCode).json({});
      });
      const credentialHeaders = [
        "authorization",
        "x-paperclip-cloud-tenant-token",
        "x-paperclip-internal-bootstrap",
        "x-paperclip-tool-gateway-token",
        "x-paperclip-dev-server-status-token",
        "x-unheard-of-webhook-secret",
        "referer",
      ];

      const response = await request(app)
        .post("/api/auth/sign-in/email")
        .set("cookie", "session=made-up-cookie")
        .set(Object.fromEntries(credentialHeaders.map((name) => [name, `made-up-${name}`])))
        .set("x-paperclip-run-id", "run-1")
        .expect(statusCode);

      await vi.waitFor(() => expect(lines.join("")).toContain('"res":'));
      expect(lines.join("")).not.toContain("made-up");
      const entry = JSON.parse(lines.join("").trim());
      expect(entry.req.headers.cookie).toBe("[Redacted]");
      expect(entry.req.headers["x-paperclip-run-id"]).toBe("run-1");
      expect(entry.res.headers["set-cookie"]).toBe("[Redacted]");
      expect(entry.res.headers["content-type"]).toContain("application/json");
      // Masking is for the log only: the handler and the client see real values.
      expect(seenCookie).toBe("session=made-up-cookie");
      expect(response.headers["set-cookie"]?.[0]).toContain("made-up-set-cookie");
    });
  }
});

describe("originAndPathForLog", () => {
  it("drops userinfo, query and fragment", () => {
    const url = new URL("wss://gw.example:8443/ws?token=t#frag");
    url.username = "user";
    url.password = "pw";
    expect(originAndPathForLog(url.href)).toBe("wss://gw.example:8443/ws");
  });

  it("never echoes a value it cannot parse, and keeps absent as absent", () => {
    expect(originAndPathForLog("user:pw@nowhere token=t")).not.toContain("token");
    expect(originAndPathForLog(null)).toBeNull();
  });
});

describe("httpLogger invite tokens", () => {
  const tokens = ["pcp_invite_made-up_token", "pcp_bootstrap_made-up-token"];

  for (const statusCode of [200, 404, 500]) {
    it(`keeps the invite token out of the ${statusCode} line`, async () => {
      const lines: string[] = [];
      const sink = new Writable({
        write(chunk, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      app.use(createHttpLogger(pino({ hooks: { streamWrite: maskInviteTokens } }, sink)));
      const api = express.Router();
      api.get("/invites/:token/onboarding", (req, res) => {
        if (statusCode === 500) {
          // What errorHandler attaches for a crash, with the token in the message.
          (res as any).__errorContext = {
            error: { message: `lookup failed for ${req.params.token}` },
            reqParams: req.params,
            reqQuery: req.query,
          };
        }
        res.status(statusCode).json({});
      });
      app.use("/api", api);

      for (const token of tokens) {
        lines.length = 0;
        await request(app)
          .get(`/api/invites/${token}/onboarding?next=%2Finvite%2F${token}`)
          .set("referer", `https://paperclip.example/invite/${token}`)
          .expect(statusCode);

        await vi.waitFor(() => expect(lines.join("")).toContain('"res":'));
        const output = lines.join("");
        expect(output).not.toContain(token);
        // The kind of token and the route stay readable.
        expect(output).toContain(`/invites/${token.slice(0, token.indexOf("_", 4) + 1)}[REDACTED]/onboarding`);
      }
    });
  }

  it("masks board-claim token/code and cli-auth secrets in every field", () => {
    const token = "ab".repeat(24);
    const code = "cd".repeat(12);
    const cli = "pcp_cli_auth_" + "ef".repeat(24);
    const line = JSON.stringify({
      msg: `GET /board-claim/${token}?code=${code} 404`,
      req: { url: `/cli-auth/x?token=${cli}`, params: { token }, query: { code } },
      reqBody: { code },
    });
    const out = maskInviteTokens(line);
    for (const secret of [token, code, cli]) expect(out).not.toContain(secret);
    expect(out).toContain("/board-claim/[REDACTED]");
    const prefixed = ["pcp_board_", "pcp_claim_", "pcp_"].map((p) => p + token);
    const out2 = maskInviteTokens(JSON.stringify({ msg: prefixed.join(" ") }));
    expect(out2).not.toContain(token);
  });
});
