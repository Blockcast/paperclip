import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import {
  ACTION_KEYS,
  DATA_KEYS,
  STATE_KEYS,
  JOB_KEYS,
  TOOL_NAMES,
  LINEAR_OAUTH,
} from "../src/constants.js";

// ---------------------------------------------------------------------------
// Mock external modules — linear.ts and sync.ts make HTTP calls
// ---------------------------------------------------------------------------

vi.mock("../src/linear.js", () => ({
  exchangeCodeForToken: vi.fn().mockResolvedValue({
    access_token: "lin_token_123",
    token_type: "Bearer",
  }),
  revokeToken: vi.fn().mockResolvedValue(undefined),
  updateProjectMilestone: vi.fn(),
  deleteProjectMilestone: vi.fn(),
  createTeam: vi.fn(),
  isRateLimitError: vi.fn().mockImplementation((err: unknown) => String(err).includes("RATELIMITED")),
  getTeams: vi.fn().mockResolvedValue([
    { id: "team-1", key: "LUC", name: "Lucitra" },
  ]),
  getHighestIssueNumber: vi.fn().mockResolvedValue(42),
  searchIssues: vi.fn().mockResolvedValue({
    totalCount: 1,
    issues: [
      {
        id: "lin-iss-1",
        identifier: "LUC-1",
        title: "Test issue",
        state: { name: "In Progress", type: "started" },
        url: "https://linear.app/lucitra/issue/LUC-1",
        assignee: { name: "Alice" },
      },
    ],
  }),
  getIssue: vi.fn().mockResolvedValue({
    id: "lin-iss-1",
    identifier: "LUC-1",
    title: "Test issue",
    state: { name: "In Progress", type: "started" },
    url: "https://linear.app/lucitra/issue/LUC-1",
    assignee: { name: "Alice" },
  }),
  getIssueByIdentifier: vi.fn().mockResolvedValue({
    id: "lin-iss-1",
    identifier: "LUC-1",
    title: "Test issue",
    state: { name: "In Progress", type: "started" },
    url: "https://linear.app/lucitra/issue/LUC-1",
    assignee: null,
  }),
  registerWebhook: vi.fn().mockResolvedValue({
    id: "lin-webhook-1",
    enabled: true,
  }),
  listIssuesByIds: vi.fn().mockResolvedValue([]),
  listIssueLabels: vi.fn().mockResolvedValue([
    {
      id: "issue-label-1",
      name: "bug",
      color: "#d73a49",
      team: { id: "team-1", key: "LUC", name: "Lucitra" },
    },
  ]),
  createIssueLabel: vi.fn().mockResolvedValue({
    id: "issue-label-new",
    name: "scope:test",
    color: "#6366f1",
    team: { id: "team-1", key: "LUC", name: "Lucitra" },
  }),
  listProjectLabels: vi.fn().mockResolvedValue([
    {
      id: "project-label-1",
      name: "backend",
      color: "#0366d6",
    },
  ]),
  createIssue: vi.fn().mockResolvedValue({
    id: "lin-iss-new",
    identifier: "LUC-43",
    title: "New issue",
    url: "https://linear.app/lucitra/issue/LUC-43",
    state: { name: "Backlog", type: "backlog" },
  }),
  attachmentLinkURL: vi.fn().mockResolvedValue({
    success: true,
    attachmentId: "att-1",
  }),
  ensureProjectLink: vi.fn().mockResolvedValue({
    success: true,
    projectLink: {
      id: "project-link-1",
      url: "https://paperclip.test/LUC/projects/proj-1",
      label: "Paperclip project",
    },
    created: true,
    updated: false,
  }),
  listProjectLinks: vi.fn().mockResolvedValue([]),
  createProjectLink: vi.fn().mockResolvedValue({
    success: true,
    projectLink: { id: "project-link-1", url: "https://paperclip.test/LUC/projects/proj-1", label: "Paperclip project" },
  }),
  updateProjectLink: vi.fn().mockResolvedValue({
    success: true,
    projectLink: { id: "project-link-1", url: "https://paperclip.test/LUC/projects/proj-1", label: "Paperclip project" },
  }),
  createProject: vi.fn().mockResolvedValue({
    id: "lin-proj-1",
    name: "Test Project",
  }),
  parseLinearIssueRef: vi.fn().mockImplementation((ref: string) => {
    const match = ref.match(/^([A-Z]+-\d+)$/);
    return match ? { identifier: match[1] } : null;
  }),
  listOpenIssues: vi.fn().mockResolvedValue({ issues: [], hasNextPage: false }),
  listProjects: vi.fn().mockResolvedValue([]),
  updateIssue: vi.fn().mockResolvedValue({}),
  updateProject: vi.fn().mockResolvedValue({}),
  getWorkflowStates: vi.fn().mockResolvedValue([]),
  markDuplicate: vi.fn().mockResolvedValue({ success: true, issueRelationId: null, alreadyRelated: false }),
  listProjectMilestones: vi.fn().mockResolvedValue([]),
  updateProjectMilestone: vi.fn().mockResolvedValue({ id: "lin-ms-1", name: "M1" }),
  deleteProjectMilestone: vi.fn().mockResolvedValue(undefined),
  createInitiative: vi.fn().mockResolvedValue({ id: "init-1", name: "Goal" }),
  updateInitiative: vi.fn().mockResolvedValue({}),
  listProjectIssuesWithMilestone: vi.fn().mockResolvedValue({ issues: [], hasNextPage: false, endCursor: null }),
  listIssuesByMilestone: vi.fn().mockResolvedValue({ issues: [], hasNextPage: false, endCursor: null }),
  createProjectMilestone: vi.fn().mockResolvedValue({ id: "lin-ms-new", name: "New Milestone", description: null, targetDate: null }),
}));

const syncModule = vi.hoisted(() => ({
  getLink: vi.fn().mockResolvedValue(null),
  getLinkByLinear: vi.fn().mockResolvedValue(null),
  createLink: vi.fn().mockImplementation((_ctx: unknown, params: Record<string, unknown>) => ({
    ...params,
    lastSyncAt: new Date().toISOString(),
    lastLinearStateType: params.linearStateType,
    lastCommentSyncAt: null,
  })),
  removeLink: vi.fn().mockResolvedValue(true),
  getProjectLink: vi.fn().mockResolvedValue(null),
  getProjectLinkByLinear: vi.fn().mockResolvedValue(null),
  syncToLinear: vi.fn().mockResolvedValue(undefined),
  syncFromLinear: vi.fn().mockResolvedValue(undefined),
  syncProjectToLinear: vi.fn().mockResolvedValue(undefined),
  syncProjectFromLinear: vi.fn().mockResolvedValue("updated"),
  isHostWriteUnavailableError: vi.fn().mockImplementation((err: unknown) => String(err).includes("missing, expired, or unknown invocation scope")),
  isPaperclipIssueNotFoundError: vi.fn().mockImplementation((err: unknown) => String(err).includes("Issue not found")),
  bridgeCommentToLinear: vi.fn().mockResolvedValue(undefined),
  paperclipProjectStateToLinear: vi.fn().mockReturnValue("planned"),
  linearProjectStateToPaperclip: vi.fn().mockReturnValue("backlog"),
  createProjectLink: vi.fn().mockImplementation((_ctx: unknown, params: Record<string, unknown>) => ({
    ...params,
    lastSyncAt: new Date().toISOString(),
  })),
  removeProjectLink: vi.fn().mockResolvedValue(true),
  getMilestoneLink: vi.fn().mockResolvedValue(null),
  getMilestoneLinkByLinear: vi.fn().mockResolvedValue(null),
  createMilestoneLink: vi.fn().mockImplementation((_ctx: unknown, params: Record<string, unknown>) => ({ ...params })),
  repairReverseLink: vi.fn().mockResolvedValue(undefined),
  updateMilestoneLink: vi.fn().mockResolvedValue(undefined),
  removeMilestoneLink: vi.fn().mockResolvedValue(true),
  getGoalLink: vi.fn().mockResolvedValue(null),
  getGoalLinkByLinear: vi.fn().mockResolvedValue(null),
  createGoalLink: vi.fn().mockResolvedValue(undefined),
  updateGoalLink: vi.fn().mockResolvedValue(undefined),
  linearInitiativeStatusToPaperclip: vi.fn().mockReturnValue("active"),
  paperclipGoalStatusToLinearStateType: vi.fn().mockReturnValue("started"),
  getSyncLinkByLinear: vi.fn(),
  rekeyLink: vi.fn(),
  removeReverseLink: vi.fn(),
  markUnlinked: vi.fn(),
}));

vi.mock("../src/sync.js", () => syncModule);

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

const asUser = { companyId: "comp-1", actor: { type: "user" as const } };

/** Records comp-1 as the connection owner; calls that name no company come from the owner. */
async function connectAsOwner(h: TestHarness) {
  const key = { scopeKind: "instance" as const, stateKey: STATE_KEYS.companyId };
  await h.ctx.state.set(key, "comp-1");
  const { performAction, executeTool, getData } = h;
  const owner = () => String(h.getState(key) ?? "");
  h.performAction = ((name, params = {}, options) =>
    performAction(name, params, options ?? { companyId: owner() })) as typeof performAction;
  h.executeTool = ((name, params, runCtx) =>
    executeTool(name, params, { companyId: owner(), ...runCtx })) as typeof executeTool;
  h.getData = ((name, params = {}) => getData(name, { companyId: owner(), ...params })) as typeof getData;
}

