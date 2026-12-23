import { describe, expect, it } from "vitest";
import { classifyDeferredWakeReopen } from "../services/deferred-wake-reopen.js";

const closedAt = new Date("2026-12-23T03:24:32Z");
const before = new Date("2026-12-22T22:55:36Z");
const after = new Date("2026-12-23T03:30:00Z");

function classify(createdAt: Record<string, Date>, overrides: object = {}) {
  return classifyDeferredWakeReopen({
    issueStatus: "done",
    commentIds: ["a", "b"],
    commentWakeIsSelfAuthored: false,
    requestedByActorType: "user",
    wakeReason: "issue_comment_mentioned",
    wakeAgentId: "woken",
    assigneeAgentId: "holder",
    assigneeUserId: null,
    completedAt: closedAt,
    cancelledAt: null,
    commentCreatedAtById: new Map(Object.entries(createdAt)),
    ...overrides,
  });
}

describe("classifyDeferredWakeReopen close-time screen (BLO-65061)", () => {
  it("does not reopen when every comment predates the close", () => {
    expect(classify({ a: before, b: before })).toBe("predates_close");
  });

  it("reads cancelledAt for a cancelled issue", () => {
    const cancelled = { issueStatus: "cancelled", completedAt: null, cancelledAt: closedAt };
    expect(classify({ a: before, b: before }, cancelled)).toBe("predates_close");
  });

  it("reopens when any comment is newer than the close", () => {
    expect(classify({ a: before, b: after })).toBe("reopen");
  });

  it("reopens on an unresolved comment id or a missing close stamp", () => {
    expect(classify({ a: before })).toBe("reopen");
    expect(classify({ a: before, b: before }, { completedAt: null })).toBe("reopen");
  });

  it.each([
    ["a user holds the issue", { assigneeAgentId: null, assigneeUserId: "user-1" }],
    ["a former assignee's follow-up", { wakeReason: "issue_commented" }],
    ["a former assignee's reopen comment", { wakeReason: "issue_reopened_via_comment" }],
  ])("does not reopen when %s", (_name, wake) => {
    expect(classify({ a: before, b: before }, wake)).toBe("predates_close");
  });

  it.each([
    ["the assignee's follow-up", { wakeReason: "issue_commented", assigneeAgentId: "woken" }],
    ["that follow-up with a mention coalesced into it", { assigneeAgentId: "woken" }],
    ["the assignee's reopen comment", { wakeReason: "issue_reopened_via_comment", assigneeAgentId: "woken" }],
    ["a mention on an unassigned issue", { assigneeAgentId: null }],
    ["a reason that cannot run on a closed issue", { wakeReason: "issue_assigned" }],
  ])("still reopens for %s", (_name, wake) => {
    expect(classify({ a: before, b: before }, wake)).toBe("reopen");
  });

  it("stays ineligible for a system wake however old its comments are", () => {
    expect(classify({ a: before, b: before }, { requestedByActorType: "system" })).toBe("ineligible");
  });
});
