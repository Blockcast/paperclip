import { describe, it, expect, vi } from "vitest";
import {
  attachmentLinkURL,
  createIssue,
  createIssueLabel,
  createTeam,
  ensureProjectLink,
  getTeams,
  isRateLimitError,
  listIssueLabels,
  listIssuesByIds,
  listOpenIssues,
  listProjectLabels,
  markDuplicate,
  registerWebhook,
} from "../src/linear.js";

// gql() (linear.ts:222) calls fetch(LINEAR_API, {..., body: JSON.stringify({query, variables})}),
// checks res.ok, then res.json() -> { data, errors }. Mock that contract.
function mockFetch(jsonResponses: unknown[]) {
  const fn = vi.fn();
  for (const r of jsonResponses) {
    fn.mockResolvedValueOnce({ ok: true, json: async () => r });
  }
  return fn as unknown as typeof fetch;
}

describe("isRateLimitError", () => {
  it("detects Linear quota failures from HTTP and GraphQL error text", () => {
    expect(isRateLimitError(new Error("Linear API error: 400 {\"extensions\":{\"code\":\"RATELIMITED\"}}"))).toBe(true);
    expect(isRateLimitError(new Error("Linear GraphQL error: Rate limit exceeded"))).toBe(true);
    expect(isRateLimitError(new Error("Linear API error: 500 boom"))).toBe(false);
  });
});

