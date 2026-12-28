import { describe, expect, it, vi } from "vitest";
import { buildHostServices } from "../services/plugin-host-services.js";

// The check runs before any connection, so "a connection was tried" means the address passed.
vi.mock("node:http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:http")>()),
  request: () => {
    throw new Error("a connection was tried");
  },
}));

function fetchAs(url: string) {
  const eventBus = { forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }) };
  return buildHostServices({} as never, "plugin-1", "plugin-key", eventBus as never).http.fetch({ url } as never);
}

describe("addresses a plugin may fetch", () => {
  it.each([
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://172.31.0.1/",
    "http://192.168.1.1/",
    "http://169.254.1.1/",
    "http://0.0.0.0/",
    "http://[::1]/",
    "http://[::]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:a00:1]/",
    "http://[0:0:0:0:0:ffff:ac1f:1]/",
  ])("refuses %s", async (url) => {
    await expect(fetchAs(url)).rejects.toThrow("private/reserved ranges");
  });

  it.each(["http://8.8.8.8/", "http://172.32.0.1/", "http://[2606:4700::1111]/", "http://[::ffff:808:808]/"])(
    "lets %s through",
    async (url) => {
      await expect(fetchAs(url)).rejects.toThrow("a connection was tried");
    },
  );
});
