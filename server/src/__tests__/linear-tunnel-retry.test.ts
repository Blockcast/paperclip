import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import { registerWebhookWithToken, startLinearTunnel, stopLinearTunnel } from "../linear-tunnel.js";

vi.mock("node:child_process", () => ({
  spawn: (command: string) => {
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => true });
    queueMicrotask(() => {
      if (command === "which") child.emit("exit", 0);
      else child.stderr.emit("data", Buffer.from("https://quick-tunnel.trycloudflare.com"));
    });
    return child;
  },
}));

const unavailable = () => new Response("", { status: 503 });
const found = () =>
  Response.json({ data: { webhooks: { nodes: [{ id: "w1", label: "Paperclip Sync (auto)", url: "https://old.trycloudflare.com/api/auth/linear/webhook", allPublicTeams: false, team: { id: "team" } }] } } });

describe("Linear tunnel webhook registration", () => {
  const fetchMock = vi.fn();
  const start = () => startLinearTunnel({ port: 3100, linearToken: "token", teamId: "team", webhookSecret: "s" });

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await stopLinearTunnel();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("retries a failed list and update, then repoints the webhook", async () => {
    fetchMock
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(found())
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce(Response.json({ data: {} }));
    const info = vi.spyOn(logger, "info");
    await start();
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(info).toHaveBeenCalledWith({ id: "w1" }, "[linear-tunnel] updated existing webhook URL");
  });

  it("gives up after three retries without blaming the token's scope", async () => {
    fetchMock.mockImplementation(async () => unavailable());
    const warn = vi.spyOn(logger, "warn");
    await start();
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("admin scope");
  });

  it("does not retry after the tunnel is stopped", async () => {
    fetchMock.mockImplementation(async () => unavailable());
    await start();
    await vi.advanceTimersByTimeAsync(0);
    await stopLinearTunnel();
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves the plugin's webhook, which shares the label, and creates its own", async () => {
    const pluginHook = {
      id: "plugin",
      label: "Paperclip Sync (auto)",
      url: "https://pc.example/api/plugins/paperclip-plugin-linear/webhooks/linear",
      allPublicTeams: false,
      team: { id: "team" },
    };
    fetchMock
      .mockResolvedValueOnce(Response.json({ data: { webhooks: { nodes: [pluginHook] } } }))
      .mockResolvedValueOnce(Response.json({ data: { webhookCreate: { webhook: { id: "own" } } } }));
    await start();
    await vi.runAllTimersAsync();
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).query).toContain("webhookCreate");
  });

  it("prefers a team hook on a later page over an all-public one", async () => {
    const own = (id: string, allPublicTeams: boolean) => ({
      id,
      label: "Paperclip Sync (auto)",
      url: "https://old.trycloudflare.com/api/auth/linear/webhook",
      allPublicTeams,
      team: allPublicTeams ? null : { id: "team" },
    });
    const page = (node: object, hasNextPage: boolean) =>
      Response.json({ data: { webhooks: { pageInfo: { hasNextPage, endCursor: "c1" }, nodes: [node] } } });
    fetchMock
      .mockResolvedValueOnce(page(own("all-public", true), true))
      .mockResolvedValueOnce(page(own("team-hook", false), false))
      .mockResolvedValueOnce(Response.json({ data: {} }));
    await start();
    await vi.runAllTimersAsync();
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body).variables.id).toBe("team-hook");
  });

  it("does not report a refused delete as deleted", async () => {
    fetchMock
      .mockResolvedValueOnce(found())
      .mockResolvedValueOnce(Response.json({ data: {} }))
      .mockResolvedValueOnce(Response.json({ errors: [{ message: "nope" }] }));
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    await start();
    await vi.runAllTimersAsync();
    await stopLinearTunnel("token");
    expect(warn).toHaveBeenCalledWith(expect.anything(), "[linear-tunnel] webhook delete failed");
    expect(info).not.toHaveBeenCalledWith({ id: "w1" }, "[linear-tunnel] Linear webhook deleted");
  });

  it("skips a webhook with no URL while looking for its own", async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          data: {
            webhooks: {
              nodes: [
                { id: "app", label: "OAuth app", url: null },
                { id: "w1", label: "Paperclip Sync (auto)", url: "https://old.trycloudflare.com/api/auth/linear/webhook", allPublicTeams: false, team: { id: "team" } },
              ],
            },
          },
        }),
      )
      .mockResolvedValueOnce(Response.json({ data: {} }));
    const info = vi.spyOn(logger, "info");
    await start();
    await vi.runAllTimersAsync();
    expect(info).toHaveBeenCalledWith({ id: "w1" }, "[linear-tunnel] updated existing webhook URL");
  });

  it("drops a startup retry once a reconnect registers, and keeps the reconnect's webhook ID", async () => {
    fetchMock
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(found())
      .mockImplementation(async () => Response.json({ data: {} }));
    await start();
    await vi.advanceTimersByTimeAsync(0);
    await registerWebhookWithToken("https://quick-tunnel.trycloudflare.com", "token2", "team", "s2");
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await stopLinearTunnel("token2");
    expect(JSON.parse(fetchMock.mock.calls[3]![1].body).variables).toEqual({ id: "w1" });
  });

  it("creates a team hook when only an all-public one exists and the team is private", async () => {
    const allPublic = { id: "all", label: "Paperclip Sync (auto)", url: "https://old.trycloudflare.com/api/auth/linear/webhook", allPublicTeams: true, team: null };
    fetchMock
      .mockResolvedValueOnce(Response.json({ data: { webhooks: { nodes: [allPublic] } } }))
      .mockResolvedValueOnce(Response.json({ data: { team: { visibility: "private" } } }))
      .mockResolvedValueOnce(Response.json({ data: { webhookCreate: { webhook: { id: "w2" } } } }));
    await start();
    await vi.runAllTimersAsync();
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body).query).toContain("webhookCreate");
  });

  it("deletes every team's hook on shutdown after a team switch", async () => {
    fetchMock.mockResolvedValueOnce(found()).mockResolvedValueOnce(Response.json({ data: {} }));
    await start();
    await vi.runAllTimersAsync();
    fetchMock
      .mockResolvedValueOnce(Response.json({ data: { webhooks: { nodes: [] } } }))
      .mockResolvedValueOnce(Response.json({ data: { webhookCreate: { webhook: { id: "switched" } } } }))
      .mockImplementation(async () => Response.json({ data: {} }));
    await registerWebhookWithToken("https://quick-tunnel.trycloudflare.com", "token", "other", "s");
    await stopLinearTunnel("token");
    const deleted = fetchMock.mock.calls.slice(4).map((c) => JSON.parse(c[1].body).variables.id);
    expect(deleted).toEqual(expect.arrayContaining(["w1", "switched"]));
  });

  it("does not retry a permission refusal, and says how to fix it", async () => {
    fetchMock.mockResolvedValue(Response.json({ errors: [{ message: "Invalid scope: admin required" }] }, { status: 400 }));
    const warn = vi.spyOn(logger, "warn");
    await start();
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain("admin scope");
  });
});