describe("registerWebhook", () => {
  const onePage = { hasNextPage: false, endCursor: null };
  const url = "https://pc.example/api/plugins/paperclip-plugin-linear/webhooks/linear";
  const hook = (id: string, hookUrl: string, teamId: string) =>
    ({ id, url: hookUrl, label: "Paperclip Sync (auto)", enabled: true, allPublicTeams: false, team: { id: teamId } });
  const bodies = (fetch: typeof globalThis.fetch) =>
    vi.mocked(fetch).mock.calls.map((c) => JSON.parse(c[1]!.body as string));
  const team = (visibility = "public") => ({ data: { team: { visibility } } });

  it("creates for a new team, then deletes only this plugin's old webhook", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [
        hook("server-hook", "https://pc.example/api/auth/linear/webhook", "team-old"),
        hook("plugin-hook", url, "team-old"),
      ] } } },
      team(),
      { data: { webhookCreate: { webhook: { id: "new-hook", enabled: true } } } },
      { data: { webhookDelete: { success: true } } },
    ]);

    await expect(registerWebhook(fetch, "tok", { url, teamId: "team-new" })).resolves.toMatchObject({ id: "new-hook" });

    const calls = bodies(fetch);
    expect(calls).toHaveLength(4);
    expect(calls[2].variables.input.teamId).toBe("team-new");
    expect(calls[3].variables).toEqual({ id: "plugin-hook" });
  });

  it.each(["private", "restricted"])("keeps an all-public webhook beside the hook of a %s team", async (visibility) => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [{ ...hook("all-public", url, "x"), allPublicTeams: true, team: null }] } } },
      team(visibility),
      { data: { webhookCreate: { webhook: { id: "new-hook", enabled: true } } } },
      { data: { webhookUpdate: { webhook: { id: "all-public", enabled: true } } } },
    ]);

    await expect(registerWebhook(fetch, "tok", { url, teamId: "team-hidden", secret: "s2" })).resolves.toMatchObject({ id: "new-hook" });

    const calls = bodies(fetch);
    expect(calls).toHaveLength(4);
    expect(calls[2].variables.input.teamId).toBe("team-hidden");
    expect(calls[3].query).toContain("webhookUpdate");
    expect(calls[3].variables).toMatchObject({ id: "all-public", input: { secret: "s2" } });
  });

  it("still refreshes the all-public hook, and deletes nothing, when the team ID no longer resolves", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [
        { ...hook("all-public", url, "x"), allPublicTeams: true, team: null },
        hook("plugin-hook", url, "team-old"),
      ] } } },
      { errors: [{ message: "Entity not found: Team" }] },
      { data: { webhookUpdate: { webhook: { id: "all-public", enabled: true } } } },
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
    ]);

    const logger = { info: vi.fn(), warn: vi.fn() };

    await expect(registerWebhook(fetch, "tok", { url, teamId: "gone", logger })).resolves.toMatchObject({ id: "all-public" });

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("gone was not found; no stale webhooks"));
  });

  it("refreshes every labelled hook at this URL, on any team, when the team ID no longer resolves", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [hook("first", url, "team-old"), hook("second", url, "team-older")] } } },
      { errors: [{ message: "Entity not found: Team" }] },
      { data: { webhookUpdate: { webhook: { id: "first", enabled: true } } } },
      { data: { webhookUpdate: { webhook: { id: "second", enabled: true } } } },
    ]);

    await expect(registerWebhook(fetch, "tok", { url, teamId: "gone", secret: "s2" })).resolves.toMatchObject({ id: "first" });

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(bodies(fetch).slice(2).map((b) => [b.variables.id, b.variables.input.secret])).toEqual([["first", "s2"], ["second", "s2"]]);
  });

  it("does not take the server tunnel's hook by its shared label", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [hook("server-hook", "https://x.trycloudflare.com/api/auth/linear/webhook", "team-new")] } } },
      team(),
      { data: { webhookCreate: { webhook: { id: "new-hook", enabled: true } } } },
    ]);

    await expect(registerWebhook(fetch, "tok", { url, teamId: "team-new" })).resolves.toMatchObject({ id: "new-hook" });
  });

  it("names, but never moves, an all-public hook on another URL", async () => {
    const otherUrl = url.replace("pc.example", "staging.example");
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [
        { ...hook("other-public", otherUrl, "x"), allPublicTeams: true, team: null },
        hook("plugin-hook", url, "team-hidden"),
      ] } } },
      team("private"),
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
    ]);
    const logger = { info: vi.fn(), warn: vi.fn() };

    await registerWebhook(fetch, "tok", { url, teamId: "team-hidden", logger });

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`other-public points at ${otherUrl}`));
  });

  it("keeps only one of two all-public hooks at this URL beside a private team's hook", async () => {
    const allPublic = (id: string) => ({ ...hook(id, url, "x"), allPublicTeams: true, team: null });
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [allPublic("first"), allPublic("second"), hook("plugin-hook", url, "team-hidden")] } } },
      team("private"),
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
      { data: { webhookUpdate: { webhook: { id: "first", enabled: true } } } },
      { data: { webhookDelete: { success: true } } },
    ]);

    await registerWebhook(fetch, "tok", { url, teamId: "team-hidden" });

    expect(fetch).toHaveBeenCalledTimes(5);
    expect(bodies(fetch)[4].variables).toEqual({ id: "second" });
  });

  it("rejects when the kept all-public hook cannot be updated, after removing stale copies", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [
        { ...hook("all-public", url, "x"), allPublicTeams: true, team: null },
        hook("plugin-hook", url, "team-hidden"),
        hook("stale", url, "team-old"),
      ] } } },
      team("private"),
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
      { errors: [{ message: "boom" }] },
      { data: { webhookDelete: { success: true } } },
    ]);

    await expect(registerWebhook(fetch, "tok", { url, teamId: "team-hidden" })).rejects.toThrow(/all-public at .*boom/);

    expect(bodies(fetch)[4].variables).toEqual({ id: "stale" });
  });

  it("updates the second all-public copy when the first cannot be, and deletes the failed one", async () => {
    const allPublic = (id: string) => ({ ...hook(id, url, "x"), allPublicTeams: true, team: null });
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [allPublic("first"), allPublic("second"), hook("plugin-hook", url, "team-hidden")] } } },
      team("private"),
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
      { errors: [{ message: "boom" }] },
      { data: { webhookUpdate: { webhook: { id: "second", enabled: true } } } },
      { data: { webhookDelete: { success: true } } },
    ]);

    await expect(registerWebhook(fetch, "tok", { url, teamId: "team-hidden" })).rejects.toThrow(/first at .*boom.*since deleted/);

    expect(fetch).toHaveBeenCalledTimes(6);
    expect(bodies(fetch)[4].variables.id).toBe("second");
    expect(bodies(fetch)[5].variables.id).toBe("first");
  });

  it("changes no hook when the team lookup fails for another reason", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [hook("plugin-hook", url, "team-new")] } } },
      { errors: [{ message: "boom" }] },
    ]);

    await expect(registerWebhook(fetch, "tok", { url, teamId: "team-new" })).rejects.toThrow("boom");

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  describe("with two instances' hooks in one list", () => {
    const oldUrl = url.replace("pc.example", "old.example");
    const theirUrl = url.replace("pc.example", "staging.example");
    const list = (...nodes: unknown[]) => ({ data: { webhooks: { pageInfo: onePage, nodes } } });
    const updated = (id: string) => ({ data: { webhookUpdate: { webhook: { id, enabled: true } } } });
    const allPublic = (id: string, hookUrl: string) => ({ ...hook(id, hookUrl, "x"), allPublicTeams: true, team: null });
    const deleted = { data: { webhookDelete: { success: true } } };

    it.each(["private", "public"])("creates beside the other instance's hook on a %s team", async (visibility) => {
      const fetch = mockFetch([
        list(hook("theirs", theirUrl, "team-new")),
        team(visibility),
        { data: { webhookCreate: { webhook: { id: "mine", enabled: true } } } },
      ]);
      const owned: Record<string, string> = {};
      const logger = { info: vi.fn(), warn: vi.fn() };

      await expect(registerWebhook(fetch, "tok", { url, teamId: "team-new", owned, logger })).resolves.toMatchObject({ id: "mine" });

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(owned).toEqual({ mine: url });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`theirs points at ${theirUrl}`));
    });

    it("moves or deletes every hook it registered after a base URL change, and no other", async () => {
      const fetch = mockFetch([
        list(hook("theirs", theirUrl, "team-new"), hook("mine", oldUrl, "team-new"), hook("mine-old-team", oldUrl, "team-old")),
        team(),
        updated("mine"),
        deleted,
      ]);
      const owned = { mine: oldUrl, "mine-old-team": oldUrl };

      await registerWebhook(fetch, "tok", { url, teamId: "team-new", owned });

      expect(bodies(fetch).slice(2).map((b) => b.variables.id)).toEqual(["mine", "mine-old-team"]);
      expect(bodies(fetch)[2].variables.input.url).toBe(url);
      expect(owned).toEqual({ mine: url });
    });

    it("moves its all-public hook beside a private team's hook", async () => {
      const fetch = mockFetch([
        list(allPublic("theirs", theirUrl), allPublic("mine-public", oldUrl), hook("mine", url, "team-hidden")),
        team("private"),
        updated("mine"),
        updated("mine-public"),
      ]);
      const owned = { "mine-public": oldUrl };

      await registerWebhook(fetch, "tok", { url, teamId: "team-hidden", owned });

      expect(fetch).toHaveBeenCalledTimes(4);
      expect(bodies(fetch)[3].variables).toMatchObject({ id: "mine-public", input: { url } });
      expect(owned).toEqual({ mine: url, "mine-public": url });
    });

    it("deletes its old all-public hook when it cannot be moved", async () => {
      const fetch = mockFetch([
        list(allPublic("theirs", theirUrl), allPublic("mine-public", oldUrl), hook("mine", url, "team-hidden")),
        team("private"),
        updated("mine"),
        { errors: [{ message: "boom" }] },
        deleted,
      ]);
      const owned = { "mine-public": oldUrl };

      await expect(registerWebhook(fetch, "tok", { url, teamId: "team-hidden", owned })).rejects.toThrow(/mine-public at .*boom.*since deleted/);

      expect(bodies(fetch)[4].variables).toEqual({ id: "mine-public" });
      expect(owned).toEqual({ mine: url });
    });

    it("moves every hook it registered when the team ID no longer resolves", async () => {
      const fetch = mockFetch([
        list(hook("theirs", theirUrl, "team-old"), hook("first", oldUrl, "team-old"), hook("second", oldUrl, "team-older")),
        { errors: [{ message: "Entity not found: Team" }] },
        updated("first"),
        updated("second"),
      ]);
      const owned = { first: oldUrl, second: oldUrl };

      await registerWebhook(fetch, "tok", { url, teamId: "gone", owned });

      expect(bodies(fetch).slice(2).map((b) => [b.variables.id, b.variables.input.url])).toEqual([["first", url], ["second", url]]);
      expect(owned).toEqual({ first: url, second: url });
    });

    it("leaves a recorded hook that has since been pointed elsewhere", async () => {
      const fetch = mockFetch([
        list(hook("taken", theirUrl, "team-new")),
        team(),
        { data: { webhookCreate: { webhook: { id: "mine", enabled: true } } } },
      ]);

      await registerWebhook(fetch, "tok", { url, teamId: "team-new", owned: { taken: oldUrl } });

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(bodies(fetch)[2].query).toContain("webhookCreate");
    });
  });

  it("updates a webhook that already covers the team", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [hook("plugin-hook", url, "team-new")] } } },
      team(),
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
    ]);

    await registerWebhook(fetch, "tok", { url, teamId: "team-new" });

    expect(bodies(fetch)[2].variables.id).toBe("plugin-hook");
    expect(bodies(fetch)[2].variables.input.label).toBe("Paperclip Sync (auto)");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps this plugin's hook over a shared-label one, and drops old-team copies despite a failed delete", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [
        hook("server-hook", "https://pc.example/api/auth/linear/webhook", "team-new"),
        hook("stale-1", url, "team-old"),
        hook("plugin-hook", url, "team-new"),
        hook("stale-2", url, "team-older"),
      ] } } },
      team(),
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
      { errors: [{ message: "boom" }] },
      { data: { webhookDelete: { success: true } } },
    ]);
    const logger = { info: vi.fn(), warn: vi.fn() };

    await expect(registerWebhook(fetch, "tok", { url, teamId: "team-new", logger })).resolves.toMatchObject({ id: "plugin-hook" });

    expect(bodies(fetch).slice(2).map((b) => b.variables.id)).toEqual(["plugin-hook", "stale-1", "stale-2"]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("stale-1"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("stale-2"));
  });

  it("leaves hooks an operator added at this URL", async () => {
    const operator = (id: string, teamId: string | null) =>
      ({ ...hook(id, url, teamId ?? ""), label: "ops", allPublicTeams: !teamId, team: teamId ? { id: teamId } : null });
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [
        operator("ops-all", null),
        operator("ops-other-team", "team-old"),
        hook("plugin-hook", url, "team-new"),
      ] } } },
      team(),
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
    ]);

    await registerWebhook(fetch, "tok", { url, teamId: "team-new" });

    expect(bodies(fetch)[2].variables.id).toBe("plugin-hook");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("reuses a webhook listed on a later page", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [] } } },
      { data: { webhooks: { pageInfo: onePage, nodes: [hook("plugin-hook", url, "team-new")] } } },
      team(),
      { data: { webhookUpdate: { webhook: { id: "plugin-hook", enabled: true } } } },
    ]);

    await registerWebhook(fetch, "tok", { url, teamId: "team-new" });

    expect(bodies(fetch)[1].variables).toEqual({ after: "c1" });
    expect(bodies(fetch)[3].variables.id).toBe("plugin-hook");
  });

  it("creates rather than take over an unrelated /api/plugins/ webhook", async () => {
    const fetch = mockFetch([
      { data: { webhooks: { pageInfo: onePage, nodes: [
        { ...hook("other", "https://other.example/api/plugins/x/webhooks/y", "team-new"), label: "other" },
      ] } } },
      team(),
      { data: { webhookCreate: { webhook: { id: "new-hook", enabled: true } } } },
    ]);

    await expect(registerWebhook(fetch, "tok", { url, teamId: "team-new" })).resolves.toMatchObject({ id: "new-hook" });
  });
});

