// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ACTION_KEYS } from "../src/constants.js";
import { LinearSettingsPage } from "../src/ui/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("shows why switching to a new team failed and retries without creating another", async () => {
  const createTeam = vi.fn(async () => ({ team: { id: "team-new", name: "Acme", key: "ACM" } }));
  const configure = vi.fn().mockRejectedValueOnce(new Error("webhook refused")).mockResolvedValue({ ok: true });
  const actions: Record<string, (params?: unknown) => Promise<unknown>> = {
    [ACTION_KEYS.oauthStatus]: async () => ({ connected: true }),
    [ACTION_KEYS.listTeams]: async () => ({ teams: [{ id: "team-old", name: "Old", key: "OLD" }] }),
    [ACTION_KEYS.createTeam]: createTeam,
    [ACTION_KEYS.configure]: configure,
  };
  (globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
    sdkUi: { usePluginAction: (key: string) => actions[key] ?? (async () => ({})) },
  };
  vi.stubGlobal("fetch", async () => Response.json({ configJson: {} }));

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(createElement(LinearSettingsPage, { context: { companyId: "company-1" } as never })));

  const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === text)!;
  const type = (input: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await act(async () => button("Change team").click());
  const field = (placeholder: string) => container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  await type(field("Lucitra"), "Acme");
  await type(field("LUC"), "ACM");
  await act(async () => button("Create team").click());

  expect(container.textContent).toContain("webhook refused");
  expect(container.textContent).toContain("only partly applied");
  expect(button("Create team")).toBeUndefined();
  expect(container.querySelector<HTMLSelectElement>("select")!.value).toBe("team-new");

  await act(async () => button("Use this team").click());

  expect(createTeam).toHaveBeenCalledTimes(1);
  expect(configure).toHaveBeenCalledWith({ teamId: "team-new" });
  expect(container.textContent).not.toContain("Choose a Linear team");
  await act(async () => root.unmount());
});
