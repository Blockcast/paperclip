import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { privateHostnameGuard } from "../middleware/private-hostname-guard.js";

const unknownHostname = "blocked-host.invalid";

function createApp(opts: { enabled: boolean; allowedHostnames?: string[]; bindHost?: string; trustProxy?: string }) {
  const app = express();
  if (opts.trustProxy) app.set("trust proxy", opts.trustProxy);
  app.use(
    privateHostnameGuard({
      enabled: opts.enabled,
      allowedHostnames: opts.allowedHostnames ?? [],
      bindHost: opts.bindHost ?? "0.0.0.0",
    }),
  );
  app.get("/api/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });
  app.get("/dashboard", (_req, res) => {
    res.status(200).send("ok");
  });
  return app;
}

describe("privateHostnameGuard", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("allows requests when disabled", async () => {
    const app = createApp({ enabled: false });
    const res = await request(app).get("/api/health").set("Host", "dotta-macbook-pro:3100");
    expect(res.status).toBe(200);
  });

  it("allows loopback hostnames", async () => {
    const app = createApp({ enabled: true });
    const res = await request(app).get("/api/health").set("Host", "localhost:3100");
    expect(res.status).toBe(200);
  });

  it("allows the bracketed IPv6 loopback host", async () => {
    const app = createApp({ enabled: true });
    const res = await request(app).get("/api/health").set("Host", "[::1]:3100");
    expect(res.status).toBe(200);
  });

  it.each(["fd00::5", "FD00:0:0::5"])("allows the IPv6 bind address %s as a Host", async (bindHost) => {
    const app = createApp({ enabled: true, bindHost });
    const res = await request(app).get("/api/health").set("Host", "[fd00::5]:3100");
    expect(res.status).toBe(200);
  });

  it("does not allow the IPv6 wildcard bind host as a Host header", async () => {
    const app = createApp({ enabled: true, bindHost: "::" });
    const res = await request(app).get("/api/health").set("Host", "[::]:3100");
    expect(res.status).toBe(403);
  });

  it.each([
    ["an unbracketed allow entry", { allowedHostnames: ["FD00:0:0::1"] }],
    ["a bracketed allow entry", { allowedHostnames: ["[fd00::1]"] }],
    ["an IPv6 bind host", { bindHost: "fd00::1" }],
  ])("allows an IPv6 host matching %s", async (_name, opts) => {
    const app = createApp({ enabled: true, ...opts });
    const res = await request(app).get("/api/health").set("Host", "[fd00::1]:3100");
    expect(res.status).toBe(200);
  });

  it("allows explicitly configured hostnames", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["dotta-macbook-pro"] });
    const res = await request(app).get("/api/health").set("Host", "dotta-macbook-pro:3100");
    expect(res.status).toBe(200);
  });

  it("ignores X-Forwarded-Host when no trusted proxy is configured", async () => {
    const app = createApp({ enabled: true });
    const res = await request(app)
      .get("/api/health")
      .set("Host", `${unknownHostname}:3100`)
      .set("X-Forwarded-Host", "localhost");
    expect(res.status).toBe(403);
  });

  it.each([
    ["PAPERCLIP_INTERNAL_HOSTNAME", "paperclip-workers", "paperclip-workers"],
    ["PAPERCLIP_POD_IP", "10.1.2.3", "10.1.2.3"],
    ["PAPERCLIP_POD_IP", "fd00::5", "[fd00::5]"],
  ])("allows a peer tier that dials this pod by %s (%s)", async (name, value, host) => {
    vi.stubEnv(name, value);
    const res = await request(createApp({ enabled: true }))
      .get("/api/health")
      .set("Host", `${host}:3100`)
      .set("X-Forwarded-Host", "public.example");
    expect(res.status).toBe(200);
  });

  it("reads X-Forwarded-Host from a trusted proxy", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["dotta-macbook-pro"], trustProxy: "loopback" });
    const res = await request(app)
      .get("/api/health")
      .set("Host", "paperclip-internal:3100")
      .set("X-Forwarded-Host", "dotta-macbook-pro");
    expect(res.status).toBe(200);
  });

  it("blocks unknown hostnames with remediation command", async () => {
    const app = createApp({ enabled: true, allowedHostnames: ["some-other-host"] });
    const res = await request(app).get("/api/health").set("Host", `${unknownHostname}:3100`);
    expect(res.status).toBe(403);
    expect(res.body?.error).toContain(`please run pnpm paperclipai allowed-hostname ${unknownHostname}`);
  });

  it("blocks unknown hostnames on page routes with plain-text remediation command", async () => {
    const middleware = privateHostnameGuard({
      enabled: true,
      allowedHostnames: ["some-other-host"],
      bindHost: "0.0.0.0",
    });
    const req = {
      path: "/dashboard",
      host: `${unknownHostname}:3100`,
      header: () => undefined,
      accepts: () => "html",
    } as any;
    const res = {
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn(),
      json: vi.fn(),
    } as any;
    const next = vi.fn();

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).toHaveBeenCalledWith(
      expect.stringContaining(`please run pnpm paperclipai allowed-hostname ${unknownHostname}`),
    );
  }, 20_000);
});