describe("getTeams", () => {
  it("sees a team created through createTeam despite the cache", async () => {
    const list = (ids: string[]) => ({
      data: { teams: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: ids.map((id) => ({ id, name: id, key: id })) } },
    });
    const fetch = mockFetch([
      list(["team-1"]),
      { data: { teamCreate: { success: true, team: { id: "team-2", name: "team-2", key: "team-2" } } } },
      list(["team-1", "team-2"]),
    ]);

    await getTeams(fetch, "tok-create");
    await createTeam(fetch, "tok-create", { name: "Two", key: "TWO" });

    expect((await getTeams(fetch, "tok-create")).map((t) => t.id)).toEqual(["team-1", "team-2"]);
  });

  it("reads every page", async () => {
    const page = (id: string, hasNextPage: boolean) => ({
      data: { teams: { pageInfo: { hasNextPage, endCursor: id }, nodes: [{ id, name: id, key: id }] } },
    });
    const fetch = mockFetch([page("team-1", true), page("team-2", false)]);

    const teams = await getTeams(fetch, "tok-pages");

    expect(teams.map((t) => t.id)).toEqual(["team-1", "team-2"]);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1]!.body as string).variables).toEqual({ after: "team-1" });
  });
});

describe("markDuplicate", () => {
  it("creates a duplicate relation dupe -> keeper when none exists", async () => {
    const fetch = mockFetch([
      { data: { issue: { relations: { nodes: [] } } } },
      { data: { issueRelationCreate: { success: true, issueRelation: { id: "rel-1" } } } },
    ]);
    const res = await markDuplicate(fetch, "tok", "dupe-id", "keeper-id");
    expect(res).toEqual({ success: true, issueRelationId: "rel-1", alreadyRelated: false });
    const precheckBody = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(precheckBody.query).toContain("query IssueRelations($id: String!)");
    const mutationBody = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[1][1].body);
    expect(mutationBody.variables).toEqual({
      input: { issueId: "dupe-id", relatedIssueId: "keeper-id", type: "duplicate" },
    });
  });

  it("is idempotent: existing duplicate relation -> no create, alreadyRelated=true", async () => {
    const fetch = mockFetch([
      { data: { issue: { relations: { nodes: [
        { id: "rel-x", type: "duplicate", relatedIssue: { id: "keeper-id" } },
      ] } } } },
    ]);
    const res = await markDuplicate(fetch, "tok", "dupe-id", "keeper-id");
    expect(res).toEqual({ success: true, issueRelationId: "rel-x", alreadyRelated: true });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("rethrows non-duplicate API errors", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { issue: { relations: { nodes: [] } } } }) })
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => "boom" }) as unknown as typeof fetch;
    await expect(markDuplicate(fetch, "tok", "d", "k")).rejects.toThrow(/Linear API error: 500/);
  });

  it("handles race: create returns a duplicate-error after the pre-check passed", async () => {
    // pre-check sees no relation, then the create mutation loses a race and the
    // API reports it already exists -> swallow as idempotent success (id null).
    const fetch = mockFetch([
      { data: { issue: { relations: { nodes: [] } } } },
      { data: null, errors: [{ message: "Issue relation already exists" }] },
    ]);
    const res = await markDuplicate(fetch, "tok", "dupe-id", "keeper-id");
    expect(res).toEqual({ success: true, issueRelationId: null, alreadyRelated: true });
  });
});

