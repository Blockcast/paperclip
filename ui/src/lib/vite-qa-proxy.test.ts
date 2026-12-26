import { describe, expect, it } from "vitest";
// @ts-expect-error untyped .mjs config
import config from "../../vite.qa.config.mjs";

type Headers = { host?: string; origin?: string };
const handlers: Record<string, (proxyReq: unknown, req: { headers: Headers }) => void> = {};
config.server.proxy["/api"].configure({
  on: (event: string, handler: (typeof handlers)[string]) => {
    handlers[event] = handler;
  },
});

function rewrites(event: string, headers: Headers) {
  let rewritten = false;
  handlers[event]({ setHeader: () => (rewritten = true) }, { headers });
  return rewritten;
}

describe.each(["proxyReq", "proxyReqWs"])("QA dev proxy %s", (event) => {
  it.each(["localhost:5179", "qa.localhost:5179", "10.0.0.5:5179", "[::1]:5179"])(
    "rewrites Origin for its own pages and for clients without one on %s",
    (host) => {
      expect(rewrites(event, { host, origin: `http://${host}` })).toBe(true);
      expect(rewrites(event, { host })).toBe(true);
    },
  );

  it.each<Headers>([
    { host: "localhost:5179", origin: "http://other.example" },
    { host: "localhost:5179", origin: "http://localhost:9999" },
    { host: "localhost:5179", origin: "null" },
    { host: "other.example:5179", origin: "http://other.example:5179" },
    { host: "other.example:5179" },
  ])("leaves the request unchanged for %o", (headers) => {
    expect(rewrites(event, headers)).toBe(false);
  });
});
