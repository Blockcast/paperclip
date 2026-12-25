import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, plugins, pluginState } from "@paperclipai/db";
import { linearOAuthPopupPage, linearOAuthPopupRoutes } from "../routes/linear-auth.js";
import { pluginStateStore } from "../services/plugin-state-store.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const PUBLIC_ORIGIN = "https://paperclip.example.test";

function runScript(page: string, helloFrom: string[] = []) {
  const postMessage = vi.fn();
  const addEventListener = vi.fn();
  const script = page.slice(page.indexOf("<script>") + 8, page.indexOf("</script>"));
  new Function("window", script)({ opener: { postMessage }, location: { origin: PUBLIC_ORIGIN }, addEventListener, close() {} });
  for (const origin of helloFrom) {
    addEventListener.mock.calls[0]![1]({ origin, data: { type: "linear-oauth-hello" } });
  }
  return postMessage.mock.calls;
}

describe("linearOAuthPopupPage", () => {
  it("encodes query values for both HTML and the inline script", () => {
    const value = `</script><i a="1" b='2'>&`;
    const page = linearOAuthPopupPage({ code: value, state: value, error: value });

    expect(page).not.toContain("<i ");
    expect(page.match(/<\/script>/g)).toHaveLength(1);
    expect(page).toContain("<h1>OAuth Error: &#60;/script&#62;&#60;i a=&#34;1&#34; b=&#39;2&#39;&#62;&#38;</h1>");
    expect(page).not.toContain('"*"');
    expect(runScript(page)).toEqual([
      [{ type: "linear-oauth-callback", code: value, state: value, error: value }, PUBLIC_ORIGIN],
    ]);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("linearOAuthPopupRoutes", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-linear-oauth-popup-");
    db = createDb(tempDb.connectionString);
    const [plugin] = await db.insert(plugins).values({
      pluginKey: "paperclip-plugin-linear",
      packageName: "paperclip-plugin-linear",
      version: "0.0.0",
      manifestJson: {} as never,
    }).returning();
    // Written the way the plugin's `oauth-start` action writes it.
    await pluginStateStore(db).set(plugin!.id, { scopeKind: "instance", stateKey: "oauth-state:s", value: {} });
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function targetsFor(popupDb: typeof db, query: string, helloFrom: string[] = [], anyLoopbackPort = true) {
    const app = express();
    app.use(linearOAuthPopupRoutes(popupDb, [
      "http://host.internal:3100", "http://::1", "", PUBLIC_ORIGIN,
      "https://*.wild.test", "*.bare.test", "http://10.*",
      "https://*.Port.test:*/**", "http://192.168.*.10", "https://app-?.q.test", "s-?.q.test",
      "http://172.?.*", "http://localhost:3100", "http://127.0.0.1:517?", "*.deep.test/**/**",
      "*://localhost:4173", "https://127.0.0.?:4173",
      // Mistyped or path-pinned entries: none of them may match or become a target.
      "https://*/oauth/cb", "/*", "app.example.test/login?next=https://app.example.test", "https://bad host/**",
    ], anyLoopbackPort));
    const res = await request(app).get(`/callback?${query}`);
    expect(res.status).toBe(200);
    return runScript(res.text, helloFrom).map(([, target]) => target);
  }

  it("answers a hello from a wildcard or other-port origin, and no other", async () => {
    const answered = [
      "https://ui.wild.test",
      "http://ui.bare.test",
      "http://10.1.2.3",
      "https://paperclip.example.test:8443",
      "http://host.internal:9000",
      "https://ui.port.test:8443",
      "http://192.168.7.10",
      "https://app-1.q.test",
      "http://s-2.q.test",
      "http://172.1.2.3",
      "https://ui.deep.test",
      "http://localhost:5173",
    ];
    const ignored = [
      "http://ui.wild.test",
      "https://wild.test.evil.test",
      "http://10.evil.test",
      "https://paperclip.example.test.evil.test",
      "null",
      "https://app-12.q.test",
      "http://192.168.evil.10",
      "http://172.1.evil.test",
      "https://anywhere.evil.test",
    ];
    const direct = await targetsFor(db, "code=c&state=s");
    expect(await targetsFor(db, "code=c&state=s", [...answered, ...ignored])).toEqual([...direct, ...answered]);
    expect(await targetsFor(db, "code=c&state=other", answered)).toEqual([PUBLIC_ORIGIN]);
  });

  it("requires a listed loopback port on a public deployment", async () => {
    const hellos = ["http://localhost:5173", "http://127.0.0.1:6000", "http://127.0.0.1:5173", "http://host.internal:9000"];
    const answered = await targetsFor(db, "code=c&state=s", hellos, false);
    expect(answered).toEqual([PUBLIC_ORIGIN, "http://host.internal:3100", "http://localhost:3100", "http://127.0.0.1:5173", "http://host.internal:9000"]);
  });

  it("keeps the listed port for a wildcard scheme or loopback host on a public deployment", async () => {
    const listed = ["http://localhost:4173", "https://127.0.0.1:4173"];
    const others = ["http://localhost:6000", "https://127.0.0.1:6000"];
    const direct = await targetsFor(db, "code=c&state=s", [], false);
    expect(await targetsFor(db, "code=c&state=s", [...listed, ...others], false)).toEqual([...direct, ...listed]);
  });

  it("stops naming private origins once the state is stale", async () => {
    await db.update(pluginState).set({ updatedAt: new Date(Date.now() - 11 * 60_000) });
    expect(await targetsFor(db, "code=c&state=s", ["https://ui.wild.test"])).toEqual([PUBLIC_ORIGIN]);
    await db.update(pluginState).set({ updatedAt: new Date() });
  });

  it("also targets the trusted private origins while the flow is pending", async () => {
    expect(await targetsFor(db, "code=c&state=s")).toEqual([PUBLIC_ORIGIN, "http://host.internal:3100", "http://localhost:3100"]);
  });

  it("targets only its own origin for an unknown or missing state, or a failed lookup", async () => {
    const broken = { select: () => { throw new Error("db down"); } } as never;
    expect(await targetsFor(db, "code=c&state=other")).toEqual([PUBLIC_ORIGIN]);
    expect(await targetsFor(db, "code=c")).toEqual([PUBLIC_ORIGIN]);
    expect(await targetsFor(broken, "code=c&state=s")).toEqual([PUBLIC_ORIGIN]);
  });
});
