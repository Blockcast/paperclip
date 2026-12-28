import { describe, expect, it } from "vitest";
import { $createLinkNode } from "@lexical/link";
import { createEditor } from "lexical";
import { parseMentionChipHref } from "./mention-chips";
import {
  MentionAwareLinkNode,
  getMentionAwareLinkNodeInit,
  mentionAwareLinkNodeReplacement,
} from "./mention-aware-link-node";

function createTestEditor() {
  return createEditor({
    namespace: "mention-aware-link-node-test",
    nodes: [MentionAwareLinkNode, mentionAwareLinkNodeReplacement],
    onError(error: Error) {
      throw error;
    },
  });
}

describe("getMentionAwareLinkNodeInit", () => {
  it("copies link attributes without carrying over a node key", () => {
    const init = getMentionAwareLinkNodeInit({
      getURL: () => "agent://agent-123",
      getRel: () => "noreferrer",
      getTarget: () => "_blank",
      getTitle: () => "Agent mention",
    });

    expect(Object.keys(init)).toEqual(["url", "attributes"]);
    expect(init).toEqual({
      url: "agent://agent-123",
      attributes: {
        rel: "noreferrer",
        target: "_blank",
        title: "Agent mention",
      },
    });
  });

  it("replaces LinkNode creation with MentionAwareLinkNode without throwing", () => {
    const editor = createTestEditor();
    let created: unknown;

    editor.update(() => {
      created = $createLinkNode("agent://agent-123");
    });

    expect(created).toBeInstanceOf(MentionAwareLinkNode);
  });

  // Pipeline mentions have no chip yet.
  it.each([
    ["agent", "agent"],
    ["project", "project"],
    ["user", "user"],
    ["skill", "skill"],
    ["routine", "routine"],
    ["pipeline", undefined],
  ])("keeps the href of a %s mention", (kind, chip) => {
    const editor = createTestEditor();
    const href = `${kind}://abc-123`;
    let rendered = "";

    editor.update(() => {
      rendered = new MentionAwareLinkNode(href).sanitizeUrl(href);
    }, { discrete: true });

    expect(rendered).toBe(href);
    expect(parseMentionChipHref(rendered)?.kind).toBe(chip);
  });
});