describe("paperclip-plugin-linear", () => {
  let harness: TestHarness;

  // Re-install hoisted syncModule defaults. `vi.clearAllMocks()` clears
  // call history but preserves implementations and queued one-shot
  // implementations. Reset first, then re-install defaults so tests that use
  // `mockResolvedValueOnce` cannot leak queue entries into later import tests.
  // Keep this list in sync with the hoisted block at the top of the file.
  function restoreSyncModuleDefaults() {
    for (const mock of Object.values(syncModule)) {
      mock.mockReset();
    }
    syncModule.getLink.mockResolvedValue(null);
    syncModule.getLinkByLinear.mockResolvedValue(null);
    syncModule.createLink.mockImplementation((_ctx: unknown, params: Record<string, unknown>) => ({
      ...params,
      lastSyncAt: new Date().toISOString(),
      lastLinearStateType: params.linearStateType,
      lastCommentSyncAt: null,
    }));
    syncModule.removeLink.mockResolvedValue(true);
    syncModule.getProjectLink.mockResolvedValue(null);
    syncModule.getProjectLinkByLinear.mockResolvedValue(null);
    syncModule.syncToLinear.mockResolvedValue(undefined);
    syncModule.syncFromLinear.mockResolvedValue(undefined);
    syncModule.syncProjectToLinear.mockResolvedValue(undefined);
    syncModule.syncProjectFromLinear.mockResolvedValue("updated");
    syncModule.isHostWriteUnavailableError.mockImplementation((err: unknown) => String(err).includes("missing, expired, or unknown invocation scope"));
    syncModule.isPaperclipIssueNotFoundError.mockImplementation((err: unknown) => String(err).includes("Issue not found"));
    syncModule.bridgeCommentToLinear.mockResolvedValue(undefined);
    syncModule.paperclipProjectStateToLinear.mockReturnValue("planned");
    syncModule.linearProjectStateToPaperclip.mockReturnValue("backlog");
    syncModule.createProjectLink.mockImplementation((_ctx: unknown, params: Record<string, unknown>) => ({
      ...params,
      lastSyncAt: new Date().toISOString(),
    }));
    syncModule.removeProjectLink.mockResolvedValue(true);
    syncModule.getMilestoneLink.mockResolvedValue(null);
    syncModule.getMilestoneLinkByLinear.mockResolvedValue(null);
    syncModule.createMilestoneLink.mockImplementation((_ctx: unknown, params: Record<string, unknown>) => ({ ...params }));
    syncModule.repairReverseLink.mockResolvedValue(undefined);
    syncModule.updateMilestoneLink.mockResolvedValue(undefined);
    syncModule.removeMilestoneLink.mockResolvedValue(true);
    syncModule.getGoalLink.mockResolvedValue(null);
    syncModule.getGoalLinkByLinear.mockResolvedValue(null);
    syncModule.createGoalLink.mockResolvedValue(undefined);
    syncModule.updateGoalLink.mockResolvedValue(undefined);
    syncModule.linearInitiativeStatusToPaperclip.mockReturnValue("active");
    syncModule.paperclipGoalStatusToLinearStateType.mockReturnValue("started");
    syncModule.getSyncLinkByLinear.mockImplementation((ctx: unknown, id: string) => syncModule.getLinkByLinear(ctx, id));
    syncModule.rekeyLink.mockImplementation(async (_ctx: unknown, link: unknown) => link);
    syncModule.removeReverseLink.mockResolvedValue(undefined);
    syncModule.markUnlinked.mockResolvedValue(undefined);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    restoreSyncModuleDefaults();
    harness = createTestHarness({
      manifest,
      config: {
        linearClientId: "client-id-123",
        linearClientSecret: "client-secret-456",
        teamId: "team-1",
        syncComments: true,
        syncDirection: "bidirectional",
        disableLinearOriginatedCreates: false,
      },
    });
    await plugin.definition.setup(harness.ctx);
    await connectAsOwner(harness);
  });

  /** Deliver as Linear does: a configured secret and a signed body. */
  async function deliverSigned(input: Parameters<NonNullable<typeof plugin.definition.onWebhook>>[0]) {
    const secret = "lin_wh_test";
    harness.setConfig({ ...(await harness.ctx.config.get()), linearWebhookSigningSecret: secret });
    const rawBody = JSON.stringify(input.parsedBody);
    const signature = createHmac("sha256", secret).update(rawBody).digest("hex");
    await plugin.definition.onWebhook!({ ...input, rawBody, headers: { "linear-signature": signature } });
  }

  it("warns on the periodic sync when the webhook signing secret is not set", async () => {
    const warn = vi.spyOn(harness.ctx.logger, "warn");
    await harness.runJob(JOB_KEYS.periodicSync);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("linearWebhookSigningSecret is not set"));
  });

  // -----------------------------------------------------------------------
  // Setup & health
  // -----------------------------------------------------------------------

  it("logs startup messages", () => {
    const infoLogs = harness.logs.filter((l) => l.level === "info");
    expect(infoLogs.some((l) => l.message.includes("starting"))).toBe(true);
    expect(infoLogs.some((l) => l.message.includes("ready"))).toBe(true);
  });

  it("reports healthy status", async () => {
    const health = await plugin.definition.onHealth!();
    expect(health.status).toBe("ok");
  });

  // -----------------------------------------------------------------------
  // OAuth actions
  // -----------------------------------------------------------------------

  describe("oauth-start", () => {
    it("generates an authorize URL with correct params", async () => {
      const result = await harness.performAction<{
        authorizeUrl: string;
        state: string;
      }>(ACTION_KEYS.oauthStart, {
        companyId: "comp-1",
        redirectUri: "http://localhost:3000/callback",
      }, asUser);

      expect(result.authorizeUrl).toContain(LINEAR_OAUTH.authorizeUrl);
      expect(result.authorizeUrl).toContain("client_id=client-id-123");
      expect(result.authorizeUrl).toContain("response_type=code");
      expect(result.authorizeUrl).toContain("actor=app");
      const authUrl = new URL(result.authorizeUrl);
      expect(authUrl.searchParams.get("scope")).toBe("read,write,initiative:read,initiative:write");
      expect(authUrl.searchParams.get("scope")).not.toContain("admin");
      expect(result.state).toBeTruthy();
    });

    it("returns error when clientId is not configured", async () => {
      harness.setConfig({ linearClientId: "", linearClientSecret: "secret" });
      const result = await harness.performAction<{ error: string }>(
        ACTION_KEYS.oauthStart,
        { companyId: "comp-1", redirectUri: "http://localhost:3000/callback" },
        asUser,
      );
      expect(result.error).toContain("linearClientId not configured");
    });
  });

  describe("oauth-callback", () => {
    it("exchanges code for token and stores state", async () => {
      // First start OAuth to create a state token
      const start = await harness.performAction<{
        authorizeUrl: string;
        state: string;
      }>(ACTION_KEYS.oauthStart, {
        companyId: "comp-1",
        redirectUri: "http://localhost:3000/callback",
      }, asUser);

      const result = await harness.performAction<{
        connected: boolean;
        teamId: string;
        teamKey: string;
      }>(ACTION_KEYS.oauthCallback, {
        code: "auth-code-xyz",
        state: start.state,
        redirectUri: "http://localhost:3000/callback",
      }, asUser);

      expect(result.connected).toBe(true);
      expect(result.teamId).toBe("team-1");
      expect(result.teamKey).toBe("LUC");

      // Token should be stored in state
      const token = harness.getState({
        scopeKind: "instance",
        stateKey: STATE_KEYS.oauthToken,
      });
      expect(token).toBe("lin_token_123");
      expect(harness.getState({
        scopeKind: "instance",
        stateKey: STATE_KEYS.oauthActor,
      })).toBe("app");
      expect(harness.getState({
        scopeKind: "instance",
        stateKey: STATE_KEYS.oauthTokenOwner,
      })).toEqual({ companyId: "comp-1", tokenSha256: createHash("sha256").update("lin_token_123").digest("hex") });
    });

    async function connectWithTeamId(
      teamId: string,
      storedTeamId = "team-old",
      teams = [
        { id: "team-1", key: "LUC", name: "Lucitra" },
        { id: "team-2", key: "OPS", name: "Operations" },
      ],
    ) {
      const { getTeams } = await import("../src/linear.js");
      vi.mocked(getTeams).mockResolvedValueOnce(teams);
      harness.setConfig({ linearClientId: "client-id-123", linearClientSecret: "client-secret-456", teamId });
      // A binding left by an earlier connect.
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId }, storedTeamId);
      const redirectUri = "http://localhost:3000/callback";
      const start = await harness.performAction<{ state: string }>(ACTION_KEYS.oauthStart, {
        redirectUri,
      }, asUser);
      return harness.performAction<{ connected: boolean; teamId?: string; warning?: string }>(ACTION_KEYS.oauthCallback, {
        code: "auth-code-xyz",
        state: start.state,
        redirectUri,
      }, asUser);
    }

    it("binds the configured team, not the first one listed", async () => {
      const result = await connectWithTeamId("team-2");

      expect(result.teamId).toBe("team-2");
      expect(result.warning).toBeUndefined();
      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId })).toBe("team-2");
      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamKey })).toBe("OPS");
    });

    it("keeps the stored team on reconnect when none is configured", async () => {
      const result = await connectWithTeamId("", "team-2");

      expect(result.teamId).toBe("team-2");
    });

    it("binds no team rather than guessing among several", async () => {
      const result = await connectWithTeamId("");

      expect(result.connected).toBe(true);
      expect(result.teamId).toBeUndefined();
      expect(result.warning).toContain("No Linear team was bound");
      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId })).toBeUndefined();
    });

    it("binds the only team when none is configured", async () => {
      const result = await connectWithTeamId("", "team-old", [{ id: "team-1", key: "LUC", name: "Lucitra" }]);

      expect(result.teamId).toBe("team-1");
      expect(result.warning).toBeUndefined();
    });

    it("binds no team when the configured one is not listed", async () => {
      const result = await connectWithTeamId("team-missing");

      expect(result.connected).toBe(true);
      expect(result.teamId).toBeUndefined();
      expect(result.warning).toContain("team-missing");
      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId })).toBeUndefined();
    });

    it("registers the Linear webhook with the configured signing secret", async () => {
      const { registerWebhook } = await import("../src/linear.js");
      harness.setConfig({
        linearClientId: "client-id-123",
        linearClientSecret: "client-secret-456",
        paperclipBaseUrl: "https://paperclip.example.com/",
        linearWebhookSigningSecret: " lin_wh_test ",
        teamId: "team-1",
        syncComments: true,
        syncDirection: "bidirectional",
      });

      const start = await harness.performAction<{
        authorizeUrl: string;
        state: string;
      }>(ACTION_KEYS.oauthStart, {
        companyId: "comp-1",
        redirectUri: "http://localhost:3000/callback",
      }, asUser);

      await harness.performAction(ACTION_KEYS.oauthCallback, {
        code: "auth-code-xyz",
        state: start.state,
        redirectUri: "http://localhost:3000/callback",
      }, asUser);

      expect(registerWebhook).toHaveBeenCalledWith(
        expect.any(Function),
        "lin_token_123",
        expect.objectContaining({
          teamId: "team-1",
          url: "https://paperclip.example.com/api/plugins/paperclip-plugin-linear/webhooks/linear-events",
          secret: "lin_wh_test",
        }),
      );
    });

    it("refreshes the Linear webhook when config changes", async () => {
      const { registerWebhook } = await import("../src/linear.js");
      const config = {
        linearClientId: "client-id-123",
        linearClientSecret: "client-secret-456",
        paperclipBaseUrl: "https://paperclip.example.com",
        linearWebhookSigningSecret: "lin_wh_changed",
        teamId: "team-1",
        syncComments: true,
        syncDirection: "bidirectional",
      };
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      harness.setConfig(config);

      await plugin.definition.onConfigChanged?.(config);

      expect(registerWebhook).toHaveBeenCalledWith(
        expect.any(Function),
        "lin_token_123",
        expect.objectContaining({
          teamId: "team-1",
          url: "https://paperclip.example.com/api/plugins/paperclip-plugin-linear/webhooks/linear-events",
          secret: "lin_wh_changed",
        }),
      );
    });

    it("redeems a state only for the company that created it", async () => {
      const { exchangeCodeForToken } = await import("../src/linear.js");
      const start = await harness.performAction<{ state: string }>(ACTION_KEYS.oauthStart, {
        companyId: "comp-1",
        redirectUri: "http://localhost:3000/callback",
      }, asUser);
      const params = { code: "auth-code-xyz", state: start.state };

      for (const options of [{ companyId: "comp-2" }, {}]) {
        const result = await harness.performAction<{ error: string }>(
          ACTION_KEYS.oauthCallback,
          params,
          options,
        );
        expect(result.error).toContain("Invalid or expired OAuth state");
      }
      expect(exchangeCodeForToken).not.toHaveBeenCalled();
      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken })).toBeFalsy();

      const owner = await harness.performAction<{ connected: boolean }>(
        ACTION_KEYS.oauthCallback,
        params,
        asUser,
      );
      expect(owner.connected).toBe(true);
    });

    it("rejects invalid state token", async () => {
      const result = await harness.performAction<{ error: string }>(
        ACTION_KEYS.oauthCallback,
        { code: "auth-code-xyz", state: "bogus-state" },
        asUser,
      );
      expect(result.error).toContain("Invalid or expired OAuth state");
    });
  });

  describe("oauth-disconnect", () => {
    it("clears OAuth state", async () => {
      // Simulate a connected state
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTokenOwner },
        { companyId: "comp-1" },
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.connected },
        { connectedAt: new Date().toISOString() },
      );

      const result = await harness.performAction<{ disconnected: boolean }>(
        ACTION_KEYS.oauthDisconnect,
        {},
        asUser,
      );

      expect(result.disconnected).toBe(true);
      expect(
        harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }),
      ).toBeUndefined();
      expect(
        harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTokenOwner }),
      ).toBeUndefined();
      expect(
        harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.connected }),
      ).toBeUndefined();
    });
  });

  describe("connection ownership", () => {
    const otherUser = { companyId: "comp-2", actor: { type: "user" as const } };
    const instanceState = (stateKey: string) => harness.getState({ scopeKind: "instance", stateKey });
    const setInstanceState = (stateKey: string, value: unknown) =>
      harness.ctx.state.set({ scopeKind: "instance", stateKey }, value);
    const start = (options: typeof asUser) =>
      harness.performAction<{ state: string }>(ACTION_KEYS.oauthStart, { redirectUri: "http://localhost:3000/callback" }, options);
    const redeem = (state: string, options: typeof asUser) =>
      harness.performAction<{ connected?: boolean; error?: string }>(ACTION_KEYS.oauthCallback, { code: "c", state }, options);

    beforeEach(async () => {
      await harness.ctx.state.delete({ scopeKind: "instance", stateKey: STATE_KEYS.companyId });
    });

    it("refuses every connection change from another company or from an agent", async () => {
      await setInstanceState(STATE_KEYS.companyId, "comp-1");
      await setInstanceState(STATE_KEYS.oauthToken, "owner-token");
      await setInstanceState(STATE_KEYS.oauthTeamId, "owner-team");
      const { revokeToken, createTeam } = await import("../src/linear.js");
      const calls: Array<[string, Record<string, unknown>]> = [
        [ACTION_KEYS.oauthDisconnect, {}],
        [ACTION_KEYS.oauthStart, { redirectUri: "http://localhost:3000/callback" }],
        [ACTION_KEYS.createTeam, { name: "Other", key: "OTH" }],
        [ACTION_KEYS.configure, { teamId: "team-1" }],
        [ACTION_KEYS.triggerImport, {}],
      ];
      const ownerAgent = { companyId: "comp-1", actor: { type: "agent" as const } };

      for (const options of [otherUser, ownerAgent]) {
        for (const [key, params] of calls) {
          await expect(harness.performAction(key, params, options)).rejects.toThrow("owns the Linear connection");
        }
      }

      expect(revokeToken).not.toHaveBeenCalled();
      expect(createTeam).not.toHaveBeenCalled();
      expect(instanceState(STATE_KEYS.companyId)).toBe("comp-1");
      expect(instanceState(STATE_KEYS.oauthToken)).toBe("owner-token");
      expect(instanceState(STATE_KEYS.oauthTeamId)).toBe("owner-team");
    });

    it("gives the connection to the company that completes it, not the last to start", async () => {
      const mine = await start(asUser);
      const theirs = await start(otherUser);
      expect(instanceState(STATE_KEYS.companyId)).toBeUndefined();

      expect((await redeem(mine.state, asUser)).connected).toBe(true);
      expect(instanceState(STATE_KEYS.companyId)).toBe("comp-1");
      await expect(redeem(theirs.state, otherUser)).rejects.toThrow("owns the Linear connection");
      expect(instanceState(STATE_KEYS.companyId)).toBe("comp-1");
    });

    it("lets the owner disconnect, which releases the connection", async () => {
      await setInstanceState(STATE_KEYS.companyId, "comp-1");
      await harness.performAction(ACTION_KEYS.oauthDisconnect, {}, asUser);
      expect(instanceState(STATE_KEYS.companyId)).toBeUndefined();
      expect((await start(otherUser)).state).toBeTruthy();
    });

    it("redeems a state once when two callbacks arrive together", async () => {
      const { exchangeCodeForToken } = await import("../src/linear.js");
      const { state } = await start(asUser);
      const results = await Promise.all([redeem(state, asUser), redeem(state, asUser)]);
      expect(results.filter((r) => r.connected)).toHaveLength(1);
      expect(exchangeCodeForToken).toHaveBeenCalledTimes(1);
    });

    it("stores nothing when the new token cannot list teams", async () => {
      const { getTeams } = await import("../src/linear.js");
      vi.mocked(getTeams).mockRejectedValueOnce(new Error("Linear is down"));
      const { state } = await start(asUser);
      expect((await redeem(state, asUser)).error).toContain("Linear is down");
      expect(instanceState(STATE_KEYS.companyId)).toBeUndefined();
      expect(instanceState(STATE_KEYS.oauthToken)).toBeUndefined();
    });

    it("stays connected when the highest issue number cannot be read", async () => {
      const { getHighestIssueNumber } = await import("../src/linear.js");
      vi.mocked(getHighestIssueNumber).mockRejectedValueOnce(new Error("Linear is down"));
      const { state } = await start(asUser);
      expect((await redeem(state, asUser)).connected).toBe(true);
    });

    it("refuses disconnect and import while a connection is finishing", async () => {
      const { state } = await start(asUser);
      const connecting = redeem(state, asUser);
      await expect(harness.performAction(ACTION_KEYS.oauthDisconnect, {}, asUser)).rejects.toThrow("in progress");
      await expect(harness.performAction(ACTION_KEYS.triggerImport, {}, asUser)).rejects.toThrow("in progress");
      expect((await connecting).connected).toBe(true);
      expect(instanceState(STATE_KEYS.companyId)).toBe("comp-1");
    });

    it("lets an instance admin, who names no company, release another company's connection", async () => {
      const { revokeToken } = await import("../src/linear.js");
      await setInstanceState(STATE_KEYS.companyId, "comp-gone");
      await setInstanceState(STATE_KEYS.oauthToken, "owner-token");
      // As the host does for a call that names no company.
      vi.spyOn(harness.ctx.config, "get").mockRejectedValue(new Error("company context is required"));
      const noCompany = (type: "user" | "agent") => ({ actor: { type } }) as typeof asUser;
      await expect(harness.performAction(ACTION_KEYS.oauthDisconnect, {}, noCompany("agent"))).rejects.toThrow("owns the Linear connection");

      await harness.performAction(ACTION_KEYS.oauthDisconnect, {}, noCompany("user"));
      expect(revokeToken).toHaveBeenCalledWith(expect.anything(), "owner-token");
      expect(instanceState(STATE_KEYS.companyId)).toBeUndefined();
      expect(instanceState(STATE_KEYS.oauthToken)).toBeUndefined();
    });

    it("does not let a company without a token claim the connection through import", async () => {
      await expect(harness.performAction(ACTION_KEYS.triggerImport, {}, asUser)).rejects.toThrow("Not connected to Linear");
      expect(instanceState(STATE_KEYS.companyId)).toBeUndefined();
    });

    it("does not record an owner when Linear rejects the token at import", async () => {
      await setInstanceState(STATE_KEYS.oauthToken, "lin_token_revoked");
      const { getTeams } = await import("../src/linear.js");
      vi.mocked(getTeams).mockRejectedValueOnce(new Error("token revoked"));
      await expect(harness.performAction(ACTION_KEYS.triggerImport, {}, asUser)).rejects.toThrow("token revoked");
      expect(instanceState(STATE_KEYS.companyId)).toBeUndefined();
    });

    it("records the owner only once a listed team is configured", async () => {
      const configure = (teamId: string) => harness.performAction(ACTION_KEYS.configure, { teamId }, asUser);
      await expect(configure("team-1")).rejects.toThrow("Not connected to Linear");
      await setInstanceState(STATE_KEYS.oauthToken, "lin_token_123");
      await expect(configure("team-unknown")).rejects.toThrow("not available");
      expect(instanceState(STATE_KEYS.companyId)).toBeUndefined();
      expect(instanceState(STATE_KEYS.oauthTeamId)).toBeUndefined();

      await configure("team-1");
      expect(instanceState(STATE_KEYS.companyId)).toBe("comp-1");
    });

    it("records the owner when it creates a team", async () => {
      await setInstanceState(STATE_KEYS.oauthToken, "lin_token_123");
      const { createTeam } = await import("../src/linear.js");
      vi.mocked(createTeam).mockResolvedValueOnce({ id: "team-new", name: "New", key: "NEW" });
      await harness.performAction(ACTION_KEYS.createTeam, { name: "New", key: "NEW" }, asUser);
      expect(instanceState(STATE_KEYS.companyId)).toBe("comp-1");
    });

    it("rejects an expired state", async () => {
      await setInstanceState("oauth-state:old", { companyId: "comp-1", createdAt: Date.now() - 11 * 60_000 });
      expect((await redeem("old", asUser)).error).toContain("Invalid or expired OAuth state");
    });
  });

  describe("using the shared connection", () => {
    const otherCompany = { companyId: "comp-2", actor: { type: "user" as const } };
    const actions: Array<[string, Record<string, unknown>]> = [
      [ACTION_KEYS.oauthStatus, {}],
      [ACTION_KEYS.listTeams, {}],
      [ACTION_KEYS.triggerSync, {}],
      [ACTION_KEYS.reconcileLinearMirrors, {}],
      [ACTION_KEYS.reconcileMilestones, {}],
      [ACTION_KEYS.backfillBackLinks, {}],
      [ACTION_KEYS.linkIssue, { paperclipIssueId: "iss-1", linearRef: "LUC-1" }],
      [ACTION_KEYS.unlinkIssue, { paperclipIssueId: "iss-1" }],
      [ACTION_KEYS.importIssue, { linearRef: "LUC-1" }],
    ];
    const toolParams = {
      linearRef: "LUC-1", paperclipIssueId: "iss-1", query: "q", title: "t", dupeRef: "LUC-1", keeperRef: "LUC-2",
    };

    async function expectNothingTouched() {
      for (const mock of [...Object.values(await import("../src/linear.js")), ...Object.values(syncModule)]) {
        if (vi.isMockFunction(mock)) expect(mock).not.toHaveBeenCalled();
      }
    }

    it("refuses every action and agent tool from another company", async () => {
      for (const [key, params] of actions) {
        await expect(harness.performAction(key, params, otherCompany), key).rejects.toThrow("owns the Linear connection");
      }
      for (const name of Object.values(TOOL_NAMES)) {
        await expect(harness.executeTool(name, toolParams, { companyId: "comp-2" }), name)
          .rejects.toThrow("owns the Linear connection");
      }
      // The audit takes a company id: neither side may name the other's.
      for (const [requested, caller] of [["comp-1", "comp-2"], ["comp-2", "comp-1"]]) {
        await expect(harness.executeTool(TOOL_NAMES.auditBindings, { companyId: requested }, { companyId: caller }))
          .rejects.toThrow("owns the Linear connection");
      }
      await expectNothingTouched();
    });

    it("gives another company no Linear data in the UI", async () => {
      syncModule.getLink.mockResolvedValue({ linearIssueId: "lin-1", linearIdentifier: "LUC-1" });
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.connected }, { teamKey: "LUC" });

      expect(await harness.getData(DATA_KEYS.issueLink, { companyId: "comp-2", issueId: "iss-1" }))
        .toEqual({ linked: false, unavailable: expect.stringContaining("Only the company that owns") });
      expect(await harness.getData(DATA_KEYS.connectionStatus, { companyId: "comp-2" })).toEqual({ connected: false });
      const linear = await import("../src/linear.js");
      expect(linear.getIssue).not.toHaveBeenCalled();
    });

    it("allows only connection setup while no company owns the connection", async () => {
      await harness.ctx.state.delete({ scopeKind: "instance", stateKey: STATE_KEYS.companyId });
      const user = { companyId: "comp-1", actor: { type: "user" as const } };

      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "token");
      const agent = { companyId: "comp-1", actor: { type: "agent" as const } };

      await expect(harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" }, user))
        .rejects.toThrow("No company owns the Linear connection yet");
      expect(await harness.getData(DATA_KEYS.issueLink, { companyId: "comp-1", issueId: "iss-1" }))
        .toEqual({ linked: false, unavailable: expect.stringContaining("No company owns") });
      await expect(harness.performAction(ACTION_KEYS.listTeams, {}, agent)).rejects.toThrow("Only a board user");
      await expect(harness.performAction(ACTION_KEYS.listTeams, {}, user)).resolves.toHaveProperty("teams");
      expect(await harness.performAction(ACTION_KEYS.oauthStatus, {}, user)).toEqual({ connected: false });

      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.connected }, { teamKey: "LUC" });
      expect(await harness.performAction(ACTION_KEYS.oauthStatus, {}, user))
        .toMatchObject({ connected: true, unowned: true });
    });

    it("pushes nothing to Linear for a link another company holds", async () => {
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "owner-token");
      const theirs = { paperclipCompanyId: "comp-2", linearIssueId: "lin-1", syncDirection: "bidirectional" };
      syncModule.getLink.mockResolvedValue({ ...theirs, paperclipIssueId: "iss-1" });
      syncModule.getProjectLink.mockResolvedValue({ ...theirs, paperclipProjectId: "proj-1" });
      syncModule.getMilestoneLink.mockResolvedValue({ ...theirs, paperclipMilestoneId: "ms-1" });
      const from = { companyId: "comp-2" };

      await harness.emit("issue.updated", { id: "iss-1", status: "done" }, { entityId: "iss-1", ...from });
      await harness.emit("issue.comment.created", { issueId: "iss-1", body: "Hello" }, { entityId: "iss-1", ...from });
      await harness.emit("project.updated", { id: "proj-1", name: "n" }, { entityId: "proj-1", ...from });
      await harness.emit("milestone.updated", { id: "ms-1", name: "n" }, { entityId: "ms-1", ...from });
      await harness.emit("milestone.deleted", { id: "ms-1" }, { entityId: "ms-1", ...from });

      const linear = await import("../src/linear.js");
      for (const mock of [
        syncModule.syncToLinear,
        syncModule.bridgeCommentToLinear,
        syncModule.syncProjectToLinear,
        linear.updateProjectMilestone,
        linear.deleteProjectMilestone,
      ]) {
        expect(mock).not.toHaveBeenCalled();
      }
    });

    it("links only the owner's own Paperclip issues", async () => {
      const linear = await import("../src/linear.js");
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "owner-token");
      const theirs = await harness.ctx.issues.create({ companyId: "comp-2", title: "Their issue" });
      const mine = await harness.ctx.issues.create({ companyId: "comp-1", title: "My issue" });
      const user = { companyId: "comp-1", actor: { type: "user" as const } };
      const link = (paperclipIssueId: string) => Promise.all([
        harness.performAction(ACTION_KEYS.linkIssue, { paperclipIssueId, linearRef: "LUC-1", replaceExisting: true }, user),
        harness.executeTool(TOOL_NAMES.link, { paperclipIssueId, linearRef: "LUC-1" }, { companyId: "comp-1" }),
      ]);

      const [action, tool] = await link(theirs.id);
      expect(action).toMatchObject({ ok: false, error: "Paperclip issue not found" });
      expect(tool).toMatchObject({ data: { error: "Paperclip issue not found" } });
      expect(linear.getIssueByIdentifier).not.toHaveBeenCalled();
      expect(syncModule.createLink).not.toHaveBeenCalled();
      expect(syncModule.removeLink).not.toHaveBeenCalled();

      await link(mine.id);
      expect(syncModule.createLink).toHaveBeenCalledTimes(2);
      for (const [, created] of syncModule.createLink.mock.calls) {
        expect(created).toMatchObject({ paperclipIssueId: mine.id, paperclipCompanyId: "comp-1" });
      }
    });

    it("lets the owner's agents use it", async () => {
      const agent = { companyId: "comp-1", actor: { type: "agent" as const } };
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "owner-token");
      await expect(harness.performAction(ACTION_KEYS.listTeams, {}, agent)).resolves.toHaveProperty("teams");
    });
  });

  describe("oauth-status", () => {
    it("returns connected: false when not connected", async () => {
      const result = await harness.performAction<{ connected: boolean }>(
        ACTION_KEYS.oauthStatus,
      );
      expect(result.connected).toBe(false);
    });

    it("returns connected: true when state exists", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.connected },
        { connectedAt: new Date().toISOString(), teamId: "team-1" },
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const result = await harness.performAction<{
        connected: boolean;
        highestNumber?: number;
      }>(ACTION_KEYS.oauthStatus);

      expect(result.connected).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Data handlers
  // -----------------------------------------------------------------------

  describe("data: issue-link", () => {
    it("returns linked: false when no link exists", async () => {
      const result = await harness.getData<{ linked: boolean }>(
        DATA_KEYS.issueLink,
        { issueId: "iss-1" },
      );
      expect(result.linked).toBe(false);
    });
  });

  describe("data: connection-status", () => {
    it("returns connected: false with no state", async () => {
      const result = await harness.getData<{ connected: boolean }>(
        DATA_KEYS.connectionStatus,
      );
      expect(result.connected).toBe(false);
    });

    it("returns connected: true with state", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.connected },
        { connectedAt: "2025-01-01T00:00:00Z" },
      );
      const result = await harness.getData<{ connected: boolean }>(
        DATA_KEYS.connectionStatus,
      );
      expect(result.connected).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Agent tools
  // -----------------------------------------------------------------------

  describe("tool: search-linear-issues", () => {
    it("searches and returns formatted results", async () => {
      // Need a token in state for resolveToken
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );

      const result = await harness.executeTool(TOOL_NAMES.search, {
        query: "test",
      });

      expect(result.content).toContain("Found 1 issues");
      expect((result.data as any).issues[0].identifier).toBe("LUC-1");
    });
  });

  describe("tool: create-linear-issue", () => {
    it("creates an issue and returns identifier", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );

      const result = await harness.executeTool(TOOL_NAMES.create, {
        title: "New issue",
        description: "A test issue",
      });

      expect(result.content).toContain("LUC-43");
      expect((result.data as any).identifier).toBe("LUC-43");
    });
  });

  describe("tool: list-linear-issue-labels", () => {
    it("lists issue labels with optional filters", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      const { listIssueLabels } = await import("../src/linear.js");

      const result = await harness.executeTool(TOOL_NAMES.listIssueLabels, {
        query: "bug",
        teamId: "team-1",
        limit: 25,
      });

      expect(result.content).toContain("Found 1 Linear issue labels");
      expect((result.data as any).labels[0]).toMatchObject({
        id: "issue-label-1",
        name: "bug",
        color: "#d73a49",
        team: { id: "team-1", key: "LUC", name: "Lucitra" },
      });
      expect(listIssueLabels).toHaveBeenCalledWith(
        expect.any(Function),
        "lin_token_123",
        { query: "bug", teamId: "team-1", limit: 25 },
      );
    });
  });

  describe("tool: list-linear-project-labels", () => {
    it("lists project labels with optional filters", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      const { listProjectLabels } = await import("../src/linear.js");

      const result = await harness.executeTool(TOOL_NAMES.listProjectLabels, {
        query: "back",
        limit: 10,
      });

      expect(result.content).toContain("Found 1 Linear project labels");
      expect((result.data as any).labels[0]).toMatchObject({
        id: "project-label-1",
        name: "backend",
        color: "#0366d6",
      });
      expect(listProjectLabels).toHaveBeenCalledWith(
        expect.any(Function),
        "lin_token_123",
        { query: "back", limit: 10 },
      );
    });
  });

  describe("tool: unlink-linear-issue", () => {
    it("returns unlinked status", async () => {
      const result = await harness.executeTool(TOOL_NAMES.unlink, {
        paperclipIssueId: "iss-1",
      });
      expect((result.data as any).unlinked).toBe(true);
    });
  });

  describe("tool: audit-linear-bindings", () => {
    it("reports missing reverse mappings and duplicate Linear issue IDs", async () => {
      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Linked issue" });
      const issueLink = {
        paperclipIssueId: issue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-dup-1",
        linearIdentifier: "LUC-77",
        linearUrl: "https://linear.app/lucitra/issue/LUC-77",
        syncDirection: "bidirectional",
        lastSyncAt: "2026-07-08T00:00:00.000Z",
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      };
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${issue.id}` },
        issueLink,
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}pc-other` },
        { ...issueLink, paperclipIssueId: "pc-other" },
      );

      const result = await harness.executeTool(TOOL_NAMES.auditBindings, {
        companyId: "comp-1",
        includeLinearValidation: false,
      });

      expect((result.data as any).ok).toBe(false);
      expect((result.data as any).findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "issue_duplicate_linear_id", linearIssueId: "lin-dup-1" }),
          expect.objectContaining({ kind: "issue_missing_reverse_mapping", paperclipIssueId: issue.id }),
        ]),
      );
    });

    it("marks small limit scans incomplete instead of exhaustive", async () => {
      const firstIssue = await harness.ctx.issues.create({ companyId: "comp-1", title: "First linked issue" });
      const secondIssue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Second linked issue" });
      const issueLink = {
        paperclipCompanyId: "comp-1",
        linearUrl: "https://linear.app/lucitra/issue/LUC-80",
        syncDirection: "bidirectional",
        lastSyncAt: "2026-07-08T00:00:00.000Z",
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      };
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${firstIssue.id}` },
        { ...issueLink, paperclipIssueId: firstIssue.id, linearIssueId: "lin-limit-1", linearIdentifier: "LUC-80" },
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${secondIssue.id}` },
        { ...issueLink, paperclipIssueId: secondIssue.id, linearIssueId: "lin-limit-2", linearIdentifier: "LUC-81" },
      );

      const result = await harness.executeTool(TOOL_NAMES.auditBindings, {
        companyId: "comp-1",
        includeLinearValidation: false,
        limit: 1,
      });

      expect((result.data as any).scanned.issueLinks).toBe(1);
      expect((result.data as any).scanned.completeIssueScan).toBe(false);
    });

    it("keeps local findings when live Linear validation fails", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Linked issue" });
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${issue.id}` },
        {
          paperclipIssueId: issue.id,
          paperclipCompanyId: "comp-1",
          linearIssueId: "lin-fails-live",
          linearIdentifier: "LUC-82",
          linearUrl: "https://linear.app/lucitra/issue/LUC-82",
          syncDirection: "bidirectional",
          lastSyncAt: "2026-07-08T00:00:00.000Z",
          lastLinearStateType: "started",
          lastCommentSyncAt: null,
        },
      );
      const { listIssuesByIds, listProjects } = await import("../src/linear.js");
      (listIssuesByIds as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Linear unavailable"));
      (listProjects as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Linear projects unavailable"));

      const result = await harness.executeTool(TOOL_NAMES.auditBindings, {
        companyId: "comp-1",
        includeLinearValidation: true,
      });

      expect((result.data as any).findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "issue_missing_reverse_mapping", paperclipIssueId: issue.id }),
        ]),
      );
      expect((result.data as any).findings).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "issue_missing_linear", linearIssueId: "lin-fails-live" }),
        ]),
      );
    });

    it("keeps local findings when plugin reverse mapping lookups fail", async () => {
      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Linked issue" });
      const issueLink = {
        paperclipIssueId: issue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-state-fails",
        linearIdentifier: "LUC-83",
        linearUrl: "https://linear.app/lucitra/issue/LUC-83",
        syncDirection: "bidirectional",
        lastSyncAt: "2026-07-08T00:00:00.000Z",
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      };
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${issue.id}` },
        issueLink,
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}pc-state-fails-other` },
        { ...issueLink, paperclipIssueId: "pc-state-fails-other" },
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.projectLinkPrefix}pc-proj-state-fails-1` },
        {
          paperclipProjectId: "pc-proj-state-fails-1",
          paperclipCompanyId: "comp-1",
          linearProjectId: "lin-proj-state-fails",
          linearProjectName: "Linear Project",
          syncDirection: "bidirectional",
          lastSyncAt: "2026-07-08T00:00:00.000Z",
          lastLinearState: "started",
        },
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.projectLinkPrefix}pc-proj-state-fails-2` },
        {
          paperclipProjectId: "pc-proj-state-fails-2",
          paperclipCompanyId: "comp-1",
          linearProjectId: "lin-proj-state-fails",
          linearProjectName: "Linear Project",
          syncDirection: "bidirectional",
          lastSyncAt: "2026-07-08T00:00:00.000Z",
          lastLinearState: "started",
        },
      );
      syncModule.getLinkByLinear.mockRejectedValue(new Error("state unavailable"));
      syncModule.getProjectLinkByLinear.mockRejectedValue(new Error("state unavailable"));

      const result = await harness.executeTool(TOOL_NAMES.auditBindings, {
        companyId: "comp-1",
        includeLinearValidation: false,
      });

      expect((result.data as any).findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "issue_duplicate_linear_id", linearIssueId: "lin-state-fails" }),
          expect.objectContaining({ kind: "project_duplicate_linear_id", linearProjectId: "lin-proj-state-fails" }),
        ]),
      );
      expect((result.data as any).findings).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "issue_missing_reverse_mapping", linearIssueId: "lin-state-fails" }),
          expect.objectContaining({ kind: "project_missing_reverse_mapping", linearProjectId: "lin-proj-state-fails" }),
        ]),
      );
    });

    it("reports Paperclip lookup failures separately from missing records", async () => {
      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Linked issue" });
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${issue.id}` },
        {
          paperclipIssueId: issue.id,
          paperclipCompanyId: "comp-1",
          linearIssueId: "lin-lookup-fails",
          linearIdentifier: "LUC-84",
          linearUrl: "https://linear.app/lucitra/issue/LUC-84",
          syncDirection: "bidirectional",
          lastSyncAt: "2026-07-08T00:00:00.000Z",
          lastLinearStateType: "started",
          lastCommentSyncAt: null,
        },
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.projectLinkPrefix}pc-proj-lookup-fails` },
        {
          paperclipProjectId: "pc-proj-lookup-fails",
          paperclipCompanyId: "comp-1",
          linearProjectId: "lin-proj-lookup-fails",
          linearProjectName: "Linear Project",
          syncDirection: "bidirectional",
          lastSyncAt: "2026-07-08T00:00:00.000Z",
          lastLinearState: "started",
        },
      );
      vi.spyOn(harness.ctx.issues, "get").mockRejectedValueOnce(new Error("host timeout"));
      vi.spyOn(harness.ctx.projects, "get").mockRejectedValueOnce(new Error("host timeout"));

      const result = await harness.executeTool(TOOL_NAMES.auditBindings, {
        companyId: "comp-1",
        includeLinearValidation: false,
      });

      expect((result.data as any).findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "issue_lookup_failed", severity: "warning", paperclipIssueId: issue.id }),
          expect.objectContaining({ kind: "project_lookup_failed", severity: "warning", paperclipProjectId: "pc-proj-lookup-fails" }),
        ]),
      );
      expect((result.data as any).findings).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "issue_missing_paperclip", paperclipIssueId: issue.id }),
          expect.objectContaining({ kind: "project_missing_paperclip", paperclipProjectId: "pc-proj-lookup-fails" }),
        ]),
      );
    });

    it("reports project reverse mapping failures", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.projectLinkPrefix}pc-proj-1` },
        {
          paperclipProjectId: "pc-proj-1",
          paperclipCompanyId: "comp-1",
          linearProjectId: "lin-proj-1",
          linearProjectName: "Linear Project",
          syncDirection: "bidirectional",
          lastSyncAt: "2026-07-08T00:00:00.000Z",
          lastLinearState: "started",
        },
      );

      const result = await harness.executeTool(TOOL_NAMES.auditBindings, {
        companyId: "comp-1",
        includeLinearValidation: false,
      });

      expect((result.data as any).findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "project_missing_reverse_mapping", linearProjectId: "lin-proj-1" }),
        ]),
      );
    });

    it("validates live Linear issue state for same-team no-project drift", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      const issue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Linked project issue",
        projectId: "pc-proj-1",
      });
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${issue.id}` },
        {
          paperclipIssueId: issue.id,
          paperclipCompanyId: "comp-1",
          linearIssueId: "lin-issue-noproject",
          linearIdentifier: "LUC-78",
          linearUrl: "https://linear.app/lucitra/issue/LUC-78",
          syncDirection: "bidirectional",
          lastSyncAt: "2026-07-08T00:00:00.000Z",
          lastLinearStateType: "started",
          lastCommentSyncAt: null,
        },
      );
      syncModule.getProjectLink.mockResolvedValue({
        paperclipProjectId: "pc-proj-1",
        paperclipCompanyId: "comp-1",
        linearProjectId: "lin-proj-1",
        linearProjectName: "Linear Project",
        syncDirection: "bidirectional",
        lastSyncAt: "2026-07-08T00:00:00.000Z",
        lastLinearState: "started",
      });
      const { listIssuesByIds } = await import("../src/linear.js");
      (listIssuesByIds as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        {
          id: "lin-issue-noproject",
          identifier: "LUC-78",
          title: "Linked project issue",
          url: "https://linear.app/lucitra/issue/LUC-78",
          state: { name: "In Progress", type: "started" },
          team: { id: "team-1", name: "Lucitra", key: "LUC" },
          project: null,
        },
      ]);

      const result = await harness.executeTool(TOOL_NAMES.auditBindings, {
        companyId: "comp-1",
        includeLinearValidation: true,
      });

      expect((result.data as any).findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "issue_same_team_no_project_drift", linearIssueId: "lin-issue-noproject" }),
        ]),
      );
    });

    it("validates linked Linear projects globally instead of only within the configured team", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.projectLinkPrefix}pc-proj-cross-team` },
        {
          paperclipProjectId: "pc-proj-cross-team",
          paperclipCompanyId: "comp-1",
          linearProjectId: "lin-proj-cross-team",
          linearProjectName: "Cross-team Project",
          syncDirection: "bidirectional",
          lastSyncAt: "2026-07-08T00:00:00.000Z",
          lastLinearState: "started",
        },
      );
      const { listProjects } = await import("../src/linear.js");
      (listProjects as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        {
          id: "lin-proj-cross-team",
          name: "Cross-team Project",
          description: null,
          state: "started",
          startDate: null,
          targetDate: null,
        },
      ]);

      const result = await harness.executeTool(TOOL_NAMES.auditBindings, {
        companyId: "comp-1",
        includeLinearValidation: true,
      });

      expect(listProjects).toHaveBeenCalledWith(expect.any(Function), "lin_token_123");
      expect((result.data as any).findings).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "project_missing_linear", linearProjectId: "lin-proj-cross-team" }),
        ]),
      );
    });
  });

  describe("manifest: tool parameter schemas", () => {
    // The MCP server builds each tool's Zod schema from the manifest's
    // parametersSchema and `.parse()`s the agent's arguments through it, which
    // strips any field the schema does not declare. So a manifest schema that
    // omits a parameter the runtime handler requires silently drops that
    // argument before it ever reaches the host RPC. This regression guards
    // BLO-11247: link-linear-issue's manifest schema was missing
    // `paperclipIssueId`, so it was stripped and linkLinearIssue ran
    // `getIssueByUuid(undefined)` -> empty `$1` -> 500 on every call.
    it("link-linear-issue declares both linearRef and paperclipIssueId (matches the runtime handler)", () => {
      const tool = manifest.tools?.find((t) => t.name === TOOL_NAMES.link);
      expect(tool, "link tool must be present in the manifest").toBeDefined();
      const schema = tool!.parametersSchema as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      expect(Object.keys(schema.properties ?? {})).toEqual(
        expect.arrayContaining(["linearRef", "paperclipIssueId"]),
      );
      expect(schema.required ?? []).toEqual(
        expect.arrayContaining(["linearRef", "paperclipIssueId"]),
      );
    });
  });

  // -----------------------------------------------------------------------
  // Events: bidirectional sync
  // -----------------------------------------------------------------------

  describe("issue.updated event", () => {
    it("skips updates from Linear source (prevents loop)", async () => {
      await harness.emit(
        "issue.updated",
        { id: "iss-1", status: "done", source: "linear" },
        { entityId: "iss-1" },
      );

      expect(syncModule.syncToLinear).not.toHaveBeenCalled();
    });

    it("skips when no link exists", async () => {
      await harness.emit(
        "issue.updated",
        { id: "iss-1", status: "done" },
        { entityId: "iss-1" },
      );

      expect(syncModule.syncToLinear).not.toHaveBeenCalled();
    });

    it("skips when no changes are present", async () => {
      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        linearIssueId: "lin-1",
        syncDirection: "bidirectional",
      });

      await harness.emit(
        "issue.updated",
        { id: "iss-1" },
        { entityId: "iss-1" },
      );

      expect(syncModule.syncToLinear).not.toHaveBeenCalled();
    });

    it("syncs to Linear when link exists and changes are present", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );

      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        linearIssueId: "lin-1",
        syncDirection: "bidirectional",
      });

      await harness.emit(
        "issue.updated",
        { id: "iss-1", status: "done", title: "Updated title" },
        { entityId: "iss-1" },
      );

      expect(syncModule.syncToLinear).toHaveBeenCalledOnce();
    });

    it("still syncs a linked issue while no team is bound", async () => {
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");
      const config = { ...(await harness.ctx.config.get()), teamId: undefined };
      harness.ctx.config.get = async () => config;
      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        linearIssueId: "lin-1",
        syncDirection: "bidirectional",
      });

      await harness.emit("issue.updated", { id: "iss-1", title: "Updated title" }, { entityId: "iss-1" });

      expect(syncModule.syncToLinear).toHaveBeenCalledOnce();
    });

    it("passes Paperclip project moves through to issue sync", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );

      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-1",
        linearIdentifier: "BLO-1",
        linearUrl: "https://linear.app/blockcast/issue/BLO-1",
        syncDirection: "bidirectional",
        lastSyncAt: "2020-01-01T00:00:00.000Z",
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      });

      await harness.emit(
        "issue.updated",
        { id: "iss-1", projectId: "paperclip-proj-b", companyId: "comp-1" },
        { entityId: "iss-1", companyId: "comp-1" },
      );

      expect(syncModule.syncToLinear).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ projectId: "paperclip-proj-b" }),
        "lin_token_123",
        "team-1",
        expect.anything(),
      );
    });

    it("passes Paperclip label changes through to issue sync", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );

      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-1",
        linearIdentifier: "BLO-1",
        linearUrl: "https://linear.app/blockcast/issue/BLO-1",
        syncDirection: "bidirectional",
        lastSyncAt: "2020-01-01T00:00:00.000Z",
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      });

      await harness.emit(
        "issue.updated",
        { id: "iss-1", patch: { labelIds: ["label-a", "label-b"] }, companyId: "comp-1" },
        { entityId: "iss-1", companyId: "comp-1" },
      );

      expect(syncModule.syncToLinear).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ labelIds: ["label-a", "label-b"] }),
        "lin_token_123",
        "team-1",
        expect.anything(),
      );
    });

    it("skips linked issues when the event company differs from the link company", async () => {
      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-1",
        syncDirection: "bidirectional",
      });

      await harness.emit(
        "issue.updated",
        { id: "iss-1", status: "done", title: "Updated title", companyId: "comp-2" },
        { entityId: "iss-1", companyId: "comp-2" },
      );

      expect(syncModule.syncToLinear).not.toHaveBeenCalled();
    });
  });

  describe("issue.comment.created event", () => {
    it("does not bridge when syncComments is false", async () => {
      harness.setConfig({
        linearClientId: "client-id-123",
        linearClientSecret: "client-secret-456",
        syncComments: false,
      });

      await harness.emit(
        "issue.comment.created",
        { issueId: "iss-1", body: "Hello" },
        { entityId: "iss-1" },
      );

      expect(syncModule.bridgeCommentToLinear).not.toHaveBeenCalled();
    });

    it("bridges comment to Linear when link exists", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        linearIssueId: "lin-1",
        syncDirection: "bidirectional",
      });

      await harness.emit(
        "issue.comment.created",
        { issueId: "iss-1", body: "Hello from Paperclip", authorName: "Bob" },
        { entityId: "iss-1" },
      );

      expect(syncModule.bridgeCommentToLinear).toHaveBeenCalledOnce();
    });

    it("bridges when the config has no syncComments key", async () => {
      harness.setConfig({ linearClientId: "client-id-123", linearClientSecret: "client-secret-456" });
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");
      syncModule.getLink.mockResolvedValueOnce({ paperclipIssueId: "iss-1", linearIssueId: "lin-1", syncDirection: "bidirectional" });

      await harness.emit("issue.comment.created", { issueId: "iss-1", body: "Hello" }, { entityId: "iss-1" });

      expect(syncModule.bridgeCommentToLinear).toHaveBeenCalledOnce();
    });

    it("skips when no link exists for the issue", async () => {
      await harness.emit(
        "issue.comment.created",
        { issueId: "iss-1", body: "Hello" },
        { entityId: "iss-1" },
      );

      expect(syncModule.bridgeCommentToLinear).not.toHaveBeenCalled();
    });
  });

  describe("project.created event", () => {
    it("creates a Linear project and link when no existing link", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const { createProject } = await import("../src/linear.js");

      await harness.emit(
        "project.created",
        { id: "proj-1", name: "New Project", status: "active" },
        { entityId: "proj-1", companyId: "comp-1" },
      );

      expect(createProject).toHaveBeenCalledOnce();
      expect(syncModule.createProjectLink).toHaveBeenCalledOnce();
      expect(harness.activity.length).toBeGreaterThan(0);
    });

    it("skips when source is linear (prevents loop)", async () => {
      const { createProject } = await import("../src/linear.js");

      await harness.emit(
        "project.created",
        { id: "proj-1", name: "New Project", source: "linear" },
        { entityId: "proj-1" },
      );

      expect(createProject).not.toHaveBeenCalled();
    });
  });

  describe("project.updated event", () => {
    it("skips when source is linear", async () => {
      await harness.emit(
        "project.updated",
        { id: "proj-1", name: "Updated", source: "linear" },
        { entityId: "proj-1" },
      );

      expect(syncModule.syncProjectToLinear).not.toHaveBeenCalled();
    });

    it("skips when no project link exists", async () => {
      await harness.emit(
        "project.updated",
        { id: "proj-1", name: "Updated" },
        { entityId: "proj-1" },
      );

      expect(syncModule.syncProjectToLinear).not.toHaveBeenCalled();
    });

    it("syncs to Linear when link exists and changes are present", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      syncModule.getProjectLink.mockResolvedValueOnce({
        paperclipProjectId: "proj-1",
        linearProjectId: "lin-proj-1",
        syncDirection: "bidirectional",
      });

      await harness.emit(
        "project.updated",
        { id: "proj-1", name: "Renamed Project", status: "completed" },
        { entityId: "proj-1" },
      );

      expect(syncModule.syncProjectToLinear).toHaveBeenCalledOnce();
    });
  });

  // -----------------------------------------------------------------------
  // Jobs
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // Additional actions
  // -----------------------------------------------------------------------

  describe("list-teams", () => {
    it("returns teams from Linear API", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const result = await harness.performAction<{
        teams: Array<{ id: string; key: string; name: string }>;
      }>(ACTION_KEYS.listTeams);

      expect(result.teams).toHaveLength(1);
      expect(result.teams[0].key).toBe("LUC");
    });
  });

  describe("configure", () => {
    it("updates the stored team ID", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const result = await harness.performAction<{ ok: boolean }>(
        ACTION_KEYS.configure,
        { teamId: "team-1" },
        asUser,
      );

      expect(result.ok).toBe(true);
      expect(
        harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId }),
      ).toBe("team-1");
    });

    it("keeps the previous team when Linear cannot list teams", async () => {
      const { getTeams } = await import("../src/linear.js");
      vi.mocked(getTeams).mockRejectedValueOnce(new Error("Linear unavailable"));
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId }, "team-old");

      await expect(harness.performAction(ACTION_KEYS.configure, { teamId: "team-new" }, asUser)).rejects.toThrow(
        "Linear unavailable",
      );

      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId })).toBe("team-old");
    });

    it("returns a warning when the webhook cannot be registered", async () => {
      const { registerWebhook } = await import("../src/linear.js");
      vi.mocked(registerWebhook).mockRejectedValueOnce(new Error("admin scope required"));
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");

      const result = await harness.performAction<{ ok: boolean; warning?: string }>(ACTION_KEYS.configure, {
        teamId: "team-1",
      }, asUser);

      expect(result.warning).toContain("admin scope required");
    });

    it("returns a warning when webhook registration is skipped", async () => {
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");
      harness.ctx.config.get = async () => ({ paperclipBaseUrl: "not-a-url" });

      const result = await harness.performAction<{ ok: boolean; warning?: string }>(ACTION_KEYS.configure, {
        teamId: "team-1",
      }, asUser);

      expect(result.warning).toContain("paperclipBaseUrl not configured");
    });
  });

  describe("webhook: events from another team", () => {
    async function sendCreate(type: "Issue" | "Project", data: Record<string, unknown>) {
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.companyId }, "comp-1");
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");
      const body = { action: "create", type, data };
      await deliverSigned({
        endpointKey: "linear-events",
        headers: {},
        rawBody: "",
        parsedBody: body,
        requestId: "test-webhook-other-team",
      });
    }
    const issue = (teamId: string) => ({
      id: "lin-team-1",
      identifier: "OPS-1",
      title: "From a team",
      state: { type: "started", name: "In Progress" },
      teamId,
    });

    it("does not mirror a new issue from another team", async () => {
      await sendCreate("Issue", issue("team-other"));

      expect(syncModule.createLink).not.toHaveBeenCalled();
    });

    it("mirrors a new issue from the bound team", async () => {
      await sendCreate("Issue", issue("team-1"));

      expect(syncModule.createLink).toHaveBeenCalled();
    });

    it("trims the configured team id when no team is stored", async () => {
      harness.setConfig({ ...(await harness.ctx.config.get()), teamId: " team-1 " });

      await sendCreate("Issue", issue("team-1"));

      expect(syncModule.createLink).toHaveBeenCalled();
    });

    it("mirrors no team's new issue while no team is bound", async () => {
      harness.setConfig({ ...(await harness.ctx.config.get()), teamId: undefined });

      await sendCreate("Issue", issue("team-1"));

      expect(syncModule.createLink).not.toHaveBeenCalled();
    });

    it("logs a failed team read as an error, not as another team's event", async () => {
      const get = harness.ctx.state.get;
      harness.ctx.state.get = async (key) => {
        if (key.stateKey === STATE_KEYS.oauthTeamId) throw new Error("state unavailable");
        return get(key);
      };
      const error = vi.spyOn(harness.ctx.logger, "error");

      await sendCreate("Issue", issue("team-1"));

      expect(error).toHaveBeenCalledWith("Webhook handler error", { error: "Error: state unavailable" });
    });

    it("does not mirror a new project from other teams", async () => {
      await sendCreate("Project", { id: "lin-proj-other", name: "Elsewhere", state: "started", teamIds: ["team-other"] });

      expect(syncModule.createProjectLink).not.toHaveBeenCalled();
    });
  });

  describe("trigger-import", () => {
    it("stores companyId before running import", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );

      // Patch ctx.labels (Lucitra extension not in published SDK harness)
      (harness.ctx as any).labels = {
        list: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockResolvedValue({ id: "label-1", name: "test" }),
      };

      const result = await harness.performAction<{
        imported: number;
        skipped: number;
        labels: number;
        projects: number;
      }>(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(0);
      expect(
        harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.companyId }),
      ).toBe("comp-1");
    });

    it("skips if import was already completed", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      // Mark import as already done
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: "initial-import-done" },
        "2025-01-01T00:00:00Z",
      );

      const result = await harness.performAction<{
        imported: number;
        skipped: number;
      }>(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(0);
    });
  });

  describe("import-issue: Paperclip back-link", () => {
    it("stores the configured Sync Direction on an imported link", async () => {
      const actual = await vi.importActual<typeof import("../src/sync.js")>("../src/sync.js");
      syncModule.createLink.mockImplementation(actual.createLink as never);
      harness.setConfig({ teamId: "team-1", syncDirection: "linear-to-paperclip" });
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.companyId }, "comp-1");
      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({ id: "pcp-iss-1", identifier: "LUC-1001" } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);
      (harness.ctx.issues as any).linkLinearIssue = undefined;

      await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

      expect(
        harness.getState({ scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}pcp-iss-1` }),
      ).toMatchObject({ linearIssueId: "lin-iss-1", syncDirection: "linear-to-paperclip" });
    });

    it("fires attachmentLinkURL after creating the Paperclip mirror when paperclipBaseUrl is configured", async () => {
      // Configure base URL on this harness instance so the back-link path triggers.
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true, // swallow API failures in test
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      // ctx.issues.list returns empty (dedup-by-originId check passes).
      // ctx.issues.create returns an issue with a known identifier.
      // ctx.issues.update is a no-op (the status-update branch may fire).
      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-1",
        identifier: "LUC-1001",
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

      expect(attachmentLinkURL).toHaveBeenCalledOnce();
      const callArg = (attachmentLinkURL as ReturnType<typeof vi.fn>).mock.calls[0]![2];
      expect(callArg).toMatchObject({
        issueId: "lin-iss-1",
        url: "https://paperclip.test/LUC/issues/LUC-1001",
        title: "Paperclip mirror: LUC-1001",
        subtitle: "LUC-1001 - Test issue",
        iconUrl: "https://paperclip.test/favicon-32x32.png",
        groupBySource: true,
        metadata: {
          source: "paperclip",
          sourceType: "paperclip",
          service: "paperclip",
          paperclipIssueId: "pcp-iss-1",
          paperclipIdentifier: "LUC-1001",
          linearIdentifier: "LUC-1",
          url: "https://paperclip.test/LUC/issues/LUC-1001",
        },
      });
      expect(callArg.metadata.attributes).toContainEqual({ name: "Paperclip issue", value: "LUC-1001" });
      expect(callArg.metadata.attributes).toContainEqual({ name: "Linear issue", value: "LUC-1" });
      expect(callArg.createAsUser).toBeUndefined();
      expect(callArg.displayIconUrl).toBeUndefined();
    });

    it("uses app actor attribution when the OAuth token was authorized as the app", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthActor },
        "app",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-app-actor",
        identifier: "LUC-1006",
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

      const callArg = (attachmentLinkURL as ReturnType<typeof vi.fn>).mock.calls[0]![2];
      expect(callArg).toMatchObject({
        issueId: "lin-iss-1",
        url: "https://paperclip.test/LUC/issues/LUC-1006",
        createAsUser: "Paperclip",
        displayIconUrl: "https://paperclip.test/favicon-32x32.png",
      });
    });

    it("does not use app actor attribution for linearTokenRef connections", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "",
          linearClientSecret: "",
          linearTokenRef: "secret-uuid-actor",
          linearOAuthActor: "app",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthActor },
        "app",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-token-ref",
        identifier: "LUC-1007",
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

      const callArg = (attachmentLinkURL as ReturnType<typeof vi.fn>).mock.calls[0]![2];
      expect(callArg).toMatchObject({
        issueId: "lin-iss-1",
        url: "https://paperclip.test/LUC/issues/LUC-1007",
      });
      expect(callArg.createAsUser).toBeUndefined();
      expect(callArg.displayIconUrl).toBeUndefined();
    });

    it("skips the back-link when paperclipBaseUrl is explicitly empty", async () => {
      harness.setConfig({ paperclipBaseUrl: "" });
      // companyId must be set so the action reaches the back-link block —
      // otherwise the test trivially passes via getCompanyId's early return.
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-1",
        identifier: "LUC-1002",
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

      expect(attachmentLinkURL).not.toHaveBeenCalled();
    });

    it("fails the import loudly when attachmentLinkURL throws and linearBacklinkBestEffort is false (default)", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          // linearBacklinkBestEffort omitted -> defaults to false
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-1",
        identifier: "LUC-1003",
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("Linear 500: attachmentLinkURL failed"),
      );

      await expect(
        harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" }),
      ).rejects.toThrow(/Linear 500: attachmentLinkURL failed/);
    });

    it("swallows attachmentLinkURL errors and emits warn when linearBacklinkBestEffort is true", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-1",
        identifier: "LUC-1004",
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("Linear 503: temporarily unavailable"),
      );

      const result = await harness.performAction<{ imported: boolean }>(
        ACTION_KEYS.importIssue,
        { linearRef: "LUC-1" },
      );

      expect(result.imported).toBe(true);
      const warnLogs = harness.logs.filter(
        (l) => l.level === "warn" && l.message.includes("Failed to add Paperclip back-link"),
      );
      expect(warnLogs.length).toBeGreaterThan(0);
    });

    it("emits warn and skips the back-link when created.identifier is null", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-null",
        identifier: null,
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

      expect(attachmentLinkURL).not.toHaveBeenCalled();
      const warnLogs = harness.logs.filter(
        (l) => l.level === "warn" && l.message.includes("null identifier"),
      );
      expect(warnLogs.length).toBeGreaterThan(0);
    });

    it("normalizes a trailing slash on paperclipBaseUrl to produce a single-slash URL", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test/",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([] as never);
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-1",
        identifier: "LUC-1005",
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

      const callArg = (attachmentLinkURL as ReturnType<typeof vi.fn>).mock.calls[0]![2];
      expect(callArg.url).toBe("https://paperclip.test/LUC/issues/LUC-1005");
    });

    it("does not add a Linear human assignee to an exact-title Paperclip issue that already has an agent assignee", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      harness.seed({
        issues: [
          {
            id: "pc-iss-agent",
            companyId: "comp-1",
            identifier: "LUC-99",
            title: "Test issue",
            status: "todo",
            priority: "low",
            assigneeAgentId: "agent-1",
            assigneeUserId: null,
          } as never,
        ],
      });

      const { getIssueByIdentifier } = await import("../src/linear.js");
      (getIssueByIdentifier as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        id: "lin-iss-1",
        identifier: "LUC-1",
        title: "Test issue",
        description: null,
        state: { name: "Backlog", type: "backlog" },
        priority: 3,
        url: "https://linear.app/lucitra/issue/LUC-1",
        assignee: { name: "Alice", email: "alice@example.com" },
        project: null,
        labels: { nodes: [] },
        createdAt: "2026-06-10T00:00:00.000Z",
        updatedAt: "2026-06-10T00:00:00.000Z",
      });
      vi.spyOn(harness.ctx.users, "findByEmail").mockResolvedValue({
        id: "user-1",
        email: "alice@example.com",
        name: "Alice",
      });
      const update = vi.spyOn(harness.ctx.issues, "update");

      const result = await harness.performAction<{ relinked: boolean; paperclipIssueId: string }>(
        ACTION_KEYS.importIssue,
        { linearRef: "LUC-1" },
      );

      expect(result).toMatchObject({ relinked: true, paperclipIssueId: "pc-iss-agent" });
      expect(update).toHaveBeenCalledWith(
        "pc-iss-agent",
        expect.not.objectContaining({ assigneeUserId: expect.anything() }),
        "comp-1",
      );
    });
  });

  describe("trigger-sync", () => {
    it("runs full sync and returns result", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );

      const result = await harness.performAction<{
        synced: number;
        errors: number;
      }>(ACTION_KEYS.triggerSync);

      expect(result.synced).toBe(0);
      expect(result.errors).toBe(0);
    });

    it("skips project drift for links outside the scoped Paperclip company", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const { listProjects } = await import("../src/linear.js");
      (listProjects as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        {
          id: "lin-proj-current",
          name: "Current company project",
          description: "Current description",
          state: "started",
          url: "https://linear.app/test/project/current",
        },
        {
          id: "lin-proj-other",
          name: "Other company project",
          description: "Other description",
          state: "started",
          url: "https://linear.app/test/project/other",
        },
      ]);

      const currentLink = {
        paperclipProjectId: "pc-proj-current",
        paperclipCompanyId: "comp-1",
        linearProjectId: "lin-proj-current",
        linearProjectName: "Current company project",
        syncDirection: "bidirectional" as const,
        lastSyncAt: new Date().toISOString(),
        lastLinearState: "started",
        lastLinearDescription: "Current description",
      };
      const otherCompanyLink = {
        paperclipProjectId: "pc-proj-other",
        paperclipCompanyId: "comp-2",
        linearProjectId: "lin-proj-other",
        linearProjectName: "Other company project",
        syncDirection: "bidirectional" as const,
        lastSyncAt: new Date().toISOString(),
        lastLinearState: "started",
        lastLinearDescription: "Other description",
      };

      syncModule.getProjectLinkByLinear.mockImplementation(async (_ctx: unknown, linearProjectId: string) => {
        if (linearProjectId === "lin-proj-current") return currentLink;
        if (linearProjectId === "lin-proj-other") return otherCompanyLink;
        return null;
      });

      await harness.performAction(ACTION_KEYS.triggerSync);

      expect(syncModule.syncProjectFromLinear).toHaveBeenCalledTimes(1);
      expect(syncModule.syncProjectFromLinear).toHaveBeenCalledWith(
        expect.anything(),
        currentLink,
        expect.objectContaining({ id: "lin-proj-current" }),
      );
      expect(
        harness.logs.some(
          (entry) =>
            entry.level === "info"
            && entry.message.includes("Project sync: 1 synced, 0 created, 0 errors, 1 skipped (other company)"),
        ),
      ).toBe(true);
    });

    it("adopts an existing Paperclip project by name during project catch-up instead of creating a duplicate", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      harness.seed({
        companies: [
          {
            id: "comp-1",
            name: "Blockcast",
            issuePrefix: "BLO",
          } as never,
        ],
        projects: [
          {
            id: "pc-proj-demand",
            companyId: "comp-1",
            urlKey: "demand-smb-2",
            name: "Demand: SMB 2",
            status: "active",
          } as never,
        ],
      });

      const { listProjects } = await import("../src/linear.js");
      (listProjects as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        {
          id: "lin-proj-demand",
          name: "Demand: SMB 2",
          description: "Linear project",
          state: "started",
          url: "https://linear.app/test/project/demand-smb-2",
        },
      ]);
      const createProjectSpy = vi.spyOn(harness.ctx.projects, "create");

      await harness.performAction(ACTION_KEYS.triggerSync);

      expect(createProjectSpy).not.toHaveBeenCalled();
      expect(syncModule.createProjectLink).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        paperclipProjectId: "pc-proj-demand",
        paperclipCompanyId: "comp-1",
        linearProjectId: "lin-proj-demand",
        linearProjectName: "Demand: SMB 2",
      }));
    });

    it.each([
      { syncDirection: "bidirectional", reconciled: 1, skippedDirection: 0 },
      { syncDirection: "linear-to-paperclip", reconciled: 0, skippedDirection: 1 },
    ])("repairs the Linear mirror of a $syncDirection link", async ({ syncDirection, reconciled, skippedDirection }) => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}pc-issue-1` },
        {
          paperclipIssueId: "pc-issue-1",
          paperclipCompanyId: "comp-1",
          linearIssueId: "lin-issue-1",
          linearIdentifier: "BLO-1",
          linearUrl: "https://linear.app/blockcast/issue/BLO-1",
          syncDirection,
          lastSyncAt: "2020-01-01T00:00:00.000Z",
          lastLinearStateType: "unstarted",
          lastCommentSyncAt: null,
        },
      );
      harness.seed({
        issues: [
          {
            id: "pc-issue-1",
            companyId: "comp-1",
            projectId: "pc-project-current",
            title: "Paperclip current",
            status: "done",
            priority: "medium",
            assigneeAgentId: null,
            assigneeUserId: null,
            labelIds: ["label-scope"],
          } as never,
        ],
      });
      const { listIssuesByIds } = await import("../src/linear.js");
      (listIssuesByIds as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        {
          id: "lin-issue-1",
          identifier: "BLO-1",
          title: "Linear stale",
          description: null,
          state: { name: "Todo", type: "unstarted" },
          priority: 3,
          url: "https://linear.app/blockcast/issue/BLO-1",
          assignee: null,
          labels: { nodes: [] },
          project: { id: "lin-project-old", name: "Old", description: null, state: "started" },
          createdAt: "2026-06-10T00:00:00.000Z",
          updatedAt: "2026-06-10T00:00:00.000Z",
        },
      ]);

      const result = await harness.performAction<{
        reconciled: number;
        errors: number;
        scanned: number;
        complete: boolean;
      }>(ACTION_KEYS.reconcileLinearMirrors, { companyId: "comp-1", resetCursor: true });

      expect(result).toMatchObject({
        reconciled,
        skippedDirection,
        errors: 0,
        scanned: 1,
        complete: true,
      });
      expect(syncModule.syncToLinear).toHaveBeenCalledTimes(reconciled);
      if (reconciled) expect(syncModule.syncToLinear).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          paperclipIssueId: "pc-issue-1",
          linearIssueId: "lin-issue-1",
          lastLinearStateType: "unstarted",
        }),
        {
          status: "done",
          projectId: "pc-project-current",
          labelIds: ["label-scope"],
        },
        "lin_token_123",
        "team-1",
        expect.objectContaining({ force: true }),
      );
    });

    it("skips linked Linear issues from another team during mirror reconciliation", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}pc-issue-egy` },
        {
          paperclipIssueId: "pc-issue-egy",
          paperclipCompanyId: "comp-1",
          linearIssueId: "lin-issue-egy",
          linearIdentifier: "EGY-216",
          linearUrl: "https://linear.app/blockcast/issue/EGY-216",
          syncDirection: "bidirectional",
          lastSyncAt: "2020-01-01T00:00:00.000Z",
          lastLinearStateType: "unstarted",
          lastCommentSyncAt: null,
        },
      );
      harness.seed({
        issues: [
          {
            id: "pc-issue-egy",
            companyId: "comp-1",
            projectId: "pc-project-current",
            title: "Paperclip EGY current",
            status: "done",
            priority: "medium",
            assigneeAgentId: null,
            assigneeUserId: null,
            labelIds: [],
          } as never,
        ],
      });
      const { listIssuesByIds } = await import("../src/linear.js");
      (listIssuesByIds as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        {
          id: "lin-issue-egy",
          identifier: "EGY-216",
          title: "Foreign team issue",
          description: null,
          team: { id: "team-egy", name: "Egypt", key: "EGY" },
          state: { name: "Todo", type: "unstarted" },
          priority: 3,
          url: "https://linear.app/blockcast/issue/EGY-216",
          assignee: null,
          labels: { nodes: [] },
          project: null,
          createdAt: "2026-06-10T00:00:00.000Z",
          updatedAt: "2026-06-10T00:00:00.000Z",
        },
      ]);

      const result = await harness.performAction<{
        reconciled: number;
        errors: number;
        scanned: number;
        skippedOtherTeam: number;
        complete: boolean;
      }>(ACTION_KEYS.reconcileLinearMirrors, { companyId: "comp-1", resetCursor: true });

      expect(result).toMatchObject({
        reconciled: 0,
        errors: 0,
        scanned: 1,
        skippedOtherTeam: 1,
        complete: true,
      });
      expect(syncModule.syncToLinear).not.toHaveBeenCalled();
    });

    it("pauses mirror reconciliation without advancing the cursor when Linear rate limits", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}pc-issue-1` },
        {
          paperclipIssueId: "pc-issue-1",
          paperclipCompanyId: "comp-1",
          linearIssueId: "lin-issue-1",
          linearIdentifier: "BLO-1",
          linearUrl: "https://linear.app/blockcast/issue/BLO-1",
          syncDirection: "bidirectional",
          lastSyncAt: "2020-01-01T00:00:00.000Z",
          lastLinearStateType: "unstarted",
          lastCommentSyncAt: null,
        },
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}pc-issue-2` },
        {
          paperclipIssueId: "pc-issue-2",
          paperclipCompanyId: "comp-1",
          linearIssueId: "lin-issue-2",
          linearIdentifier: "BLO-2",
          linearUrl: "https://linear.app/blockcast/issue/BLO-2",
          syncDirection: "bidirectional",
          lastSyncAt: "2020-01-01T00:00:00.000Z",
          lastLinearStateType: "unstarted",
          lastCommentSyncAt: null,
        },
      );

      const { listIssuesByIds } = await import("../src/linear.js");
      (listIssuesByIds as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error("Linear API error: 400 {\"extensions\":{\"code\":\"RATELIMITED\"}}"),
      );

      const result = await harness.performAction<{
        errors: number;
        scanned: number;
        rateLimited: boolean;
        complete: boolean;
        nextOffset: number;
      }>(ACTION_KEYS.reconcileLinearMirrors, {
        companyId: "comp-1",
        resetCursor: true,
        maxPerRun: 25,
      });
      const cursor = await harness.ctx.state.get({
        scopeKind: "instance",
        stateKey: STATE_KEYS.linearMirrorReconcileOffset,
      });

      expect(result).toMatchObject({
        errors: 2,
        scanned: 2,
        rateLimited: true,
        complete: false,
        nextOffset: 0,
      });
      expect(cursor).toBe(0);
      expect(syncModule.syncToLinear).not.toHaveBeenCalled();
    });

    it("advances the mirror reconciliation cursor past completed entries before a rate limit", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      for (const suffix of ["1", "2", "3"]) {
        await harness.ctx.state.set(
          { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}pc-issue-${suffix}` },
          {
            paperclipIssueId: `pc-issue-${suffix}`,
            paperclipCompanyId: "comp-1",
            linearIssueId: `lin-issue-${suffix}`,
            linearIdentifier: `BLO-${suffix}`,
            linearUrl: `https://linear.app/blockcast/issue/BLO-${suffix}`,
            syncDirection: "bidirectional",
            lastSyncAt: "2020-01-01T00:00:00.000Z",
            lastLinearStateType: "unstarted",
            lastCommentSyncAt: null,
          },
        );
      }

      harness.seed({
        issues: ["1", "2", "3"].map((suffix) => ({
          id: `pc-issue-${suffix}`,
          companyId: "comp-1",
          projectId: "pc-project-current",
          title: `Paperclip issue ${suffix}`,
          status: "done",
          priority: "medium",
          assigneeAgentId: null,
          assigneeUserId: null,
          labelIds: [],
        } as never)),
      });

      const { listIssuesByIds } = await import("../src/linear.js");
      (listIssuesByIds as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        ["1", "2", "3"].map((suffix) => ({
          id: `lin-issue-${suffix}`,
          identifier: `BLO-${suffix}`,
          title: `Linear issue ${suffix}`,
          description: null,
          team: { id: "team-1", name: "Blockcast", key: "BLO" },
          state: { name: "Todo", type: "unstarted" },
          priority: 3,
          url: `https://linear.app/blockcast/issue/BLO-${suffix}`,
          assignee: null,
          labels: { nodes: [] },
          project: null,
          createdAt: "2026-06-10T00:00:00.000Z",
          updatedAt: "2026-06-10T00:00:00.000Z",
        })),
      );
      syncModule.syncToLinear
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Linear API error: 400 {\"extensions\":{\"code\":\"RATELIMITED\"}}"));

      const result = await harness.performAction<{
        reconciled: number;
        errors: number;
        scanned: number;
        rateLimited: boolean;
        complete: boolean;
        nextOffset: number;
      }>(ACTION_KEYS.reconcileLinearMirrors, {
        companyId: "comp-1",
        resetCursor: true,
        maxPerRun: 25,
      });
      const cursor = await harness.ctx.state.get({
        scopeKind: "instance",
        stateKey: STATE_KEYS.linearMirrorReconcileOffset,
      });

      expect(result).toMatchObject({
        reconciled: 1,
        errors: 1,
        scanned: 3,
        rateLimited: true,
        complete: false,
        nextOffset: 1,
      });
      expect(cursor).toBe(1);
      expect(syncModule.syncToLinear).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // Config validation
  // -----------------------------------------------------------------------

  describe("onValidateConfig", () => {
    it("warns when no auth is configured", async () => {
      const result = await plugin.definition.onValidateConfig!({});
      expect(result.ok).toBe(true);
      expect(result.warnings!.length).toBeGreaterThan(0);
      expect(result.warnings![0]).toContain("OAuth credentials");
    });

    it("warns when the webhook signing secret is blank", async () => {
      const result = await plugin.definition.onValidateConfig!({
        linearClientId: "abc",
        linearWebhookSigningSecret: "  ",
      });
      expect(result.warnings).toEqual([expect.stringContaining("linearWebhookSigningSecret is not set")]);
    });

    it("passes when linearClientId is set", async () => {
      const result = await plugin.definition.onValidateConfig!({
        linearClientId: "abc",
        linearWebhookSigningSecret: "lin_wh_test",
      });
      expect(result.ok).toBe(true);
      expect(result.warnings).toHaveLength(0);
    });

    it("passes when linearTokenRef is set", async () => {
      const result = await plugin.definition.onValidateConfig!({
        linearTokenRef: "secret-uuid-123",
        linearWebhookSigningSecret: "lin_wh_test",
      });
      expect(result.ok).toBe(true);
      expect(result.warnings).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // Token resolution
  // -----------------------------------------------------------------------

  describe("resolveToken via config secret ref", () => {
    it("resolves token from linearTokenRef config", async () => {
      harness.setConfig({
        linearClientId: "",
        linearClientSecret: "",
        linearTokenRef: "secret-uuid-abc",
        teamId: "team-1",
        syncComments: true,
        syncDirection: "bidirectional",
      });

      // Search tool internally calls resolveToken
      const result = await harness.executeTool(TOOL_NAMES.search, {
        query: "test",
      });

      // Should succeed — resolved via ctx.secrets.resolve
      expect(result.content).toContain("Found");
    });

    it("caches and coalesces linearTokenRef secret resolution", async () => {
      harness.setConfig({
        linearClientId: "",
        linearClientSecret: "",
        linearTokenRef: "secret-uuid-cache",
        teamId: "team-1",
        syncComments: true,
        syncDirection: "bidirectional",
      });
      const resolveSpy = vi.spyOn(harness.ctx.secrets, "resolve");

      const [first, second] = await Promise.all([
        harness.executeTool(TOOL_NAMES.search, { query: "first" }),
        harness.executeTool(TOOL_NAMES.search, { query: "second" }),
      ]);
      const third = await harness.executeTool(TOOL_NAMES.search, { query: "third" });

      expect(first.content).toContain("Found");
      expect(second.content).toContain("Found");
      expect(third.content).toContain("Found");
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(resolveSpy).toHaveBeenCalledWith("secret-uuid-cache");
    });
  });

  // -----------------------------------------------------------------------
  // Data: issue-link with existing link
  // -----------------------------------------------------------------------

  describe("data: issue-link with existing link", () => {
    it("returns full linear issue data when link exists and API succeeds", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-1",
        linearUrl: "https://linear.app/lucitra/issue/LUC-1",
        syncDirection: "bidirectional",
        lastSyncAt: "2025-01-01T00:00:00Z",
      });

      const result = await harness.getData<{
        linked: boolean;
        linear: { identifier: string; title: string };
        syncDirection: string;
      }>(DATA_KEYS.issueLink, { issueId: "iss-1" });

      expect(result.linked).toBe(true);
      expect(result.linear.identifier).toBe("LUC-1");
      expect(result.linear.title).toBe("Test issue");
      expect(result.syncDirection).toBe("bidirectional");
    });

    it("returns cached data with fetchError when API fails", async () => {
      // No token = resolveToken will throw
      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-1",
        linearUrl: "https://linear.app/lucitra/issue/LUC-1",
        syncDirection: "bidirectional",
        lastSyncAt: "2025-01-01T00:00:00Z",
      });

      const result = await harness.getData<{
        linked: boolean;
        fetchError: boolean;
        linear: { identifier: string };
      }>(DATA_KEYS.issueLink, { issueId: "iss-1" });

      expect(result.linked).toBe(true);
      expect(result.fetchError).toBe(true);
      expect(result.linear.identifier).toBe("LUC-1");
    });
  });

  // -----------------------------------------------------------------------
  // Tool: resolve-linear-binding
  // -----------------------------------------------------------------------

  describe("tool: resolve-linear-binding", () => {
    it("resolves plugin sync state to the bound Paperclip issue and project", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      harness.setConfig({ paperclipBaseUrl: "https://paperclip.test" });
      harness.seed({
        companies: [
          {
            id: "comp-1",
            name: "Blockcast",
            issuePrefix: "BLO",
          } as never,
        ],
        projects: [
          {
            id: "pc-proj-1",
            companyId: "comp-1",
            urlKey: "cloud-service",
            name: "Cloud Service",
            status: "active",
          } as never,
        ],
        issues: [
          {
            id: "pc-iss-1",
            companyId: "comp-1",
            projectId: "pc-proj-1",
            identifier: "BLO-3935",
            title: "Cloud service orchestration",
            status: "todo",
          } as never,
        ],
      });

      const { getIssueByIdentifier } = await import("../src/linear.js");
      (getIssueByIdentifier as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        id: "lin-iss-1",
        identifier: "LUC-1",
        title: "Linear issue with divergent key",
        state: { name: "In Progress", type: "started" },
        url: "https://linear.app/lucitra/issue/LUC-1",
        assignee: null,
        project: {
          id: "lin-proj-1",
          name: "Cloud Service",
          description: null,
          state: "started",
        },
      });
      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: "pc-iss-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-1",
        linearUrl: "https://linear.app/lucitra/issue/LUC-1",
        syncDirection: "bidirectional",
        lastSyncAt: "2026-06-09T00:00:00.000Z",
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      });
      syncModule.getProjectLinkByLinear.mockResolvedValueOnce({
        paperclipProjectId: "pc-proj-1",
        paperclipCompanyId: "comp-1",
        linearProjectId: "lin-proj-1",
        linearProjectName: "Cloud Service",
        syncDirection: "bidirectional",
        lastSyncAt: "2026-06-09T00:00:00.000Z",
        lastLinearState: "started",
      });

      const result = await harness.executeTool(TOOL_NAMES.resolveBinding, {
        linearRef: "LUC-1",
      }, { companyId: "comp-1" });
      const data = result.data as any;

      expect(result.content).toContain("Linear LUC-1 is linked to Paperclip BLO-3935");
      expect(data.linked).toBe(true);
      expect(data.syncState).toBe("linked");
      expect(data.paperclip.issue).toMatchObject({
        id: "pc-iss-1",
        companyId: "comp-1",
        identifier: "BLO-3935",
        url: "https://paperclip.test/BLO/issues/BLO-3935",
      });
      expect(data.paperclip.project).toMatchObject({
        id: "pc-proj-1",
        name: "Cloud Service",
        url: "https://paperclip.test/BLO/projects/cloud-service",
      });
    });

    it("reports an unmapped Linear issue without guessing by issue number", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const result = await harness.executeTool(TOOL_NAMES.resolveBinding, {
        linearRef: "LUC-1",
      }, { companyId: "comp-1" });
      const data = result.data as any;

      expect(result.content).toContain("No Paperclip sync binding found for Linear LUC-1");
      expect(data.linked).toBe(false);
      expect(data.syncState).toBe("missing");
      expect(data.foundPaperclipMirror).toBe(false);
      expect(data.paperclip.issue).toBeNull();
    });
  });

  // -----------------------------------------------------------------------
  // Tool: set-linear-binding
  // -----------------------------------------------------------------------

  describe("tool: set-linear-binding", () => {
    it("sets an issue binding and infers the project binding from both issues", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      harness.setConfig({ paperclipBaseUrl: "https://paperclip.test" });
      harness.seed({
        companies: [
          {
            id: "comp-1",
            name: "Blockcast",
            issuePrefix: "BLO",
          } as never,
        ],
        projects: [
          {
            id: "pc-proj-1",
            companyId: "comp-1",
            urlKey: "cloud-service",
            name: "Cloud Service",
            status: "active",
          } as never,
        ],
        issues: [
          {
            id: "pc-iss-1",
            companyId: "comp-1",
            projectId: "pc-proj-1",
            identifier: "BLO-3935",
            title: "Cloud service orchestration",
            status: "todo",
          } as never,
        ],
      });

      const { attachmentLinkURL, ensureProjectLink, getIssueByIdentifier } = await import("../src/linear.js");
      (getIssueByIdentifier as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        id: "lin-iss-1",
        identifier: "LUC-1",
        title: "Linear issue with divergent key",
        state: { name: "In Progress", type: "started" },
        url: "https://linear.app/lucitra/issue/LUC-1",
        assignee: null,
        project: {
          id: "lin-proj-1",
          name: "Cloud Service",
          description: null,
          state: "started",
        },
      });

      const result = await harness.executeTool(TOOL_NAMES.setBinding, {
        linearRef: "LUC-1",
        paperclipIssueId: "pc-iss-1",
      }, { companyId: "comp-1" });
      const data = result.data as any;

      expect(result.content).toContain("issue LUC-1 -> BLO-3935");
      expect(result.content).toContain("project Cloud Service -> Cloud Service");
      expect(data.ok).toBe(true);
      expect(data.issueLinked).toBe(true);
      expect(data.projectLinked).toBe(true);
      expect(syncModule.createLink).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        paperclipIssueId: "pc-iss-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-1",
      }));
      expect(syncModule.createProjectLink).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        paperclipProjectId: "pc-proj-1",
        paperclipCompanyId: "comp-1",
        linearProjectId: "lin-proj-1",
        linearProjectName: "Cloud Service",
      }));
      expect(attachmentLinkURL).toHaveBeenCalledWith(expect.anything(), "lin_token_123", expect.objectContaining({
        issueId: "lin-iss-1",
        url: "https://paperclip.test/BLO/issues/BLO-3935",
        title: "Paperclip mirror: BLO-3935",
      }));
      expect(ensureProjectLink).toHaveBeenCalledWith(expect.anything(), "lin_token_123", expect.objectContaining({
        projectId: "lin-proj-1",
        url: "https://paperclip.test/BLO/projects/cloud-service",
        label: "Paperclip project",
      }));
    });
  });

  // -----------------------------------------------------------------------
  // Tool: link-linear-issue
  // -----------------------------------------------------------------------

  describe("tool: link-linear-issue", () => {
    it("links a Linear issue to a Paperclip issue", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "To link" });

      const result = await harness.executeTool(TOOL_NAMES.link, {
        linearRef: "LUC-1",
        paperclipIssueId: issue.id,
      });

      expect(result.content).toContain("Linked to LUC-1");
      expect((result.data as any).linked).toBe(true);
      expect(syncModule.createLink).toHaveBeenCalledOnce();
    });

    it("keys the link by issue UUID when linked or unlinked by identifier", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "By identifier" });
      // The host resolves identifiers in issues.get; the test harness only knows UUIDs.
      const get = harness.ctx.issues.get.bind(harness.ctx.issues);
      vi.spyOn(harness.ctx.issues, "get").mockImplementation((ref, companyId) =>
        get(ref === "ABC-12" ? issue.id : ref, companyId));
      const by = { paperclipIssueId: "ABC-12", linearRef: "LUC-1" };
      const user = { companyId: "comp-1", actor: { type: "user" as const, userId: "u-1" } };

      await harness.executeTool(TOOL_NAMES.link, by);
      await harness.performAction(ACTION_KEYS.linkIssue, by, user);
      await harness.executeTool(TOOL_NAMES.setBinding, by);

      expect(syncModule.createLink.mock.calls.map(([, link]) => link.paperclipIssueId))
        .toEqual([issue.id, issue.id, issue.id]);

      // Nothing under the identifier, so unlink falls through to the UUID.
      syncModule.removeLink.mockImplementation(async (_ctx: unknown, id: string) => id === issue.id);
      expect((await harness.executeTool(TOOL_NAMES.unlink, { paperclipIssueId: "ABC-12" })).data)
        .toEqual({ unlinked: true });
      expect(await harness.performAction(ACTION_KEYS.unlinkIssue, { paperclipIssueId: "ABC-12" }, user))
        .toEqual({ ok: true, unlinked: true });
    });

    it("drops the host link on unlink so either side can be linked again", async () => {
      const actual = await vi.importActual<typeof import("../src/sync.js")>("../src/sync.js");
      for (const name of ["getLink", "getLinkByLinear", "createLink", "removeLink", "markUnlinked"] as const) {
        syncModule[name].mockImplementation(actual[name]);
      }
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");
      const a = await harness.ctx.issues.create({ companyId: "comp-1", title: "A" });
      const b = await harness.ctx.issues.create({ companyId: "comp-1", title: "B" });
      const { getIssueByIdentifier } = await import("../src/linear.js");
      const first = await vi.mocked(getIssueByIdentifier)(undefined as never, "", "LUC-1");
      const link = async (paperclipIssueId: string, replaceExisting?: boolean) =>
        (await harness.executeTool(TOOL_NAMES.setBinding, {
          paperclipIssueId, linearRef: "LUC-1", replaceExisting,
        })).data;
      const unlink = async (paperclipIssueId: string) =>
        (await harness.executeTool(TOOL_NAMES.unlink, { paperclipIssueId })).data;
      const holder = async () => (await harness.ctx.issues.getByLinearIssueId({
        linearIssueId: "lin-iss-1", companyId: "comp-1",
      }))?.id ?? null;

      // The freed Linear issue links to another Paperclip issue.
      expect(await link(a.id)).toMatchObject({ ok: true });
      expect(await unlink(a.id)).toEqual({ unlinked: true });
      // The tombstone keeps the webhook's identifier fallback from restoring the link.
      expect(await harness.ctx.state.get({ scopeKind: "instance", stateKey: `${STATE_KEYS.unlinkedPrefix}lin-iss-1` })).toBe(true);
      expect(await link(b.id)).toMatchObject({ ok: true });
      expect(await harness.ctx.state.get({ scopeKind: "instance", stateKey: `${STATE_KEYS.unlinkedPrefix}lin-iss-1` })).toBeNull();
      expect(await holder()).toBe(b.id);

      // The freed Paperclip issue links to another Linear issue.
      await unlink(b.id);
      vi.mocked(getIssueByIdentifier).mockResolvedValueOnce({ ...first!, id: "lin-iss-2", identifier: "LUC-2" });
      expect(await link(b.id)).toMatchObject({ ok: true });

      // replaceExisting moves a Linear issue off the issue holding it.
      await unlink(b.id);
      await link(b.id);
      expect(await link(a.id, true)).toMatchObject({ ok: true });
      expect(await holder()).toBe(a.id);

      // A host row left by an earlier unlink (no plugin state) is removed too.
      await actual.removeLink(harness.ctx, a.id);
      expect(await unlink(a.id)).toEqual({ unlinked: true });
      expect(await holder()).toBeNull();
      // The host-only link is tombstoned too, so a webhook cannot restore it by identifier.
      expect(await harness.ctx.state.get({ scopeKind: "instance", stateKey: `${STATE_KEYS.unlinkedPrefix}lin-iss-1` })).toBe(true);

      // A transient state failure on the host-only tombstone is retried, not lost with the deleted host row.
      await link(a.id);
      await actual.removeLink(harness.ctx, a.id);
      await harness.ctx.state.delete({ scopeKind: "instance", stateKey: `${STATE_KEYS.unlinkedPrefix}lin-iss-1` });
      vi.spyOn(harness.ctx.state, "set").mockRejectedValueOnce(new Error("transient"));
      expect(await unlink(a.id)).toEqual({ unlinked: true });
      expect(await harness.ctx.state.get({ scopeKind: "instance", stateKey: `${STATE_KEYS.unlinkedPrefix}lin-iss-1` })).toBe(true);

      // Another company's stored link is still cleared, without a host write.
      const unlinkHost = vi.spyOn(harness.ctx.issues, "unlinkLinearIssue");
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}theirs` }, {
        paperclipIssueId: "theirs", paperclipCompanyId: "comp-2", linearIssueId: "lin-theirs",
        linearIdentifier: "LUC-9", linearUrl: "https://linear.app/x/issue/LUC-9", syncDirection: "bidirectional",
      });
      expect(await unlink("theirs")).toEqual({ unlinked: true });
      expect(unlinkHost).not.toHaveBeenCalled();
      // The tombstone is written even though the issue does not resolve.
      expect(await harness.ctx.state.get({ scopeKind: "instance", stateKey: `${STATE_KEYS.unlinkedPrefix}lin-theirs` })).toBe(true);
    });

    it("finds, refuses, replaces and removes a link stored under the identifier", async () => {
      const actual = await vi.importActual<typeof import("../src/sync.js")>("../src/sync.js");
      for (const name of ["getLink", "getLinkByLinear", "createLink", "removeLink"] as const) {
        syncModule[name].mockImplementation(actual[name]);
      }
      const set = (stateKey: string, value: unknown) =>
        harness.ctx.state.set({ scopeKind: "instance", stateKey }, value);
      await set(STATE_KEYS.oauthToken, "lin_token_123");
      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Old link" });
      const get = harness.ctx.issues.get.bind(harness.ctx.issues);
      vi.spyOn(harness.ctx.issues, "get").mockImplementation(async (ref, companyId) => {
        const found = await get(ref === "ABC-12" ? issue.id : ref, companyId);
        return found && { ...found, identifier: "ABC-12" };
      });
      const seed = async (linearIssueId = "lin-old", syncDirection = "bidirectional") => {
        await set(`${STATE_KEYS.linkPrefix}ABC-12`, {
          paperclipIssueId: "ABC-12", paperclipCompanyId: "comp-1", linearIssueId,
          linearIdentifier: "LUC-9", linearUrl: "https://linear.app/x/issue/LUC-9", syncDirection,
        });
        await set(`${STATE_KEYS.linearPrefix}${linearIssueId}`, "ABC-12");
      };
      const stored = async () => Promise.all(["ABC-12", issue.id].map(async (key) =>
        (await actual.getLink(harness.ctx, key))?.linearIdentifier ?? null));
      const user = { companyId: "comp-1", actor: { type: "user" as const, userId: "u-1" } };
      const by = { paperclipIssueId: issue.id, linearRef: "LUC-1" };

      await seed();
      expect(await harness.getData(DATA_KEYS.issueLink, { issueId: issue.id })).toMatchObject({ linked: true });
      expect((await harness.executeTool(TOOL_NAMES.link, by)).data)
        .toEqual({ error: "Already linked to LUC-9" });
      expect(await harness.performAction(ACTION_KEYS.linkIssue, by, user)).toMatchObject({ ok: false });
      expect((await harness.executeTool(TOOL_NAMES.setBinding, by)).data).toMatchObject({ ok: false });
      expect(await stored()).toEqual(["LUC-9", null]);

      await harness.performAction(ACTION_KEYS.linkIssue, { ...by, replaceExisting: true }, user);
      expect(await stored()).toEqual([null, "LUC-1"]);

      // Both entries present: unlinking by UUID removes both.
      await seed();
      expect((await harness.executeTool(TOOL_NAMES.unlink, { paperclipIssueId: issue.id })).data)
        .toEqual({ unlinked: true });
      expect(await stored()).toEqual([null, null]);

      // Events name the issue by UUID; the old link is found by the identifier they carry.
      await seed();
      const event = { entityId: issue.id, companyId: "comp-1" };
      await harness.emit("issue.updated", { identifier: "ABC-12", status: "done" }, event);
      await harness.emit("issue.comment.created", { identifier: "ABC-12", body: "Hello" }, event);
      for (const spy of [syncModule.syncToLinear, syncModule.bridgeCommentToLinear]) {
        expect(spy.mock.calls.map(([, link]) => link.paperclipIssueId)).toEqual(["ABC-12"]);
      }

      // Re-binding the Linear issue the old link points at is not a conflict, and drops the old entry.
      await seed("lin-iss-1", "paperclip-to-linear");
      expect((await harness.executeTool(TOOL_NAMES.setBinding, by)).data).toMatchObject({ ok: true });
      expect(await stored()).toEqual([null, "LUC-1"]);
      // It keeps the old one-way direction, until the caller names another.
      expect((await actual.getLink(harness.ctx, issue.id))?.syncDirection).toBe("paperclip-to-linear");
      await harness.executeTool(TOOL_NAMES.setBinding, { ...by, syncDirection: "linear-to-paperclip" });
      expect((await actual.getLink(harness.ctx, issue.id))?.syncDirection).toBe("linear-to-paperclip");
      expect((await actual.getLinkByLinear(harness.ctx, "lin-iss-1"))?.paperclipIssueId).toBe(issue.id);

      // Another issue holds that Linear issue now: unlinking this one keeps its reverse key.
      await set(`${STATE_KEYS.linkPrefix}other`, {
        ...(await actual.getLink(harness.ctx, issue.id)), paperclipIssueId: "other",
      });
      await set(`${STATE_KEYS.linearPrefix}lin-iss-1`, "other");
      await harness.executeTool(TOOL_NAMES.unlink, { paperclipIssueId: issue.id });
      expect((await actual.getLinkByLinear(harness.ctx, "lin-iss-1"))?.paperclipIssueId).toBe("other");
    });

    it("rejects invalid reference format", async () => {
      const result = await harness.executeTool(TOOL_NAMES.link, {
        linearRef: "not-valid",
        paperclipIssueId: "iss-1",
      });

      expect(result.content).toContain("Error");
      expect((result.data as any).error).toContain("Could not parse");
    });

    it("rejects when issue is already linked", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Linked" });
      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: issue.id,
        linearIssueId: "lin-1",
        linearIdentifier: "LUC-99",
        syncDirection: "bidirectional",
      });

      const result = await harness.executeTool(TOOL_NAMES.link, {
        linearRef: "LUC-1",
        paperclipIssueId: issue.id,
      });

      expect(result.content).toContain("Error");
      expect((result.data as any).error).toContain("Already linked");
    });
  });

  describe("BLO-67713: moving and syncing links", () => {
    const user = { companyId: "comp-1", actor: { type: "user" as const, userId: "u-1" } };
    let actual: typeof import("../src/sync.js");

    beforeEach(async () => {
      actual = await vi.importActual<typeof import("../src/sync.js")>("../src/sync.js");
      for (const name of [
        "getLink", "getLinkByLinear", "createLink", "removeLink", "removeReverseLink", "markUnlinked",
        "getSyncLinkByLinear", "rekeyLink", "syncFromLinear", "repairReverseLink",
      ] as const) {
        syncModule[name].mockImplementation(actual[name] as never);
      }
      await set(STATE_KEYS.oauthToken, "lin_token_123");
    });

    const set = (stateKey: string, value: unknown) =>
      harness.ctx.state.set({ scopeKind: "instance", stateKey }, value);
    const newIssue = (title: string) => harness.ctx.issues.create({ companyId: "comp-1", title });
    const linkTo = (paperclipIssueId: string, n: number) => actual.createLink(harness.ctx, {
      paperclipIssueId, paperclipCompanyId: "comp-1", linearIssueId: `lin-iss-${n}`,
      linearIdentifier: `LUC-${n}`, linearUrl: `https://linear.app/x/issue/LUC-${n}`, linearStateType: "backlog",
    });
    const linked = async (key: string) => (await actual.getLink(harness.ctx, key))?.linearIdentifier ?? null;
    const hostHolder = async (n: number) => (await harness.ctx.issues.getByLinearIssueId({
      linearIssueId: `lin-iss-${n}`, companyId: "comp-1",
    }))?.id ?? null;
    /** An entry written before links were keyed by issue UUID; `ABC-12` resolves to the issue. */
    async function identifierKeyed(issueId: string, syncDirection = "bidirectional") {
      const get = harness.ctx.issues.get.bind(harness.ctx.issues);
      vi.spyOn(harness.ctx.issues, "get").mockImplementation(async (ref, companyId) => {
        const found = await get(ref === "ABC-12" ? issueId : ref, companyId);
        return found && found.id === issueId ? { ...found, identifier: "ABC-12" } : found;
      });
      await set(`${STATE_KEYS.linkPrefix}ABC-12`, {
        paperclipIssueId: "ABC-12", paperclipCompanyId: "comp-1", linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-1", linearUrl: "https://linear.app/x/issue/LUC-1", syncDirection,
        lastLinearStateType: "backlog",
      });
      await set(`${STATE_KEYS.linearPrefix}lin-iss-1`, "ABC-12");
    }

    it("takes only the moved Linear issue from the issue that held it", async () => {
      const [holder, target] = [await newIssue("H"), await newIssue("B")];
      await linkTo(holder.id, 2);
      await identifierKeyed(holder.id);

      await harness.executeTool(TOOL_NAMES.setBinding, { paperclipIssueId: target.id, linearRef: "LUC-1", replaceExisting: true });

      expect([await linked(target.id), await linked("ABC-12"), await linked(holder.id)]).toEqual(["LUC-1", null, "LUC-2"]);
      expect([await hostHolder(1), await hostHolder(2)]).toEqual([target.id, holder.id]);
    });

    it("moves a Linear issue held only by a host row, and only under replaceExisting", async () => {
      const [holder, target] = [await newIssue("H"), await newIssue("B")];
      await linkTo(holder.id, 1);
      await actual.removeLink(harness.ctx, holder.id);
      const by = { paperclipIssueId: target.id, linearRef: "LUC-1" };

      expect((await harness.executeTool(TOOL_NAMES.setBinding, by)).data)
        .toMatchObject({ ok: false, existingByLinear: { paperclipIssueId: holder.id } });
      expect((await harness.executeTool(TOOL_NAMES.setBinding, { ...by, replaceExisting: true })).data)
        .toMatchObject({ ok: true });
      expect(await hostHolder(1)).toBe(target.id);
    });

    it("leaves both links in place when the new link cannot be written", async () => {
      const [holder, target] = [await newIssue("H"), await newIssue("B")];
      await linkTo(holder.id, 1);
      await linkTo(target.id, 2);
      const write = harness.ctx.issues.linkLinearIssue!.bind(harness.ctx.issues);
      vi.spyOn(harness.ctx.issues, "linkLinearIssue").mockImplementation(async (input) => {
        if (input.issueId === target.id) throw new Error("boom");
        return write(input);
      });
      const unchanged = async () => {
        expect([await linked(holder.id), await linked(target.id)]).toEqual(["LUC-1", "LUC-2"]);
        expect([await hostHolder(1), await hostHolder(2)]).toEqual([holder.id, target.id]);
      };
      const by = { paperclipIssueId: target.id, linearRef: "LUC-1", replaceExisting: true };

      await expect(harness.executeTool(TOOL_NAMES.setBinding, by)).rejects.toThrow("boom");
      await unchanged();
      // The issue tab only reaches the write once no other issue holds LUC-1.
      await actual.removeLink(harness.ctx, holder.id);
      await harness.ctx.issues.unlinkLinearIssue({ issueId: holder.id, companyId: "comp-1" });
      await expect(harness.performAction(ACTION_KEYS.linkIssue, by, user)).rejects.toThrow("boom");
      expect([await linked(target.id), await hostHolder(2)]).toEqual(["LUC-2", target.id]);
    });

    it("keeps a one-way direction when the issue tab replaces a link with the same Linear issue", async () => {
      const issue = await newIssue("One way");
      await identifierKeyed(issue.id, "paperclip-to-linear");

      await harness.performAction(ACTION_KEYS.linkIssue, { paperclipIssueId: issue.id, linearRef: "LUC-1", replaceExisting: true }, user);

      expect((await actual.getLink(harness.ctx, issue.id))?.syncDirection).toBe("paperclip-to-linear");
      expect(await linked("ABC-12")).toBeNull();
    });

    it.each(["webhook", "periodic sync"])("updates the issue through an identifier-keyed link (%s)", async (path) => {
      const issue = await newIssue("Old title");
      await identifierKeyed(issue.id);
      await set(STATE_KEYS.oauthTeamId, "team-1");
      await set(STATE_KEYS.companyId, "comp-1");
      const update = vi.spyOn(harness.ctx.issues, "update");

      if (path === "webhook") {
        await deliverSigned({
          endpointKey: "linear-events", headers: {}, rawBody: "", requestId: "old-link",
          parsedBody: { type: "Issue", action: "update", data: { id: "lin-iss-1", title: "New title" } },
        });
      } else {
        const { listIssuesByIds } = await import("../src/linear.js");
        vi.mocked(listIssuesByIds).mockResolvedValueOnce([{
          id: "lin-iss-1", identifier: "LUC-1", title: "New title", priority: 3,
          state: { name: "Backlog", type: "backlog" }, url: "https://linear.app/x/issue/LUC-1",
        } as never]);
        await harness.runJob(JOB_KEYS.periodicSync);
      }

      expect(update.mock.calls[0]![0]).toBe(issue.id);
      expect((await harness.ctx.issues.get(issue.id, "comp-1"))?.title).toBe("New title");
      expect([await linked(issue.id), await linked("ABC-12")]).toEqual(["LUC-1", null]);
      expect((await actual.getLinkByLinear(harness.ctx, "lin-iss-1"))?.paperclipIssueId).toBe(issue.id);
    });

    it("drops the identifier-keyed entry when an import relinks the same Linear issue", async () => {
      const issue = await newIssue("Relinked");
      await identifierKeyed(issue.id);
      await harness.ctx.state.delete({ scopeKind: "instance", stateKey: `${STATE_KEYS.linearPrefix}lin-iss-1` });
      vi.spyOn(harness.ctx.issues, "getByLinearIssueId").mockResolvedValue({ ...issue, identifier: "ABC-12" });

      await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" }, user);

      expect([await linked(issue.id), await linked("ABC-12")]).toEqual(["LUC-1", null]);
    });

    it("says to use Link when another issue already holds the Linear identifier", async () => {
      const holder = await newIssue("Renamed since unlink");
      const get = harness.ctx.issues.get.bind(harness.ctx.issues);
      vi.spyOn(harness.ctx.issues, "get").mockImplementation((ref, companyId) =>
        get(ref === "LUC-1" ? holder.id : ref, companyId));
      vi.spyOn(harness.ctx.issues, "create").mockRejectedValue(new Error("duplicate key"));

      await expect(harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" }, user))
        .rejects.toThrow(new RegExp(`issue ${holder.id} already uses that identifier.*use Link.*duplicate key`));
    });

    it("keeps the new link when the old one sits under a reference the issue no longer answers to by name", async () => {
      const issue = await newIssue("Renumbered");
      await identifierKeyed(issue.id);
      // The host still resolves `ABC-12`, but the issue now reports another identifier.
      const aliased = harness.ctx.issues.get.bind(harness.ctx.issues);
      vi.spyOn(harness.ctx.issues, "get").mockImplementation(async (ref, companyId) => {
        const found = await aliased(ref, companyId);
        return found && found.id === issue.id ? { ...found, identifier: "PCL-1" } : found;
      });

      await harness.executeTool(TOOL_NAMES.setBinding, { paperclipIssueId: issue.id, linearRef: "LUC-1", replaceExisting: true });

      expect([await linked(issue.id), await linked("ABC-12")]).toEqual(["LUC-1", null]);
      expect((await actual.getLinkByLinear(harness.ctx, "lin-iss-1"))?.paperclipIssueId).toBe(issue.id);
    });

    it.each([
      ["has a plugin link", false, "Unlink it there first"],
      ["has only a host row", true, "replaceExisting=true"],
    ])("names the other issue instead of conflicting when it %s", async (_case, hostOnly, remedy) => {
      const [holder, target] = [await newIssue("H"), await newIssue("B")];
      await linkTo(holder.id, 1);
      if (hostOnly) await actual.removeLink(harness.ctx, holder.id);

      const result = await harness.performAction(ACTION_KEYS.linkIssue, {
        paperclipIssueId: target.id, linearRef: "LUC-1", replaceExisting: true,
      }, user);

      expect(result).toMatchObject({ ok: false, error: expect.stringContaining(remedy) });
      expect((result as { error: string }).error).toContain(holder.identifier ?? holder.id);
      expect([await linked(target.id), await hostHolder(1)]).toEqual([null, holder.id]);
    });
  });

  // -----------------------------------------------------------------------
  // issue.created event (Paperclip → Linear)
  // -----------------------------------------------------------------------

  describe("issue.created event", () => {
    it("creates a Linear issue and link when no existing link", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const { createIssue } = await import("../src/linear.js");

      await harness.emit(
        "issue.created",
        { id: "iss-new", title: "New Paperclip Issue", description: "Test", priority: "high" },
        { entityId: "iss-new", companyId: "comp-1" },
      );

      expect(createIssue).toHaveBeenCalledOnce();
      expect(syncModule.createLink).toHaveBeenCalledOnce();
      expect(harness.activity.some((a) => a.message === "issue.pushed_to_linear")).toBe(true);
    });

    it("skips Paperclip issues from a different company than the connected Linear company", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthTeamId },
        "team-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const { createIssue } = await import("../src/linear.js");

      await harness.emit(
        "issue.created",
        { id: "iss-other", title: "Other company issue", companyId: "comp-2" },
        { entityId: "iss-other", companyId: "comp-2" },
      );

      expect(createIssue).not.toHaveBeenCalled();
      expect(syncModule.createLink).not.toHaveBeenCalled();
      expect(harness.activity).toHaveLength(0);
    });

    it("skips when source is linear (prevents feedback loop)", async () => {
      const { createIssue } = await import("../src/linear.js");

      await harness.emit(
        "issue.created",
        { id: "iss-1", title: "From Linear", source: "linear" },
        { entityId: "iss-1" },
      );

      expect(createIssue).not.toHaveBeenCalled();
    });

    it("skips when issue is already linked", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        linearIssueId: "lin-1",
        syncDirection: "bidirectional",
      });

      const { createIssue } = await import("../src/linear.js");

      await harness.emit(
        "issue.created",
        { id: "iss-1", title: "Already Linked" },
        { entityId: "iss-1" },
      );

      expect(createIssue).not.toHaveBeenCalled();
    });

    it("skips when syncDirection is linear-to-paperclip", async () => {
      harness.setConfig({
        linearClientId: "client-id-123",
        linearClientSecret: "client-secret-456",
        syncDirection: "linear-to-paperclip",
      });

      const { createIssue } = await import("../src/linear.js");

      await harness.emit(
        "issue.created",
        { id: "iss-1", title: "Should Skip" },
        { entityId: "iss-1" },
      );

      expect(createIssue).not.toHaveBeenCalled();
    });

    // BLO-3763/3764 regression: webhook-imported mirrors (created via the
    // Issue.create webhook handler with originKind=ORIGIN_KIND_SELF) must NOT
    // be pushed back to Linear. The `recentlyCreatedFromLinear` Set defense
    // races with this event handler — Set.add runs AFTER ctx.issues.create
    // resolves, but the event can fire in a microtask before that. The
    // originKind gate is race-safe because the field is persisted inside the
    // issue insert and surfaces via the event payload before the handler runs.
    //
    // Before the gate: filing an issue via Linear API spawned a duplicate
    // Linear issue 1.4–5s later (observed on 2026-05-11 across ~85 historical
    // pairs in the BLO backlog).
    it("BLO-3763/3764: skips when originKind=ORIGIN_KIND_SELF (race-safe webhook-mirror defense)", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const { createIssue } = await import("../src/linear.js");

      await harness.emit(
        "issue.created",
        {
          id: "iss-mirror",
          title: "Webhook-imported mirror",
          originKind: "plugin:paperclip-plugin-linear",
        },
        { entityId: "iss-mirror" },
      );

      expect(createIssue).not.toHaveBeenCalled();
      expect(syncModule.createLink).not.toHaveBeenCalled();
    });

    it("BLO-3763/3764: skips when originKind has a sub-origin extension (forward-compat)", async () => {
      // `normalizePluginOriginKind` in plugin-host-services.ts permits
      // sub-origin extensions like `ORIGIN_KIND_SELF + ":<sub>"`. The gate
      // must accept those too, otherwise any future sub-origin path silently
      // bypasses the defense and re-opens the duplicate-loop.
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const { createIssue } = await import("../src/linear.js");

      await harness.emit(
        "issue.created",
        {
          id: "iss-mirror-sub",
          title: "Sub-origin webhook mirror",
          originKind: "plugin:paperclip-plugin-linear:backfill",
        },
        { entityId: "iss-mirror-sub" },
      );

      expect(createIssue).not.toHaveBeenCalled();
      expect(syncModule.createLink).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Webhook: project adoption
  // -----------------------------------------------------------------------

  describe("BLO-66919: a late webhook update does not overwrite a newer one", () => {
    const older = "2026-12-01T10:00:00.000Z";
    const newer = "2026-12-01T11:00:00.000Z";

    beforeEach(() => {
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: "iss-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);
    });

    function deliver(action: string, createdAt: string, title: string) {
      const body = { type: "Issue", action, createdAt, data: { id: "lin-iss-1", title } };
      return deliverSigned({
        endpointKey: "linear-events",
        headers: {},
        rawBody: "",
        parsedBody: body,
        requestId: `order-${title}`,
      });
    }

    const appliedTitles = () => syncModule.syncFromLinear.mock.calls.map((call) => call[2].title);
    const serverApplied = (createdAt: string) =>
      harness.ctx.state.set(
        { scopeKind: "instance", namespace: "linear-webhook-applied", stateKey: "lin-iss-1" },
        Date.parse(createdAt),
      );

    it("skips an update older than one it applied", async () => {
      await deliver("update", newer, "new");
      await deliver("update", older, "old");

      expect(appliedTitles()).toEqual(["new"]);
    });

    it("skips an update older than one the server webhook applied, but not that same event", async () => {
      await serverApplied(newer);
      await deliver("update", older, "old");
      await deliver("update", newer, "same");

      expect(appliedTitles()).toEqual(["same"]);
    });

    it("skips an update older than a removal", async () => {
      await deliver("remove", newer, "gone");
      await deliver("update", older, "old");

      expect(appliedTitles()).toEqual([]);
    });

    it("still cancels on removal when the removal time cannot be recorded", async () => {
      vi.spyOn(harness.ctx.state, "set").mockRejectedValue(new Error("state down"));
      await deliver("remove", newer, "gone");

      expect(harness.ctx.issues.update).toHaveBeenCalledWith("iss-1", { status: "cancelled" }, "comp-1");
    });

    it("still applies an update when the event time cannot be recorded", async () => {
      vi.spyOn(harness.ctx.state, "set").mockRejectedValue(new Error("state down"));
      await deliver("update", newer, "new");

      expect(appliedTitles()).toEqual(["new"]);
    });

    it("does not let a far-future time block later updates", async () => {
      await deliver("update", "9999-01-01T00:00:00.000Z", "far-future");
      await deliver("update", new Date(Date.now() + 1000).toISOString(), "later");

      expect(appliedTitles()).toEqual(["far-future", "later"]);
    });
  });

  describe("BLO-66456: writes honour a one-way direction", () => {
    async function connect() {
      for (const [stateKey, value] of [
        [STATE_KEYS.oauthToken, "lin_token_123"],
        [STATE_KEYS.oauthTeamId, "team-1"],
        [STATE_KEYS.companyId, "comp-1"],
      ] as const) {
        await harness.ctx.state.set({ scopeKind: "instance", stateKey }, value);
      }
    }

    function deliver(type: string, action: string, data: Record<string, unknown>) {
      const body = { type, action, data };
      return deliverSigned({
        endpointKey: "linear-events",
        headers: {},
        rawBody: "",
        parsedBody: body,
        requestId: `direction-${type}-${action}`,
      });
    }

    async function outboundIssue() {
      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Linked" });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: issue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "paperclip-to-linear",
      });
      return issue;
    }

    it.each([
      ["estimate and due date", "update", { estimate: 3, dueDate: "2027-01-01" }],
      ["cancel on delete", "remove", {}],
    ])("does not write a paperclip-to-linear issue from Linear: %s", async (_name, action, data) => {
      await outboundIssue();
      const update = vi.spyOn(harness.ctx.issues, "update");

      await deliver("Issue", action, { id: "lin-iss-1", ...data });

      expect(update).not.toHaveBeenCalled();
    });

    it("does not mirror a Linear comment onto a paperclip-to-linear link", async () => {
      const issue = await outboundIssue();

      await deliver("Comment", "create", { id: "c-1", body: "Hello", issue: { id: "lin-iss-1" } });

      expect(await harness.ctx.issues.listComments(issue.id, "comp-1")).toHaveLength(0);
    });

    it("does not cancel a paperclip-to-linear project on delete", async () => {
      syncModule.getProjectLinkByLinear.mockResolvedValue({
        paperclipProjectId: "proj-1",
        paperclipCompanyId: "comp-1",
        linearProjectId: "lin-proj-1",
        linearProjectName: "Roadmap",
        syncDirection: "paperclip-to-linear",
      });
      const update = vi.fn();
      (harness.ctx.projects as any).update = update;

      await deliver("Project", "remove", { id: "lin-proj-1" });

      expect(update).not.toHaveBeenCalled();
    });

    it("does not overwrite a project adopted by project sync under paperclip-to-linear", async () => {
      await connect();
      harness.setConfig({ teamId: "team-1", syncDirection: "paperclip-to-linear" });
      harness.seed({
        projects: [{ id: "pc-1", companyId: "comp-1", urlKey: "roadmap", name: "Roadmap", status: "active" } as never],
      });
      syncModule.createProjectLink.mockImplementation((_ctx: unknown, params: Record<string, unknown>) => ({
        ...params,
        syncDirection: "paperclip-to-linear",
      }));
      const { listProjects } = await import("../src/linear.js");
      vi.mocked(listProjects).mockResolvedValueOnce([
        { id: "lin-proj-1", name: "Roadmap", description: "from Linear", state: "completed" } as never,
      ]);
      const update = vi.fn();
      (harness.ctx.projects as any).update = update;

      await harness.runJob("periodic-sync");

      expect(syncModule.createProjectLink).toHaveBeenCalledOnce();
      expect(update).not.toHaveBeenCalled();
    });

    it("does not create a Linear project on project.created under linear-to-paperclip", async () => {
      await connect();
      harness.setConfig({ teamId: "team-1", syncDirection: "linear-to-paperclip" });
      const { createProject } = await import("../src/linear.js");

      await harness.emit("project.created", { id: "proj-1", name: "New" }, { entityId: "proj-1", companyId: "comp-1" });

      expect(createProject).not.toHaveBeenCalled();
    });

    it("does not push Paperclip-only projects during import under linear-to-paperclip", async () => {
      await connect();
      harness.setConfig({ teamId: "team-1", syncDirection: "linear-to-paperclip" });
      harness.seed({
        projects: [{ id: "pc-1", companyId: "comp-1", urlKey: "local", name: "Paperclip only", status: "active" } as never],
      });
      (harness.ctx as any).labels = { list: vi.fn().mockResolvedValue([]), create: vi.fn() };
      const { createProject, listProjects } = await import("../src/linear.js");

      await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

      expect(listProjects).toHaveBeenCalled();
      expect(createProject).not.toHaveBeenCalled();
    });

    it("does not rewrite a linear-to-paperclip project description when the link API fails", async () => {
      await connect();
      harness.setConfig({ teamId: "team-1", paperclipBaseUrl: "https://paperclip.example" });
      syncModule.getProjectLink.mockResolvedValue({
        paperclipProjectId: "proj-1",
        paperclipCompanyId: "comp-1",
        linearProjectId: "lin-proj-1",
        linearProjectName: "Roadmap",
        syncDirection: "linear-to-paperclip",
      });
      const { ensureProjectLink, updateProject } = await import("../src/linear.js");
      vi.mocked(ensureProjectLink).mockRejectedValueOnce(new Error("no link API"));

      await harness.emit("project.updated", { id: "proj-1", name: "Roadmap" }, { entityId: "proj-1", companyId: "comp-1" });

      expect(ensureProjectLink).toHaveBeenCalled();
      expect(updateProject).not.toHaveBeenCalled();
    });

    describe("BLO-66707: import, goals, attachments and milestones", () => {
      function setDirection(syncDirection: string) {
        harness.setConfig({ teamId: "team-1", syncDirection, disableLinearOriginatedCreates: false });
      }

      function openIssue(id: string, title: string) {
        return {
          id,
          identifier: id.toUpperCase(),
          title,
          description: null,
          state: { name: "Backlog", type: "backlog" },
          priority: 2,
          url: `https://linear.app/lucitra/issue/${id}`,
          assignee: null,
          labels: { nodes: [{ name: "bug", color: "#000000" }] },
          project: null,
          createdAt: "",
          updatedAt: "",
        } as never;
      }

      it("importIssue relinks a matched issue without overwriting it", async () => {
        await connect();
        setDirection("paperclip-to-linear");
        await harness.ctx.issues.create({ companyId: "comp-1", title: "Test issue" });
        const update = vi.spyOn(harness.ctx.issues, "update");

        const result = await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

        expect(result).toMatchObject({ ok: true, relinked: true });
        expect(update).not.toHaveBeenCalled();
      });

      it("importIssue keeps a surviving link's direction over the setting", async () => {
        await connect();
        setDirection("bidirectional");
        // Matched by origin: title matching skips issues that still have a link.
        vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([await harness.ctx.issues.create({ companyId: "comp-1", title: "Test issue" })]);
        syncModule.getLink.mockResolvedValue({ linearIssueId: "lin-iss-1", syncDirection: "paperclip-to-linear" });
        const update = vi.spyOn(harness.ctx.issues, "update");

        await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

        expect(update).not.toHaveBeenCalled();
        expect(syncModule.createLink).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ syncDirection: "paperclip-to-linear" }),
        );
      });

      it("a re-run import does not push an already linked project again", async () => {
        await connect();
        setDirection("paperclip-to-linear");
        vi.spyOn(harness.ctx.projects, "list").mockResolvedValue([{ id: "proj-1", name: "Renamed in Linear" } as never]);
        syncModule.getProjectLink.mockResolvedValue({ linearProjectId: "lin-proj-1" });
        const { createProject } = await import("../src/linear.js");

        await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

        expect(createProject).not.toHaveBeenCalled();
      });

      it("a re-run import leaves linked projects and goal mirrors alone", async () => {
        await connect();
        setDirection("bidirectional");
        const { listProjects, listOpenIssues } = await import("../src/linear.js");
        vi.mocked(listProjects).mockResolvedValueOnce([
          { id: "lin-proj-1", name: "Renamed in Linear", state: "planned" } as never,
          { id: "lin-goals", name: "Company Goals", state: "started" } as never,
        ]);
        vi.mocked(listOpenIssues).mockResolvedValueOnce({
          issues: [openIssue("lin-goal", "A goal")],
          hasNextPage: false,
          endCursor: null,
        });
        syncModule.getProjectLinkByLinear.mockImplementation(async (_ctx: unknown, id: string) =>
          id === "lin-proj-1" ? { linearProjectId: id, paperclipProjectId: "proj-1", paperclipCompanyId: "comp-1" } : null);
        vi.spyOn(harness.ctx.projects, "get").mockResolvedValue({ id: "proj-1" } as never);
        syncModule.getGoalLinkByLinear.mockResolvedValue({ paperclipGoalId: "goal-1", linearIssueId: "lin-goal" });
        const createProject = vi.fn().mockResolvedValue({ id: "pc-new" });
        (harness.ctx.projects as any).create = createProject;
        (harness.ctx as any).labels = { list: vi.fn().mockResolvedValue([]), create: vi.fn() };
        const create = vi.spyOn(harness.ctx.issues, "create");

        await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

        expect(createProject).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(syncModule.createLink).not.toHaveBeenCalled();
      });

      it("a re-run import replaces the link of a deleted project", async () => {
        await connect();
        setDirection("bidirectional");
        const { listProjects } = await import("../src/linear.js");
        vi.mocked(listProjects).mockResolvedValueOnce([{ id: "lin-proj-1", name: "Gone", state: "planned" } as never]);
        syncModule.getProjectLinkByLinear.mockResolvedValue(
          { linearProjectId: "lin-proj-1", paperclipProjectId: "proj-dead", paperclipCompanyId: "comp-1" });
        const createProject = vi.fn().mockResolvedValue({ id: "pc-new" });
        (harness.ctx.projects as any).create = createProject;
        (harness.ctx as any).labels = { list: vi.fn().mockResolvedValue([]), create: vi.fn() };

        await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

        expect(syncModule.removeProjectLink).toHaveBeenCalledWith(expect.anything(), "proj-dead");
        expect(createProject).toHaveBeenCalledOnce();
        expect(syncModule.createProjectLink).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ paperclipProjectId: "pc-new", linearProjectId: "lin-proj-1" }),
        );
      });

      it("a re-run import leaves another company's project link alone", async () => {
        await connect();
        setDirection("bidirectional");
        const { listProjects, listOpenIssues } = await import("../src/linear.js");
        vi.mocked(listProjects).mockResolvedValueOnce([{ id: "lin-proj-1", name: "Theirs", state: "planned" } as never]);
        vi.mocked(listOpenIssues).mockResolvedValueOnce({
          issues: [Object.assign(openIssue("lin-theirs", "Their issue"), { project: { id: "lin-proj-1", name: "Theirs" } })],
          hasNextPage: false,
          endCursor: null,
        });
        syncModule.getProjectLinkByLinear.mockResolvedValue(
          { linearProjectId: "lin-proj-1", paperclipProjectId: "proj-theirs", paperclipCompanyId: "comp-2" });
        const get = vi.spyOn(harness.ctx.projects, "get");
        (harness.ctx as any).labels = { list: vi.fn().mockResolvedValue([]), create: vi.fn() };
        const create = vi.spyOn(harness.ctx.issues, "create");

        await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

        expect(get).not.toHaveBeenCalledWith("proj-theirs", expect.anything());
        expect(syncModule.removeProjectLink).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalledOnce();
        expect(create.mock.calls[0]![0]).not.toHaveProperty("projectId");
      });

      it.each([
        ["keeps the project of a filed issue", "proj-x", undefined],
        ["gives an unfiled issue the default project", undefined, "proj-default"],
      ])("a relink under another company's project link %s", async (_name, filedIn, moved) => {
        await connect();
        harness.setConfig({ teamId: "team-1", syncDirection: "bidirectional", defaultProjectId: "proj-default" });
        const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Their issue", projectId: filedIn });
        vi.spyOn(harness.ctx.issues, "getByLinearIssueId").mockResolvedValue(issue);
        const { listOpenIssues } = await import("../src/linear.js");
        vi.mocked(listOpenIssues).mockResolvedValueOnce({
          issues: [Object.assign(openIssue("lin-theirs", "Their issue"), { project: { id: "lin-proj-1", name: "Theirs" } })],
          hasNextPage: false,
          endCursor: null,
        });
        syncModule.getProjectLinkByLinear.mockResolvedValue(
          { linearProjectId: "lin-proj-1", paperclipProjectId: "proj-theirs", paperclipCompanyId: "comp-2" });
        (harness.ctx as any).labels = { list: vi.fn().mockResolvedValue([]), create: vi.fn() };
        const update = vi.spyOn(harness.ctx.issues, "update");

        await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

        expect(update.mock.calls[0]![1].projectId).toBe(moved);
      });

      it("a relink back-link carries the title Linear just wrote", async () => {
        await connect();
        harness.setConfig({ teamId: "team-1", syncDirection: "bidirectional", paperclipBaseUrl: "https://pc.example.test" });
        const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Old title" });
        vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([{ ...issue, identifier: "BLO-1" }]);
        const { attachmentLinkURL } = await import("../src/linear.js");
        vi.mocked(attachmentLinkURL).mockClear();

        await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

        expect(vi.mocked(attachmentLinkURL).mock.calls[0]![2]).toMatchObject({ subtitle: "BLO-1 - Test issue" });
      });

      it("a relink writes the Paperclip back-link", async () => {
        await connect();
        harness.setConfig({ teamId: "team-1", syncDirection: "paperclip-to-linear", paperclipBaseUrl: "https://pc.example.test" });
        const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Test issue" });
        vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([{ ...issue, identifier: "BLO-1" }]);
        const { attachmentLinkURL } = await import("../src/linear.js");
        vi.mocked(attachmentLinkURL).mockClear();

        await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

        expect(attachmentLinkURL).toHaveBeenCalledOnce();
      });

      it.each(["host link", "origin"])("a redelivered create webhook does not assign a paperclip-to-linear issue (%s)", async (match) => {
        await connect();
        setDirection("bidirectional");
        const created = await harness.ctx.issues.create({ companyId: "comp-1", title: "Outbound" });
        const issue = { ...created, identifier: "ABC-12" };
        if (match === "host link") vi.spyOn(harness.ctx.issues, "getByLinearIssueId").mockResolvedValue(issue);
        else vi.spyOn(harness.ctx.issues, "list").mockResolvedValue([issue]);
        await harness.ctx.state.set({ scopeKind: "instance", stateKey: "linear-user-by-email:a@example.test" }, "user-1");
        syncModule.getLink.mockImplementation(async (_ctx: unknown, key: string) =>
          key === "ABC-12" ? { linearIssueId: "lin-iss-1", syncDirection: "paperclip-to-linear" } : null);
        const update = vi.spyOn(harness.ctx.issues, "update");

        await deliver("Issue", "create", { id: "lin-iss-1", identifier: "LUC-1", assignee: { email: "a@example.test" } });

        expect(update).not.toHaveBeenCalled();
      });

      it("importIssue does not create an issue", async () => {
        await connect();
        setDirection("paperclip-to-linear");
        const create = vi.spyOn(harness.ctx.issues, "create");

        const result = await harness.performAction(ACTION_KEYS.importIssue, { linearRef: "LUC-1" });

        expect(result).toMatchObject({ ok: false });
        expect(create).not.toHaveBeenCalled();
      });

      it("bulk import writes no project, label or issue into Paperclip", async () => {
        await connect();
        setDirection("paperclip-to-linear");
        await harness.ctx.issues.create({ companyId: "comp-1", title: "Matched" });
        const { listProjects, listOpenIssues } = await import("../src/linear.js");
        vi.mocked(listProjects).mockResolvedValueOnce([{ id: "lin-proj-1", name: "Linear only", state: "planned" } as never]);
        vi.mocked(listOpenIssues).mockResolvedValueOnce({
          issues: [openIssue("lin-a", "Matched"), openIssue("lin-b", "Linear only")],
          hasNextPage: false,
          endCursor: null,
        });
        const createProject = vi.fn().mockResolvedValue({ id: "pc-new" });
        (harness.ctx.projects as any).create = createProject;
        const createLabel = vi.fn().mockResolvedValue({ id: "label-1" });
        (harness.ctx as any).labels = { list: vi.fn().mockResolvedValue([]), create: createLabel };
        const create = vi.spyOn(harness.ctx.issues, "create");
        const update = vi.spyOn(harness.ctx.issues, "update");

        const result = await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

        expect(result).toMatchObject({ imported: 0, skipped: 2 });
        expect(createProject).not.toHaveBeenCalled();
        expect(createLabel).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(syncModule.createLink).toHaveBeenCalledOnce();
        expect(harness.getState({ scopeKind: "instance", stateKey: "initial-import-done" })).toBeUndefined();
      });

      it("Issue create webhook does not create an issue", async () => {
        await connect();
        setDirection("paperclip-to-linear");
        const create = vi.spyOn(harness.ctx.issues, "create");

        await deliver("Issue", "create", { id: "lin-new", identifier: "LUC-9", title: "From Linear" });

        expect(create).not.toHaveBeenCalled();
      });

      it("Project create webhook and project sync do not create a project", async () => {
        await connect();
        setDirection("paperclip-to-linear");
        const create = vi.fn().mockResolvedValue({ id: "pc-new" });
        (harness.ctx.projects as any).create = create;
        const { listProjects } = await import("../src/linear.js");
        vi.mocked(listProjects).mockResolvedValueOnce([{ id: "lin-proj-9", name: "From Linear", state: "planned" } as never]);

        await deliver("Project", "create", { id: "lin-proj-9", name: "From Linear", state: "planned" });
        expect(create).not.toHaveBeenCalled();

        await harness.runJob("periodic-sync");
        expect(listProjects).toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      });

      it("Attachment webhook does not comment on a paperclip-to-linear issue", async () => {
        const issue = await outboundIssue();

        await deliver("Attachment", "create", { issue: { id: "lin-iss-1" }, title: "log", url: "https://example.test/log" });

        expect(await harness.ctx.issues.listComments(issue.id, "comp-1")).toHaveLength(0);
      });

      it.each(["create", "update", "remove"])("Initiative %s webhook does not write a goal", async (action) => {
        await connect();
        setDirection("paperclip-to-linear");
        if (action !== "create") {
          syncModule.getGoalLinkByLinear.mockResolvedValue({
            paperclipGoalId: "goal-1",
            paperclipCompanyId: "comp-1",
            lastTitle: "Old",
            lastStatus: "planned",
          });
        }
        const create = vi.spyOn(harness.ctx.goals, "create");
        const update = vi.spyOn(harness.ctx.goals, "update");

        await deliver("Initiative", action, { id: "init-1", name: "New name" });

        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });

      it("goal events and the goal sweep do not write to Linear under linear-to-paperclip", async () => {
        await connect();
        setDirection("linear-to-paperclip");
        const goal = { id: "goal-1", companyId: "comp-1", title: "Goal", description: null, level: "team", status: "active" } as never;
        vi.spyOn(harness.ctx.goals, "get").mockResolvedValue(goal);
        const list = vi.spyOn(harness.ctx.goals, "list").mockResolvedValue([goal]);
        const { createInitiative, createIssue } = await import("../src/linear.js");

        await harness.emit("goal.created", {}, { entityId: "goal-1", companyId: "comp-1" });
        await harness.emit("goal.updated", {}, { entityId: "goal-1", companyId: "comp-1" });
        await harness.runJob("periodic-sync");

        expect(list).toHaveBeenCalled();
        expect(createInitiative).not.toHaveBeenCalled();
        expect(createIssue).not.toHaveBeenCalled();
      });

      it.each([
        ["milestone.created", "a linear-to-paperclip project link"],
        ["milestone.updated", "a linear-to-paperclip project link"],
        ["milestone.deleted", "a linear-to-paperclip project link"],
        ["milestone.updated", "no project link"],
      ] as const)("%s does not write to Linear with %s", async (eventName, projectLink) => {
        await connect();
        setDirection(projectLink === "no project link" ? "linear-to-paperclip" : "bidirectional");
        if (projectLink !== "no project link") {
          syncModule.getProjectLink.mockResolvedValue({ linearProjectId: "lin-proj-1", syncDirection: "linear-to-paperclip" });
        }
        if (eventName !== "milestone.created") {
          syncModule.getMilestoneLink.mockResolvedValue({
            paperclipMilestoneId: "ms-1",
            paperclipCompanyId: "comp-1",
            paperclipProjectId: "proj-1",
            linearMilestoneId: "lin-ms-1",
          });
        }
        const linearModule = await import("../src/linear.js");

        await harness.emit(eventName, { id: "ms-1", projectId: "proj-1", name: "M1" }, { entityId: "ms-1", companyId: "comp-1" });

        expect(linearModule.createProjectMilestone).not.toHaveBeenCalled();
        expect(linearModule.updateProjectMilestone).not.toHaveBeenCalled();
        expect(linearModule.deleteProjectMilestone).not.toHaveBeenCalled();
        expect(syncModule.removeMilestoneLink).toHaveBeenCalledTimes(eventName === "milestone.deleted" ? 1 : 0);
      });

      async function seedLink(prefix: string, id: string, value: Record<string, unknown>) {
        await harness.ctx.state.set(
          { scopeKind: "instance", stateKey: `${prefix}${id}` },
          { paperclipCompanyId: "comp-1", paperclipProjectId: "proj-1", lastSyncAt: "", ...value },
        );
      }

      it("milestone reconcile does not create a Paperclip milestone for a paperclip-to-linear project", async () => {
        await connect();
        await seedLink(STATE_KEYS.projectLinkPrefix, "proj-1", {
          linearProjectId: "lin-proj-1",
          linearProjectName: "Roadmap",
          syncDirection: "paperclip-to-linear",
        });
        const { listProjectMilestones } = await import("../src/linear.js");
        vi.mocked(listProjectMilestones).mockResolvedValueOnce([{ id: "lin-ms-1", name: "M1" } as never]);
        const create = vi.spyOn(harness.ctx.milestones, "create");

        await harness.performAction(ACTION_KEYS.reconcileMilestones, { companyId: "comp-1" });

        expect(listProjectMilestones).toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      });

      it("milestone reconcile does not stamp a paperclip-to-linear issue", async () => {
        await connect();
        await seedLink(STATE_KEYS.milestoneLinkPrefix, "ms-1", {
          paperclipMilestoneId: "ms-1",
          linearMilestoneId: "lin-ms-1",
          linearMilestoneName: "M1",
        });
        const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Linked", projectId: "proj-1" });
        syncModule.getLinkByLinear.mockResolvedValue({ paperclipIssueId: issue.id, syncDirection: "paperclip-to-linear" });
        const { listIssuesByMilestone } = await import("../src/linear.js");
        vi.mocked(listIssuesByMilestone).mockResolvedValueOnce({
          issues: [{ id: "lin-iss-1", identifier: "LUC-1" } as never],
          hasNextPage: false,
          endCursor: null,
        });
        const update = vi.spyOn(harness.ctx.issues, "update");

        await harness.performAction(ACTION_KEYS.reconcileMilestones, { companyId: "comp-1" });

        expect(listIssuesByMilestone).toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });

      it("milestone reconcile does not create a Linear milestone for a linear-to-paperclip project", async () => {
        await connect();
        harness.seed({ milestones: [{ id: "ms-1", companyId: "comp-1", projectId: "proj-1", name: "M1" } as never] });
        syncModule.getProjectLink.mockResolvedValue({ linearProjectId: "lin-proj-1", syncDirection: "linear-to-paperclip" });
        const { createProjectMilestone, listProjectMilestones } = await import("../src/linear.js");

        await harness.performAction(ACTION_KEYS.reconcileMilestones, { companyId: "comp-1" });

        expect(listProjectMilestones).toHaveBeenCalled();
        expect(createProjectMilestone).not.toHaveBeenCalled();
      });
    });
  });

  describe("webhook: project adoption", () => {
    it("adopts an existing Paperclip project by name instead of creating a duplicate", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      harness.seed({
        companies: [
          {
            id: "comp-1",
            name: "Blockcast",
            issuePrefix: "BLO",
          } as never,
        ],
        projects: [
          {
            id: "pc-proj-demand",
            companyId: "comp-1",
            urlKey: "demand-smb-2",
            name: "Demand: SMB 2",
            status: "active",
          } as never,
        ],
      });

      const createProjectSpy = vi.spyOn(harness.ctx.projects, "create");
      const body = {
        action: "create",
        type: "Project",
        data: {
          id: "lin-proj-demand",
          name: "Demand: SMB 2",
          description: "Linear project",
          state: "started",
        },
      };

      await deliverSigned({
        headers: {},
        rawBody: JSON.stringify(body),
        parsedBody: body,
        requestId: "test-webhook-project-adoption",
      });

      expect(createProjectSpy).not.toHaveBeenCalled();
      expect(syncModule.createProjectLink).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        paperclipProjectId: "pc-proj-demand",
        paperclipCompanyId: "comp-1",
        linearProjectId: "lin-proj-demand",
        linearProjectName: "Demand: SMB 2",
      }));
      expect(syncModule.syncProjectFromLinear).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ paperclipProjectId: "pc-proj-demand" }),
        expect.objectContaining({ id: "lin-proj-demand", name: "Demand: SMB 2" }),
      );
    });
  });

  // -----------------------------------------------------------------------
  // Webhook: duplicate prevention
  // -----------------------------------------------------------------------

  describe("webhook: duplicate issue prevention", () => {
    it("skips creating a Paperclip issue from Linear webhook by default", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const createSpy = vi.spyOn(harness.ctx.issues, "create");

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-default-skip-1",
            identifier: "LUC-49",
            title: "Skipped from Linear",
            description: "Test",
            priority: 3,
            state: { type: "started", name: "In Progress" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req-default-skip",
      });

      expect(createSpy).not.toHaveBeenCalled();
      expect(syncModule.createLink).not.toHaveBeenCalled();
      expect(harness.activity.some((a) => a.message === "issue.synced_from_linear")).toBe(false);
      expect(
        harness.logs.some(
          (l) => l.level === "info" &&
            l.message.includes("Skipping Linear issue.create webhook for LUC-49") &&
            l.message.includes("disableLinearOriginatedCreates=true"),
        ),
      ).toBe(true);
    });

    it("creates a Paperclip issue from Linear webhook when disableLinearOriginatedCreates is false", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-new-1",
            identifier: "LUC-50",
            title: "New from Linear",
            description: "Test",
            priority: 3,
            state: { type: "started", name: "In Progress" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req",
      });

      expect(harness.activity.some((a) => a.message === "issue.synced_from_linear")).toBe(true);
      expect(syncModule.createLink).toHaveBeenCalled();
    });

    it("uses full Linear API description instead of truncated webhook payload (BLO-12818)", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      // resolveToken reads STATE_KEYS.oauthToken; without it the description
      // fetch try/catch would silently fall back to the truncated webhook payload.
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_test",
      );

      const truncated = "short payload (simulating Linear webhook truncation at ~1024 bytes)";
      const full = `${"x".repeat(1100)} — full description fetched from Linear API`;

      const { getIssue } = await import("../src/linear.js");
      (getIssue as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        id: "lin-long-desc-2",
        identifier: "LUC-61",
        title: "Long description issue",
        description: full,
        state: { name: "Backlog", type: "backlog" },
        url: "https://linear.app/lucitra/issue/LUC-61",
        assignee: null,
        labels: { nodes: [] },
        project: null,
        createdAt: "",
        updatedAt: "",
      });

      const createSpy = vi.spyOn(harness.ctx.issues, "create");

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-long-desc-2",
            identifier: "LUC-61",
            title: "Long description issue",
            description: truncated,
            priority: 0,
            state: { type: "backlog", name: "Backlog" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-full-desc",
      });

      // Must have called getIssue to fetch the full description
      expect(getIssue).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(String),
        "lin-long-desc-2",
      );
      // Paperclip issue must carry the full description, not the webhook payload
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({ description: full }),
      );
    });

    it("syncs issue updates even when Linear-originated creates are disabled", async () => {
      harness.setConfig({ disableLinearOriginatedCreates: true });
      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: "iss-linked-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-linked-1",
        linearIdentifier: "LUC-52",
        linearUrl: "https://linear.app/lucitra/issue/LUC-52",
        syncDirection: "bidirectional",
        lastLinearStateType: "backlog",
      });

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "update",
          data: {
            id: "lin-linked-1",
            identifier: "LUC-52",
            title: "Updated linked issue",
            state: { type: "started", name: "In Progress" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req-update-flag",
      });

      expect(syncModule.syncFromLinear).toHaveBeenCalledOnce();
    });

    it("bridges comments even when Linear-originated creates are disabled", async () => {
      harness.setConfig({ disableLinearOriginatedCreates: true });
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-linked-comment-1",
        linearIdentifier: "LUC-53",
        linearUrl: "https://linear.app/lucitra/issue/LUC-53",
        syncDirection: "bidirectional",
      });

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action: "create",
          data: {
            id: "lin-comment-flag-1",
            body: "Still sync me",
            issue: { id: "lin-linked-comment-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req-comment-flag",
      });

      const comments = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      expect(comments.some((c) => c.body.includes("Still sync me"))).toBe(true);
    });

    it("BLO-3780: writes Paperclip back-link on webhook-driven creation", async () => {
      // PR-130 (Blockcast/paperclip#130) wired the back-link write into the
      // polling import path only. The webhook handler creates the mirror
      // (Issue.create event) but originally did not call attachmentLinkURL —
      // so every fresh Linear ticket that hit the webhook path got no
      // auto back-link. This test pins the BLO-3780 fix: same shared
      // writePaperclipBackLink helper is invoked from the webhook path with
      // the same URL/title shape as the polling tests above.
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          disableLinearOriginatedCreates: false,
          // best-effort=true to avoid throwing if the mocked Linear fetch
          // returns something unexpected — assertion is on the call itself.
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      vi.spyOn(harness.ctx.issues, "create").mockResolvedValue({
        id: "pcp-iss-wh-1",
        identifier: "LUC-W100",
      } as never);
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-wh-1",
            identifier: "LUC-W1",
            title: "Webhook create",
            description: "test",
            priority: 3,
            state: { type: "started", name: "In Progress" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req",
      });

      expect(attachmentLinkURL).toHaveBeenCalledOnce();
      const callArg = (attachmentLinkURL as ReturnType<typeof vi.fn>).mock.calls[0]![2];
      expect(callArg).toMatchObject({
        issueId: "lin-wh-1",
        url: "https://paperclip.test/LUC/issues/LUC-W100",
        title: "Paperclip mirror: LUC-W100",
        subtitle: "LUC-W100 - Webhook create",
        iconUrl: "https://paperclip.test/favicon-32x32.png",
        groupBySource: true,
        metadata: {
          source: "paperclip",
          sourceType: "paperclip",
          service: "paperclip",
          paperclipIssueId: "pcp-iss-wh-1",
          paperclipIdentifier: "LUC-W100",
          linearIdentifier: "LUC-W1",
          url: "https://paperclip.test/LUC/issues/LUC-W100",
        },
      });
      expect(callArg.metadata.attributes).toContainEqual({ name: "Paperclip issue", value: "LUC-W100" });
      expect(callArg.metadata.attributes).toContainEqual({ name: "Linear issue", value: "LUC-W1" });
    });

    it("skips duplicate webhook for the same Linear issue ID", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      // First call creates the link
      syncModule.getLinkByLinear.mockResolvedValueOnce(null);
      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-dup-1",
            identifier: "LUC-51",
            title: "First create",
            state: { type: "backlog" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req",
      });

      // Second call — link now exists so should be skipped
      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: "iss-1",
        linearIssueId: "lin-dup-1",
        syncDirection: "bidirectional",
      });

      const createLinkCallsBefore = syncModule.createLink.mock.calls.length;

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-dup-1",
            identifier: "LUC-51",
            title: "Duplicate create",
            state: { type: "backlog" },
          },
        },
        headers: {},
        rawBody: "",
        // Distinct requestId from the first delivery so this test still
        // exercises the linearIssueId-based dedup path even if the plugin
        // later adds requestId-based idempotency (which would otherwise
        // mask a regression in the actual dedup mechanism being tested).
        requestId: "test-webhook-req-dup",
      });

      // createLink should NOT have been called again
      expect(syncModule.createLink.mock.calls.length).toBe(createLinkCallsBefore);
    });

    // 2026-05-03 cutover-incident regression. Under
    // companies.identifier_provider='linear', a manual `paperclipCreateIssue`
    // (or any non-plugin caller) goes through the host allocator → mints a
    // Linear issue + writes a `linear_issue_links` row → fires a Linear
    // `Issue.create` webhook back to the plugin. The webhook handler's
    // pre-existing dedup chain (`sync.getLinkByLinear`, `inFlightCreates`,
    // `existingByOrigin` filtered to `originKind='plugin:paperclip-plugin-linear'`)
    // missed the host-allocator mirror because its originKind is the caller's
    // (e.g. 'manual'), not the plugin's. The handler proceeded to create a
    // SECOND mirror, which minted ANOTHER Linear issue, which fired ANOTHER
    // webhook — runaway loop produced 305 noise Linear issues + 161 paperclip
    // rows in ~2 minutes.
    //
    // This test pins the new `ctx.issues.getByLinearIssueId` dedup branch.
    // If any future change to the dedup ordering or the link-table schema
    // re-opens the gap, this test catches it before the next deploy.
    it("regression — skips webhook create for host-allocator-mirrored issue (pre-existing linear_issue_links row)", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      // Seed a paperclip issue with originKind='manual' (the cutover-incident
      // shape) and a linear_issue_links row pointing at the inbound webhook's
      // Linear UUID. Without the new dedup, the webhook would create a
      // duplicate mirror and mint another Linear issue.
      const PAPERCLIP_ISSUE_ID = "iss-host-allocator-mirror";
      const LINEAR_ISSUE_ID = "lin-host-allocator-mirror-uuid";
      harness.seed({
        issues: [
          {
            id: PAPERCLIP_ISSUE_ID,
            companyId: "comp-1",
            identifier: "LUC-2569",
            originKind: "manual",
            title: "Host-allocator-mirrored manual create",
          } as never,
        ],
        linearIssueLinks: [
          {
            companyId: "comp-1",
            linearIssueId: LINEAR_ISSUE_ID,
            paperclipIssueId: PAPERCLIP_ISSUE_ID,
          },
        ],
      });

      // Plugin-state link is empty (host allocator path doesn't write it),
      // so `sync.getLinkByLinear` returns null — exactly the production
      // condition that exposed the gap.
      syncModule.getLinkByLinear.mockResolvedValueOnce(null);

      const createLinkCallsBefore = syncModule.createLink.mock.calls.length;

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: LINEAR_ISSUE_ID,
            identifier: "LUC-2569",
            title: "Webhook re-delivery for host-allocator mirror",
            state: { type: "backlog" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req",
      });

      // No new mirror should have been created. createLink stays untouched.
      expect(syncModule.createLink.mock.calls.length).toBe(createLinkCallsBefore);
    });
  });

  describe("BLO-65785: a bridged Linear comment wakes the assignee", () => {
    async function linkedIssue(assigneeAgentId?: string) {
      const issue = await harness.ctx.issues.create({ companyId: "comp-1", title: "Linked", assigneeAgentId });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: issue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });
      return issue;
    }

    const secret = "lin_wh_test";

    beforeEach(() => harness.setConfig({ linearWebhookSigningSecret: secret }));

    function deliver(action: "create" | "update", id: string) {
      const parsedBody = { type: "Comment", action, data: { id, body: "Hello", issue: { id: "lin-iss-1" } } };
      const rawBody = JSON.stringify(parsedBody);
      return plugin.definition.onWebhook!({
        endpointKey: "linear-events",
        parsedBody,
        headers: { "linear-signature": createHmac("sha256", secret).update(rawBody).digest("hex") },
        rawBody,
        requestId: `wake-${action}-${id}`,
      });
    }

    it("wakes once for create, not for a redelivery or an edit", async () => {
      const issue = await linkedIssue("agent-1");
      const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");

      await deliver("create", "c-1");
      await deliver("create", "c-1");
      await deliver("update", "c-1");
      // An edit with no mirror falls through to `createComment` and must stay silent.
      await deliver("update", "c-never-mirrored");

      const [mirror] = await harness.ctx.issues.listComments(issue.id, "comp-1");
      expect(wake.mock.calls).toEqual([
        [issue.id, "comp-1", { reason: "linear_comment", contextSource: "linear.comment", commentId: mirror!.id }],
      ]);
      await expect(wake.mock.results[0]!.value).resolves.toMatchObject({ queued: true });
    });

    it("still records the sync when the host refuses the wake", async () => {
      await linkedIssue();

      await deliver("create", "c-2");

      expect(harness.activity.some((a) => a.message === "issue.comment.synced_from_linear")).toBe(true);
      expect(harness.logs.some((l) => l.message.includes("No wake for comment on LUC-100"))).toBe(true);
    });

    it("refuses a delivery and mirrors nothing when no secret is configured", async () => {
      const issue = await linkedIssue("agent-1");
      harness.setConfig({ linearWebhookSigningSecret: "" });

      await expect(deliver("create", "c-3")).rejects.toThrow("signing secret is not configured");

      expect(await harness.ctx.issues.listComments(issue.id, "comp-1")).toHaveLength(0);
    });

    it("caps comment wakes per issue per hour", async () => {
      await linkedIssue("agent-1");
      const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");

      for (let i = 0; i < 7; i++) await deliver("create", `c-cap-${i}`);

      expect(wake).toHaveBeenCalledTimes(6);
    });

    it("counts overlapping deliveries against the cap", async () => {
      await linkedIssue("agent-1");
      const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");

      await Promise.all(Array.from({ length: 9 }, (_, i) => deliver("create", `c-burst-${i}`)));

      expect(wake).toHaveBeenCalledTimes(6);
    });

    it.each([
      ["a coded host refusal", () => Promise.reject(Object.assign(new Error("blocked"), { data: { code: "issue.blocked" } })), 7],
      ["a declined wake", () => Promise.resolve({ queued: false, runId: null, undeliveredReason: "heartbeat.disabled" }), 7],
      ["an uncoded fault", () => Promise.reject(new Error("timeout")), 6],
      ["a capacity deferral", () => Promise.resolve({ queued: false, runId: null, deferredForCapacity: true }), 6],
    ])("counts toward the cap only a wake that may have started a run: %s", async (_name, outcome, calls) => {
      await linkedIssue("agent-1");
      const wake = vi.spyOn(harness.ctx.issues, "requestWakeup").mockImplementation(outcome);

      for (let i = 0; i < 7; i++) await deliver("create", `c-slot-${i}`);

      expect(wake).toHaveBeenCalledTimes(calls);
    });

    it("mirrors but does not wake when sync comments is off", async () => {
      const issue = await linkedIssue("agent-1");
      harness.setConfig({ linearWebhookSigningSecret: secret, syncComments: false });
      const wake = vi.spyOn(harness.ctx.issues, "requestWakeup");

      await deliver("create", "c-off");

      expect(wake).not.toHaveBeenCalled();
      expect(await harness.ctx.issues.listComments(issue.id, "comp-1")).toHaveLength(1);
    });

    it("test harness refuses a wake naming another issue's comment", async () => {
      const issue = await linkedIssue("agent-1");

      await expect(
        harness.ctx.issues.requestWakeup(issue.id, "comp-1", { commentId: "elsewhere" }),
      ).rejects.toThrow("Comment not found on issue");
    });

    it("logs a wake the host declines", async () => {
      await linkedIssue("agent-1");
      vi.spyOn(harness.ctx.issues, "requestWakeup").mockResolvedValue({
        queued: false,
        runId: null,
        undeliveredReason: "heartbeat.disabled",
      });

      await deliver("create", "c-4");

      expect(harness.logs.some((l) => l.message.includes("heartbeat.disabled"))).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // BLO-2973: Comment webhook idempotency (no double-post on retry)
  // -----------------------------------------------------------------------

  describe("BLO-2973: comment webhook idempotency", () => {
    it("does not double-post when the same Linear comment webhook fires twice", async () => {
      // Set up: a paperclip issue + a link mapping it to the inbound Linear issue.
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      const commentPayload = {
        type: "Comment",
        action: "create" as const,
        data: {
          id: "lin-comment-uuid-42",
          body: "Hello from Linear",
          issue: { id: "lin-iss-1" },
          user: { name: "Linear Author" },
        },
      };

      // First webhook delivery — should create the bridged comment.
      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: commentPayload,
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req",
      });

      // Second delivery — Linear retried (or our retry layer fired again).
      // Should be detected as a duplicate via the embedded sentinel and skipped.
      // Distinct requestId so this test still exercises the comment-id
      // sentinel dedup path even if requestId-based idempotency lands later.
      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: commentPayload,
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req-retry",
      });

      const comments = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      const bridged = comments.filter((c) => c.body.includes("(from Linear)"));
      expect(bridged).toHaveLength(1);
      // Sentinel must be present so future webhook deliveries can detect it.
      expect(bridged[0]!.body).toContain("<!-- linear-comment-id: lin-comment-uuid-42 -->");

      // (Per-test mock-reset cleanup removed — beforeEach now restores
      // syncModule defaults systematically via restoreSyncModuleDefaults.)
    });

    // BLO-3267: the test above awaits delivery 1 before firing delivery 2, so it
    // only covers sequential retries. The duplicate pair actually observed on
    // BLO-3267 landed 3ms apart — i.e. concurrent delivery, where the
    // read-then-write `listComments` check cannot see a sibling that has not
    // written yet. This is the case that regressed.
    //
    // BLO-31657 removed both the `listComments` scan and the process-local
    // `inFlightComments` claim, so this assertion now rests entirely on the
    // `idempotencyKey` handed to the host. That makes it a live plumbing check
    // rather than an inherited one: drop the key in `worker.ts` and both
    // deliveries insert, so this fails. It previously passed because of the
    // in-flight Set, which would have masked exactly that regression.
    it("does not double-post when the same Linear comment is delivered concurrently", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      const commentPayload = {
        type: "Comment",
        action: "create" as const,
        data: {
          id: "lin-comment-uuid-99",
          body: "Hello from Linear",
          issue: { id: "lin-iss-1" },
          user: { name: "Linear Author" },
        },
      };

      // Both deliveries in flight at once — neither awaited before the other
      // starts, so the sentinel check alone cannot separate them.
      await Promise.all([
        deliverSigned({
          endpointKey: "linear-events",
          parsedBody: commentPayload,
          headers: {},
          rawBody: "",
          requestId: "concurrent-a",
        }),
        deliverSigned({
          endpointKey: "linear-events",
          parsedBody: commentPayload,
          headers: {},
          rawBody: "",
          requestId: "concurrent-b",
        }),
      ]);

      const comments = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      const bridged = comments.filter((c) => c.body.includes("(from Linear)"));
      expect(bridged).toHaveLength(1);
      expect(bridged[0]!.body).toContain("<!-- linear-comment-id: lin-comment-uuid-99 -->");
    });

    // Direct plumbing assertion. The dedup tests above observe an *outcome*
    // (one row), which the harness could in principle deliver for the wrong
    // reason. This pins the key itself: derived from the Linear comment UUID,
    // exactly as BLO-31657 specifies, so a rename or a dropped forward is a
    // named failure rather than a silently weaker guarantee.
    it("passes an idempotency key derived from the Linear comment UUID", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      const createSpy = vi.spyOn(harness.ctx.issues, "createComment");
      // "`create` never pays the round-trip" is load-bearing — it is why the
      // legacy guard is gated on `action` rather than run unconditionally, and
      // it is half of what BLO-31657 buys (one fewer RPC per bridged comment).
      // Nothing else in this spec pins it: hoisting the guard above the `action`
      // check in a later refactor would silently restore the round-trip and
      // every outcome assertion would still pass.
      const listSpy = vi.spyOn(harness.ctx.issues, "listComments");

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action: "create" as const,
          data: {
            id: "lin-comment-uuid-key",
            body: "Hello from Linear",
            issue: { id: "lin-iss-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "key-check",
      });

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0]![3]).toMatchObject({
        idempotencyKey: "linear-comment:lin-comment-uuid-key",
      });
      expect(listSpy).not.toHaveBeenCalled();
      createSpy.mockRestore();
      listSpy.mockRestore();
    });

    // BLO-31657 regression. A comment bridged before the key shipped carries
    // the sentinel but `idempotency_key IS NULL`, and all three partial indexes
    // in 0206 are `WHERE idempotency_key IS NOT NULL` — so the legacy row is
    // not in the index and `ON CONFLICT` cannot fire against it.
    //
    // `update` is an unbounded trigger: editing a comment bridged last month
    // delivers here today. Without the sentinel guard that edit inserts a
    // *second* mirror carrying the edited body while the original keeps the
    // stale one — two versions in the thread with nothing marking which is
    // current. That is the one dedup failure that is not additive noise, and it
    // covers the whole pre-deploy backlog until each comment is edited once.
    //
    // Live check, not inherited: drop the `action === "update"` guard in
    // `worker.ts` and this goes to two bridged comments.
    it("does not duplicate a pre-BLO-31657 mirror when its Linear comment is edited", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      // A legacy mirror: sentinel present, created with NO idempotency key —
      // exactly what the pre-BLO-31657 handler wrote.
      await harness.ctx.issues.createComment(
        paperclipIssue.id,
        "<!-- linear-comment-id: lin-comment-uuid-legacy -->\n**Linear Author** (from Linear):\n\nOriginal body",
        "comp-1",
      );

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action: "update" as const,
          data: {
            id: "lin-comment-uuid-legacy",
            body: "Edited body",
            issue: { id: "lin-iss-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "legacy-edit",
      });

      const comments = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      const bridged = comments.filter((c) => c.body.includes("(from Linear)"));
      expect(bridged).toHaveLength(1);
      // And it is the original row, not a second copy carrying the edit.
      expect(bridged[0]!.body).toContain("Original body");
      expect(bridged[0]!.body).not.toContain("Edited body");
    });

    // Companion control for the test above. A guard that returned on *every*
    // `update` would satisfy that assertion while silently dropping real work,
    // so pin the other side: an edit to a comment that was never mirrored must
    // still bridge it, which is what the pre-BLO-31657 scan did on a miss.
    it("still bridges an update for a Linear comment that was never mirrored", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action: "update" as const,
          data: {
            id: "lin-comment-uuid-unmirrored",
            body: "Edited before we ever saw it",
            issue: { id: "lin-iss-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "unmirrored-edit",
      });

      const comments = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      const bridged = comments.filter((c) => c.body.includes("(from Linear)"));
      expect(bridged).toHaveLength(1);
      expect(bridged[0]!.body).toContain("Edited before we ever saw it");
    });

    // ---------------------------------------------------------------------
    // BLO-31634: Linear comment edits propagate onto the existing mirror
    // ---------------------------------------------------------------------

    // Before this landed, an `update` for an already-bridged comment matched
    // the mirror written by its own `create` and returned — so an edit in
    // Linear left the Paperclip thread showing the original text forever, with
    // no way to tell it was stale. Fails on the pre-BLO-31634 handler: the
    // bridged body still reads "Original text".
    it("propagates a Linear comment edit onto the existing bridged comment", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      const delivery = (action: "create" | "update", body: string, requestId: string) => ({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action,
          data: {
            id: "lin-comment-uuid-edit",
            body,
            issue: { id: "lin-iss-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId,
      });

      await deliverSigned(delivery("create", "Original text", "edit-create"));
      await deliverSigned(delivery("update", "Edited text", "edit-update"));

      const comments = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      const bridged = comments.filter((c) => c.body.includes("(from Linear)"));
      // The edit rewrites in place — one comment, not two versions in the
      // thread with nothing marking which is current.
      expect(bridged).toHaveLength(1);
      expect(bridged[0]!.body).toContain("Edited text");
      expect(bridged[0]!.body).not.toContain("Original text");
      // The sentinel survives the rewrite: it is the only mapping a reader
      // outside the handler has, since the stored idempotency key is namespaced
      // with the install row's PK.
      expect(bridged[0]!.body).toContain("<!-- linear-comment-id: lin-comment-uuid-edit -->");

      // AC control — `create` is unchanged by this work. A `create` redelivery
      // carrying the *stale* body must still skip rather than write, so it can
      // neither duplicate the comment nor roll the edit back.
      await deliverSigned(delivery("create", "Original text", "edit-create-redelivery"));
      const afterRedelivery = (await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1"))
        .filter((c) => c.body.includes("(from Linear)"));
      expect(afterRedelivery).toHaveLength(1);
      expect(afterRedelivery[0]!.body).toContain("Edited text");
    });

    // Mirrors the concurrent-`create` test above. Two edits of one comment in
    // flight at once must converge on a single row: `updateComment` is one
    // `UPDATE ... WHERE key = ...` and inserts nothing, so this holds for the
    // same reason the create case does — it is the database, not a
    // process-local claim that a second replica would not share.
    it("keeps exactly one comment when concurrent update deliveries carry the same edit", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      const updatePayload = {
        type: "Comment",
        action: "update" as const,
        data: {
          id: "lin-comment-uuid-concurrent-edit",
          body: "Edited text",
          issue: { id: "lin-iss-1" },
          user: { name: "Linear Author" },
        },
      };

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          ...updatePayload,
          action: "create" as const,
          data: { ...updatePayload.data, body: "Original text" },
        },
        headers: {},
        rawBody: "",
        requestId: "concurrent-edit-create",
      });

      await Promise.all([
        deliverSigned({
          endpointKey: "linear-events",
          parsedBody: updatePayload,
          headers: {},
          rawBody: "",
          requestId: "concurrent-edit-a",
        }),
        deliverSigned({
          endpointKey: "linear-events",
          parsedBody: updatePayload,
          headers: {},
          rawBody: "",
          requestId: "concurrent-edit-b",
        }),
      ]);

      const comments = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      const bridged = comments.filter((c) => c.body.includes("(from Linear)"));
      expect(bridged).toHaveLength(1);
      expect(bridged[0]!.body).toContain("Edited text");
    });

    // Direct plumbing assertion, the companion to the create-side key check
    // above. The outcome tests observe one comment carrying the edit, which the
    // harness could in principle deliver for the wrong reason; this pins *how*.
    //
    // `listComments` not being called is half the point: correlating on the key
    // rather than the sentinel is what makes the edit reach only a comment this
    // installation wrote, and it drops the scan round-trip for every keyed
    // mirror. Route the update back through the sentinel scan and this fails.
    it("correlates an edit on the Linear comment UUID, without re-scanning the thread", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action: "create" as const,
          data: {
            id: "lin-comment-uuid-edit-key",
            body: "Original text",
            issue: { id: "lin-iss-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "edit-key-create",
      });

      const updateSpy = vi.spyOn(harness.ctx.issues, "updateComment");
      const listSpy = vi.spyOn(harness.ctx.issues, "listComments");
      const createSpy = vi.spyOn(harness.ctx.issues, "createComment");

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action: "update" as const,
          data: {
            id: "lin-comment-uuid-edit-key",
            body: "Edited text",
            issue: { id: "lin-iss-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "edit-key-update",
      });

      expect(updateSpy).toHaveBeenCalledTimes(1);
      // Same key the create wrote — a Linear edit keeps the comment UUID, which
      // is the whole reason the correlation works.
      expect(updateSpy.mock.calls[0]![1]).toBe("linear-comment:lin-comment-uuid-edit-key");
      expect(updateSpy.mock.calls[0]![2]).toContain("Edited text");
      expect(listSpy).not.toHaveBeenCalled();
      // A propagated edit returns before the create path; reaching it would
      // mean relying on the key's dedup to avoid a duplicate instead.
      expect(createSpy).not.toHaveBeenCalled();

      updateSpy.mockRestore();
      listSpy.mockRestore();
      createSpy.mockRestore();
    });

    // The throw path, which is *not* the `null` path even though one `catch`
    // used to serve both. `null` means "no keyed mirror, go look for a legacy
    // one"; a throw means "could not tell", and the legacy scan cannot answer
    // that question because a keyed mirror carries the sentinel as well. Route
    // the throw back into the scan and it matches this comment's own sentinel,
    // then reports it as a pre-BLO-31657 keyless row — so the handler returns
    // normally, the delivery is ACKed, the edit is lost, and the single log line
    // an operator reads while debugging this names the wrong cause.
    //
    // Pinning the two negative assertions is the point: both flip on the
    // pre-fix code.
    it("leaves the mirror stale without consulting the legacy scan when the rewrite throws", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action: "create" as const,
          data: {
            id: "lin-comment-uuid-edit-throws",
            body: "Original text",
            issue: { id: "lin-iss-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "edit-throws-create",
      });

      // A transient DB/RPC blip on the rewrite of a mirror that does have a key.
      const updateSpy = vi.spyOn(harness.ctx.issues, "updateComment")
        .mockRejectedValue(new Error("connection terminated"));
      const listSpy = vi.spyOn(harness.ctx.issues, "listComments");
      const createSpy = vi.spyOn(harness.ctx.issues, "createComment");

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Comment",
          action: "update" as const,
          data: {
            id: "lin-comment-uuid-edit-throws",
            body: "Edited text",
            issue: { id: "lin-iss-1" },
            user: { name: "Linear Author" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "edit-throws-update",
      });

      expect(updateSpy).toHaveBeenCalledTimes(1);
      // The two that regress. The scan would match the keyed mirror's own
      // sentinel and misreport it as keyless; reaching the create path would
      // spend a round-trip to dedup against the row we just failed to rewrite.
      expect(listSpy).not.toHaveBeenCalled();
      expect(createSpy).not.toHaveBeenCalled();

      updateSpy.mockRestore();
      listSpy.mockRestore();
      createSpy.mockRestore();

      // A failed edit must not damage the thread: still exactly one mirror, and
      // it keeps the pre-edit body rather than being half-written or dropped.
      const bridged = (await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1"))
        .filter((c) => c.body.includes("(from Linear)"));
      expect(bridged).toHaveLength(1);
      expect(bridged[0]!.body).toContain("Original text");
      expect(bridged[0]!.body).not.toContain("Edited text");
    });

    // A deduplicated create returns the first delivery's comment instead of
    // throwing, so the handler must not go on to log activity — that would
    // report a sync that did not happen, once per duplicate delivery, which is
    // the noise the key is bought to remove.
    it("does not log sync activity for a deduplicated redelivery", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      const commentPayload = {
        type: "Comment",
        action: "create" as const,
        data: {
          id: "lin-comment-uuid-activity",
          body: "Hello from Linear",
          issue: { id: "lin-iss-1" },
          user: { name: "Linear Author" },
        },
      };

      const activitySpy = vi.spyOn(harness.ctx.activity, "log");

      for (const requestId of ["activity-first", "activity-retry"]) {
        await deliverSigned({
          endpointKey: "linear-events",
          parsedBody: commentPayload,
          headers: {},
          rawBody: "",
          requestId,
        });
      }

      const syncedLogs = activitySpy.mock.calls.filter(
        ([entry]: [any]) => entry?.message === "issue.comment.synced_from_linear",
      );
      expect(syncedLogs).toHaveLength(1);
      activitySpy.mockRestore();
    });

    // A failed delivery must leave nothing behind that suppresses its own
    // retry. Under the old process-local claim that meant releasing the claim
    // in a `finally`; under the idempotency key it means the failed create
    // wrote no row, so no key exists to dedup the retry against. The mechanism
    // changed with BLO-31657 — the guarantee did not, so this stays pinned.
    it("still bridges the comment on retry when the first create fails", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      const commentPayload = {
        type: "Comment",
        action: "create" as const,
        data: {
          id: "lin-comment-uuid-77",
          body: "Hello from Linear",
          issue: { id: "lin-iss-1" },
          user: { name: "Linear Author" },
        },
      };

      const createComment = harness.ctx.issues.createComment;
      const failOnce = vi
        .spyOn(harness.ctx.issues, "createComment")
        .mockRejectedValueOnce(new Error("transient host failure"));

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: commentPayload,
        headers: {},
        rawBody: "",
        requestId: "fails",
      });

      failOnce.mockRestore();
      expect(harness.ctx.issues.createComment).toBe(createComment);

      // The retry must still be able to bridge the comment.
      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: commentPayload,
        headers: {},
        rawBody: "",
        requestId: "retry-after-failure",
      });

      const comments = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      const bridged = comments.filter((c) => c.body.includes("(from Linear)"));
      expect(bridged).toHaveLength(1);
    });

    // The other failure shape: `resolveLinearWorkspaceSlug` rejects *before*
    // the create is ever attempted, so the handler exits without writing a row
    // or a key. Structurally distinct from a failing `createComment` (which
    // fails after the attempt), and the path most likely to move in a later
    // refactor — which is exactly why it is worth pinning.
    it("still bridges the comment on retry when workspace-slug resolution throws", async () => {
      const paperclipIssue = await harness.ctx.issues.create({
        companyId: "comp-1",
        title: "Issue with Linear comments",
      });
      syncModule.getLinkByLinear.mockResolvedValue({
        paperclipIssueId: paperclipIssue.id,
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-100",
        linearUrl: "https://linear.app/lucitra/issue/LUC-100",
        syncDirection: "bidirectional",
      });

      const commentPayload = {
        type: "Comment",
        action: "create" as const,
        data: {
          id: "lin-comment-uuid-55",
          body: "Hello from Linear",
          issue: { id: "lin-iss-1" },
          user: { name: "Linear Author" },
        },
      };

      // Fail only the workspace-slug lookup, and only once, so the retry below
      // exercises the real code path rather than a second failure.
      const realStateGet = harness.ctx.state.get.bind(harness.ctx.state);
      let alreadyFailed = false;
      const slugFailure = vi
        .spyOn(harness.ctx.state, "get")
        .mockImplementation(async (scope: any) => {
          if (!alreadyFailed && scope?.stateKey === STATE_KEYS.workspaceUrlKey) {
            alreadyFailed = true;
            throw new Error("state backend unavailable");
          }
          return realStateGet(scope);
        });

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: commentPayload,
        headers: {},
        rawBody: "",
        requestId: "slug-throws",
      });

      slugFailure.mockRestore();
      expect(alreadyFailed).toBe(true);

      // Nothing bridged, and no idempotency key written — so nothing exists
      // that could suppress the retry.
      const afterFailure = await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1");
      expect(afterFailure.filter((c) => c.body.includes("(from Linear)"))).toHaveLength(0);

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: commentPayload,
        headers: {},
        rawBody: "",
        requestId: "retry-after-slug-failure",
      });

      const bridgedAfterRetry = (
        await harness.ctx.issues.listComments(paperclipIssue.id, "comp-1")
      ).filter((c) => c.body.includes("(from Linear)"));
      expect(bridgedAfterRetry).toHaveLength(1);
      expect(bridgedAfterRetry[0]!.body).toContain("<!-- linear-comment-id: lin-comment-uuid-55 -->");
    });
  });

  // -----------------------------------------------------------------------
  // Jobs
  // -----------------------------------------------------------------------

  describe("jobs", () => {
    it("declares periodic-sync on a six-hour schedule", () => {
      const job = manifest.jobs?.find((candidate) => candidate.jobKey === JOB_KEYS.periodicSync);

      expect(job?.schedule).toBe("0 */6 * * *");
    });

    it("registers periodic-sync job", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await expect(harness.runJob(JOB_KEYS.periodicSync)).resolves.not.toThrow();
    });

    it("relinks an existing Paperclip project by name before creating a mirror", async () => {
      const linearModule = await import("../src/linear.js");
      vi.mocked(linearModule.listProjects).mockResolvedValueOnce([
        {
          id: "lin-project-1",
          name: "Supply Portal — Backend API & DB",
          description: "Canonical Linear project",
          state: "started",
          startDate: null,
          targetDate: null,
        },
      ]);
      syncModule.linearProjectStateToPaperclip.mockReturnValue("in_progress");

      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      vi.spyOn(harness.ctx.projects, "list").mockResolvedValueOnce([
        {
          id: "paperclip-project-1",
          companyId: "comp-1",
          name: "Supply Portal — Backend API & DB",
          description: null,
          status: "cancelled",
        } as never,
      ]);
      const updateProject = vi.spyOn(harness.ctx.projects, "update").mockResolvedValue({} as never);
      const createProject = vi.spyOn(harness.ctx.projects, "create").mockResolvedValue({ id: "new-project" } as never);

      await harness.runJob(JOB_KEYS.periodicSync);

      expect(syncModule.createProjectLink).toHaveBeenCalledWith(
        harness.ctx,
        expect.objectContaining({
          paperclipProjectId: "paperclip-project-1",
          linearProjectId: "lin-project-1",
          linearProjectName: "Supply Portal — Backend API & DB",
        }),
      );
      expect(updateProject).toHaveBeenCalledWith(
        "paperclip-project-1",
        expect.objectContaining({
          description: "Canonical Linear project",
          name: "Supply Portal — Backend API & DB",
          status: "in_progress",
        }),
        "comp-1",
      );
      expect(createProject).not.toHaveBeenCalled();
    });

    it("bulk import relinks a host-linked Paperclip issue before creating a duplicate", async () => {
      const linearModule = await import("../src/linear.js");
      const linearIssue = {
        id: "lin-issue-host-linked",
        identifier: "BLO-2955",
        title: "Supply Portal backend register endpoint",
        description: "Canonical Linear description",
        state: { name: "In Progress", type: "started" },
        priority: 2,
        url: "https://linear.app/blockc/issue/BLO-2955/supply-portal-backend-register-endpoint",
        assignee: null,
        labels: { nodes: [] },
        project: null,
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-09T00:00:00.000Z",
      };
      vi.mocked(linearModule.listOpenIssues).mockResolvedValueOnce({
        issues: [linearIssue],
        hasNextPage: false,
        endCursor: null,
      });

      harness.seed({
        issues: [
          {
            id: "paperclip-host-linked",
            companyId: "comp-1",
            identifier: "BLO-3216",
            title: "Old title",
            status: "backlog",
            priority: "low",
            originKind: "manual",
            originId: null,
          } as never,
        ],
        linearIssueLinks: [
          {
            companyId: "comp-1",
            linearIssueId: "lin-issue-host-linked",
            paperclipIssueId: "paperclip-host-linked",
          },
        ],
      });
      const createIssue = vi.spyOn(harness.ctx.issues, "create");
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

      expect(createIssue).not.toHaveBeenCalled();
      expect(syncModule.createLink).toHaveBeenCalledWith(
        harness.ctx,
        expect.objectContaining({
          paperclipIssueId: "paperclip-host-linked",
          linearIssueId: "lin-issue-host-linked",
          linearIdentifier: "BLO-2955",
        }),
      );
      const updated = await harness.ctx.issues.get("paperclip-host-linked", "comp-1");
      expect(updated).toMatchObject({
        title: "Supply Portal backend register endpoint",
        status: "backlog",
        priority: "high",
        originKind: "plugin:paperclip-plugin-linear",
        originId: "lin-issue-host-linked",
      });
    });

    it("bulk import relinks an exact-title Paperclip issue before creating a mirror", async () => {
      const linearModule = await import("../src/linear.js");
      const linearIssue = {
        id: "lin-issue-title-match",
        identifier: "BLO-2960",
        title: "Supply Portal backend SIWS auth",
        description: null,
        state: { name: "Backlog", type: "backlog" },
        priority: 3,
        url: "https://linear.app/blockc/issue/BLO-2960/supply-portal-backend-siws-auth",
        assignee: null,
        labels: { nodes: [] },
        project: null,
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-09T00:00:00.000Z",
      };
      vi.mocked(linearModule.listOpenIssues).mockResolvedValueOnce({
        issues: [linearIssue],
        hasNextPage: false,
        endCursor: null,
      });

      harness.seed({
        issues: [
          {
            id: "paperclip-title-match",
            companyId: "comp-1",
            identifier: "BLO-3222",
            title: "Supply Portal backend SIWS auth",
            status: "cancelled",
            priority: "low",
            originKind: "manual",
            originId: null,
          } as never,
        ],
      });
      const createIssue = vi.spyOn(harness.ctx.issues, "create");

      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

      expect(createIssue).not.toHaveBeenCalled();
      expect(syncModule.createLink).toHaveBeenCalledWith(
        harness.ctx,
        expect.objectContaining({
          paperclipIssueId: "paperclip-title-match",
          linearIssueId: "lin-issue-title-match",
          linearIdentifier: "BLO-2960",
        }),
      );
      const updated = await harness.ctx.issues.get("paperclip-title-match", "comp-1");
      expect(updated).toMatchObject({
        status: "backlog",
        priority: "medium",
        originKind: "plugin:paperclip-plugin-linear",
        originId: "lin-issue-title-match",
      });
    });

    it("treats an identifier-keyed link as linked in the title match and the backfill", async () => {
      const actual = await vi.importActual<typeof import("../src/sync.js")>("../src/sync.js");
      syncModule.getLink.mockImplementation(actual.getLink);
      harness.setConfig({ ...(await harness.ctx.config.get()), paperclipBaseUrl: "https://paperclip.test" });
      const linearModule = await import("../src/linear.js");
      vi.mocked(linearModule.listOpenIssues).mockResolvedValueOnce({
        issues: [{
          id: "lin-other", identifier: "LUC-2", title: "Same title", description: null,
          state: { name: "Backlog", type: "backlog" }, priority: 3,
          url: "https://linear.app/x/issue/LUC-2", assignee: null, labels: { nodes: [] }, project: null,
          createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-09T00:00:00.000Z",
        }],
        hasNextPage: false,
        endCursor: null,
      });
      const issue = {
        id: "pc-old", companyId: "comp-1", identifier: "ABC-12", title: "Same title", status: "todo",
        priority: "low", originKind: "manual", originId: null,
      };
      harness.seed({ issues: [issue as never] });
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: STATE_KEYS.oauthToken }, "lin_token_123");
      await harness.ctx.state.set({ scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}ABC-12` }, {
        paperclipIssueId: "ABC-12", paperclipCompanyId: "comp-1", linearIssueId: "lin-old",
        linearIdentifier: "LUC-9", linearUrl: "https://linear.app/x/issue/LUC-9", syncDirection: "bidirectional",
      });

      await harness.performAction(ACTION_KEYS.triggerImport, { companyId: "comp-1" }, asUser);

      expect(await harness.ctx.issues.get("pc-old", "comp-1")).toMatchObject(issue);

      vi.spyOn(harness.ctx.issues, "list").mockResolvedValueOnce([issue] as never).mockResolvedValueOnce([]);
      vi.mocked(linearModule.attachmentLinkURL).mockClear();

      expect(await harness.performAction(ACTION_KEYS.backfillBackLinks, {}))
        .toMatchObject({ issueBackfilled: 1 });
      expect(vi.mocked(linearModule.attachmentLinkURL).mock.calls[0]![2]).toMatchObject({ issueId: "lin-old" });
    });

    it("syncs persisted Linear links without crawling every open Linear issue", async () => {
      const { listIssuesByIds, listOpenIssues } = await import("../src/linear.js");
      const linkOne = {
        paperclipIssueId: "pc-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-1",
        linearIdentifier: "LUC-1",
        linearUrl: "https://linear.app/lucitra/issue/LUC-1",
        syncDirection: "bidirectional" as const,
        lastSyncAt: "2026-06-09T00:00:00.000Z",
        lastLinearStateType: "backlog",
        lastCommentSyncAt: null,
      };
      const linkTwo = {
        paperclipIssueId: "pc-2",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-2",
        linearIdentifier: "LUC-2",
        linearUrl: "https://linear.app/lucitra/issue/LUC-2",
        syncDirection: "linear-to-paperclip" as const,
        lastSyncAt: "2026-06-09T00:00:00.000Z",
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      };
      const linearOne = {
        id: "lin-1",
        identifier: "LUC-1",
        title: "Linked one",
        description: null,
        state: { name: "Done", type: "completed" },
        priority: 2,
        url: "https://linear.app/lucitra/issue/LUC-1",
        assignee: null,
        labels: { nodes: [] },
        project: null,
        createdAt: "2026-06-09T00:00:00.000Z",
        updatedAt: "2026-06-09T00:00:00.000Z",
      };
      const linearTwo = {
        id: "lin-2",
        identifier: "LUC-2",
        title: "Linked two",
        description: null,
        state: { name: "In Progress", type: "started" },
        priority: 3,
        url: "https://linear.app/lucitra/issue/LUC-2",
        assignee: null,
        labels: { nodes: [] },
        project: null,
        createdAt: "2026-06-09T00:00:00.000Z",
        updatedAt: "2026-06-09T00:00:00.000Z",
      };

      vi.mocked(listIssuesByIds).mockResolvedValueOnce([linearOne, linearTwo]);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${linkOne.paperclipIssueId}` },
        linkOne,
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${linkTwo.paperclipIssueId}` },
        linkTwo,
      );

      await expect(harness.runJob(JOB_KEYS.periodicSync)).resolves.not.toThrow();

      expect(listOpenIssues).not.toHaveBeenCalled();
      expect(listIssuesByIds).toHaveBeenCalledWith(
        expect.any(Function),
        "lin_token_123",
        ["lin-1", "lin-2"],
      );
      expect(syncModule.getLinkByLinear).not.toHaveBeenCalled();
      expect(syncModule.syncFromLinear).toHaveBeenCalledWith(harness.ctx, linkOne, linearOne);
      expect(syncModule.syncFromLinear).toHaveBeenCalledWith(harness.ctx, linkTwo, linearTwo);
    });

    it("skips persisted Linear issue links from other companies during scoped full sync", async () => {
      const { listIssuesByIds } = await import("../src/linear.js");
      const currentLink = {
        paperclipIssueId: "pc-current",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-current",
        linearIdentifier: "LUC-1",
        linearUrl: "https://linear.app/lucitra/issue/LUC-1",
        syncDirection: "bidirectional" as const,
        lastSyncAt: "2026-06-09T00:00:00.000Z",
        lastLinearStateType: "backlog",
        lastCommentSyncAt: null,
      };
      const otherLink = {
        paperclipIssueId: "pc-other",
        paperclipCompanyId: "comp-2",
        linearIssueId: "lin-other",
        linearIdentifier: "PEN-1",
        linearUrl: "https://linear.app/penstock/issue/PEN-1",
        syncDirection: "bidirectional" as const,
        lastSyncAt: "2026-06-09T00:00:00.000Z",
        lastLinearStateType: "backlog",
        lastCommentSyncAt: null,
      };
      const linearCurrent = {
        id: "lin-current",
        identifier: "LUC-1",
        title: "Current company",
        description: null,
        state: { name: "Done", type: "completed" },
        priority: 2,
        url: "https://linear.app/lucitra/issue/LUC-1",
        assignee: null,
        labels: { nodes: [] },
        project: null,
        createdAt: "2026-06-09T00:00:00.000Z",
        updatedAt: "2026-06-09T00:00:00.000Z",
      };

      vi.mocked(listIssuesByIds).mockResolvedValueOnce([linearCurrent]);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${currentLink.paperclipIssueId}` },
        currentLink,
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${otherLink.paperclipIssueId}` },
        otherLink,
      );

      const result = await harness.performAction<{
        synced: number;
        errors: number;
        scanned: number;
        skippedOtherCompany: number;
        complete: boolean;
        nextOffset: number;
      }>(ACTION_KEYS.triggerSync, {}, { companyId: "comp-1" });

      expect(result).toMatchObject({
        synced: 1,
        errors: 0,
        scanned: 2,
        skippedOtherCompany: 1,
        complete: true,
        nextOffset: 0,
      });
      expect(listIssuesByIds).toHaveBeenCalledWith(
        expect.any(Function),
        "lin_token_123",
        ["lin-current"],
      );
      expect(syncModule.syncFromLinear).toHaveBeenCalledTimes(1);
      expect(syncModule.syncFromLinear).toHaveBeenCalledWith(harness.ctx, currentLink, linearCurrent);
    });

    it("bounds periodic linked issue sync and resumes from the stored cursor", async () => {
      const { listIssuesByIds, listProjects } = await import("../src/linear.js");
      const issueCount = 125;
      const makeLink = (index: number) => {
        const padded = String(index).padStart(3, "0");
        return {
          paperclipIssueId: `pc-${padded}`,
          paperclipCompanyId: "comp-1",
          linearIssueId: `lin-${padded}`,
          linearIdentifier: `LUC-${index + 1}`,
          linearUrl: `https://linear.app/lucitra/issue/LUC-${index + 1}`,
          syncDirection: "bidirectional" as const,
          lastSyncAt: "2026-06-09T00:00:00.000Z",
          lastLinearStateType: "started",
          lastCommentSyncAt: null,
        };
      };
      const makeLinearIssue = (id: string) => {
        const index = Number(id.slice("lin-".length));
        return {
          id,
          identifier: `LUC-${index + 1}`,
          title: `Linked ${index + 1}`,
          description: null,
          state: { name: "In Progress", type: "started" },
          priority: 3,
          url: `https://linear.app/lucitra/issue/LUC-${index + 1}`,
          assignee: null,
          labels: { nodes: [] },
          project: null,
          createdAt: "2026-06-09T00:00:00.000Z",
          updatedAt: "2026-06-09T00:00:00.000Z",
        };
      };

      vi.mocked(listIssuesByIds).mockImplementation(async (_fetch, _token, ids) => ids.map(makeLinearIssue));
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      for (let index = 0; index < issueCount; index++) {
        const link = makeLink(index);
        await harness.ctx.state.set(
          { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${link.paperclipIssueId}` },
          link,
        );
      }

      const first = await harness.performAction<{
        synced: number;
        errors: number;
        scanned: number;
        complete: boolean;
        nextOffset: number;
      }>(ACTION_KEYS.triggerSync);

      expect(first).toMatchObject({
        synced: 100,
        errors: 0,
        scanned: 100,
        complete: false,
        nextOffset: 100,
      });
      expect(syncModule.syncFromLinear).toHaveBeenCalledTimes(100);
      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.periodicLinkSyncOffset })).toBe(100);
      expect(listProjects).not.toHaveBeenCalled();

      const second = await harness.performAction<{
        synced: number;
        errors: number;
        scanned: number;
        complete: boolean;
        nextOffset: number;
      }>(ACTION_KEYS.triggerSync);

      expect(second).toMatchObject({
        synced: 25,
        errors: 0,
        scanned: 25,
        complete: true,
        nextOffset: 0,
      });
      expect(syncModule.syncFromLinear).toHaveBeenCalledTimes(125);
      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.periodicLinkSyncOffset })).toBe(0);
      expect(listProjects).toHaveBeenCalledTimes(1);
    });

    it("removes stale persisted links when the Linear issue is gone without skipping the shifted cursor", async () => {
      const { listIssuesByIds } = await import("../src/linear.js");
      const issueCount = 101;
      const makeLink = (index: number) => {
        const padded = String(index).padStart(3, "0");
        return {
          paperclipIssueId: `pc-${padded}`,
          paperclipCompanyId: "comp-1",
          linearIssueId: `lin-${padded}`,
          linearIdentifier: `LUC-${index + 1}`,
          linearUrl: `https://linear.app/lucitra/issue/LUC-${index + 1}`,
          syncDirection: "bidirectional" as const,
          lastSyncAt: "2026-06-09T00:00:00.000Z",
          lastLinearStateType: "started",
          lastCommentSyncAt: null,
        };
      };
      const makeLinearIssue = (id: string) => {
        const index = Number(id.slice("lin-".length));
        return {
          id,
          identifier: `LUC-${index + 1}`,
          title: `Linked ${index + 1}`,
          description: null,
          state: { name: "In Progress", type: "started" },
          priority: 3,
          url: `https://linear.app/lucitra/issue/LUC-${index + 1}`,
          assignee: null,
          labels: { nodes: [] },
          project: null,
          createdAt: "2026-06-09T00:00:00.000Z",
          updatedAt: "2026-06-09T00:00:00.000Z",
        };
      };

      vi.mocked(listIssuesByIds).mockImplementation(async (_fetch, _token, ids) => (
        ids.filter((id) => id !== "lin-000").map(makeLinearIssue)
      ));
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      for (let index = 0; index < issueCount; index++) {
        const link = makeLink(index);
        await harness.ctx.state.set(
          { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${link.paperclipIssueId}` },
          link,
        );
      }

      const result = await harness.performAction<{
        synced: number;
        errors: number;
        scanned: number;
        complete: boolean;
        nextOffset: number;
      }>(ACTION_KEYS.triggerSync);

      expect(result).toMatchObject({
        synced: 99,
        errors: 0,
        scanned: 100,
        complete: false,
        nextOffset: 99,
      });
      expect(syncModule.removeLink).toHaveBeenCalledWith(harness.ctx, "pc-000");
      expect(harness.getState({ scopeKind: "instance", stateKey: STATE_KEYS.periodicLinkSyncOffset })).toBe(99);
    });

    it("removes stale persisted links when the Paperclip issue is gone", async () => {
      const { listIssuesByIds } = await import("../src/linear.js");
      const link = {
        paperclipIssueId: "pc-missing",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-stale",
        linearIdentifier: "LUC-404",
        linearUrl: "https://linear.app/lucitra/issue/LUC-404",
        syncDirection: "bidirectional" as const,
        lastSyncAt: "2026-06-09T00:00:00.000Z",
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      };
      const linearIssue = {
        id: "lin-stale",
        identifier: "LUC-404",
        title: "Gone in Paperclip",
        description: null,
        state: { name: "In Progress", type: "started" },
        priority: 3,
        url: "https://linear.app/lucitra/issue/LUC-404",
        assignee: null,
        labels: { nodes: [] },
        project: null,
        createdAt: "2026-06-09T00:00:00.000Z",
        updatedAt: "2026-06-09T00:00:00.000Z",
      };

      vi.mocked(listIssuesByIds).mockResolvedValueOnce([linearIssue]);
      syncModule.syncFromLinear.mockRejectedValueOnce(new Error("Issue not found"));
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.linkPrefix}${link.paperclipIssueId}` },
        link,
      );

      await expect(harness.runJob(JOB_KEYS.periodicSync)).resolves.not.toThrow();

      expect(syncModule.removeLink).toHaveBeenCalledWith(harness.ctx, "pc-missing");
    });

    it("backs off project drift updates after invocation-scope denial", async () => {
      const { listProjects } = await import("../src/linear.js");
      vi.mocked(listProjects).mockResolvedValueOnce([
        {
          id: "lin-proj-1",
          name: "Project one",
          description: null,
          state: "started",
          url: "https://linear.app/lucitra/project/project-one",
        },
        {
          id: "lin-proj-2",
          name: "Project two",
          description: null,
          state: "planned",
          url: "https://linear.app/lucitra/project/project-two",
        },
      ]);
      syncModule.getProjectLinkByLinear.mockImplementation(async (_ctx: unknown, linearProjectId: string) => ({
        paperclipProjectId: linearProjectId === "lin-proj-1" ? "pc-proj-1" : "pc-proj-2",
        paperclipCompanyId: "comp-1",
        linearProjectId,
        linearProjectName: linearProjectId === "lin-proj-1" ? "Project one" : "Project two",
        lastLinearState: "planned",
        syncDirection: "bidirectional",
        lastSyncAt: "2026-06-09T00:00:00.000Z",
      }));
      syncModule.syncProjectFromLinear.mockResolvedValueOnce("unavailable");

      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      await expect(harness.runJob(JOB_KEYS.periodicSync)).resolves.not.toThrow();

      expect(syncModule.syncProjectFromLinear).toHaveBeenCalledTimes(1);
      expect(syncModule.getProjectLinkByLinear).toHaveBeenCalledTimes(2);
    });

    it("registers initial-import job", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );
      await expect(harness.runJob(JOB_KEYS.initialImport)).resolves.not.toThrow();
    });
  });

  // -----------------------------------------------------------------------
  // backfill-backlinks action
  // -----------------------------------------------------------------------

  describe("backfill-backlinks action", () => {
    it("pages mirrors and writes one back-link per linked issue, then completes", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      // Two mirrored issues on first page, empty array on second (sweep done).
      vi.spyOn(harness.ctx.issues, "list")
        .mockResolvedValueOnce([
          { id: "pcp-1", identifier: "BLO-1", title: "Issue one" },
          { id: "pcp-2", identifier: "BLO-2", title: "Issue two" },
        ] as never)
        .mockResolvedValueOnce([] as never);

      // Both issues have links in sync state.
      syncModule.getLink.mockImplementation(async (_ctx: unknown, id: string) => {
        const n = id === "pcp-1" ? 1 : id === "pcp-2" ? 2 : null;
        return n && {
          paperclipIssueId: id,
          paperclipCompanyId: "comp-1",
          linearIssueId: `lin-${n}`,
          linearIdentifier: `LIN-${n}`,
          linearUrl: `https://linear.app/t/LIN-${n}`,
          syncDirection: "bidirectional",
          lastSyncAt: new Date().toISOString(),
          lastLinearStateType: "started",
          lastCommentSyncAt: null,
        };
      });

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      const result = await harness.performAction<{ backfilled: number; done: boolean }>(
        ACTION_KEYS.backfillBackLinks,
        { companyId: "comp-1" },
      );

      expect(result.backfilled).toBe(2);
      expect(attachmentLinkURL).toHaveBeenCalledTimes(2);

      const calls = (attachmentLinkURL as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls[0]![2]).toMatchObject({ url: "https://paperclip.test/BLO/issues/BLO-1" });
      expect(calls[1]![2]).toMatchObject({ url: "https://paperclip.test/BLO/issues/BLO-2" });
    });

    it.each([
      { syncDirection: "bidirectional", refused: false, written: 1, skipped: 0 },
      { syncDirection: "linear-to-paperclip", refused: true, written: 0, skipped: 1 },
    ])("backfills Linear project external links from stored Paperclip project bindings ($syncDirection)", async ({ syncDirection, refused, written, skipped }) => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      harness.seed({
        companies: [
          {
            id: "comp-1",
            name: "Blockcast",
            issuePrefix: "BLO",
          } as never,
        ],
        projects: [
          {
            id: "pc-proj-1",
            companyId: "comp-1",
            urlKey: "cloud-service",
            name: "Cloud Service",
            description: "Paperclip project description",
            status: "active",
          } as never,
        ],
      });
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.projectLinkPrefix}pc-proj-1` },
        {
          paperclipProjectId: "pc-proj-1",
          paperclipCompanyId: "comp-1",
          linearProjectId: "lin-proj-1",
          linearProjectName: "Cloud Service",
          syncDirection,
          lastSyncAt: new Date().toISOString(),
          lastLinearState: "started",
        },
      );

      const { attachmentLinkURL, ensureProjectLink } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();
      (ensureProjectLink as ReturnType<typeof vi.fn>).mockClear();
      if (refused) vi.mocked(ensureProjectLink).mockRejectedValueOnce(new Error("no link API"));

      const result = await harness.performAction<{
        backfilled: number;
        issueBackfilled: number;
        projectBackfilled: number;
        projectSkipped: number;
        projectsDone: boolean;
      }>(
        ACTION_KEYS.backfillBackLinks,
        { companyId: "comp-1" },
      );

      expect(result.issueBackfilled).toBe(0);
      expect(result.projectBackfilled).toBe(written);
      expect(result.projectSkipped).toBe(skipped);
      expect(result.backfilled).toBe(written);
      expect(result.projectsDone).toBe(true);
      expect(attachmentLinkURL).not.toHaveBeenCalled();
      expect(ensureProjectLink).toHaveBeenCalledTimes(1);
      expect(ensureProjectLink).toHaveBeenCalledWith(
        expect.any(Function),
        "lin_token_123",
        {
          projectId: "lin-proj-1",
          url: "https://paperclip.test/BLO/projects/cloud-service",
          label: "Paperclip project",
          sortOrder: -100,
        },
      );
    });

    it("bounded + resumable: respects maxPerRun=1 and advances the offset cursor", async () => {
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      // Seed a non-zero starting offset to confirm resumability.
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: "backfill-backlink-offset" },
        5,
      );

      // Return one issue; the loop should stop after writing its back-link.
      vi.spyOn(harness.ctx.issues, "list").mockResolvedValueOnce([
        { id: "pcp-3", identifier: "BLO-3", title: "Issue three" },
      ] as never);

      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "pcp-3",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-3",
        linearIdentifier: "LIN-3",
        linearUrl: "https://linear.app/t/LIN-3",
        syncDirection: "bidirectional",
        lastSyncAt: new Date().toISOString(),
        lastLinearStateType: "started",
        lastCommentSyncAt: null,
      });

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      const result = await harness.performAction<{ backfilled: number; offset: number }>(
        ACTION_KEYS.backfillBackLinks,
        { companyId: "comp-1", maxPerRun: 1 },
      );

      // Exactly one back-link written.
      expect(result.backfilled).toBe(1);
      expect(attachmentLinkURL).toHaveBeenCalledTimes(1);

      // Offset advanced from 5 to 6 (started at 5, scanned 1 issue).
      expect(result.offset).toBe(6);
      // Persisted cursor matches returned offset.
      expect(
        harness.getState({ scopeKind: "instance", stateKey: "backfill-backlink-offset" }),
      ).toBe(6);
    });

    it("returns immediately with done=true when paperclipBaseUrl is explicitly empty", async () => {
      harness.setConfig({ paperclipBaseUrl: "" });
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      const result = await harness.performAction<{ backfilled: number; done: boolean; note: string }>(
        ACTION_KEYS.backfillBackLinks,
        { companyId: "comp-1" },
      );

      expect(result.backfilled).toBe(0);
      expect(result.done).toBe(true);
      expect(result.note).toContain("paperclipBaseUrl not set");
      expect(attachmentLinkURL).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // BLO-2350: webhook-imported Linear issues must inherit projectId
  // -----------------------------------------------------------------------

  describe("BLO-2350: webhook import resolves projectId", () => {
    it("uses the linked Paperclip project when the Linear issue has a mapped project", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      // Mock the project link lookup: Linear project lin-proj-mapped is
      // linked to Paperclip project pap-proj-1.
      syncModule.getProjectLinkByLinear.mockImplementation(
        async (_ctx: unknown, linearProjectId: string) => {
          if (linearProjectId === "lin-proj-mapped") {
            return {
              paperclipProjectId: "pap-proj-1",
              paperclipCompanyId: "comp-1",
              linearProjectId,
              linearProjectName: "Mapped Project",
              syncDirection: "bidirectional",
              lastSyncAt: new Date().toISOString(),
              lastLinearState: "started",
            };
          }
          return null;
        },
      );

      const createSpy = vi.spyOn(harness.ctx.issues, "create");

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-iss-with-proj",
            identifier: "LUC-101",
            title: "Issue with mapped project",
            description: "Body",
            priority: 3,
            state: { type: "started", name: "In Progress" },
            project: { id: "lin-proj-mapped", name: "Mapped Project" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req",
      });

      expect(createSpy).toHaveBeenCalledOnce();
      const createInput = createSpy.mock.calls[0]![0];
      expect(createInput.projectId).toBe("pap-proj-1");
      expect(createInput.projectId).not.toBeNull();
    });

    it("falls back to defaultProjectId when the Linear issue has no project", async () => {
      harness.setConfig({
        linearClientId: "client-id-123",
        linearClientSecret: "client-secret-456",
        teamId: "team-1",
        defaultProjectId: "pap-proj-default",
        syncComments: true,
        syncDirection: "bidirectional",
        disableLinearOriginatedCreates: false,
      });

      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const createSpy = vi.spyOn(harness.ctx.issues, "create");

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-iss-no-proj",
            identifier: "LUC-102",
            title: "Issue with no project",
            priority: 3,
            state: { type: "backlog", name: "Backlog" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req",
      });

      expect(createSpy).toHaveBeenCalledOnce();
      const createInput = createSpy.mock.calls[0]![0];
      expect(createInput.projectId).toBe("pap-proj-default");
    });

    it("leaves projectId unset when no link and no defaultProjectId (with warn)", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      const createSpy = vi.spyOn(harness.ctx.issues, "create");

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "create",
          data: {
            id: "lin-iss-unmapped",
            identifier: "LUC-103",
            title: "Issue with unmapped project",
            priority: 3,
            state: { type: "backlog", name: "Backlog" },
            project: { id: "lin-proj-unknown", name: "Unknown" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-req",
      });

      expect(createSpy).toHaveBeenCalledOnce();
      const createInput = createSpy.mock.calls[0]![0];
      expect(createInput.projectId).toBeUndefined();
      expect(
        harness.logs.some(
          (l) => l.level === "warn" && l.message.includes("no projectId resolved"),
        ),
      ).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Tool: mark-duplicate
  // -----------------------------------------------------------------------

  describe("tool: mark-duplicate", () => {
    it("happy path: marks dupe as duplicate of keeper", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const { getIssueByIdentifier, markDuplicate, parseLinearIssueRef } = await import("../src/linear.js");

      (parseLinearIssueRef as ReturnType<typeof vi.fn>).mockImplementation((ref: string) => {
        if (ref === "BLO-1184") return { identifier: "BLO-1184" };
        if (ref === "BLO-2167") return { identifier: "BLO-2167" };
        return null;
      });

      (getIssueByIdentifier as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ id: "lin-dupe", identifier: "BLO-1184", title: "Dupe", state: { type: "cancelled" }, url: "https://linear.app/t/BLO-1184" })
        .mockResolvedValueOnce({ id: "lin-keep", identifier: "BLO-2167", title: "Keeper", state: { type: "started" }, url: "https://linear.app/t/BLO-2167" });

      (markDuplicate as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        issueRelationId: "rel-1",
        alreadyRelated: false,
      });

      const result = await harness.executeTool(TOOL_NAMES.markDuplicate, {
        dupeRef: "BLO-1184",
        keeperRef: "BLO-2167",
      });

      expect(markDuplicate).toHaveBeenCalledWith(
        expect.any(Function),
        "lin_token_123",
        "lin-dupe",
        "lin-keep",
      );
      expect(result.content).toContain("Marked BLO-1184 as duplicate of BLO-2167");
      expect((result.data as any).success).toBe(true);
      expect((result.data as any).dupe).toBe("BLO-1184");
      expect((result.data as any).keeper).toBe("BLO-2167");
    });

    it("unresolved ref: returns error and does not call markDuplicate when dupe not found", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const { getIssueByIdentifier, markDuplicate, parseLinearIssueRef } = await import("../src/linear.js");

      (parseLinearIssueRef as ReturnType<typeof vi.fn>).mockImplementation((ref: string) => {
        if (ref === "BLO-9999") return { identifier: "BLO-9999" };
        if (ref === "BLO-2167") return { identifier: "BLO-2167" };
        return null;
      });

      // dupe lookup returns null (not found)
      (getIssueByIdentifier as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);

      (markDuplicate as ReturnType<typeof vi.fn>).mockClear();

      const result = await harness.executeTool(TOOL_NAMES.markDuplicate, {
        dupeRef: "BLO-9999",
        keeperRef: "BLO-2167",
      });

      expect((result.data as any).error).toBeTruthy();
      expect(markDuplicate).not.toHaveBeenCalled();
    });

    it("success=false: surfaces the not-created warning without throwing", async () => {
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );

      const { getIssueByIdentifier, markDuplicate, parseLinearIssueRef } = await import("../src/linear.js");

      (parseLinearIssueRef as ReturnType<typeof vi.fn>).mockImplementation((ref: string) => {
        if (ref === "BLO-1184") return { identifier: "BLO-1184" };
        if (ref === "BLO-2167") return { identifier: "BLO-2167" };
        return null;
      });

      (getIssueByIdentifier as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ id: "lin-dupe", identifier: "BLO-1184", title: "Dupe", state: { type: "cancelled" }, url: "https://linear.app/t/BLO-1184" })
        .mockResolvedValueOnce({ id: "lin-keep", identifier: "BLO-2167", title: "Keeper", state: { type: "started" }, url: "https://linear.app/t/BLO-2167" });

      // Linear returned success=false without throwing (and not already related).
      (markDuplicate as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: false,
        issueRelationId: null,
        alreadyRelated: false,
      });

      const result = await harness.executeTool(TOOL_NAMES.markDuplicate, {
        dupeRef: "BLO-1184",
        keeperRef: "BLO-2167",
      });

      expect(result.content).toContain("success=false");
      expect(result.content).toContain("BLO-1184");
      expect(result.content).toContain("BLO-2167");
      expect((result.data as any).success).toBe(false);
      expect((result.data as any).alreadyRelated).toBe(false);
      expect((result.data as any).dupe).toBe("BLO-1184");
      expect((result.data as any).keeper).toBe("BLO-2167");
    });
  });

  // -----------------------------------------------------------------------
  // webhook Issue.update: Paperclip back-link
  // -----------------------------------------------------------------------

  describe("webhook Issue.update: Paperclip back-link", () => {
    it("fires attachmentLinkURL on update when paperclipBaseUrl is set and the issue is linked", async () => {
      // Build a fresh harness with paperclipBaseUrl so the back-link path triggers.
      harness = createTestHarness({
        manifest,
        config: {
          linearClientId: "client-id-123",
          linearClientSecret: "client-secret-456",
          teamId: "team-1",
          syncComments: true,
          syncDirection: "bidirectional",
          paperclipBaseUrl: "https://paperclip.test",
          linearBacklinkBestEffort: true,
        },
      });
      await plugin.definition.setup(harness.ctx);
      await connectAsOwner(harness);
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_123",
      );
      await harness.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-1",
      );

      // Seed an existing link so getLinkByLinear resolves for this update event.
      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: "pcp-iss-1",
        paperclipCompanyId: "comp-1",
        linearIssueId: "lin-update-bl-1",
        linearIdentifier: "LUC-200",
        linearUrl: "https://linear.app/lucitra/issue/LUC-200",
        syncDirection: "bidirectional",
        lastLinearStateType: "started",
      });

      // Mock ctx.issues.get to return the Paperclip mirror's identifier + title.
      vi.spyOn(harness.ctx.issues, "get").mockResolvedValue({
        id: "pcp-iss-1",
        identifier: "LUC-1001",
        title: "Test issue",
      } as never);

      // Stub update so the extra-fields patch branch doesn't throw.
      vi.spyOn(harness.ctx.issues, "update").mockResolvedValue(undefined as never);

      // syncFromLinear is already a no-op mock; nothing extra needed.

      const { attachmentLinkURL } = await import("../src/linear.js");
      (attachmentLinkURL as ReturnType<typeof vi.fn>).mockClear();

      await deliverSigned({
        endpointKey: "linear-events",
        parsedBody: {
          type: "Issue",
          action: "update",
          data: {
            id: "lin-update-bl-1",
            identifier: "LUC-200",
            title: "Updated title",
            state: { type: "started", name: "In Progress" },
          },
        },
        headers: {},
        rawBody: "",
        requestId: "test-webhook-update-backlink",
      });

      expect(attachmentLinkURL).toHaveBeenCalledOnce();
      const callArg = (attachmentLinkURL as ReturnType<typeof vi.fn>).mock.calls[0]![2];
      expect(callArg.url).toBe("https://paperclip.test/LUC/issues/LUC-1001");
    });
  });

  // ---------------------------------------------------------------------------
  // reconcile-milestones — Phase 1.5: Linear→PC issue-membership backfill
  // ---------------------------------------------------------------------------
  describe("reconcile-milestones phase 1.5 (Linear→PC issue membership)", () => {
    async function seedReconcileEnv(h: TestHarness) {
      await h.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.oauthToken },
        "lin_token_reconcile",
      );
      await h.ctx.state.set(
        { scopeKind: "instance", stateKey: STATE_KEYS.companyId },
        "comp-reconcile",
      );
      // A project link: lin-proj-A ↔ pc-proj-A (needed for Phase 1 / Phase 2 iteration)
      await h.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.projectLinkPrefix}pc-proj-A` },
        {
          paperclipCompanyId: "comp-reconcile",
          paperclipProjectId: "pc-proj-A",
          linearProjectId: "lin-proj-A",
          linearProjectName: "Project A",
          syncDirection: "bidirectional",
          lastSyncAt: new Date().toISOString(),
        },
      );
    }

    async function seedMilestoneLink(h: TestHarness, opts: {
      pcMilestoneId: string;
      linearMilestoneId: string;
      name: string;
      pcProjectId: string;
    }) {
      await h.ctx.state.set(
        { scopeKind: "instance", stateKey: `${STATE_KEYS.milestoneLinkPrefix}${opts.pcMilestoneId}` },
        {
          paperclipMilestoneId: opts.pcMilestoneId,
          paperclipCompanyId: "comp-reconcile",
          paperclipProjectId: opts.pcProjectId,
          linearMilestoneId: opts.linearMilestoneId,
          linearMilestoneName: opts.name,
          lastSyncAt: new Date().toISOString(),
        },
      );
    }

    it("stamps milestoneId on a PC issue whose Linear mirror is attached to a mapped milestone", async () => {
      await seedReconcileEnv(harness);
      await seedMilestoneLink(harness, { pcMilestoneId: "pc-ms-1", linearMilestoneId: "lin-ms-1", name: "M1", pcProjectId: "pc-proj-A" });

      const { listIssuesByMilestone, listProjectMilestones } = await import("../src/linear.js");
      (listProjectMilestones as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (listIssuesByMilestone as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        issues: [{ id: "lin-iss-1", identifier: "LUC-1" }],
        hasNextPage: false,
        endCursor: null,
      });

      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: "pc-iss-1",
        paperclipCompanyId: "comp-reconcile",
        linearIssueId: "lin-iss-1",
        linearIdentifier: "LUC-1",
        linearUrl: "https://linear.app/t/LUC-1",
        syncDirection: "bidirectional",
        lastSyncAt: "2020-01-01T00:00:00.000Z",
        lastLinearStateType: "unstarted",
        lastCommentSyncAt: null,
      });

      harness.seed({
        issues: [
          {
            id: "pc-iss-1",
            companyId: "comp-reconcile",
            projectId: "pc-proj-A",
            title: "T",
            status: "todo",
            priority: "low",
            milestoneId: null,
            assigneeAgentId: null,
            assigneeUserId: null,
          } as never,
        ],
      });

      const update = vi.spyOn(harness.ctx.issues, "update");

      const result = await harness.performAction<{ membershipBackfilled: number }>(
        ACTION_KEYS.reconcileMilestones,
        { companyId: "comp-reconcile" },
      );

      expect(result.membershipBackfilled).toBe(1);
      expect(update).toHaveBeenCalledWith(
        "pc-iss-1",
        expect.objectContaining({ milestoneId: "pc-ms-1" }),
        "comp-reconcile",
      );
    });

    it("stamps on steady state (0 imports this run) — the regression proof", async () => {
      // This is the exact scenario that was broken: milestoneLink exists from a prior run,
      // no milestones are imported this run, but an issue needs stamping.
      await seedReconcileEnv(harness);
      await seedMilestoneLink(harness, { pcMilestoneId: "pc-ms-ss", linearMilestoneId: "lin-ms-ss", name: "Steady", pcProjectId: "pc-proj-A" });

      const { listIssuesByMilestone, listProjectMilestones } = await import("../src/linear.js");
      // Phase 1 returns no new milestones (steady state)
      (listProjectMilestones as ReturnType<typeof vi.fn>).mockResolvedValue([
        { id: "lin-ms-ss", name: "Steady", description: null, targetDate: null },
      ]);
      // Phase 1.5 uses listIssuesByMilestone directly by milestone ID
      (listIssuesByMilestone as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        issues: [{ id: "lin-iss-ss", identifier: "LUC-SS" }],
        hasNextPage: false,
        endCursor: null,
      });

      // getMilestoneLinkByLinear is used by Phase 1 only; Phase 1.5 reads state directly.
      syncModule.getMilestoneLinkByLinear.mockResolvedValue({
        paperclipMilestoneId: "pc-ms-ss",
        paperclipCompanyId: "comp-reconcile",
        paperclipProjectId: "pc-proj-A",
        linearMilestoneId: "lin-ms-ss",
        linearMilestoneName: "Steady",
        lastSyncAt: "2020-01-01T00:00:00.000Z",
      });

      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: "pc-iss-ss",
        paperclipCompanyId: "comp-reconcile",
        linearIssueId: "lin-iss-ss",
        linearIdentifier: "LUC-SS",
        linearUrl: "https://linear.app/t/LUC-SS",
        syncDirection: "bidirectional",
        lastSyncAt: "2020-01-01T00:00:00.000Z",
        lastLinearStateType: "unstarted",
        lastCommentSyncAt: null,
      });

      harness.seed({
        issues: [
          {
            id: "pc-iss-ss",
            companyId: "comp-reconcile",
            projectId: "pc-proj-A",
            title: "Steady-state issue",
            status: "todo",
            priority: "low",
            milestoneId: null, // null despite Linear attachment — the bug scenario
            assigneeAgentId: null,
            assigneeUserId: null,
          } as never,
        ],
      });

      const update = vi.spyOn(harness.ctx.issues, "update");

      const result = await harness.performAction<{ membershipBackfilled: number; imported: number }>(
        ACTION_KEYS.reconcileMilestones,
        { companyId: "comp-reconcile" },
      );

      expect(result.imported).toBe(0); // steady state: nothing new imported
      expect(result.membershipBackfilled).toBe(1); // but Phase 1.5 self-heals it
      expect(update).toHaveBeenCalledWith(
        "pc-iss-ss",
        expect.objectContaining({ milestoneId: "pc-ms-ss" }),
        "comp-reconcile",
      );
    });

    it("skips an issue whose Linear mirror has no PC link", async () => {
      await seedReconcileEnv(harness);
      await seedMilestoneLink(harness, { pcMilestoneId: "pc-ms-1", linearMilestoneId: "lin-ms-1", name: "M1", pcProjectId: "pc-proj-A" });

      const { listIssuesByMilestone, listProjectMilestones } = await import("../src/linear.js");
      (listProjectMilestones as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (listIssuesByMilestone as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        issues: [{ id: "lin-iss-2", identifier: "LUC-2" }],
        hasNextPage: false,
        endCursor: null,
      });

      syncModule.getLinkByLinear.mockResolvedValue(null); // no PC link

      const update = vi.spyOn(harness.ctx.issues, "update");

      const result = await harness.performAction<{ membershipBackfilled: number }>(
        ACTION_KEYS.reconcileMilestones,
        { companyId: "comp-reconcile" },
      );

      expect(result.membershipBackfilled).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    it("stamps milestoneId via host-link fallback when reverse plugin state key is missing (BLO-11742)", async () => {
      await seedReconcileEnv(harness);
      await seedMilestoneLink(harness, { pcMilestoneId: "pc-ms-hl", linearMilestoneId: "lin-ms-hl", name: "HL", pcProjectId: "pc-proj-A" });

      const { listIssuesByMilestone, listProjectMilestones } = await import("../src/linear.js");
      (listProjectMilestones as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (listIssuesByMilestone as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        issues: [{ id: "lin-iss-hl", identifier: "LUC-HL" }],
        hasNextPage: false,
        endCursor: null,
      });

      // Reverse key missing (host allocator path or broken pre-BLO-11247 run)
      syncModule.getLinkByLinear.mockResolvedValueOnce(null);
      // Forward link is intact
      syncModule.getLink.mockResolvedValueOnce({
        paperclipIssueId: "pc-iss-hl",
        paperclipCompanyId: "comp-reconcile",
        linearIssueId: "lin-iss-hl",
        linearIdentifier: "LUC-HL",
        linearUrl: "https://linear.app/t/LUC-HL",
        syncDirection: "bidirectional",
        lastSyncAt: "2020-01-01T00:00:00.000Z",
        lastLinearStateType: "unstarted",
        lastCommentSyncAt: null,
      });

      harness.seed({
        issues: [
          {
            id: "pc-iss-hl",
            companyId: "comp-reconcile",
            projectId: "pc-proj-A",
            title: "Host-linked issue",
            status: "todo",
            priority: "low",
            milestoneId: null,
            assigneeAgentId: null,
            assigneeUserId: null,
          } as never,
        ],
        linearIssueLinks: [
          {
            companyId: "comp-reconcile",
            linearIssueId: "lin-iss-hl",
            paperclipIssueId: "pc-iss-hl",
          },
        ],
      });

      const update = vi.spyOn(harness.ctx.issues, "update");

      const result = await harness.performAction<{ membershipBackfilled: number }>(
        ACTION_KEYS.reconcileMilestones,
        { companyId: "comp-reconcile" },
      );

      expect(result.membershipBackfilled).toBe(1);
      expect(syncModule.repairReverseLink).toHaveBeenCalledOnce();
      expect(update).toHaveBeenCalledWith(
        "pc-iss-hl",
        expect.objectContaining({ milestoneId: "pc-ms-hl" }),
        "comp-reconcile",
      );
    });

    it("leaves milestoneId unchanged when it is already set on the PC issue", async () => {
      await seedReconcileEnv(harness);
      await seedMilestoneLink(harness, { pcMilestoneId: "pc-ms-1", linearMilestoneId: "lin-ms-1", name: "M1", pcProjectId: "pc-proj-A" });

      const { listIssuesByMilestone, listProjectMilestones } = await import("../src/linear.js");
      (listProjectMilestones as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (listIssuesByMilestone as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        issues: [{ id: "lin-iss-3", identifier: "LUC-3" }],
        hasNextPage: false,
        endCursor: null,
      });

      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: "pc-iss-3",
        paperclipCompanyId: "comp-reconcile",
        linearIssueId: "lin-iss-3",
        linearIdentifier: "LUC-3",
        linearUrl: "https://linear.app/t/LUC-3",
        syncDirection: "bidirectional",
        lastSyncAt: "2020-01-01T00:00:00.000Z",
        lastLinearStateType: "unstarted",
        lastCommentSyncAt: null,
      });

      harness.seed({
        issues: [
          {
            id: "pc-iss-3",
            companyId: "comp-reconcile",
            projectId: "pc-proj-A",
            title: "T",
            status: "todo",
            priority: "low",
            milestoneId: "pc-ms-1", // already set
            assigneeAgentId: null,
            assigneeUserId: null,
          } as never,
        ],
      });

      const update = vi.spyOn(harness.ctx.issues, "update");

      const result = await harness.performAction<{ membershipBackfilled: number }>(
        ACTION_KEYS.reconcileMilestones,
        { companyId: "comp-reconcile" },
      );

      expect(result.membershipBackfilled).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    it("paginates across multiple pages and stamps issues on each page", async () => {
      await seedReconcileEnv(harness);
      await seedMilestoneLink(harness, { pcMilestoneId: "pc-ms-1", linearMilestoneId: "lin-ms-1", name: "M1", pcProjectId: "pc-proj-A" });

      const { listIssuesByMilestone, listProjectMilestones } = await import("../src/linear.js");
      (listProjectMilestones as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      // Page 1: hasNextPage=true
      (listIssuesByMilestone as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        issues: [{ id: "lin-iss-p1", identifier: "LUC-P1" }],
        hasNextPage: true,
        endCursor: "cursor-1",
      });
      // Page 2: hasNextPage=false
      (listIssuesByMilestone as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        issues: [{ id: "lin-iss-p2", identifier: "LUC-P2" }],
        hasNextPage: false,
        endCursor: null,
      });

      syncModule.getLinkByLinear
        .mockResolvedValueOnce({
          paperclipIssueId: "pc-iss-p1",
          paperclipCompanyId: "comp-reconcile",
          linearIssueId: "lin-iss-p1",
          linearIdentifier: "LUC-P1",
          linearUrl: "https://linear.app/t/LUC-P1",
          syncDirection: "bidirectional",
          lastSyncAt: "2020-01-01T00:00:00.000Z",
          lastLinearStateType: "unstarted",
          lastCommentSyncAt: null,
        })
        .mockResolvedValueOnce({
          paperclipIssueId: "pc-iss-p2",
          paperclipCompanyId: "comp-reconcile",
          linearIssueId: "lin-iss-p2",
          linearIdentifier: "LUC-P2",
          linearUrl: "https://linear.app/t/LUC-P2",
          syncDirection: "bidirectional",
          lastSyncAt: "2020-01-01T00:00:00.000Z",
          lastLinearStateType: "unstarted",
          lastCommentSyncAt: null,
        });

      harness.seed({
        issues: [
          { id: "pc-iss-p1", companyId: "comp-reconcile", projectId: "pc-proj-A", title: "P1", status: "todo", priority: "low", milestoneId: null, assigneeAgentId: null, assigneeUserId: null } as never,
          { id: "pc-iss-p2", companyId: "comp-reconcile", projectId: "pc-proj-A", title: "P2", status: "todo", priority: "low", milestoneId: null, assigneeAgentId: null, assigneeUserId: null } as never,
        ],
      });

      const result = await harness.performAction<{ membershipBackfilled: number }>(
        ACTION_KEYS.reconcileMilestones,
        { companyId: "comp-reconcile" },
      );

      expect(result.membershipBackfilled).toBe(2);
      // Verify cursor was passed on second call
      expect(listIssuesByMilestone).toHaveBeenCalledTimes(2);
      expect((listIssuesByMilestone as ReturnType<typeof vi.fn>).mock.calls[1][3]).toBe("cursor-1");
    });

    it("skips update and increments membershipSkipped when PC issue is in a different project than the milestone link", async () => {
      await seedReconcileEnv(harness);
      // Milestone link declares pc-proj-A as its project
      await seedMilestoneLink(harness, { pcMilestoneId: "pc-ms-x", linearMilestoneId: "lin-ms-x", name: "MX", pcProjectId: "pc-proj-A" });

      const { listIssuesByMilestone, listProjectMilestones } = await import("../src/linear.js");
      (listProjectMilestones as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (listIssuesByMilestone as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        issues: [{ id: "lin-iss-x", identifier: "LUC-X" }],
        hasNextPage: false,
        endCursor: null,
      });

      syncModule.getLinkByLinear.mockResolvedValueOnce({
        paperclipIssueId: "pc-iss-x",
        paperclipCompanyId: "comp-reconcile",
        linearIssueId: "lin-iss-x",
        linearIdentifier: "LUC-X",
        linearUrl: "https://linear.app/t/LUC-X",
        syncDirection: "bidirectional",
        lastSyncAt: "2020-01-01T00:00:00.000Z",
        lastLinearStateType: "unstarted",
        lastCommentSyncAt: null,
      });

      // PC issue belongs to pc-proj-B — mismatches the milestone link's pc-proj-A
      harness.seed({
        issues: [
          {
            id: "pc-iss-x",
            companyId: "comp-reconcile",
            projectId: "pc-proj-B",
            title: "Cross-project issue",
            status: "todo",
            priority: "low",
            milestoneId: null,
            assigneeAgentId: null,
            assigneeUserId: null,
          } as never,
        ],
      });

      const update = vi.spyOn(harness.ctx.issues, "update");

      const result = await harness.performAction<{ membershipBackfilled: number; membershipSkipped: number }>(
        ACTION_KEYS.reconcileMilestones,
        { companyId: "comp-reconcile" },
      );

      expect(result.membershipBackfilled).toBe(0);
      expect(result.membershipSkipped).toBeGreaterThanOrEqual(1);
      expect(update).not.toHaveBeenCalled();
    });

    it("phase 1 links to an existing PC milestone by name instead of creating a duplicate (BLO-11742)", async () => {
      // Scenario: a PC milestone was created by title-backfill but never got a MilestoneLink.
      // Phase 1 encounters the corresponding Linear milestone, finds no MilestoneLink via
      // getMilestoneLinkByLinear, but MUST NOT create a duplicate — it should bind to the
      // existing PC milestone by name.
      await seedReconcileEnv(harness);
      harness.seed({
        milestones: [
          {
            id: "pc-ms-legacy",
            companyId: "comp-reconcile",
            projectId: "pc-proj-A",
            name: "Tokeneconomics + supply dashboard",
          } as never,
        ],
      });

      const { listProjectMilestones } = await import("../src/linear.js");
      // Phase 1: Linear project has one milestone matching the existing PC milestone name.
      (listProjectMilestones as ReturnType<typeof vi.fn>).mockResolvedValue([
        { id: "lin-ms-legacy", name: "Tokeneconomics + supply dashboard", description: null, targetDate: null },
      ]);
      // getMilestoneLinkByLinear returns null — no binding exists yet.
      syncModule.getMilestoneLinkByLinear.mockResolvedValue(null);

      const createMilestoneSpy = vi.spyOn(harness.ctx.milestones, "create");

      const result = await harness.performAction<{
        reconciled: number;
        imported: number;
      }>(ACTION_KEYS.reconcileMilestones, { companyId: "comp-reconcile" });

      // Phase 1 must NOT have created a duplicate PC milestone.
      expect(createMilestoneSpy).not.toHaveBeenCalled();
      // The binding counts as a reconcile, not an import.
      expect(result.imported).toBe(0);
      expect(result.reconciled).toBeGreaterThanOrEqual(1);
      // The MilestoneLink must point to the pre-existing PC milestone.
      expect(syncModule.createMilestoneLink).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          paperclipMilestoneId: "pc-ms-legacy",
          linearMilestoneId: "lin-ms-legacy",
        }),
      );
    });
  });
});
