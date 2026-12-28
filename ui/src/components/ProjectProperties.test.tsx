// @vitest-environment jsdom

import { act } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Project } from "@paperclipai/shared";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProjectProperties } from "./ProjectProperties";

vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("../api/goals", () => ({ goalsApi: { list: async () => [{ id: "goal-1", title: "Ship it" }] } }));
vi.mock("../api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: async () => ({}) } }));
vi.mock("../api/secrets", () => ({
  secretsApi: { list: async () => [], listUserSecretDefinitions: async () => [] },
}));
vi.mock("./environment-variables-editor", () => ({ EnvironmentVariablesEditor: () => null }));
vi.mock("./InlineEditor", () => ({ InlineEditor: () => null }));
vi.mock("@/lib/router", () => ({ Link: ({ children }: { children: ReactNode }) => <a>{children}</a> }));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function addShipItGoal(legacyGoalId: string) {
  const onUpdate = vi.fn();
  const project = {
    id: "project-1",
    companyId: "company-1",
    urlKey: "project-1",
    name: "Project",
    status: "planned",
    goalId: legacyGoalId,
    goalIds: [],
    goals: [],
    workspaces: [],
    codebase: { workspaceId: null, repoUrl: null, localFolder: null, effectiveLocalFolder: "" },
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as Project;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <ProjectProperties project={project} onUpdate={onUpdate} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => expect(container.textContent).toContain("Ship it"));
  const add = [...container.querySelectorAll("button")].find((b) => b.textContent === "Ship it");
  await act(async () => add?.click());
  await act(async () => root.unmount());
  container.remove();
  return onUpdate;
}

describe("ProjectProperties goals", () => {
  it("does not send back a legacy goal that is not in the goals list", async () => {
    const onUpdate = await addShipItGoal("unknown-goal");
    expect(onUpdate).toHaveBeenCalledWith({ goalIds: ["goal-1"] });
  });
});
