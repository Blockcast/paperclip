// @vitest-environment jsdom

import { act } from "react";
import type { ComponentProps, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewIssueDialog } from "./NewIssueDialog";
import { flushReact, waitForAssertion } from "@/test-utils/react";

/** `onChange` of each entity selector on screen, by placeholder: the mock below draws no options to click. */
const entityChange = vi.hoisted(() => new Map<string, (value: string) => void>());

const dialogState = vi.hoisted(() => ({
  newIssueOpen: true,
  newIssueDefaults: {} as Record<string, unknown>,
  closeNewIssue: vi.fn(),
}));

const dialogContentState = vi.hoisted(() => ({
  onEscapeKeyDown: null as null | ((event: KeyboardEvent) => void),
  onPointerDownOutside: null as null | ((event: {
    detail: { originalEvent: { target: EventTarget | null } };
    preventDefault: () => void;
  }) => void),
}));

const companyState = vi.hoisted(() => ({
  companies: [
    {
      id: "company-1",
      name: "Paperclip",
      status: "active",
      brandColor: "#123456",
      issuePrefix: "PAP",
    },
  ],
  selectedCompanyId: "company-1",
  selectedCompany: {
    id: "company-1",
    name: "Paperclip",
    status: "active",
    brandColor: "#123456",
    issuePrefix: "PAP",
  },
}));

const toastState = vi.hoisted(() => ({
  pushToast: vi.fn(),
}));

const mockIssuesApi = vi.hoisted(() => ({
  create: vi.fn(),
  upsertDocument: vi.fn(),
  uploadAttachment: vi.fn(),
}));

// `list` is deliberately absent. The real `executionWorkspacesApi` has it, but
// NewIssueDialog must only ever reach for the cheaper `listSummaries`. Removing
// the vacuous `expect(list).not.toHaveBeenCalled()` assertion is what let `list`
// come off the double, not the reverse — that assertion was its only consumer
// here. The omission is not itself a tripwire, so do not read it as one. A
// regression to `list` throws inside a react-query `queryFn`; React Query
// catches that into `isError` (the client below sets `retry: false` with no
// `throwOnError`, and there is no ErrorBoundary), so the dialog renders its
// error branch instead of crashing the test. Measured by forcing the
// regression: it reddens 2 of 26 tests — the `toHaveBeenCalledWith` in "submits
// parent and goal context for sub-issues" and the "Reusing PAP-100" assertion
// in "applies project and execution workspace defaults for normal new issues".
// The other 24 swallow it.
const mockExecutionWorkspacesApi = vi.hoisted(() => ({
  listSummaries: vi.fn(),
}));

const mockProjectsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
  adapterModels: vi.fn(),
}));

const mockAuthApi = vi.hoisted(() => ({
  getSession: vi.fn(),
}));

const mockAssetsApi = vi.hoisted(() => ({
  uploadImage: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));
const mockMissingUserSecretsBannerRender = vi.hoisted(() => vi.fn());

vi.mock("../context/DialogContext", () => ({
  useDialog: () => dialogState,
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => companyState,
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => toastState,
}));

vi.mock("../api/issues", () => ({
  issuesApi: mockIssuesApi,
}));

vi.mock("../api/execution-workspaces", () => ({
  executionWorkspacesApi: mockExecutionWorkspacesApi,
}));

vi.mock("../api/projects", () => ({
  projectsApi: mockProjectsApi,
}));

vi.mock("../api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

vi.mock("../api/auth", () => ({
  authApi: mockAuthApi,
}));

vi.mock("../api/assets", () => ({
  assetsApi: mockAssetsApi,
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("../pages/secrets/MissingUserSecretsBanner", async () => {
  const React = await import("react");
  return {
    MissingUserSecretsBanner: (props: { definitionKeys?: string[] }) => {
      mockMissingUserSecretsBannerRender(props);
      return React.createElement(
        "div",
        { "data-testid": "missing-user-secrets-banner" },
        props.definitionKeys?.join(",") ?? "",
      );
    },
  };
});

vi.mock("../hooks/useProjectOrder", () => ({
  useProjectOrder: ({ projects }: { projects: unknown[] }) => ({
    orderedProjects: projects,
  }),
}));

vi.mock("../lib/recent-assignees", () => ({
  getRecentAssigneeIds: () => [],
  sortAgentsByRecency: (agents: unknown[]) => agents,
  trackRecentAssignee: vi.fn(),
}));

vi.mock("../lib/assignees", () => ({
  assigneeValueFromSelection: ({
    assigneeAgentId,
    assigneeUserId,
  }: {
    assigneeAgentId?: string;
    assigneeUserId?: string;
  }) => assigneeAgentId ? `agent:${assigneeAgentId}` : assigneeUserId ? `user:${assigneeUserId}` : "",
  currentUserAssigneeOption: () => [],
  parseAssigneeValue: (value: string) => ({
    assigneeAgentId: value.startsWith("agent:") ? value.slice("agent:".length) : null,
    assigneeUserId: value.startsWith("user:") ? value.slice("user:".length) : null,
  }),
}));

vi.mock("./MarkdownEditor", async () => {
  const React = await import("react");
  return {
    MarkdownEditor: React.forwardRef<
      { focus: () => void },
      { value: string; onChange?: (value: string) => void; placeholder?: string }
    >(function MarkdownEditorMock({ value, onChange, placeholder }, ref) {
      React.useImperativeHandle(ref, () => ({
        focus: () => undefined,
      }));
      return (
        <textarea
          aria-label={placeholder ?? "Description"}
          value={value}
          onChange={(event) => onChange?.(event.target.value)}
        />
      );
    }),
  };
});

vi.mock("./InlineEntitySelector", async () => {
  const React = await import("react");
  return {
    InlineEntitySelector: React.forwardRef<
      HTMLButtonElement,
      {
        value: string;
        placeholder?: string;
        renderTriggerValue?: (option: { id: string; label: string } | null) => ReactNode;
        onChange: (value: string) => void;
      }
    >(function InlineEntitySelectorMock({ value, placeholder, renderTriggerValue, onChange }, ref) {
      if (placeholder) entityChange.set(placeholder, onChange);
      return (
        <button ref={ref} type="button">
          {(renderTriggerValue?.(value ? { id: value, label: value } : null) ?? value) || placeholder}
        </button>
      );
    }),
  };
});

vi.mock("./AgentIconPicker", () => ({
  AgentIcon: () => null,
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({
    children,
    showCloseButton: _showCloseButton,
    onEscapeKeyDown,
    onPointerDownOutside,
    ...props
  }: ComponentProps<"div"> & {
    showCloseButton?: boolean;
    onEscapeKeyDown?: (event: KeyboardEvent) => void;
    onPointerDownOutside?: (event: unknown) => void;
  }) => {
    dialogContentState.onEscapeKeyDown = onEscapeKeyDown ?? null;
    dialogContentState.onPointerDownOutside = onPointerDownOutside as typeof dialogContentState.onPointerDownOutside;
    return <div {...props}>{children}</div>;
  },
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, type = "button", ...props }: ComponentProps<"button">) => (
    <button type={type} onClick={onClick} {...props}>{children}</button>
  ),
}));

vi.mock("@/components/ui/toggle-switch", () => ({
  ToggleSwitch: ({ checked, onCheckedChange }: { checked: boolean; onCheckedChange: () => void }) => (
    <button type="button" aria-pressed={checked} onClick={onCheckedChange}>toggle</button>
  ),
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children, disablePortal }: { children: ReactNode; disablePortal?: boolean }) => (
    <div data-disable-portal={String(Boolean(disablePortal))}>{children}</div>
  ),
}));

async function typeTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const valueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    valueSetter?.call(textarea, value);
    textarea.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: value,
        inputType: "insertText",
      }),
    );
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flushReact();
}

