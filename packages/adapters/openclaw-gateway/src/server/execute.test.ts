import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { buildAgentParams, execute, resolveAuthToken, resolveSessionKey } from "./execute.js";

describe("resolveAuthToken", () => {
  it("reads a Bearer or bare header value as the token, but no other scheme", () => {
    vi.stubEnv("OPENCLAW_TOKEN", "server-token");
    try {
      expect(resolveAuthToken({}, {})).toBeNull();
      expect(resolveAuthToken({}, { authorization: "Basic proxy-credential" })).toBeNull();
      expect(resolveAuthToken({}, { "x-openclaw-auth": "Basic proxy-credential" })).toBeNull();
      expect(resolveAuthToken({}, { Authorization: "Bearer gateway-token" })).toBe("gateway-token");
      expect(resolveAuthToken({}, { "x-openclaw-auth": "gateway-token" })).toBe("gateway-token");
      expect(resolveAuthToken({}, { "x-openclaw-auth": "spaced gateway token" })).toBe("spaced gateway token");
      expect(resolveAuthToken({}, { authorization: "Token proxy-credential" })).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("skips an empty or rejected x-openclaw-auth in favour of authorization", () => {
    vi.stubEnv("OPENCLAW_TOKEN", "server-token");
    try {
      for (const legacy of ["", "Basic proxy-credential", "Bearer "]) {
        expect(resolveAuthToken({}, { "x-openclaw-auth": legacy, authorization: "Bearer gateway-token" })).toBe(
          "gateway-token",
        );
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never reads a bare scheme name as the token", () => {
    vi.stubEnv("OPENCLAW_TOKEN", "server-token");
    try {
      for (const value of ["Bearer ", "Basic"]) {
        expect(resolveAuthToken({}, { authorization: value })).toBeNull();
        expect(resolveAuthToken({}, { "x-openclaw-auth": value })).toBeNull();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("execute", () => {
  it("takes the gateway token from adapter config, not the server environment", async () => {
    vi.stubEnv("OPENCLAW_TOKEN", "server-token");
    const gateway = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const received: string[] = [];
    gateway.on("connection", (socket, request) => {
      received.push(JSON.stringify(request.headers));
      socket.on("message", (frame) => {
        received.push(String(frame));
        socket.close();
      });
      socket.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "nonce" } }));
    });
    try {
      await once(gateway, "listening");
      await execute({
        runId: "run-123",
        agent: {
          id: "agent-123",
          companyId: "company-123",
          name: "Gateway Agent",
          adapterType: "openclaw_gateway",
          adapterConfig: {},
        },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { url: `ws://127.0.0.1:${(gateway.address() as AddressInfo).port}` },
        context: {},
        onLog: async () => {},
      });
      // Upgrade headers, then the connect frame.
      expect(received).toHaveLength(2);
      expect(received.join()).not.toContain("server-token");
    } finally {
      gateway.close();
      vi.unstubAllEnvs();
    }
  });
});

describe("resolveSessionKey", () => {
  it("prefixes run-scoped session keys with the configured agent", () => {
    expect(
      resolveSessionKey({
        strategy: "run",
        configuredSessionKey: null,
        agentId: "meridian",
        runId: "run-123",
        issueId: null,
      }),
    ).toBe("agent:meridian:paperclip:run:run-123");
  });

  it("prefixes issue-scoped session keys with the configured agent", () => {
    expect(
      resolveSessionKey({
        strategy: "issue",
        configuredSessionKey: null,
        agentId: "meridian",
        runId: "run-123",
        issueId: "issue-456",
      }),
    ).toBe("agent:meridian:paperclip:issue:issue-456");
  });

  it("prefixes fixed session keys with the configured agent", () => {
    expect(
      resolveSessionKey({
        strategy: "fixed",
        configuredSessionKey: "paperclip",
        agentId: "meridian",
        runId: "run-123",
        issueId: null,
      }),
    ).toBe("agent:meridian:paperclip");
  });

  it("does not double-prefix an already-routed session key", () => {
    expect(
      resolveSessionKey({
        strategy: "fixed",
        configuredSessionKey: "agent:meridian:paperclip",
        agentId: "meridian",
        runId: "run-123",
        issueId: null,
      }),
    ).toBe("agent:meridian:paperclip");
  });
});

describe("buildAgentParams", () => {
  it("strips root-level paperclip fields from gateway agent params", () => {
    expect(
      buildAgentParams({
        payloadTemplate: {
          text: "old text",
          paperclip: { stale: true },
          keep: "value",
        },
        message: "wake text",
        sessionKey: "agent:meridian:paperclip:issue:issue-456",
        runId: "run-123",
        configuredAgentId: "meridian",
        waitTimeoutMs: 30_000,
      }),
    ).toEqual({
      keep: "value",
      message: "wake text",
      sessionKey: "agent:meridian:paperclip:issue:issue-456",
      idempotencyKey: "run-123",
      agentId: "meridian",
      timeout: 30_000,
    });
  });

  it("preserves an explicit agentId and timeout from the payload template", () => {
    expect(
      buildAgentParams({
        payloadTemplate: {
          agentId: "template-agent",
          timeout: 5_000,
        },
        message: "wake text",
        sessionKey: "paperclip",
        runId: "run-123",
        configuredAgentId: "configured-agent",
        waitTimeoutMs: 30_000,
      }),
    ).toEqual({
      agentId: "template-agent",
      timeout: 5_000,
      message: "wake text",
      sessionKey: "paperclip",
      idempotencyKey: "run-123",
    });
  });
});
