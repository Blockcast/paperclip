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
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  companies,
  companySecretVersions,
  companySecrets,
  createDb,
  issues,
  pluginCompanySettings,
  pluginConfig,
  pluginState,
  plugins,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { secretService } from "../services/secrets.js";
import { allocateIdentifier, deleteLinearIssueForCompany } from "../services/identifier-allocator.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("allocateIdentifier", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const secretsTmpDir = path.join(os.tmpdir(), `paperclip-allocate-id-${randomUUID()}`);

  beforeAll(async () => {
    mkdirSync(secretsTmpDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsTmpDir, "master.key");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-allocate-id-");
    db = createDb(tempDb.connectionString);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    rmSync(secretsTmpDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(issues);
    await db.delete(pluginState);
    await db.delete(pluginCompanySettings);
    await db.delete(pluginConfig);
    await db.delete(plugins);
    await db.delete(companySecretVersions);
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

  async function seedOAuthConnection(
    pluginId: string,
    ownerCompanyId: string | null,
    ownedToken = "shared-oauth-token",
  ) {
    const state = {
      "oauth-token": "shared-oauth-token",
      "oauth-team-id": "linear-team",
      ...(ownerCompanyId
        ? {
            "oauth-token-owner": {
              companyId: ownerCompanyId,
              tokenSha256: createHash("sha256").update(ownedToken).digest("hex"),
            },
          }
        : {}),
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
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { linearTokenRef: "00000000-0000-0000-0000-000000000000" },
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
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { teamId: "fake-linear-team-id" },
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

  it("linear path names the missing teamId when a company has linearTokenRef without one", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, randomUUID());
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { linearTokenRef: randomUUID() },
    });

    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(/linearTokenRef is set without teamId/);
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

  it("linear path keeps a non-UUID linearTokenRef out of the query and its error", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    const mispasted = "lin_api_mispasted_into_the_ref_setting";
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { teamId: "team-1", linearTokenRef: mispasted },
    });

    const error = await allocateIdentifier({ db, companyId: company.id, title: "x" }).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toMatch(/linearTokenRef is not a secret ID/);
    expect(inspect(error, { depth: 10 })).not.toContain(mispasted);
  });

  it("linear path ignores plugin_company_settings, which the worker never reads", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await db.insert(pluginCompanySettings).values({
      companyId: company.id,
      pluginId: plugin.id,
      settingsJson: { teamId: "stale-team", linearTokenRef: randomUUID() },
    });

    await expect(
      allocateIdentifier({ db, companyId: company.id, title: "x" }),
    ).rejects.toThrow(/has no teamId for company/);
  });

  it("linear path refuses an OAuth token replaced without its owner, as linear-auth does", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, company.id, "an-older-token");

    await expect(allocateIdentifier({ db, companyId: company.id, title: "x" })).rejects.toThrow(
      /has no owner yet/,
    );
  });

  it("linear path falls back to the OAuth connection when linearTokenRef names a deleted secret", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, company.id);
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { teamId: "linear-team", linearTokenRef: randomUUID() },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { issueCreate: { success: true, issue: { id: "linear-issue", identifier: "LIN-9", url: "" } } },
        }),
      ),
    );

    await allocateIdentifier({ db, companyId: company.id, title: "x" });

    expect(fetchSpy.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: "shared-oauth-token" });
  });

  it("linear path falls back to the OAuth connection when linearTokenRef names a soft-deleted secret", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, company.id);
    const [secret] = await db
      .insert(companySecrets)
      .values({ companyId: company.id, key: "gone", name: "gone", status: "deleted" })
      .returning();
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { teamId: "linear-team", linearTokenRef: secret!.id },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { issueCreate: { success: true, issue: { id: "linear-issue", identifier: "LIN-7", url: "" } } },
        }),
      ),
    );

    await allocateIdentifier({ db, companyId: company.id, title: "x" });

    expect(fetchSpy.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: "shared-oauth-token" });
  });

  it("linear path ignores a legacy secret-token-ref and uses the owner's connected token", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, company.id);
    await db.insert(pluginState).values({
      pluginId: plugin.id,
      scopeKind: "instance",
      stateKey: "secret-token-ref",
      valueJson: randomUUID(),
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { issueCreate: { success: true, issue: { id: "linear-issue", identifier: "LIN-8", url: "" } } },
        }),
      ),
    );

    await allocateIdentifier({ db, companyId: company.id, title: "x" });

    expect(fetchSpy.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: "shared-oauth-token" });
  });

  it("linear path uses the company's linear-oauth-token secret, as linear-auth does", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await db.insert(pluginConfig).values({
      companyId: company.id,
      pluginId: plugin.id,
      configJson: { teamId: "team-1" },
    });
    await secretService(db).create(company.id, {
      name: "linear-oauth-token",
      provider: "local_encrypted",
      value: "company-oauth-secret",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { issueCreate: { success: true, issue: { id: "linear-issue", identifier: "LIN-9", url: "" } } },
        }),
      ),
    );

    const result = await allocateIdentifier({ db, companyId: company.id, title: "x" });

    expect(result.identifier).toBe("LIN-9");
    expect(fetchSpy.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: "company-oauth-secret" });
  });

  it("linear path does not pair a company secret with the instance oauth-team-id", async () => {
    const company = await createTestCompany({ identifierProvider: "linear" });
    const plugin = await installLinearPlugin();
    await seedOAuthConnection(plugin.id, null);
    await secretService(db).create(company.id, {
      name: "linear-oauth-token",
      provider: "local_encrypted",
      value: "company-oauth-secret",
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(allocateIdentifier({ db, companyId: company.id, title: "x" })).rejects.toThrow(
      /no teamId in plugin_config/,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["0123456789abcdef0123456789abcdef", "{01234567-89ab-cdef-0123-456789abcdef}"])(
    "linear path still looks up a ref Postgres parses as a uuid: %s",
    async (linearTokenRef) => {
      const company = await createTestCompany({ identifierProvider: "linear" });
      const plugin = await installLinearPlugin();
      await db.insert(pluginConfig).values({
        companyId: company.id,
        pluginId: plugin.id,
        configJson: { teamId: "team-1", linearTokenRef },
      });

      await expect(
        allocateIdentifier({ db, companyId: company.id, title: "x" }),
      ).rejects.toThrow(/is not authenticated for company/);
    },
  );
});