describe("listOpenIssues", () => {
  it("excludes both Linear canceled spellings from open issue import", async () => {
    const fetch = mockFetch([
      {
        data: {
          issues: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    ]);

    await listOpenIssues(fetch, "tok", "team-1");

    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.query).toContain('"completed", "canceled", "cancelled"');
  });
});

describe("listIssuesByIds", () => {
  it("uses Linear ID variables for the id.in filter", async () => {
    const fetch = mockFetch([
      {
        data: {
          issues: {
            nodes: [
              {
                id: "issue-1",
                identifier: "BLO-1",
                title: "Test",
                description: null,
                url: "https://linear.app/blockc/issue/BLO-1/test",
                priority: 0,
                createdAt: "2026-06-09T00:00:00.000Z",
                updatedAt: "2026-06-09T00:00:00.000Z",
                state: { name: "Todo", type: "unstarted" },
                assignee: null,
                labels: { nodes: [] },
                project: null,
              },
            ],
          },
        },
      },
    ]);

    const issues = await listIssuesByIds(fetch, "tok", ["issue-1", "issue-1", ""]);

    expect(issues).toHaveLength(1);
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.query).toContain("query ListIssuesByIds($ids: [ID!]!, $first: Int!)");
    expect(body.variables).toEqual({ ids: ["issue-1"], first: 1 });
  });
});

