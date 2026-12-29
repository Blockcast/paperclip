// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { AGENT_ADAPTER_TYPES, getEnvironmentCapabilities } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyEnvironments } from "./CompanyEnvironments";
import { CompanySettings } from "./CompanySettings";
import { TooltipProvider } from "@/components/ui/tooltip";
import { flushReact, waitForAssertion } from "@/test-utils/react";

const mockCompaniesApi = vi.hoisted(() => ({
  update: vi.fn(),
}));

const mockAccessApi = vi.hoisted(() => ({
  createOpenClawInvitePrompt: vi.fn(),
  getInviteOnboarding: vi.fn(),
}));

const mockAssetsApi = vi.hoisted(() => ({
  uploadCompanyLogo: vi.fn(),
}));

const mockEnvironmentsApi = vi.hoisted(() => ({
  list: vi.fn(),
  capabilities: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  probe: vi.fn(),
  probeConfig: vi.fn(),
  archive: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  get: vi.fn(),
  getExperimental: vi.fn(),
}));

const mockSecretsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockPushToast = vi.hoisted(() => vi.fn());
const mockSetBreadcrumbs = vi.hoisted(() => vi.fn());
const mockSetSelectedCompanyId = vi.hoisted(() => vi.fn());

vi.mock("../api/companies", () => ({
  companiesApi: mockCompaniesApi,
}));

vi.mock("../api/access", () => ({
  accessApi: mockAccessApi,
}));

vi.mock("../api/assets", () => ({
  assetsApi: mockAssetsApi,
}));

vi.mock("../api/environments", () => ({
  environmentsApi: mockEnvironmentsApi,
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("../api/secrets", () => ({
  secretsApi: mockSecretsApi,
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    setBreadcrumbs: mockSetBreadcrumbs,
  }),
}));

vi.mock("../context/ToastContext", () => ({
  useToast: () => ({
    pushToast: mockPushToast,
  }),
  useToastActions: () => ({ pushToast: mockPushToast }),
  useOptionalToastActions: () => ({ pushToast: mockPushToast }),
}));

const mockSelectedCompany = vi.hoisted(() => ({ current: null as object | null }));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: "company-1", name: "Paperclip", issuePrefix: "PAP" }],
    selectedCompany: mockSelectedCompany.current,
    selectedCompanyId: "company-1",
    setSelectedCompanyId: mockSetSelectedCompanyId,
  }),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver ?? ResizeObserverStub;

const ENVIRONMENTS_PATH = "/company/settings/instance/environments";

function getEnvironmentFormPage(): HTMLElement | null {
  return document.body.querySelector("[data-testid='environment-form-page']");
}

function findAction(root: ParentNode, label: string): HTMLElement | undefined {
  return Array.from(root.querySelectorAll<HTMLElement>("button,a")).find((element) => element.textContent?.trim() === label);
}

