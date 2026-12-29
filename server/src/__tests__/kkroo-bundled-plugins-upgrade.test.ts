import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installKkrooLocalPlugins } from "../bootstrap/kkroo-bundled-plugins.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

afterEach(() => vi.restoreAllMocks());

describe("bundled plugin upgrade that adds a capability", () => {
  it("enables the plugin left in upgrade_pending so its worker is not stopped until the next boot", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(repoRoot);
    const posts: string[] = [];
    const fetchInternal = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (init?.method === "POST") posts.push(path);
      if (path === "/api/plugins" && !init) {
        return Response.json([
          {
            id: "p1",
            pluginKey: "paperclip-plugin-linear",
            status: "ready",
            version: "0.0.1",
            packagePath: resolve(repoRoot, "packages/plugins/paperclip-plugin-linear"),
          },
        ]);
      }
      if (path === "/api/plugins/p1/upgrade") return Response.json({ status: "upgrade_pending" });
      if (path === "/api/plugins/p1/enable") return Response.json({ status: "ready" });
      return Response.json({});
    });

    await installKkrooLocalPlugins({ baseUrl: "http://internal", fetchInternal });

    expect(posts.filter((path) => path.startsWith("/api/plugins/p1/"))).toEqual([
      "/api/plugins/p1/upgrade",
      "/api/plugins/p1/enable",
    ]);
  });
});

describe("bundled plugin that an admin disabled", () => {
  it.each([
    ["an older version", resolve(repoRoot, "packages/plugins/paperclip-plugin-linear")],
    ["another package path", null],
  ])("stays off at start with %s", async (_case, packagePath) => {
    vi.spyOn(process, "cwd").mockReturnValue(repoRoot);
    const posts: string[] = [];
    const fetchInternal = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (init?.method === "POST") posts.push(`${path} ${init.body ?? ""}`);
      if (path === "/api/plugins" && !init) {
        return Response.json([
          { id: "p1", pluginKey: "paperclip-plugin-linear", status: "disabled", version: "0.0.1", packagePath },
        ]);
      }
      return Response.json({});
    });

    await installKkrooLocalPlugins({ baseUrl: "http://internal", fetchInternal });

    expect(posts.filter((post) => post.includes("/p1/") || post.includes("paperclip-plugin-linear"))).toEqual([]);
    expect(posts.some((post) => post.includes("paperclip-plugin-slack"))).toBe(true);
  });
});