describe("createIssue", () => {
  it("sends only supported IssueCreateInput fields", async () => {
    const fetch = mockFetch([
      {
        data: {
          issueCreate: {
            issue: {
              id: "issue-1",
              identifier: "BLO-1",
              title: "Test",
              description: null,
              url: "https://linear.app/blockc/issue/BLO-1/test",
              priority: 2,
              createdAt: "2026-06-09T00:00:00.000Z",
              updatedAt: "2026-06-09T00:00:00.000Z",
              state: { name: "Todo", type: "unstarted" },
              assignee: null,
              labels: { nodes: [] },
              project: null,
            },
          },
        },
      },
    ]);

    await createIssue(fetch, "tok", {
      title: "Test",
      description: "Body",
      teamId: "team-1",
      priority: 2,
      assigneeId: "user-1",
      createAsUser: "Paperclip",
      projectId: "project-1",
    } as Parameters<typeof createIssue>[2] & Record<string, unknown>);

    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.variables.input).toEqual({
      title: "Test",
      description: "Body",
      teamId: "team-1",
      priority: 2,
      assigneeId: "user-1",
    });
  });
});

describe("listIssueLabels", () => {
  it("lists Linear issue labels and filters client-side", async () => {
    const fetch = mockFetch([
      {
        data: {
          issueLabels: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "label-1",
                name: "Bug",
                color: "#d73a49",
                team: { id: "team-1", name: "Lucitra", key: "LUC" },
              },
              {
                id: "label-2",
                name: "Design",
                color: "#6f42c1",
                team: { id: "team-2", name: "Design", key: "DSN" },
              },
            ],
          },
        },
      },
    ]);

    const labels = await listIssueLabels(fetch, "tok", {
      teamId: "team-1",
      query: "bug",
      limit: 10,
    });

    expect(labels).toEqual([
      {
        id: "label-1",
        name: "Bug",
        color: "#d73a49",
        team: { id: "team-1", name: "Lucitra", key: "LUC" },
      },
    ]);
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.query).toContain("query ListIssueLabels($after: String)");
    expect(body.query).toContain("issueLabels(first: 100, after: $after)");
    expect(body.variables).toEqual({ after: null });
  });

  it("includes workspace issue labels when filtering by team", async () => {
    const fetch = mockFetch([
      {
        data: {
          issueLabels: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "label-global",
                name: "infra",
                color: "#0ea5e9",
                team: null,
              },
              {
                id: "label-other-team",
                name: "infra",
                color: "#0ea5e9",
                team: { id: "team-2", name: "Other", key: "OTH" },
              },
            ],
          },
        },
      },
    ]);

    const labels = await listIssueLabels(fetch, "tok", {
      teamId: "team-1",
      query: "infra",
      limit: 10,
    });

    expect(labels).toEqual([
      {
        id: "label-global",
        name: "infra",
        color: "#0ea5e9",
        team: null,
      },
    ]);
  });
});

