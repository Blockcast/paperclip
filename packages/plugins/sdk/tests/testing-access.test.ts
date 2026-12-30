import { describe, expect, it } from "vitest";

import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1, PluginAccessMember } from "../src/types.js";

const manifest = {
  id: "paperclip.test-access",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Test Access",
  description: "Test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["access.members.write"],
  entrypoints: {},
} satisfies PaperclipPluginManifestV1;

function harnessWith(status: string, capabilities = manifest.capabilities as string[]) {
  const harness = createTestHarness({ manifest, capabilities: capabilities as typeof manifest.capabilities });
  harness.seed({
    accessMembers: [
      { id: "member-a", companyId: "company-a", principalType: "user", principalId: "user-a", status, membershipRole: "admin" } as PluginAccessMember,
    ],
  });
  return (patch: Record<string, unknown>) => harness.ctx.access.members.update("member-a", patch, "company-a");
}

describe("createTestHarness member update", () => {
  it("needs the grant capability to restore an archived member", async () => {
    await expect(harnessWith("archived")({ status: "active" })).rejects.toThrow("authorization.grants.write");
    await expect(harnessWith("suspended")({ status: "active" })).resolves.toMatchObject({ status: "active" });
  });

  it("rejects a role the host would reject", async () => {
    const update = harnessWith("active", ["access.members.write", "authorization.grants.write"]);
    await expect(update({ membershipRole: "member" })).rejects.toThrow();
  });
});
