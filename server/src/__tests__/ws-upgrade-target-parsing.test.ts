import type { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { setupEnvironmentCustomImageTerminalWebSocketServer } from "../realtime/environment-custom-image-terminal-ws.js";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";

function liveEvents(server: Server) {
  const wss = setupLiveEventsWebSocketServer(server, {} as never, { deploymentMode: "local_trusted" });
  server.on("close", () => (wss as unknown as EventEmitter).emit("close"));
}

function terminal(server: Server) {
  setupEnvironmentCustomImageTerminalWebSocketServer(server, {} as never, { customImageService: {} as never });
}

// A raw socket, because WebSocket clients will not send a target like this.
async function upgrade(server: Server, target: string) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return new Promise<string>((resolve, reject) => {
    let response = "";
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    });
    socket.on("data", (chunk) => (response += chunk));
    socket.on("close", () => resolve(response));
    socket.on("error", reject);
  });
}

describe("WebSocket upgrade with an unparseable target", () => {
  it.each([
    ["the live-events listener", [liveEvents]],
    ["the terminal listener", [terminal]],
    ["both listeners, in startup order", [terminal, liveEvents]],
  ])("is refused once by %s", async (_name, listeners) => {
    const server = createServer();
    for (const listen of listeners) listen(server);
    try {
      const response = await upgrade(server, "//[");
      expect(response).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
      expect(response.match(/HTTP\/1\.1/g)).toHaveLength(1);
    } finally {
      server.close();
    }
  });
});
