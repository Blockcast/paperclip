// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { $createRangeSelection, $getRoot, $getSelection, $isRangeSelection, $setSelection, getNearestEditorFromDOMNode } from "lexical";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThemeProvider } from "../context/ThemeContext";
import { MarkdownEditor } from "./MarkdownEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The real MDXEditor: only its own export shows how it writes the text around the caret.
let container: HTMLDivElement;
beforeEach(() => {
  // jsdom has neither, and Lexical stops halfway through an update without the second.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  container = document.body.appendChild(document.createElement("div"));
});
afterEach(() => {
  container.remove();
  vi.unstubAllGlobals();
});

const PASTED = "text[^1]\n\n[^1]: note\n- x";

/** Pastes markdown the editor refuses in the text `at`, at the `|`. Gives the saved value. */
async function pasteAt(body: string, at: string) {
  const onChange = vi.fn();
  function Host() {
    const [value, setValue] = useState(body);
    return <MarkdownEditor value={value} onChange={(next) => { onChange(next); setValue(next); }} />;
  }
  const root = createRoot(container);
  await act(async () => root.render(<ThemeProvider><Host /></ThemeProvider>));
  const editable = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
  const editor = getNearestEditorFromDOMNode(editable)!;
  await act(async () => editable.focus());
  await act(async () => {
    editor.update(() => {
      const node = $getRoot().getAllTextNodes().find((text) => text.getTextContent() === at.replace("|", ""))!;
      const selection = $createRangeSelection();
      selection.anchor.set(node.getKey(), at.indexOf("|"), "text");
      selection.focus.set(node.getKey(), at.indexOf("|"), "text");
      $setSelection(selection);
    });
  });
  const event = new Event("paste", { bubbles: true, cancelable: true });
  const caret = editor.getEditorState().read(() => {
    const selection = $getSelection();
    return $isRangeSelection(selection) ? [selection.anchor.getNode().getTextContent(), selection.anchor.offset] : null;
  });
  expect(caret).toEqual([at.replace("|", ""), at.indexOf("|")]);
  Object.defineProperty(event, "clipboardData", { value: { types: ["text/plain"], getData: () => PASTED } });
  await act(async () => { editable.dispatchEvent(event); });
  const raw = container.querySelector("textarea");
  await act(async () => root.unmount());
  return { calls: onChange.mock.calls, raw: raw?.value };
}

it.each([
  { value: "* **a *b*c**\n* d\n\n@", at: "b|" },
  { value: "* **a**_b_\n* c\n\n@", at: "a|" },
  { value: "* **a *bc* d**\n* e\n\n@", at: "b|c" },
  { value: "* **a _bc_**\n* d\n\n@", at: "b|c" },
  { value: "* **Note:**&#x76;alue\n* b\n\n@", at: "Note:|" },
  { value: "* &#x61;**(b)**\n* c\n\n@", at: "a|" },
  { value: "* &#x61;*(b)*\n* c\n\n@", at: "a|" },
  { value: "* ~~(b)~~&#x61;\n* c\n\n@", at: "(b)|" },
  { value: "* ***~~ab~~***\n* c\n\n@", at: "a|b" },
  { value: "* a\\**b*\n* c\n\n@", at: "a*|" },
  { value: "* \\# a\n* c\n\n@", at: "|# a" },
  { value: "* **a b**\n* c\n\n@", at: "a| b" },
  { value: "* a [bc](https://e.org) d\n* e\n\n@", at: "b|c" },
  { value: "1. ab\n2. c\n\n@\n\nEnd", at: "a|b" },
  { value: "* a\n  * b\n    * c\n\n@\n\nEnd", at: "b|" },
  { value: "* a\n  * **bc**\n    * d\n\n@\n\n**End** x", at: "b|c" },
  { value: "> * a\n>   * b\n>     * c\n\n@\n\nEnd", at: "b|" },
  { value: "**ab** c\nd\n\n@\n\nEnd", at: "a|b" },
])("puts refused markdown pasted at $at where @ is in $value and leaves the rest as it was", async ({ value, at }) => {
  const expected = value.replace("@", PASTED);
  expect(await pasteAt(value.replace("\n\n@", ""), at)).toEqual({ calls: [[expected]], raw: expected });
});
