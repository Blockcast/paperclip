// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LinearSettingsPage } from "../src/ui/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("removes the stored secret without saving unsaved form edits", async () => {
  (globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
    sdkUi: { usePluginAction: () => async () => ({}) },
  };
  const stored = { syncComments: true, linearWebhookSigningSecret: "__redacted__" };
  const posted: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({ configJson: stored });
    const { configJson } = JSON.parse(String(init.body));
    posted.push(configJson);
    return Response.json({ configJson });
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const context = { companyId: "company-1" } as never;
  await act(async () => root.render(createElement(LinearSettingsPage, { context })));

  const syncComments = () => container.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  await act(async () => syncComments().click());
  const remove = [...container.querySelectorAll("button")].find((b) => b.textContent === "Remove stored secret")!;
  await act(async () => remove.click());

  expect(posted).toEqual([expect.objectContaining({ syncComments: true, linearWebhookSigningSecret: "" })]);
  expect(syncComments().checked).toBe(false);
  expect(container.textContent).not.toContain("Remove stored secret");
  await act(async () => root.unmount());
});
