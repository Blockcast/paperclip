// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { accessApi, type CompanyJoinRequest } from "../api/access";
import { JoinRequestQueue } from "./JoinRequestQueue";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "c1", selectedCompany: { name: "Acme" } }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: vi.fn() }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("JoinRequestQueue", () => {
  it("shows what approving an agent joiner would create", async () => {
    vi.spyOn(accessApi, "listJoinRequests").mockResolvedValue([
      {
        id: "join-1",
        requestType: "agent",
        status: "pending_approval",
        agentName: "Joiner",
        adapterType: null,
        runsOnServer: true,
        agentDefaultsPayload: { model: "requested-model" },
        createdAt: "2026-07-09T12:00:00Z",
        requestIp: "127.0.0.1",
      } as unknown as CompanyJoinRequest,
    ]);
    const container = document.createElement("div");
    const root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <JoinRequestQueue />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("Adapter: process");
    expect(container.textContent).toContain("Can run programs on the Paperclip server");
    expect(container.textContent).toContain("requested-model");
    act(() => root.unmount());
  });
});