function click(element: Element | null | undefined) {
  element?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function renderCompanyEnvironments(queryClient: QueryClient, initialPath = ENVIRONMENTS_PATH) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <TooltipProvider>
          <Routes>
            <Route path={ENVIRONMENTS_PATH} element={<CompanyEnvironments />} />
            <Route path={`${ENVIRONMENTS_PATH}/new`} element={<CompanyEnvironments mode="create" />} />
            <Route path={`${ENVIRONMENTS_PATH}/:environmentId/edit`} element={<CompanyEnvironments mode="edit" />} />
          </Routes>
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("CompanyEnvironments", () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    container = document.createElement("div");
    root = null;
    document.body.appendChild(container);

    mockInstanceSettingsApi.getExperimental.mockResolvedValue({
      enableEnvironments: true,
    });
    mockInstanceSettingsApi.get.mockResolvedValue({ defaultEnvironmentId: null });
    mockEnvironmentsApi.list.mockResolvedValue([]);
    mockEnvironmentsApi.capabilities.mockResolvedValue(
      getEnvironmentCapabilities(AGENT_ADAPTER_TYPES),
    );
    mockSecretsApi.list.mockResolvedValue([]);
    mockCompaniesApi.update.mockResolvedValue({
      id: "company-1",
      name: "Paperclip",
      description: null,
      brandColor: null,
      logoUrl: null,
      issuePrefix: "PAP",
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
      root = null;
    }
    container.remove();
    document.body.innerHTML = "";
    mockSelectedCompany.current = null;
    vi.clearAllMocks();
  });

  it("hides sandbox creation when no run-capable sandbox provider plugins are installed", async () => {
    root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root!.render(renderCompanyEnvironments(queryClient));
    });
    await flushReact();
    await flushReact();

    const optionLabels = Array.from(container.querySelectorAll("option")).map((option) => option.textContent?.trim());

    expect(optionLabels).not.toContain("Sandbox");
    expect(container.textContent).not.toContain("Fake sandbox");
    expect(container.textContent).not.toContain("Fake is the deterministic test provider");

  });

  it("omits the Local driver option and lists Sandbox before SSH", async () => {
    root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mockEnvironmentsApi.capabilities.mockResolvedValue(
      getEnvironmentCapabilities(AGENT_ADAPTER_TYPES, {
        sandboxProviders: {
          "secure-plugin": {
            status: "supported",
            supportsSavedProbe: true,
            supportsUnsavedProbe: true,
            supportsRunExecution: true,
            supportsReusableLeases: true,
            displayName: "Secure Sandbox",
            configSchema: { type: "object", properties: {} },
          },
        },
      }),
    );

    await act(async () => {
      root!.render(renderCompanyEnvironments(queryClient));
    });
    await flushReact();
    await flushReact();

    const addEnvironmentButton = findAction(container, "Add environment");
    expect(addEnvironmentButton).toBeTruthy();

    await act(async () => {
      click(addEnvironmentButton);
    });

    await waitForAssertion(() => expect(getEnvironmentFormPage()).toBeTruthy(), 100);
    const dialog = getEnvironmentFormPage();

    const driverSelect = Array.from(dialog?.querySelectorAll("select") ?? [])
      .find((select) => Array.from(select.options).some((option) => option.value === "ssh")) as
      | HTMLSelectElement
      | undefined;
    expect(driverSelect).toBeTruthy();

    const driverOptionValues = Array.from(driverSelect!.options).map((option) => option.value);
    expect(driverOptionValues).not.toContain("local");
    expect(driverOptionValues).toEqual(["sandbox", "ssh"]);

  });

  it("shows the Local driver option when editing an existing local environment", async () => {
    root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-local",
        companyId: "company-1",
        name: "Local host",
        description: null,
        driver: "local",
        status: "active",
        config: {},
        metadata: null,
        createdAt: new Date("2026-04-25T00:00:00.000Z"),
        updatedAt: new Date("2026-04-25T00:00:00.000Z"),
      },
    ]);

    await act(async () => {
      root!.render(renderCompanyEnvironments(queryClient));
    });
    await flushReact();
    await flushReact();

    const editButton = findAction(container, "Edit");
    expect(editButton).toBeTruthy();

    await act(async () => {
      click(editButton);
    });

    await waitForAssertion(() => expect(getEnvironmentFormPage()).toBeTruthy(), 100);
    const dialog = getEnvironmentFormPage();

    const driverSelect = Array.from(dialog?.querySelectorAll("select") ?? [])
      .find((select) => Array.from(select.options).some((option) => option.value === "ssh")) as
      | HTMLSelectElement
      | undefined;
    expect(driverSelect).toBeTruthy();

    const driverOptionValues = Array.from(driverSelect!.options).map((option) => option.value);
    expect(driverOptionValues).toContain("local");
    expect(driverSelect!.value).toBe("local");

  });

  it("preserves sandbox config when re-selecting the same provider while editing", async () => {
    root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-1",
        companyId: "company-1",
        name: "Secure Sandbox",
        description: null,
        driver: "sandbox",
        status: "active",
        config: {
          provider: "secure-plugin",
          template: "saved-template",
        },
        metadata: null,
        createdAt: new Date("2026-04-25T00:00:00.000Z"),
        updatedAt: new Date("2026-04-25T00:00:00.000Z"),
      },
    ]);
    mockEnvironmentsApi.capabilities.mockResolvedValue(
      getEnvironmentCapabilities(AGENT_ADAPTER_TYPES, {
        sandboxProviders: {
          "secure-plugin": {
            status: "supported",
            supportsSavedProbe: true,
            supportsUnsavedProbe: true,
            supportsRunExecution: true,
            supportsReusableLeases: true,
            displayName: "Secure Sandbox",
            configSchema: {
              type: "object",
              properties: {
                template: { type: "string", title: "Template" },
              },
            },
          },
        },
      }),
    );

    await act(async () => {
      root!.render(renderCompanyEnvironments(queryClient));
    });
    await flushReact();
    await flushReact();

    expect(container.textContent).toContain("Secure Sandbox");

    const editButton = findAction(container, "Edit");
    expect(editButton).toBeTruthy();

    await act(async () => {
      click(editButton);
    });

    await waitForAssertion(() => expect(getEnvironmentFormPage()).toBeTruthy(), 100);
    const dialog = getEnvironmentFormPage();

    const providerSelect = Array.from(dialog?.querySelectorAll("select") ?? []).find((select) =>
      Array.from(select.options).some((option) => option.value === "secure-plugin"),
    ) as HTMLSelectElement | undefined;
    expect(providerSelect).toBeTruthy();

    await act(async () => {
      providerSelect!.value = "secure-plugin";
      providerSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flushReact();

    const templateInput = Array.from(dialog?.querySelectorAll("input") ?? [])
      .find((input) => (input as HTMLInputElement).value === "saved-template") as HTMLInputElement | undefined;
    expect(templateInput?.value).toBe("saved-template");

  });

  it("picks the k8s kubeconfig secret by ID and never prints an unlisted saved value", async () => {
    root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mockSelectedCompany.current = { id: "company-1", name: "Paperclip", issuePrefix: "PAP" };
    mockSecretsApi.list.mockResolvedValue([{ id: "secret-id-1", name: "kubeconfig-prod" }]);
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-k8s",
        companyId: "company-1",
        name: "Cluster",
        description: null,
        driver: "k8s",
        status: "active",
        config: { kubeconfigSecretRef: "pasted-value" },
        metadata: null,
        createdAt: new Date("2026-04-25T00:00:00.000Z"),
        updatedAt: new Date("2026-04-25T00:00:00.000Z"),
      },
      {
        id: "env-k8s-spaced",
        companyId: "company-1",
        name: "Spaced",
        description: null,
        driver: "k8s",
        status: "active",
        config: { kubeconfigSecretRef: " secret-id-1 " },
        metadata: null,
        createdAt: new Date("2026-04-25T00:00:00.000Z"),
        updatedAt: new Date("2026-04-25T00:00:00.000Z"),
      },
    ]);

    await act(async () => {
      // The k8s field lives on CompanySettings, not on the CompanyEnvironments page.
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TooltipProvider>
              <CompanySettings />
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();

    await waitForAssertion(() => expect(findAction(container, "Edit")).toBeTruthy(), 100);
    await act(async () => {
      click(findAction(container, "Edit"));
    });

    await waitForAssertion(() => {
      const select = Array.from(container.querySelectorAll("select"))
        .find((candidate) => Array.from(candidate.options).some((option) => option.value === "secret-id-1"));
      expect(select?.value).toBe("pasted-value");
      expect(Array.from(select!.options).map((option) => option.textContent)).toEqual([
        "Select a secret",
        "Saved value is not a listed secret",
        "kubeconfig-prod",
      ]);
    }, 100);
    expect(container.textContent).toContain("kubeconfig: unlisted secret");
    expect(container.textContent).not.toContain("pasted-value");
    expect(container.textContent).toContain("kubeconfig: kubeconfig-prod");

    for (const [placeholder, message] of [
      ["tier=runner", "Node selector lines must be key=value."],
      ["app=paperclip", "Label lines must be key=value."],
    ]) {
      const box = Array.from(container.querySelectorAll("textarea"))
        .find((candidate) => candidate.placeholder.startsWith(placeholder!))!;
      const type = async (value: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
          box.dispatchEvent(new Event("input", { bubbles: true }));
        });
      };
      await type("team=core\nbroken");
      expect(container.textContent).toContain(message);
      expect((findAction(container, "Save environment") as HTMLButtonElement).disabled).toBe(true);
      expect((findAction(container, "Test draft") as HTMLButtonElement).disabled).toBe(true);
      await type("");
    }

    mockEnvironmentsApi.update.mockResolvedValue({ name: "Cluster" });
    await act(async () => {
      click(findAction(container, "Save environment"));
    });
    await waitForAssertion(() => expect(mockEnvironmentsApi.update).toHaveBeenCalledWith(
      "env-k8s",
      expect.objectContaining({ config: expect.objectContaining({ namespace: null }) }),
      "company-1",
    ), 100);

    await act(async () => {
      click(Array.from(container.querySelectorAll("button")).filter((b) => b.textContent?.trim() === "Edit")[1]);
    });
    await waitForAssertion(() => expect(Array.from(container.querySelectorAll("select"))
      .find((candidate) => Array.from(candidate.options).some((option) => option.value === "secret-id-1"))
      ?.value).toBe("secret-id-1"), 100);
  });

  it("removes the saved kubeconfig ref when In-cluster auth is turned on (BLO-68662)", async () => {
    root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mockSelectedCompany.current = { id: "company-1", name: "Paperclip", issuePrefix: "PAP" };
    mockSecretsApi.list.mockResolvedValue([{ id: "secret-id-1", name: "kubeconfig-prod" }]);
    mockEnvironmentsApi.update.mockResolvedValue({ name: "Cluster" });
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-k8s",
        companyId: "company-1",
        name: "Cluster",
        description: null,
        driver: "k8s",
        status: "active",
        config: { kubeconfigSecretRef: "secret-id-1", namespace: "agents" },
        metadata: null,
        createdAt: new Date("2026-04-25T00:00:00.000Z"),
        updatedAt: new Date("2026-04-25T00:00:00.000Z"),
      },
    ]);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TooltipProvider>
              <CompanySettings />
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await flushReact();

    await waitForAssertion(() => expect(findAction(container, "Edit")).toBeTruthy(), 100);
    await act(async () => {
      click(findAction(container, "Edit"));
    });
    const inCluster = () =>
      Array.from(container.querySelectorAll("span"))
        .find((span) => span.textContent === "In-cluster auth")
        ?.parentElement?.parentElement?.querySelector("[role='switch']");
    await waitForAssertion(() => expect(inCluster()).toBeTruthy(), 100);
    // A malformed textarea is dropped from the payload, so saving it would delete the stored value.
    const nodeSelector = container.querySelector<HTMLTextAreaElement>("textarea[placeholder^='tier=runner']")!;
    const typeInto = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(nodeSelector, value);
        nodeSelector.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await typeInto("not-a-pair");
    expect((findAction(container, "Save environment") as HTMLButtonElement).disabled).toBe(true);
    await typeInto("");
    await act(async () => {
      click(inCluster());
    });
    await act(async () => {
      click(findAction(container, "Save environment"));
    });
    await flushReact();

    await waitForAssertion(() =>
      expect(mockEnvironmentsApi.update).toHaveBeenCalledWith(
        "env-k8s",
        expect.objectContaining({
          driver: "k8s",
          config: expect.objectContaining({ kubeconfigSecretRef: null, namespace: "agents" }),
        }),
        "company-1",
      ), 100);
  });

  it("shows a whitespace-only kubeconfig ref as in-cluster auth (BLO-68662)", async () => {
    root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockSelectedCompany.current = { id: "company-1", name: "Paperclip", issuePrefix: "PAP" };
    mockSecretsApi.list.mockResolvedValue([]);
    mockEnvironmentsApi.list.mockResolvedValue([
      {
        id: "env-k8s",
        companyId: "company-1",
        name: "Cluster",
        description: null,
        driver: "k8s",
        status: "active",
        config: { kubeconfigSecretRef: "   ", namespace: "agents" },
        metadata: null,
        createdAt: new Date("2026-04-25T00:00:00.000Z"),
        updatedAt: new Date("2026-04-25T00:00:00.000Z"),
      },
    ]);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <TooltipProvider>
              <CompanySettings />
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushReact();
    await waitForAssertion(() => expect(container.textContent).toContain("agents · in-cluster auth"), 100);
    expect(container.textContent).not.toContain("unlisted");
  });
});
