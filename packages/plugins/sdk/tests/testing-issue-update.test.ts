import { describe, expect, it } from "vitest";
import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1 } from "../src/types.js";

const manifest = {
  id: "paperclip.test-issue-update",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Test Issue Update",
  description: "Test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["issues.create", "issues.update"],
  entrypoints: {},
} satisfies PaperclipPluginManifestV1;

describe("createTestHarness issues.update", () => {
  it("refuses a field the host refuses, and keeps lifted preconditions off the record", async () => {
    const { ctx } = createTestHarness({ manifest });
    const issue = await ctx.issues.create({ companyId: "c", title: "t" });

    await expect(ctx.issues.update(issue.id, { title: "renamed", hiddenAt: new Date() } as never, "c"))
      .rejects.toThrow(/cannot set these fields \(hiddenAt\)/);
    const updated = await ctx.issues.update(issue.id, { expectedCurrentCheckoutRunId: null, status: "done" }, "c");

    expect(updated).toMatchObject({ title: "t", status: "done" });
    expect(updated).not.toHaveProperty("expectedCurrentCheckoutRunId");
  });
});
