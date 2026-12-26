// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LinearSettingsPage } from "../src/ui/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("clears the unowned notice after an import claims the connection, even if it fails", async () => {
  let unowned = true;
  (globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
    sdkUi: {
      usePluginAction: (key: string) => async () => {
        if (key === "oauth-status") return { connected: true, unowned };
        if (key === "trigger-import") {
          unowned = false;
          throw { message: "Linear is unavailable" };
        }
        return {};
      },
    },
  };
  vi.stubGlobal("fetch", async () => Response.json({ configJson: {} }));

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const context = { companyId: "company-1" } as never;
  await act(async () => root.render(createElement(LinearSettingsPage, { context })));
  expect(container.textContent).toContain("No company owns this connection yet");

  const importButton = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Import issues"))!;
  await act(async () => importButton.click());

  expect(container.textContent).not.toContain("No company owns this connection yet");
  expect(container.textContent).toContain("Linear is unavailable");
  await act(async () => root.unmount());
});