describe("createIssueLabel", () => {
  it("creates a team-scoped Linear issue label", async () => {
    const fetch = mockFetch([
      {
        data: {
          issueLabelCreate: {
            issueLabel: {
              id: "label-new",
              name: "scope:legacy",
              color: "#6366f1",
              team: { id: "team-1", name: "Blockcast", key: "BLO" },
            },
          },
        },
      },
    ]);

    const label = await createIssueLabel(fetch, "tok", {
      name: "scope:legacy",
      color: "#6366f1",
      teamId: "team-1",
    });

    expect(label).toMatchObject({ id: "label-new", name: "scope:legacy" });
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.query).toContain("mutation CreateIssueLabel($input: IssueLabelCreateInput!)");
    expect(body.variables).toEqual({
      input: {
        name: "scope:legacy",
        color: "#6366f1",
        teamId: "team-1",
      },
    });
  });
});

describe("listProjectLabels", () => {
  it("lists Linear project labels and filters client-side", async () => {
    const fetch = mockFetch([
      {
        data: {
          projectLabels: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { id: "label-1", name: "Backend", color: "#0366d6" },
              { id: "label-2", name: "Frontend", color: "#28a745" },
            ],
          },
        },
      },
    ]);

    const labels = await listProjectLabels(fetch, "tok", {
      query: "back",
      limit: 10,
    });

    expect(labels).toEqual([
      { id: "label-1", name: "Backend", color: "#0366d6" },
    ]);
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.query).toContain("query ListProjectLabels($after: String)");
    expect(body.query).toContain("projectLabels(first: 100, after: $after)");
    expect(body.variables).toEqual({ after: null });
  });
});

