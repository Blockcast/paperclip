import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";

// BLO-67244: these routes were removed. Keep them unmounted.
describe("removed workspace routes", () => {
  let app: Awaited<ReturnType<typeof createApp>>;

  beforeAll(async () => {
    app = await createApp({} as never, {
      uiMode: "none",
      serverPort: 0,
      storageService: {} as never,
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      allowedHostnames: [],
      bindHost: "127.0.0.1",
      authReady: false,
      companyDeletionEnabled: false,
    } as never);
  }, 120_000);

  afterAll(async () => {
    await (app?.locals?.paperclipShutdown as undefined | (() => Promise<void>))?.();
  });

  it.each(["scan", "browse"])("POST /api/workspace/%s is not served", async (name) => {
    const res = await request(app).post(`/api/workspace/${name}`).set("Host", "127.0.0.1:3100").send({});

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "API route not found" });
  });
});
