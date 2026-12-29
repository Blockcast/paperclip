// Phase 2.2 follow-up tests for the identifier allocator
// (onprem-k8s commit 9979d0d / .planning/linear-id-unification.md).
//
// Covers:
//   - Paperclip path mints `${prefix}-N` from issueCounter (regression guard
//     for the refactor in PR #47).
//   - Linear path error envelope:
//       * paperclip-plugin-linear not installed
//       * plugin installed but no plugin_company_settings row for the company
//       * settings exist but missing teamId
//       * settings exist but missing linearTokenRef
//
// Out of scope (separate follow-up): the happy-path mocked fetch +
// company_secrets resolution, which requires a fake `inline` SecretProvider
// to exercise the full secretService path. The error envelope below is the
// most-common production-time error surface (a company flips
// identifier_provider='linear' without configuring the plugin first), so
// tightening the messages here is what shields operators from confusion.
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  companies,
  companySecrets,
  createDb,
  issues,
  pluginCompanySettings,
  pluginConfig,
  pluginState,
  plugins,
  pluginState,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { allocateIdentifier, deleteLinearIssueForCompany } from "../services/identifier-allocator.js";
import { secretService } from "../services/secrets.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("allocateIdentifier", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-allocate-id-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(issues);
    await db.delete(pluginState);
    await db.delete(pluginCompanySettings);
    await db.delete(pluginConfig);
    await db.delete(plugins);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  async function createTestCompany(opts?: { identifierProvider?: "paperclip" | "linear" }) {
    const [row] = await db
      .insert(companies)
      .values({
        name: `alloc-id ${randomUUID()}`,
        issuePrefix: `AL${randomUUID().slice(0, 6).toUpperCase()}`,
        ...(opts?.identifierProvider ? { identifierProvider: opts.identifierProvider } : {}),
      })
      .returning();
    return row;
  }

  async function installLinearPlugin() {
    const [row] = await db
      .insert(plugins)
      .values({
        pluginKey: "paperclip-plugin-linear",
        packageName: "@kkroo/paperclip-plugin-linear",
        version: "0.9.3",
        // manifest_json is jsonb<PaperclipPluginManifestV1> — empty object
        // is enough to satisfy the NOT NULL; tests don't exercise manifest
        // semantics. Cast through unknown so we don't pin to the full type
        // surface (which has many required fields).
        manifestJson: {} as never,
      })
      .returning();
    return row;
  }

  async function seedOAuthConnection(pluginId: string, ownerCompanyId: string | null) {
    const state = {
      "oauth-token": "shared-oauth-token",
      "oauth-team-id": "linear-team",
      ...(ownerCompanyId ? { "company-id": ownerCompanyId } : {}),
    };
    await db.insert(pluginState).values(
      Object.entries(state).map(([stateKey, valueJson]) => ({
        pluginId,
        scopeKind: "instance" as const,
        stateKey,
        valueJson,
      })),
    );
  }

  it("paperclip path mints `${prefix}-1` for the first issue in a fresh company", async () => {
    const company = await createTestCompany();
    const result = await allocateIdentifier({ db, companyId: company.id, title: "first" });
    expect(result.source).toBe("paperclip");
    expect(result.identifier).toBe(`${company.issuePrefix}-1`);
    expect(result.issueNumber).toBe(1);
  });

  it("paperclip path increments issueCounter on each call", async () => {
    const company = await createTestCompany();
    const a = await allocateIdentifier({ db, companyId: company.id, title: "a" });
    const b = await allocateIdentifier({ db, companyId: company.id, title: "b" });
    expect(a.issueNumber).toBe(1);
    expect(b.issueNumber).toBe(2);
    expect(b.identifier).toBe(`${company.issuePrefix}-2`);
  });

  it("linear path errors when paperclip-plugin-linear is not installed", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(/paperclip-plugin-linear is not installed/);
  });

  it("linear path errors when the plugin has no settings for the company", async () => {
    // PR #53 collapsed the per-field "is not configured" error into a
    // single OAuth-aware "has no teamId" error: when no settings row
    // exists AND no plugin_state oauth-team-id exists, the function
    // throws on the missing teamId before even looking at tokens.
    const company = await createTestCompany({ identifierProvider: "linear" });
    await installLinearPlugin();
    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(/has no teamId for company/);
  });

  it("linear path errors when settings are missing teamId", async () => {
    // settingsTokenRef present, settingsTeamId null → PAT path requires
    // both, falls through to OAuth fallback. With no plugin_state
    // oauth-team-id seeded either, throws "has no teamId for company".
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await db.insert(pluginCompanySettings).values({
      companyId: company.id,
      pluginId: plugin.id,
      settingsJson: { linearTokenRef: "00000000-0000-0000-0000-000000000000" },
    });
    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(/has no teamId for company/);
  });

  it("linear path errors when settings have a teamId but no PAT or OAuth token", async () => {
    // PR #53 added the OAuth fallback: settingsTeamId present but no
    // tokenRef → falls through PAT path, oauthTeamId resolves to the
    // settingsTeamId, but neither plugin_state secret-token-ref nor
    // legacy oauth-token is seeded → throws "is not authenticated".
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await db.insert(pluginCompanySettings).values({
      companyId: company.id,
      pluginId: plugin.id,
      settingsJson: { teamId: "fake-linear-team-id" },
    });
    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(/is not authenticated for company/);
  });

  it.each([
    { label: "another company", ownerCompanyId: randomUUID(), message: /not owned by company/ },
    { label: "no company", ownerCompanyId: null, message: /has no owner yet/ },
  ])("linear path keeps the OAuth token unused when $label owns it", async ({ ownerCompanyId, message }) => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, ownerCompanyId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected Linear call"));

    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(message);
    await expect(
      deleteLinearIssueForCompany(db, company.id, "linear-issue"),
    ).rejects.toThrow(message);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("linear path names the company's own settings as the remedy when its linearTokenRef has no teamId", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, randomUUID());
    await db.insert(pluginCompanySettings).values({
      companyId: company.id,
      pluginId: plugin.id,
      settingsJson: { linearTokenRef: randomUUID() },
    });

    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(/not owned by company .* set "Default Team ID"/);
  });

  it("linear path uses the OAuth token for the company that owns it", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, company.id);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { issueCreate: { success: true, issue: { id: "linear-issue", identifier: "LIN-7", url: "" } } },
        }),
      ),
    );

    const result = await allocateIdentifier({ db, companyId: company.id, title: "x" });

    expect(result.identifier).toBe("LIN-7");
    expect(fetchSpy.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: "shared-oauth-token" });
  });

  function mockIssueCreate() {
    return vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { issueCreate: { success: true, issue: { id: "linear-issue", identifier: "LIN-7", url: "" } } },
        }),
      ),
    );
  }

  async function createSecret(companyId: string, value: string) {
    return secretService(db).create(companyId, {
      name: `linear-${randomUUID()}`,
      provider: "local_encrypted",
      value,
    });
  }

  function sentToLinear(fetchSpy: ReturnType<typeof mockIssueCreate>) {
    const { headers, body } = fetchSpy.mock.calls[0]![1]!;
    return {
      token: (headers as Record<string, string>).Authorization,
      teamId: JSON.parse(body as string).variables.input.teamId,
    };
  }

  it.each([
    { label: "a non-owner", owns: false, teamId: "own-team" },
    // The owner's team picked in the settings page beats the default teamId.
    { label: "the owner", owns: true, teamId: "linear-team" },
  ])("linear path uses the token saved in $label's settings page", async ({ owns, teamId }) => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, owns ? company.id : randomUUID());
    const secret = await createSecret(company.id, "own-token");
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { teamId: "own-team", linearTokenRef: secret.id },
    });
    const fetchSpy = mockIssueCreate();

    await allocateIdentifier({ db, companyId: company.id, title: "x" });

    expect(sentToLinear(fetchSpy)).toEqual({ token: "own-token", teamId });
  });

  it("linear path tells the owner to re-pick the team when Linear rejects a key paired with the picked team", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, company.id);
    const secret = await createSecret(company.id, "own-token");
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { teamId: "own-team", linearTokenRef: secret.id },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ errors: [{ message: "team not found" }] }), { status: 200 }),
    );

    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(/Pick the team again in the plugin's settings page/);
  });

  it.each([
    { label: "a team rejection with an idempotency key", status: 200, body: { errors: [{ message: "team not found" }] }, hint: true },
    { label: "a server error", status: 500, body: {}, hint: false },
  ])("linear path puts the team hint on $label only when it applies", async ({ status, body, hint }) => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, company.id);
    const secret = await createSecret(company.id, "own-token");
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { teamId: "own-team", linearTokenRef: secret.id },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status }));

    const result = allocateIdentifier({
      db,
      companyId: company.id,
      title: "x",
      linearIssueIdempotencyKey: randomUUID(),
    });
    await expect(result).rejects.toThrow(/unconfirmed/);
    await expect(result).rejects.toSatisfy(
      (e: Error) => /Pick the team again/.test(e.message) === hint,
    );
  });

  it.each([
    { label: "a disconnect removed the secret", softDeleted: false },
    { label: "the secret is only soft-deleted", softDeleted: true },
  ])("linear path falls back to the owner's OAuth token when $label", async ({ softDeleted }) => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, company.id);
    let linearTokenRef: string = randomUUID();
    if (softDeleted) {
      linearTokenRef = (await createSecret(company.id, "gone-token")).id;
      await db.update(companySecrets).set({ status: "deleted" }).where(eq(companySecrets.id, linearTokenRef));
    }
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { linearTokenRef },
    });
    const fetchSpy = mockIssueCreate();

    await allocateIdentifier({ db, companyId: company.id, title: "x" });

    expect(sentToLinear(fetchSpy)).toEqual({ token: "shared-oauth-token", teamId: "linear-team" });
  });

  it("linear path keeps a non-UUID linearTokenRef out of the query and its error", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    const mispasted = "lin_api_mispasted_into_the_ref_setting";
    await db.insert(pluginCompanySettings).values({
      companyId: company.id,
      pluginId: plugin.id,
      settingsJson: { teamId: "team-1", linearTokenRef: mispasted },
    });

    const error = await allocateIdentifier({ db, companyId: company.id, title: "x" }).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toMatch(/linearTokenRef is not a secret ID/);
    expect(inspect(error, { depth: 10 })).not.toContain(mispasted);
  });

  it("linear path keeps a non-UUID secret-token-ref out of the query and its error", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    const mispasted = "lin_api_mispasted_into_plugin_state";
    await db.insert(pluginCompanySettings).values({
      companyId: company.id,
      pluginId: plugin.id,
      settingsJson: { teamId: "team-1" },
    });
    await db.insert(pluginState).values({
      pluginId: plugin.id,
      scopeKind: "instance",
      stateKey: "secret-token-ref",
      valueJson: mispasted,
    });

    const error = await allocateIdentifier({ db, companyId: company.id, title: "x" }).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toMatch(/secret-token-ref is not a secret ID/);
    expect(inspect(error, { depth: 10 })).not.toContain(mispasted);
  });

  it.each(["0123456789abcdef0123456789abcdef", "{01234567-89ab-cdef-0123-456789abcdef}"])(
    "linear path still looks up a ref Postgres parses as a uuid: %s",
    async (linearTokenRef) => {
      const company = await createTestCompany({ identifierProvider: "linear" });
      const plugin = await installLinearPlugin();
      await db.insert(pluginCompanySettings).values({
        companyId: company.id,
        pluginId: plugin.id,
        settingsJson: { teamId: "team-1", linearTokenRef },
      });

      await expect(
        allocateIdentifier({ db, companyId: company.id, title: "x" }),
      ).rejects.toThrow(/is not authenticated/);
    },
  );
});