describe("Paperclip backlink helpers", () => {
  it("passes Linear app-integration attachment fields through to attachmentCreate", async () => {
    const fetch = mockFetch([
      { data: { attachmentCreate: { success: true, attachment: { id: "att-1" } } } },
    ]);

    const result = await attachmentLinkURL(fetch, "tok", {
      issueId: "issue-1",
      url: "https://paperclip.test/BLO/issues/BLO-1",
      title: "Paperclip mirror: BLO-1",
      subtitle: "Open in Paperclip",
      iconUrl: "https://paperclip.test/favicon-32x32.png",
      createAsUser: "Paperclip",
      displayIconUrl: "https://paperclip.test/favicon-32x32.png",
      groupBySource: true,
      metadata: { source: "paperclip" },
    });

    expect(result).toEqual({ success: true, attachmentId: "att-1" });
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.variables.input).toMatchObject({
      issueId: "issue-1",
      url: "https://paperclip.test/BLO/issues/BLO-1",
      title: "Paperclip mirror: BLO-1",
      subtitle: "Open in Paperclip",
      iconUrl: "https://paperclip.test/favicon-32x32.png",
      createAsUser: "Paperclip",
      displayIconUrl: "https://paperclip.test/favicon-32x32.png",
      groupBySource: true,
      metadata: { source: "paperclip" },
    });
  });

  it("passes sortOrder through when creating a Linear project external link", async () => {
    const fetch = mockFetch([
      { data: { project: { externalLinks: { nodes: [] } } } },
      {
        data: {
          entityExternalLinkCreate: {
            success: true,
            entityExternalLink: {
              id: "link-1",
              url: "https://paperclip.test/BLO/projects/project",
              label: "Paperclip project",
            },
          },
        },
      },
    ]);

    const result = await ensureProjectLink(fetch, "tok", {
      projectId: "project-1",
      url: "https://paperclip.test/BLO/projects/project",
      label: "Paperclip project",
      sortOrder: -100,
    });

    expect(result.created).toBe(true);
    const createBody = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[1][1].body);
    expect(createBody.variables.input).toMatchObject({
      projectId: "project-1",
      url: "https://paperclip.test/BLO/projects/project",
      label: "Paperclip project",
      sortOrder: -100,
    });
  });

  it("passes sortOrder through when updating an existing Linear project external link", async () => {
    const fetch = mockFetch([
      {
        data: {
          project: {
            externalLinks: {
              nodes: [{ id: "link-1", url: "https://old.example/project", label: "Paperclip project" }],
            },
          },
        },
      },
      {
        data: {
          entityExternalLinkUpdate: {
            success: true,
            entityExternalLink: {
              id: "link-1",
              url: "https://paperclip.test/BLO/projects/project",
              label: "Paperclip project",
            },
          },
        },
      },
    ]);

    const result = await ensureProjectLink(fetch, "tok", {
      projectId: "project-1",
      url: "https://paperclip.test/BLO/projects/project",
      label: "Paperclip project",
      sortOrder: -100,
    });

    expect(result.updated).toBe(true);
    const updateBody = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[1][1].body);
    expect(updateBody.variables.input).toMatchObject({
      url: "https://paperclip.test/BLO/projects/project",
      label: "Paperclip project",
      sortOrder: -100,
    });
  });
});