// Asserts the submit button exists and is clickable. Deliberately NOT a wait.
//
// `disabled` is `!titleHasText || createIssue.isPending`. `titleHasText` is
// never set by a *query* — but it is NOT synchronous on every entry path, and
// an earlier revision of this comment claimed it was. That claim caused
// BLO-32761: the two `waitForAssertion` sites retired on its authority were
// load-bearing, and dropping them reverted BLO-19290 and reddened the required
// `workspaces-a` gate on unrelated PRs.
//
// Which paths are synchronous, measured rather than assumed:
//   - typed input (`handleTitleChange`) — synchronous with the event.
//   - dialog defaults and draft restore — NOT synchronous. Both land in the
//     initialization effect (NewIssueDialog.tsx:754), which runs after the
//     first commit. Probe right after `renderDialog`: the button is already
//     rendered (its label comes from `isSubIssueMode`, which IS synchronous)
//     and `disabled=true`. It clears one tick later.
//
// So on a defaults/draft path this function needs something to have settled
// first. Prefer settling on a strictly LATER gate the click already requires —
// e.g. the `listSummaries` call, which react-query only fires once the same
// effect has set `projectId`. Where no such gate exists, wrap this in
// `waitForAssertion` and do NOT leave an `await flushReact()` in front of it: the
// flush hides the race by supplying exactly one tick of slack, and a wait that
// is a no-op on attempt 0 is the decoy described above. With the flush gone the
// wait genuinely loops every run, so deleting it fails locally instead of
// flaking in CI.
function expectSubmitEnabled(submitButton: HTMLButtonElement | undefined) {
  // Presence first, so a missing button fails as "expected undefined not to be
  // undefined". Asserting `hasAttribute` alone reports "expected undefined to
  // be false", which names the optional chain rather than the absent button.
  expect(submitButton).not.toBeUndefined();
  expect(submitButton?.hasAttribute("disabled")).toBe(false);
}

function renderDialog(container: HTMLDivElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <NewIssueDialog />
      </QueryClientProvider>,
    );
  });
  return { root, queryClient };
}

describe("NewIssueDialog", () => {
  let container: HTMLDivElement;
  let originalResizeObserver: typeof ResizeObserver | undefined;

  beforeEach(() => {
    vi.useRealTimers();
    originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    dialogState.newIssueOpen = true;
    dialogState.newIssueDefaults = {};
    dialogState.closeNewIssue.mockReset();
    dialogContentState.onEscapeKeyDown = null;
    dialogContentState.onPointerDownOutside = null;
    toastState.pushToast.mockReset();
    mockIssuesApi.create.mockReset();
    mockIssuesApi.upsertDocument.mockReset();
    mockIssuesApi.uploadAttachment.mockReset();
    mockExecutionWorkspacesApi.listSummaries.mockReset();
    mockExecutionWorkspacesApi.listSummaries.mockResolvedValue([]);
    mockProjectsApi.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Alpha",
        description: null,
        archivedAt: null,
        color: "#445566",
      },
    ]);
    mockAgentsApi.list.mockResolvedValue([]);
    mockAgentsApi.adapterModels.mockResolvedValue([]);
    mockAuthApi.getSession.mockResolvedValue({ user: { id: "user-1" } });
    mockAssetsApi.uploadImage.mockResolvedValue({ contentPath: "/uploads/asset.png" });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: false });
    mockMissingUserSecretsBannerRender.mockReset();
    localStorage.clear();
    mockIssuesApi.create.mockResolvedValue({
      id: "issue-2",
      companyId: "company-1",
      identifier: "PAP-2",
    });
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver!;
    document.body.innerHTML = "";
  });

  it("pre-fills new task descriptions with acceptance and verification headings", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const descriptionInput = container.querySelector(
      'textarea[aria-label="Add description..."]',
    ) as HTMLTextAreaElement | null;

    await waitForAssertion(() => {
      expect(descriptionInput?.value).toBe("## Acceptance criteria\n\n## Verifying signal\n");
    });

    act(() => root.unmount());
  });

  it("creates without a warning when both recommended headings are present", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const titleInput = container.querySelector('textarea[placeholder="Task title"]') as HTMLTextAreaElement;
    await typeTextareaValue(titleInput, "Well specified task");

    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    expectSubmitEnabled(submitButton);
    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        description: "## Acceptance criteria\n\n## Verifying signal",
      }),
    );
    expect(toastState.pushToast).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it("warns but still creates when a recommended heading is missing", async () => {
    dialogState.newIssueDefaults = {
      title: "Incomplete task",
      description: "## Acceptance criteria\n\n- Observable result",
    };
    const { root } = renderDialog(container);

    // Defaults entry path: `disabled` is `!titleHasText`, and `titleHasText` is
    // only set by the initialization effect after the first commit. The
    // `await flushReact()` that used to sit here supplied exactly one tick and no
    // more — the BLO-32761 shape. See the sub-task test below.
    const findSubmitButton = () => Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    await waitForAssertion(() => expectSubmitEnabled(findSubmitButton()));
    const submitButton = findSubmitButton();

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(toastState.pushToast).toHaveBeenCalledWith({
      title: "Task description is missing recommended headings",
      body: "Add `## Verifying signal` so completion and verification are explicit.",
      tone: "warn",
    });
    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Incomplete task",
        description: "## Acceptance criteria\n\n- Observable result",
      }),
    );

    act(() => root.unmount());
  });

  it("shows sub-issue context only when opened from a sub-issue action", async () => {
    dialogState.newIssueDefaults = {
      parentId: "issue-1",
      parentIdentifier: "PAP-1",
      parentTitle: "Parent issue",
      projectId: "project-1",
      goalId: "goal-1",
    };

    const { root } = renderDialog(container);
    await flushReact();

    expect(container.textContent).toContain("New sub-task");
    expect(container.textContent).toContain("Sub-task of");
    expect(container.textContent).toContain("PAP-1");
    expect(container.textContent).toContain("Parent issue");
    expect(container.textContent).toContain("Create Sub-Task");

    act(() => root.unmount());

    dialogState.newIssueDefaults = {};
    const rerendered = renderDialog(container);
    await flushReact();

    expect(container.textContent).toContain("New task");
    expect(container.textContent).toContain("Create Task");
    expect(container.textContent).not.toContain("Sub-task of");

    act(() => rerendered.root.unmount());
  });

  it("submits parent and goal context for sub-issues", async () => {
    mockProjectsApi.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Alpha",
        description: null,
        archivedAt: null,
        color: "#445566",
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
        },
      },
    ]);
    mockExecutionWorkspacesApi.listSummaries.mockResolvedValue([
      {
        id: "workspace-1",
        name: "Parent workspace",
        mode: "isolated_workspace",
        status: "active",
        branchName: "feature/pap-1",
        cwd: "/tmp/workspace-1",
        projectWorkspaceId: null,
        lastUsedAt: new Date("2026-04-06T16:00:00.000Z"),
      },
    ]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: true });
    dialogState.newIssueDefaults = {
      parentId: "issue-1",
      parentIdentifier: "PAP-1",
      parentTitle: "Parent issue",
      title: "Child issue",
      projectId: "project-1",
      executionWorkspaceId: "workspace-1",
      goalId: "goal-1",
    };

    const { root } = renderDialog(container);
    await flushReact();

    // Asserts the endpoint choice, not just that some fetch happened: the
    // dialog must ask for reuse-eligible summaries rather than the full
    // workspace list. The `not.toHaveBeenCalled()` check on `list` that used to
    // sit here could never fail — the dialog has no `list` call site, so it was
    // vacuous by construction. This `toHaveBeenCalledWith` is the enforcement
    // that replaces it: a switch to `list` reddens exactly this assertion and
    // one other in the file, because React Query swallows the resulting throw
    // everywhere else (see the module-double comment above).
    await waitForAssertion(() => {
      expect(mockExecutionWorkspacesApi.listSummaries).toHaveBeenCalledWith("company-1", {
        projectId: "project-1",
        projectWorkspaceId: undefined,
        reuseEligible: true,
      });
    });

    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Sub-Task"));
    expectSubmitEnabled(submitButton);

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Child issue",
        parentId: "issue-1",
        goalId: "goal-1",
        projectId: "project-1",
        executionWorkspaceId: "workspace-1",
        workMode: "standard",
      }),
    );

    act(() => root.unmount());
  });

  it("does not show user-secret warnings when the draft will not run an env binding that needs them", async () => {
    // The banner keys off `currentAssignee.adapterConfig.env`, so it cannot
    // render until the agents query resolves. Asserting its absence after a
    // bare `flushReact()` therefore passed for the wrong reason — and with the
    // suite defaults (`agents: []`, no assignee) there was no binding of any
    // kind to reject, so it never exercised the "does not need them" path.
    //
    // Give it a binding that genuinely does not need a secret: `required:
    // false` is excluded by `isRequiredUserSecretBinding`. Absence is now a
    // statement about that filter. No `projectId` is selected, so
    // `currentProject` is undefined before and after the projects query
    // resolves and contributes nothing either way — leaving the agents query
    // as the single gate to settle.
    dialogState.newIssueDefaults = {
      title: "Run without required secrets",
      assigneeAgentId: "agent-1",
    };
    mockAgentsApi.list.mockResolvedValue([
      {
        id: "agent-1",
        name: "CodexCoder",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {
          env: {
            OPTIONAL_TOKEN: { type: "user_secret_ref", key: "optional_token", required: false },
          },
        },
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    const { root } = renderDialog(container);

    // "Codex options" is derived from `currentAssignee.adapterType`, so it
    // appears only once the agents query has resolved and been applied — it
    // reads "Agent options" until then. Settling on it means the assertion
    // below sees a DOM where the binding is present and was filtered out,
    // rather than one where the agent has not arrived yet.
    await waitForAssertion(() => {
      expect(container.textContent).toContain("Codex options");
    });

    expect(mockMissingUserSecretsBannerRender).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  it("scopes user-secret warnings to selected runnable agent and project env bindings", async () => {
    dialogState.newIssueDefaults = {
      title: "Run with scoped secrets",
      assigneeAgentId: "agent-1",
      projectId: "project-1",
    };
    mockAgentsApi.list.mockResolvedValue([
      {
        id: "agent-1",
        name: "CodexCoder",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {
          env: {
            AGENT_TOKEN: { type: "user_secret_ref", key: "agent_token", required: true },
            OPTIONAL_TOKEN: { type: "user_secret_ref", key: "optional_token", required: false },
          },
        },
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    mockProjectsApi.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Alpha",
        description: null,
        archivedAt: null,
        color: "#445566",
        env: {
          PROJECT_TOKEN: { type: "user_secret_ref", key: "project_token", required: true },
        },
      },
    ]);

    const { root } = renderDialog(container);
    await waitForAssertion(() => {
      expect(mockMissingUserSecretsBannerRender).toHaveBeenCalledWith(
        expect.objectContaining({
          definitionKeys: ["agent_token", "project_token"],
        }),
      );
    });

    expect(container.textContent).toContain("agent_token,project_token");

    act(() => root.unmount());
  });

  it("restores the planning mode from dialog defaults", async () => {
    dialogState.newIssueDefaults = {
      title: "Planned from defaults",
      workMode: "planning",
    };

    const { root } = renderDialog(container);

    // Both assertions read state the initialization effect writes after the
    // first commit, so a single `await flushReact()` is zero margin under CI load.
    const findSubmitButton = () => Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    await waitForAssertion(() => {
      const planningButton = container.querySelector('[data-issue-work-mode="planning"]');
      expect(planningButton?.className).toContain("bg-accent");
      expectSubmitEnabled(findSubmitButton());
    });
    const submitButton = findSubmitButton();

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Planned from defaults",
        workMode: "planning",
      }),
    );

    act(() => root.unmount());
  });

  it("restores ask mode from dialog defaults", async () => {
    dialogState.newIssueDefaults = {
      title: "Question from defaults",
      workMode: "ask",
    };

    const { root } = renderDialog(container);

    // Same defaults-entry race as the planning-mode test above. This exact
    // assertion ejected merge group 36288636688 from the queue (BLO-29023) as
    // `AssertionError: expected true to be false` — the button was still
    // disabled one tick in.
    const findSubmitButton = () => Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    await waitForAssertion(() => {
      const askButton = container.querySelector('[data-issue-work-mode="ask"]');
      expect(askButton?.className).toContain("bg-accent");
      expectSubmitEnabled(findSubmitButton());
    });
    const submitButton = findSubmitButton();

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Question from defaults",
        workMode: "ask",
      }),
    );

    act(() => root.unmount());
  });

  it("selects a shared parent workspace again after a switch away and back, and never submits a reuse without a workspace", async () => {
    const policy = { enabled: true, defaultMode: "shared_workspace" };
    const workspaces = [{ id: "main-checkout", name: "Main", isPrimary: true }, { id: "side-checkout", name: "Side", isPrimary: false }];
    mockProjectsApi.list.mockResolvedValue([
      { id: "project-1", name: "Alpha", description: null, archivedAt: null, color: "#445566", executionWorkspacePolicy: policy, workspaces },
      { id: "project-2", name: "Beta", description: null, archivedAt: null, color: "#445566", executionWorkspacePolicy: policy },
    ]);
    // The server leaves a shared workspace out of the reuse list.
    mockExecutionWorkspacesApi.listSummaries.mockResolvedValue([]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: true });
    const parent = {
      parentId: "issue-1",
      parentIdentifier: "PAP-1",
      title: "Child issue",
      projectId: "project-1",
      projectWorkspaceId: "side-checkout",
      parentExecutionWorkspaceId: "workspace-1",
      parentExecutionWorkspaceLabel: "Parent workspace",
    };
    const open = async (defaults: Record<string, unknown>) => {
      dialogState.newIssueDefaults = defaults;
      const { root } = renderDialog(container);
      await waitForAssertion(() => expect(container.querySelector("select")).not.toBeNull());
      const choose = async (value: string) => {
        const select = container.querySelector("select") as HTMLSelectElement;
        await act(async () => {
          select.value = value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        await flushReact();
      };
      const submit = () => Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent?.includes("Create Sub-Task"))!;
      return { root, choose, submit };
    };

    const shared = await open({ ...parent, executionWorkspaceMode: "reuse_existing", executionWorkspaceId: "workspace-1" });
    await shared.choose("isolated_workspace");
    expect(container.textContent).toContain("To share it, choose Reuse existing workspace.");
    // Another project's workspace is not offered; back on the first project it is.
    const changeProject = async (id: string) => {
      await act(async () => entityChange.get("Project")!(id));
      await flushReact();
      await shared.choose("reuse_existing");
    };
    await changeProject("project-2");
    expect(container.textContent).toContain("Choose a workspace.");
    await changeProject("project-1");
    expect(container.textContent).toContain("Reusing the parent task workspace (Parent workspace).");
    expect(container.textContent).not.toContain("Choose an existing workspace");
    expectSubmitEnabled(shared.submit());
    await act(async () => shared.submit().click());
    await flushReact();
    expect(mockIssuesApi.create.mock.calls[0]?.[1]).toMatchObject({
      projectWorkspaceId: "side-checkout",
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceId: "workspace-1",
    });
    act(() => shared.root.unmount());
    mockIssuesApi.create.mockClear();

    // Opened from another workspace's group: that one is selected again, so the note must not promise the parent's.
    const other = await open({ ...parent, executionWorkspaceMode: "reuse_existing", executionWorkspaceId: "0ther-workspace" });
    await other.choose("isolated_workspace");
    expect(container.textContent).toContain("the parent task workspace (Parent workspace).");
    expect(container.textContent).not.toContain("To share it");
    await other.choose("reuse_existing");
    expect(container.textContent).toContain("Reusing Workspace 0ther-wo.");
    act(() => other.root.unmount());

    const unknown = await open({ ...parent, executionWorkspaceMode: "isolated_workspace" });
    // A failed create must not hide what is missing now.
    mockIssuesApi.create.mockRejectedValueOnce(new Error("The server refused it."));
    await act(async () => unknown.submit().click());
    await waitForAssertion(() => expect(container.textContent).toContain("The server refused it."));
    mockIssuesApi.create.mockClear();
    await unknown.choose("reuse_existing");
    expect(container.textContent).toContain("Choose a workspace.");
    expect(unknown.submit().disabled).toBe(true);
    // The keyboard shortcut does not go through the button.
    await act(async () => {
      container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    await flushReact();
    expect(mockIssuesApi.create).not.toHaveBeenCalled();
    await unknown.choose("shared_workspace");
    expect(container.textContent).not.toContain("Choose a workspace.");
    expectSubmitEnabled(unknown.submit());
    act(() => unknown.root.unmount());
  });

  it("submits a reuse only once the list has told the workspace's mode", async () => {
    mockProjectsApi.list.mockResolvedValue([
      { id: "project-1", name: "Alpha", description: null, archivedAt: null, color: "#445566", executionWorkspacePolicy: { enabled: true, defaultMode: "shared_workspace" } },
    ]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: true });
    let fail!: (error: Error) => void;
    mockExecutionWorkspacesApi.listSummaries.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    mockExecutionWorkspacesApi.listSummaries.mockResolvedValue([
      { id: "workspace-1", name: "Feature", mode: "isolated_workspace", status: "active", branchName: "feature", cwd: null, projectWorkspaceId: null, lastUsedAt: new Date("2026-12-28T00:00:00.000Z") },
    ]);
    dialogState.newIssueDefaults = {
      title: "New task", projectId: "project-1", executionWorkspaceId: "workspace-1", executionWorkspaceMode: "reuse_existing",
    };
    const { root } = renderDialog(container);
    const button = (label: string) => Array.from(container.querySelectorAll("button")).find((entry) => entry.textContent?.includes(label));

    await waitForAssertion(() => expect(container.textContent).toContain("Loading workspaces..."));
    expect(button("Create Task")!.disabled).toBe(true);
    await act(async () => fail(new Error("503")));
    await waitForAssertion(() => expect(button("Retry")).toBeDefined());
    expect(container.textContent).toContain("Workspaces failed to load.");
    expect(button("Create Task")!.disabled).toBe(true);

    await act(async () => button("Retry")!.click());
    await waitForAssertion(() => expectSubmitEnabled(button("Create Task")!));
    expect(button("Retry")).toBeUndefined();
    await act(async () => button("Create Task")!.click());
    await flushReact();
    expect(mockIssuesApi.create.mock.calls[0]?.[1]).toMatchObject({
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceId: "workspace-1",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });
    act(() => root.unmount());
  });

  it("applies project and execution workspace defaults for normal new issues", async () => {
    mockProjectsApi.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Alpha",
        description: null,
        archivedAt: null,
        color: "#445566",
        workspaces: [
          {
            id: "project-workspace-1",
            name: "Primary",
            isPrimary: true,
          },
          {
            id: "project-workspace-2",
            name: "Isolated checkout",
            isPrimary: false,
          },
        ],
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
        },
      },
    ]);
    mockExecutionWorkspacesApi.listSummaries.mockResolvedValue([
      {
        id: "workspace-1",
        name: "PAP-100",
        mode: "isolated_workspace",
        status: "active",
        branchName: "feature/pap-100",
        cwd: "/tmp/workspace-1",
        projectWorkspaceId: "project-workspace-2",
        lastUsedAt: new Date("2026-04-06T16:00:00.000Z"),
      },
    ]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: true });
    dialogState.newIssueDefaults = {
      title: "Follow-up issue",
      projectId: "project-1",
      projectWorkspaceId: "project-workspace-2",
      executionWorkspaceId: "workspace-1",
    };

    const { root } = renderDialog(container);
    await flushReact();

    expect(container.textContent).toContain("New task");
    expect(container.textContent).not.toContain("New sub-task");
    await waitForAssertion(() => {
      expect(container.textContent).toContain("Reusing PAP-100");
    });

    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    expect(submitButton).not.toBeUndefined();

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Follow-up issue",
        projectId: "project-1",
        projectWorkspaceId: "project-workspace-2",
        executionWorkspaceId: "workspace-1",
        executionWorkspacePreference: "reuse_existing",
        executionWorkspaceSettings: {
          mode: "isolated_workspace",
        },
      }),
    );

    act(() => root.unmount());
  });

  it("keeps the reusable workspace search popover inside the modal", async () => {
    mockProjectsApi.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Alpha",
        description: null,
        archivedAt: null,
        color: "#445566",
        workspaces: [
          {
            id: "project-workspace-1",
            name: "Primary",
            isPrimary: true,
          },
        ],
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
        },
      },
    ]);
    mockExecutionWorkspacesApi.listSummaries.mockResolvedValue([
      {
        id: "workspace-1",
        name: "PAP-11446-on-mobile-the-agent-chat",
        mode: "isolated_workspace",
        status: "active",
        branchName: "PAP-11446-on-mobile-the-agent-chat",
        cwd: "/tmp/workspace-1",
        projectWorkspaceId: "project-workspace-1",
        lastUsedAt: new Date("2026-04-06T16:00:00.000Z"),
      },
    ]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: true });
    dialogState.newIssueDefaults = {
      title: "Follow-up issue",
      projectId: "project-1",
      executionWorkspaceId: "workspace-1",
    };

    const { root } = renderDialog(container);
    await flushReact();

    await waitForAssertion(() => {
      const workspaceInput = container.querySelector('input[placeholder="Search workspaces..."]');
      expect(workspaceInput?.closest("[data-disable-portal]")?.getAttribute("data-disable-portal")).toBe("true");
    });

    act(() => root.unmount());
  });

  it("submits the latest locally typed title and description", async () => {
    let resolveProjects: (projects: Array<{
      id: string;
      name: string;
      description: string | null;
      archivedAt: string | null;
      color: string;
    }>) => void = () => undefined;
    mockProjectsApi.list.mockReturnValue(new Promise((resolve) => {
      resolveProjects = resolve;
    }));

    const { root } = renderDialog(container);
    await flushReact();

    const titleInput = container.querySelector('textarea[placeholder="Task title"]') as HTMLTextAreaElement | null;
    const descriptionInput = container.querySelector('textarea[aria-label="Add description..."]') as HTMLTextAreaElement | null;
    expect(titleInput).not.toBeNull();
    expect(descriptionInput).not.toBeNull();

    await typeTextareaValue(titleInput!, "Typed issue");
    await typeTextareaValue(descriptionInput!, "Typed description");

    await act(async () => {
      resolveProjects([
        {
          id: "project-1",
          name: "Alpha",
          description: null,
          archivedAt: null,
          color: "#445566",
        },
      ]);
      await Promise.resolve();
    });
    await flushReact();

    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    expectSubmitEnabled(submitButton);

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Typed issue",
        description: "Typed description",
        workMode: "standard",
      }),
    );

    act(() => root.unmount());
  });

  it("submits Chinese, Japanese, and Hindi issue text without normalization", async () => {
    const title = "验证中文任务";
    const description = [
      "请用中文回复。",
      "日本語: 次の手順を書いてください。",
      "हिन्दी: कृपया स्थिति बताएं।",
    ].join("\n");

    const { root } = renderDialog(container);
    await flushReact();

    const titleInput = container.querySelector('textarea[placeholder="Task title"]') as HTMLTextAreaElement | null;
    const descriptionInput = container.querySelector('textarea[aria-label="Add description..."]') as HTMLTextAreaElement | null;
    expect(titleInput).not.toBeNull();
    expect(descriptionInput).not.toBeNull();

    await typeTextareaValue(titleInput!, title);
    await typeTextareaValue(descriptionInput!, description);

    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    expectSubmitEnabled(submitButton);

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title,
        description,
        workMode: "standard",
      }),
    );

    act(() => root.unmount());
  });

  it("submits planning work mode when planning is selected", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const titleInput = container.querySelector('textarea[placeholder="Task title"]') as HTMLTextAreaElement | null;
    expect(titleInput).not.toBeNull();
    await typeTextareaValue(titleInput!, "Plan this first");

    const planningButton = container.querySelector('[data-issue-work-mode="planning"]');
    expect(planningButton).not.toBeNull();
    await act(async () => {
      planningButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    expectSubmitEnabled(submitButton);

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Plan this first",
        workMode: "planning",
      }),
    );

    act(() => root.unmount());
  });

  it("submits ask work mode when ask is selected", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const titleInput = container.querySelector('textarea[placeholder="Task title"]') as HTMLTextAreaElement | null;
    expect(titleInput).not.toBeNull();
    await typeTextareaValue(titleInput!, "Answer this first");

    const askButton = container.querySelector('[data-issue-work-mode="ask"]');
    expect(askButton).not.toBeNull();
    await act(async () => {
      askButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    expectSubmitEnabled(submitButton);

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Answer this first",
        workMode: "ask",
      }),
    );

    act(() => root.unmount());
  });

  it("cycles work modes with cmd-period", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const modeChip = () => container.querySelector("[data-issue-work-mode-chip]");
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("standard");

    await act(async () => {
      modeChip()?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        code: "",
        key: ".",
        metaKey: true,
      }));
    });
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("planning");

    await act(async () => {
      modeChip()?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        code: "Period",
        key: ".",
        metaKey: true,
      }));
    });
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("ask");

    await act(async () => {
      modeChip()?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        code: "Period",
        key: ".",
        metaKey: true,
      }));
    });
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("standard");

    act(() => root.unmount());
  });

  it("cycles work modes when iOS reports cmd-period as Escape", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const modeChip = () => container.querySelector("[data-issue-work-mode-chip]");
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("standard");
    expect(dialogContentState.onEscapeKeyDown).not.toBeNull();

    const commandPeriodAsEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
      metaKey: true,
    });
    await act(async () => {
      dialogContentState.onEscapeKeyDown?.(commandPeriodAsEscape);
    });

    expect(commandPeriodAsEscape.defaultPrevented).toBe(true);
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("planning");
    expect(dialogState.closeNewIssue).not.toHaveBeenCalled();

    const plainEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    await act(async () => {
      dialogContentState.onEscapeKeyDown?.(plainEscape);
    });

    expect(plainEscape.defaultPrevented).toBe(false);
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("planning");

    const controlEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "Escape",
    });
    await act(async () => {
      dialogContentState.onEscapeKeyDown?.(controlEscape);
    });

    expect(controlEscape.defaultPrevented).toBe(false);
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("planning");

    act(() => root.unmount());
  });

  it("cycles work modes with ctrl-period", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const modeChip = () => container.querySelector("[data-issue-work-mode-chip]");
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("standard");

    await act(async () => {
      modeChip()?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        code: "Period",
        key: ".",
        ctrlKey: true,
      }));
    });
    expect(modeChip()?.getAttribute("data-issue-work-mode-chip")).toBe("planning");

    act(() => root.unmount());
  });

  it("submits the parent assignee when a sub-issue opens with inherited defaults", async () => {
    dialogState.newIssueDefaults = {
      parentId: "issue-1",
      parentIdentifier: "PAP-1",
      parentTitle: "Parent issue",
      title: "Child issue",
      projectId: "project-1",
      goalId: "goal-1",
      assigneeAgentId: "agent-1",
    };

    const { root } = renderDialog(container);

    // The `Create Sub-Task` label is synchronous — `isSubIssueMode` reads
    // `newIssueDefaults.parentId` during render — but the button's ENABLED
    // state is not. `disabled` is `!titleHasText`, and on this entry path
    // `titleHasText` is only set when the initialization effect
    // (NewIssueDialog.tsx:754) runs `setIssueText(newIssueDefaults.title, ...)`,
    // which is after the first commit. Measured directly: immediately after
    // `renderDialog` the button is present with `disabled=true`, and it clears
    // on the next tick.
    //
    // The `await flushReact()` that used to sit here supplied exactly that one tick
    // and no more, so the test carried zero slack and reddened the required
    // gate under CI load (BLO-32761, reverting BLO-19290's fix). It is
    // deliberately NOT restored: without it this wait fails on attempt 0 on
    // every run, which is what keeps it honest. Delete the wait and the test
    // goes red locally and immediately instead of flaking in CI on someone
    // else's PR.
    const findSubmitButton = () => Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Sub-Task"));
    await waitForAssertion(() => expectSubmitEnabled(findSubmitButton()));
    const submitButton = findSubmitButton();

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Child issue",
        parentId: "issue-1",
        goalId: "goal-1",
        projectId: "project-1",
        assigneeAgentId: "agent-1",
      }),
    );

    act(() => root.unmount());
  });

  it("keeps the mobile dialog bounded with an internal flexible scroll region", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const dialogContent = Array.from(container.querySelectorAll("div")).find((element) =>
      typeof element.className === "string" && element.className.includes("max-h-(--new-issue-dialog-height)"),
    );
    expect(dialogContent?.className).toContain("h-(--new-issue-dialog-height)");
    expect(dialogContent?.className).toContain("overflow-hidden");
    expect(dialogContent?.getAttribute("style")).toContain("env(safe-area-inset-top)");
    expect(dialogContent?.getAttribute("style")).toContain("env(safe-area-inset-bottom)");

    const titleInput = container.querySelector('textarea[placeholder="Task title"]');
    const descriptionInput = container.querySelector('textarea[aria-label="Add description..."]');
    const bodyScrollRegion = Array.from(container.querySelectorAll("div")).find((element) =>
      typeof element.className === "string" && element.className.includes("overscroll-contain"),
    );
    expect(bodyScrollRegion?.className).toContain("flex-1");
    expect(bodyScrollRegion?.className).toContain("overflow-y-auto");
    expect(bodyScrollRegion?.contains(titleInput ?? null)).toBe(true);
    expect(bodyScrollRegion?.contains(descriptionInput ?? null)).toBe(true);

    act(() => root.unmount());
  });

  it("keeps priority under the mobile overflow menu", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const priorityChip = container.querySelector('[data-testid="new-issue-priority-chip"]');
    expect(priorityChip?.className).toContain("hidden");
    expect(priorityChip?.className).toContain("sm:inline-flex");

    const highPriorityOption = container.querySelector('[data-testid="new-issue-more-priority-high"]');
    expect(highPriorityOption?.textContent).toContain("High");

    await act(async () => {
      highPriorityOption?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    const selectedHighPriorityOption = container.querySelector('[data-testid="new-issue-more-priority-high"]');
    expect(selectedHighPriorityOption?.className).toContain("bg-accent");

    act(() => root.unmount());
  });

  it("allows editor autocomplete portal pointer events inside the modal", async () => {
    const { root } = renderDialog(container);
    await flushReact();

    const menu = document.createElement("div");
    menu.setAttribute("data-paperclip-floating-ui", "");
    const option = document.createElement("button");
    menu.appendChild(option);
    document.body.appendChild(menu);
    const preventDefault = vi.fn();

    dialogContentState.onPointerDownOutside?.({
      detail: { originalEvent: { target: option } },
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it("gives a sub-issue its own worktree unless the board picks the parent workspace", async () => {
    mockProjectsApi.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Alpha",
        description: null,
        archivedAt: null,
        color: "#445566",
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
        },
      },
    ]);
    mockExecutionWorkspacesApi.listSummaries.mockResolvedValue([
      {
        id: "workspace-1",
        name: "Parent workspace",
        mode: "isolated_workspace",
        status: "active",
        branchName: "feature/pap-1",
        cwd: "/tmp/workspace-1",
        projectWorkspaceId: null,
        lastUsedAt: new Date("2026-04-06T16:00:00.000Z"),
      },
      {
        id: "workspace-2",
        name: "Other workspace",
        mode: "isolated_workspace",
        status: "active",
        branchName: "feature/pap-2",
        cwd: "/tmp/workspace-2",
        projectWorkspaceId: null,
        lastUsedAt: new Date("2026-04-06T16:01:00.000Z"),
      },
    ]);
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: true });
    dialogState.newIssueDefaults = {
      parentId: "issue-1",
      parentIdentifier: "PAP-1",
      parentTitle: "Parent issue",
      title: "Child issue",
      projectId: "project-1",
      executionWorkspaceMode: "isolated_workspace",
      parentExecutionWorkspaceId: "workspace-1",
      parentExecutionWorkspaceLabel: "Parent workspace",
      goalId: "goal-1",
    };

    const { root } = renderDialog(container);

    // The workspace mode select sits behind TWO independent async gates, and
    // the settle below covers both because it waits on the select itself:
    //   1. `getExperimental` resolving `enableIsolatedWorkspaces: true`, and
    //   2. the projects query, via `currentProject && currentProjectSupports-
    //      ExecutionWorkspace` — `currentProject` is looked up in
    //      `orderedProjects`, and the policy is only read once the flag is on.
    // Naming only the flag would understate it: two flushes are still a fixed
    // number of ticks, so under load this read could miss the select entirely
    // because either query is still pending.
    let modeSelect: HTMLSelectElement | undefined;
    await waitForAssertion(() => {
      modeSelect = (container.querySelector("select") as HTMLSelectElement | null) ?? undefined;
      expect(modeSelect).not.toBeUndefined();
    });

    expect(modeSelect!.value).toBe("isolated_workspace");
    // The hint also needs the reusable-workspaces query.
    await waitForAssertion(() => {
      expect(container.textContent).toContain(
        "will not see unmerged changes in the parent task workspace (Parent workspace). To share it, choose Reuse existing workspace.",
      );
    });

    const chooseMode = async (value: string) => {
      await act(async () => {
        modeSelect!.value = value;
        modeSelect!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await flushReact();
    };

    await chooseMode("reuse_existing");
    expect(container.textContent).toContain("Reusing Parent workspace");
    expect(container.textContent).not.toContain("the parent task workspace");

    // Project default can be the parent's own checkout, so it makes no claim about changes.
    await chooseMode("shared_workspace");
    expect(container.textContent).toContain("is not set to reuse the parent task workspace (Parent workspace).");
    expect(container.textContent).not.toContain("unmerged changes");

    await chooseMode("isolated_workspace");
    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Sub-Task"));
    expectSubmitEnabled(submitButton);
    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    const payload = mockIssuesApi.create.mock.calls[0]?.[1];
    expect(payload).toMatchObject({
      parentId: "issue-1",
      executionWorkspacePreference: "isolated_workspace",
      executionWorkspaceSettings: { mode: "isolated_workspace" },
    });
    expect(payload).not.toHaveProperty("executionWorkspaceId");

    act(() => root.unmount());
  });

  it("reveals the watchdog editor from the overflow menu", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableIsolatedWorkspaces: false,
      enableTaskWatchdogs: true,
    });

    const { root } = renderDialog(container);

    // Settle on the flag-gated menu item before asserting the row is absent.
    // Asserting absence first passes vacuously against the pre-flag DOM, where
    // nothing watchdog-related has rendered yet for any reason.
    let watchdogMenuItem: HTMLButtonElement | undefined;
    await waitForAssertion(() => {
      watchdogMenuItem = Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent?.trim() === "Watchdog");
      expect(watchdogMenuItem).not.toBeUndefined();
    });

    // The watchdog row is hidden until the menu item is toggled on.
    expect(container.querySelector('textarea[placeholder^="What should the watchdog"]')).toBeNull();

    await act(async () => {
      watchdogMenuItem!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(container.textContent).toContain("Set watchdog");
    expect(container.querySelector('textarea[placeholder^="What should the watchdog"]')).not.toBeNull();

    act(() => root.unmount());
  });

  it("submits the configured watchdog from a restored draft", async () => {
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableIsolatedWorkspaces: false,
      enableTaskWatchdogs: true,
    });
    localStorage.setItem(
      "paperclip:issue-draft",
      JSON.stringify({
        title: "Watched task",
        description: "",
        status: "todo",
        priority: "medium",
        assigneeValue: "",
        reviewerValue: "",
        approverValue: "",
        watchdogAgentId: "agent-9",
        watchdogInstructions: "Keep it moving",
        projectId: "",
        assigneeModelOverride: "",
        assigneeThinkingEffort: "",
        assigneeChrome: false,
        workMode: "standard",
      }),
    );

    const { root } = renderDialog(container);

    // The watchdog block renders only once `getExperimental` resolves
    // `enableTaskWatchdogs: true`, and the same flag gates the `watchdog` key
    // in the submitted payload (`taskWatchdogsEnabled` in `handleSubmit`). So
    // this settle is what makes the assertion below reachable at all — without
    // it the click submits a payload with no `watchdog` key. `expectSubmitEnabled`
    // does not cover it: that tracks the draft restore, which lands on mount
    // and is independent of the experimental query.
    await waitForAssertion(() => {
      expect(container.textContent).toContain("Keep it moving");
    });

    const submitButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Create Task"));
    expectSubmitEnabled(submitButton);

    await act(async () => {
      submitButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushReact();

    expect(mockIssuesApi.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Watched task",
        watchdog: { agentId: "agent-9", instructions: "Keep it moving" },
      }),
    );

    act(() => root.unmount());
  });

  describe("graduated work-mode labels and status hues", () => {
    function workModeOption(value: string) {
      return container.querySelector(`[data-issue-work-mode="${value}"]`);
    }

    function statusOptionIconClass(label: string, description?: string) {
      const button = Array.from(container.querySelectorAll("button")).find((candidate) => {
        const text = candidate.textContent ?? "";
        return (
          candidate.querySelector("svg") !== null &&
          text.includes(label) &&
          (description === undefined || text.includes(description))
        );
      });
      return button?.querySelector("svg")?.getAttribute("class") ?? "";
    }

    it("uses agent-mode labels and brand status hues by default", async () => {
      const { root } = renderDialog(container);
      await waitForAssertion(() => {
        expect(workModeOption("standard")?.textContent).toContain("Agent mode");
      });

      expect(workModeOption("standard")?.textContent).toContain("Agent mode");
      expect(workModeOption("ask")?.textContent).toContain("Ask mode");
      expect(workModeOption("planning")?.textContent).toContain("Plan mode");

      expect(statusOptionIconClass("Todo", "Executable - assignee will be woken")).toContain("text-amber-600");
      expect(statusOptionIconClass("In Progress")).toContain("text-blue-600");

      act(() => root.unmount());
    });
  });
});
