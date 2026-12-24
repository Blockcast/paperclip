/**
 * Linear OAuth routes for Paperclip.
 *
 * GET  /api/auth/linear/start    — Redirect to Linear OAuth authorize page
 * GET  /api/auth/linear/callback — Exchange code for token, store as company secret
 * GET  /api/auth/linear/status   — Check if Linear is connected for a company
 * POST /api/auth/linear/disconnect — Remove Linear connection
 */

import { Router } from "express";
import crypto from "node:crypto";
import type { Db } from "@paperclipai/db";
import { plugins, pluginConfig, companies, labels, issueLabels, projects, cycles, issueCycles } from "@paperclipai/db";
import { eq, and, inArray, lt } from "drizzle-orm";
import type { SecretProvider } from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { logActivity, secretService } from "../services/index.js";
import { setCompanyIssueIdentity } from "../services/company-issue-identity.js";
import {
  linearTeamResolutionError,
  resolveLinearTeam,
  type LinearTeam,
} from "../lib/linear-team.js";

const LINEAR_AUTHORIZE_URL = "https://linear.app/oauth/authorize";
const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
const LINEAR_REVOKE_URL = "https://api.linear.app/oauth/revoke";

const LINEAR_SECRET_NAME = "linear-oauth-token";
const SCOPES = ["read", "write", "initiative:read", "initiative:write"];
const LINEAR_OAUTH_ACTOR = "app";
// Longer than Linear's retry schedule (1m, 1h, 6h): it is not documented whether a retry is re-stamped.
const LINEAR_WEBHOOK_MAX_AGE_MS = 8 * 60 * 60_000;
// Clock error allowed between Linear and this server.
const LINEAR_WEBHOOK_MAX_SKEW_MS = 5 * 60_000;
const LINEAR_DELIVERY_NAMESPACE = "linear-webhook-delivery";

type LinearPluginSettingKey = "teamId" | "linearWebhookSigningSecret";

/** A trimmed string from this company's Linear plugin config. Throws on a database error. */
async function queryLinearPluginSetting(
  db: Db,
  companyId: string,
  key: LinearPluginSettingKey,
): Promise<string | null> {
  const [plugin] = await db
    .select()
    .from(plugins)
    .where(eq(plugins.pluginKey, "paperclip-plugin-linear"))
    .limit(1);
  if (!plugin) return null;
  const [cfg] = await db
    .select()
    .from(pluginConfig)
    .where(and(eq(pluginConfig.pluginId, plugin.id), eq(pluginConfig.companyId, companyId)))
    .limit(1);
  const configured = (cfg?.configJson as Record<string, unknown> | null | undefined)?.[key];
  return typeof configured === "string" && configured.trim() ? configured.trim() : null;
}

/** Best effort: a missing plugin or unreadable config reads as unset. */
async function readLinearPluginSetting(
  db: Db,
  companyId: string,
  key: LinearPluginSettingKey,
): Promise<string | null> {
  return queryLinearPluginSetting(db, companyId, key).catch(() => null);
}

/** The first company with both a Linear token and a teamId; every value is that company's own. */
export async function findLinearTunnelTarget(
  db: Db,
  companyIds: string[],
  readToken: (companyId: string) => Promise<string | null>,
) {
  for (const companyId of companyIds) {
    const linearToken = await readToken(companyId);
    if (!linearToken) continue;
    const teamId = await queryLinearPluginSetting(db, companyId, "teamId");
    if (!teamId) continue;
    const webhookSecret = (await queryLinearPluginSetting(db, companyId, "linearWebhookSigningSecret")) ?? undefined;
    return { linearToken, teamId, webhookSecret };
  }
  return null;
}

/** Companies whose signing secret produced this `Linear-Signature`. None means refuse. */
async function companiesSigningLinearWebhook(
  db: Db,
  rawBody: Buffer | undefined,
  signature: string | undefined,
): Promise<string[]> {
  if (!rawBody || !signature) return [];
  const provided = Buffer.from(signature, "hex");
  const rows = await db
    .select({ companyId: pluginConfig.companyId, configJson: pluginConfig.configJson })
    .from(pluginConfig)
    .innerJoin(plugins, eq(plugins.id, pluginConfig.pluginId))
    .where(eq(plugins.pluginKey, "paperclip-plugin-linear"));
  return rows
    .filter(({ configJson }) => {
      const secret = configJson?.linearWebhookSigningSecret;
      if (typeof secret !== "string" || !secret.trim()) return false;
      const expected = crypto.createHmac("sha256", secret.trim()).update(rawBody).digest();
      return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
    })
    .map((row) => row.companyId);
}

// In-memory CSRF state store (short-lived, cleared on use)
const pendingStates = new Map<string, { companyId: string; createdAt: number }>();

// Clean expired states every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of pendingStates) {
    if (now - value.createdAt > 600_000) pendingStates.delete(key);
  }
}, 300_000);

export interface LinearAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  secretsProvider: SecretProvider;
  /**
   * When provided, /import and /sync delegate to a plugin job (initial-import
   * and periodic-sync respectively) instead of running their own legacy
   * GraphQL fetch path. Returns the new run id, or null if the linear plugin
   * or its job rows aren't installed yet. The legacy path is kept as a
   * fallback only when this callback is omitted (e.g. tests).
   */
  triggerPluginJob?: (jobKey: "initial-import" | "periodic-sync") => Promise<
    { runId: string; jobId: string } | null
  >;
  /**
   * Called when a Linear comment is bridged into a paperclip issue. Should
   * enqueue an agent wakeup on the issue's assignee so the assignee
   * actually picks up the comment instead of letting it sit silently
   * in the issue thread until the next heartbeat-timer tick (or, in the
   * BLO-3182 pattern, never). Optional only because the legacy test
   * setup constructs LinearAuthConfig without paperclip server context;
   * production wiring in app.ts always supplies it.
   */
  wakeIssueAssigneeOnComment?: (input: {
    companyId: string;
    issueId: string;
    commentId: string;
    linearCommentBody: string;
    linearCommentAuthor: string | null;
  }) => Promise<void>;
}

/**
 * Point the Linear plugin at the company's OAuth token secret and team, and
 * record the company id in plugin state for the import job.  Returns false
 * when the plugin is not installed.
 *
 * Shared by the connect path and the team-refusal path (BLO-31227): the plugin
 * reads its token only through `linearTokenRef`, so a stored token with no
 * config write is a connection `/status` reports and nothing can use.
 *
 * `claimInstanceCompany` also points the instance-wide `company-id` plugin
 * state at this company. That state is a singleton: the worker skips events
 * for every other company (`getConnectedCompanyIdForEvent`). So only a
 * completed connect claims it. The refusal path passes `false`, because a
 * refused connect for one company must not stop another company's sync. The
 * token binding does not need it: the plugin resolves its token through
 * `linearTokenRef`.
 */
export async function persistLinearPluginConfig(
  db: Db,
  companyId: string,
  secretId: string,
  teamId: string,
  { claimInstanceCompany = true }: { claimInstanceCompany?: boolean } = {},
): Promise<boolean> {
  const [plugin] = await db
    .select()
    .from(plugins)
    .where(eq(plugins.pluginKey, "paperclip-plugin-linear"))
    .limit(1);
  if (!plugin) return false;

  const configJson = {
    linearTokenRef: secretId,
    linearOAuthActor: LINEAR_OAUTH_ACTOR,
    teamId,
    syncComments: true,
    syncDirection: "bidirectional",
  };
  const [existingConfig] = await db
    .select()
    .from(pluginConfig)
    .where(and(eq(pluginConfig.pluginId, plugin.id), eq(pluginConfig.companyId, companyId)))
    .limit(1);
  if (existingConfig) {
    await db
      .update(pluginConfig)
      .set({ configJson, updatedAt: new Date() })
      .where(and(eq(pluginConfig.pluginId, plugin.id), eq(pluginConfig.companyId, companyId)));
  } else {
    await db.insert(pluginConfig).values({ pluginId: plugin.id, companyId, configJson });
  }
  if (!claimInstanceCompany) return true;
  // Store company ID in plugin state so the import job can find it
  const { pluginState } = await import("@paperclipai/db");
  await db.insert(pluginState).values({
    pluginId: plugin.id,
    scopeKind: "instance",
    scopeId: null,
    namespace: "default",
    stateKey: "company-id",
    valueJson: JSON.stringify(companyId),
  }).onConflictDoUpdate({
    target: [pluginState.pluginId, pluginState.scopeKind, pluginState.scopeId, pluginState.namespace, pluginState.stateKey],
    set: { valueJson: JSON.stringify(companyId), updatedAt: new Date() },
  });
  return true;
}

/**
 * After a legacy Linear import, raise the company counter to the highest
 * imported issue number — unless the user chose "start fresh" (counter 0).
 *
 * BLO-31228: through the guarded path, in raise-only mode. An import that
 * matched nothing new (empty team, a re-imported older subset, every row
 * failing) leaves `highestImportedNumber` at or below the stored counter, and
 * that is a silent no-op — not an audited counter-regression refusal, which is
 * reserved for someone trying to re-identify the company. "Start fresh" is
 * honoured only for a company whose counter was never raised: the floor applies
 * to `/configure` too, so a raised counter can no longer be reset to 0.
 */
export async function raiseIssueCounterAfterImport(
  db: Db,
  companyId: string,
  highestImportedNumber: number,
  actorId: string,
): Promise<void> {
  // Re-read company to pick up any configure call that ran before import
  const [freshCompany] = await db.select().from(companies).where(eq(companies.id, companyId));
  if (!freshCompany || freshCompany.issueCounter === 0) return;
  await setCompanyIssueIdentity(db, {
    companyId,
    counter: highestImportedNumber,
    raiseCounterOnly: true,
    actorType: "user",
    actorId,
    reason: "linear-import",
  });
}

/**
 * OAuth callback: align the company's issue identity with the Linear team.
 *
 * BLO-31228: connecting is not confirmation to re-identify a company, so
 * `confirmPrefixChange` stays false — a company with nothing minted adopts the
 * team key, one that already has identifiers keeps its prefix and the refusal
 * is logged and audited. `highestLinearNumber` is only a sample (the most
 * recently *updated* issues, or 0 when that fetch failed), so it can only raise
 * the counter: on an ordinary reconnect Paperclip has minted past it, and that
 * is a silent no-op, not a counter-regression refusal.
 */
export async function syncIssueIdentityFromLinearTeam(
  db: Db,
  companyId: string,
  teamKey: string,
  highestLinearNumber: number,
) {
  return setCompanyIssueIdentity(db, {
    companyId,
    prefix: teamKey,
    counter: highestLinearNumber,
    confirmPrefixChange: false,
    raiseCounterOnly: true,
    actorType: "system",
    actorId: LINEAR_OAUTH_ACTOR,
    reason: "linear-oauth-callback",
  });
}

export function linearAuthRoutes(db: Db, config: LinearAuthConfig) {
  const router = Router();
  const svc = secretService(db);

  // GET /api/auth/linear/start?companyId=xxx
  router.get("/start", (req, res) => {
    assertBoard(req);
    const companyId = req.query.companyId as string;
    if (!companyId) {
      res.status(400).json({ error: "companyId query param required" });
      return;
    }
    assertCompanyAccess(req, companyId);

    if (!config.clientId) {
      res.status(500).json({ error: "Linear OAuth not configured (PAPERCLIP_LINEAR_CLIENT_ID)" });
      return;
    }

    const state = crypto.randomBytes(32).toString("hex");
    pendingStates.set(state, { companyId, createdAt: Date.now() });

    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: "code",
      scope: SCOPES.join(","),
      state,
      actor: LINEAR_OAUTH_ACTOR,
      prompt: "consent",
    });

    res.redirect(`${LINEAR_AUTHORIZE_URL}?${params.toString()}`);
  });

  // GET /api/auth/linear/callback?code=xxx&state=yyy
  // No auth required — this is a redirect from Linear's OAuth server
  router.get("/callback", async (req, res, next) => {
    try {
    const code = req.query.code as string;
    const state = req.query.state as string;
    const error = req.query.error as string;

    if (error) {
      res.status(400).send(callbackPage("error", `Linear OAuth error: ${error}`));
      return;
    }

    if (!code || !state) {
      res.status(400).send(callbackPage("error", "Missing code or state parameter"));
      return;
    }

    const pending = pendingStates.get(state);
    if (!pending) {
      res.status(400).send(callbackPage("error", "Invalid or expired state. Please try again."));
      return;
    }
    pendingStates.delete(state);

    const { companyId } = pending;
    console.log("[linear-auth] callback companyId:", companyId);

    // Exchange code for access token
    const tokenRes = await fetch(LINEAR_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        code,
      }),
    });

    if (!tokenRes.ok) {
      const text = await tokenRes.text();
      res.status(500).send(callbackPage("error", `Token exchange failed: ${tokenRes.status}`));
      return;
    }

    const tokenData = (await tokenRes.json()) as {
      access_token: string;
      token_type: string;
      expires_in?: number;
      scope?: string;
    };

    // Store or rotate the token as a company secret
    const existing = await svc.getByName(companyId, LINEAR_SECRET_NAME);
    if (existing) {
      await svc.rotate(
        existing.id,
        { value: tokenData.access_token, externalRef: null },
        { userId: "oauth-callback", agentId: null },
      );
    } else {
      await svc.create(
        companyId,
        {
          name: LINEAR_SECRET_NAME,
          provider: config.secretsProvider,
          value: tokenData.access_token,
          description: "Linear OAuth access token (auto-managed)",
          externalRef: null,
        },
        { userId: "oauth-callback", agentId: null },
      );
    }

    // Get the secret ID (either existing or freshly created)
    const secret = await svc.getByName(companyId, LINEAR_SECRET_NAME);
    const secretId = secret?.id;

    // BLO-31227: read the configured expectation BEFORE the plugin config is
    // rewritten below, so team selection is deterministic instead of taking
    // the first element of an unordered list.
    const configuredTeamId = await readLinearPluginSetting(db, companyId, "teamId");
    const [companyBeforeSync] = await db
      .select()
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1);
    const existingIssuePrefix = companyBeforeSync?.issuePrefix ?? null;

    // Fetch Linear teams so the connection can be bound to one
    let teamId = "";
    let teamKey = "";
    let visibleTeams: LinearTeam[] | null = null;
    try {
      const teamsRes = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: {
          Authorization: tokenData.access_token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: "{ teams { nodes { id name key } } }" }),
      });
      if (teamsRes.ok) {
        const teamsData = (await teamsRes.json()) as {
          data?: { teams?: { nodes?: Array<{ id: string; name: string; key: string }> } };
        };
        visibleTeams = teamsData.data?.teams?.nodes ?? [];
      }
    } catch {
      console.warn("[linear-auth] could not fetch Linear teams for auto-config");
    }

    if (visibleTeams) {
      const resolution = resolveLinearTeam(visibleTeams, {
        configuredTeamId,
        issuePrefix: existingIssuePrefix,
      });
      if (resolution.team) {
        teamId = resolution.team.id;
        teamKey = resolution.team.key;
        console.log(
          `[linear-auth] resolved team ${teamKey} (${teamId}) by ${resolution.matchedBy}`,
        );
      } else {
        // Fail closed on identity: guessing here would overwrite
        // issuePrefix/issueCounter, so neither is touched.  Do NOT also fail
        // closed on connectivity.  The token above is already stored, and the
        // plugin can only reach it through `linearTokenRef`, so the config is
        // written below before the 409.  Skipping it would leave `/status`
        // reporting connected while the plugin's team picker (the remedy this
        // message names) throws "Not connected to Linear".  The instance-wide
        // `company-id` is NOT claimed: this connect did not complete, and
        // claiming it would stop another company's sync.
        const message = linearTeamResolutionError(resolution);
        console.error(`[linear-auth] ${message}`);
        if (secretId) {
          try {
            await persistLinearPluginConfig(db, companyId, secretId, configuredTeamId ?? "", {
              claimInstanceCompany: false,
            });
          } catch (err) {
            console.warn("[linear-auth] could not write plugin config on team refusal:", err);
          }
        }
        res.status(409).send(callbackPage("error", message));
        return;
      }
    }

    // Sync company issue prefix to match Linear team key (e.g., LUC)
    if (teamKey) {
      try {
        // Fetch the highest issue number so Paperclip starts numbering after it
        const counterRes = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            Authorization: tokenData.access_token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: `query($teamId: ID!) {
              issues(
                filter: { team: { id: { eq: $teamId } } }
                orderBy: updatedAt
                first: 100
              ) { nodes { number } }
            }`,
            variables: { teamId },
          }),
        });
        let issueCounter = 0;
        if (counterRes.ok) {
          const counterData = (await counterRes.json()) as {
            data?: { issues?: { nodes?: Array<{ number: number }> } };
            errors?: Array<{ message: string }>;
          };
          if (counterData.errors?.length) {
            console.warn("[linear-auth] counter query errors:", counterData.errors);
          }
          const numbers = counterData.data?.issues?.nodes?.map((n) => n.number) ?? [];
          issueCounter = numbers.length > 0 ? Math.max(...numbers) : 0;
          console.log(`[linear-auth] highest issue number from Linear: ${issueCounter}`);
        }

        // BLO-31228: never a raw write on identity columns.
        const identity = await syncIssueIdentityFromLinearTeam(db, companyId, teamKey, issueCounter);
        console.log(
          `[linear-auth] issue identity now prefix=${identity.issuePrefix} ` +
            `counter=${identity.issueCounter}` +
            (identity.refusals.length ? ` (refused: ${identity.refusals.join(", ")})` : ""),
        );
      } catch (err) {
        console.warn("[linear-auth] could not sync issue prefix:", err);
      }
    }

    // Auto-configure the Linear plugin if installed
    if (secretId) {
      try {
        // A failed teams fetch leaves `teamId` blank. Keep the binding read
        // above instead of erasing it, or the next reconnect has nothing to
        // resolve against and can refuse (409) on every later attempt.
        const configured = await persistLinearPluginConfig(
          db,
          companyId,
          secretId,
          teamId || configuredTeamId || "",
        );

        if (configured) {
          console.log("[linear-auth] auto-configured Linear plugin");

          // Start or update tunnel + webhook
          try {
            const { getTunnelUrl, startLinearTunnel, registerWebhookWithToken } = await import("../linear-tunnel.js");
            const existingTunnel = getTunnelUrl();
            const webhookSecret =
              (await readLinearPluginSetting(db, companyId, "linearWebhookSigningSecret")) ?? undefined;
            if (existingTunnel) {
              // Tunnel already running — best-effort webhook registration with the new token
              void registerWebhookWithToken(existingTunnel, tokenData.access_token, teamId, webhookSecret);
            } else if (teamId) {
              // Start tunnel + webhook
              const port = process.env.PAPERCLIP_LISTEN_PORT || process.env.PORT || "3100";
              void startLinearTunnel({
                port: Number(port),
                linearToken: tokenData.access_token,
                teamId,
                webhookSecret,
              });
            }
          } catch {
            // Tunnel module not critical
          }

          // Auto-trigger import then full sync after connect.
          // Import pulls issues first, sync enriches with projects + labels.
          try {
            const port = process.env.PAPERCLIP_LISTEN_PORT || process.env.PORT || "3100";
            const baseUrl = `http://127.0.0.1:${port}/api/auth/linear`;
            void (async () => {
              try {
                // Step 1: Import all issues from Linear
                const importRes = await fetch(`${baseUrl}/import?companyId=${companyId}`, { method: "POST" });
                if (importRes.ok) {
                  const importResult = await importRes.json() as { imported?: number };
                  console.log(`[linear-auth] auto-import: ${importResult.imported} issues`);
                }
                // Step 2: Full sync to pull projects, labels, and update fields
                const syncRes = await fetch(`${baseUrl}/sync?companyId=${companyId}`, { method: "POST" });
                if (syncRes.ok) {
                  const syncResult = await syncRes.json() as { synced?: number; projects?: number; labels?: number };
                  console.log(`[linear-auth] auto-sync: ${syncResult.synced} issues, ${syncResult.projects} projects, ${syncResult.labels} labels`);
                }
              } catch (err) {
                console.warn("[linear-auth] auto-import/sync failed:", err);
              }
            })();
          } catch {
            // Non-critical — user can trigger manually from settings
          }
        }
      } catch (err) {
        console.warn("[linear-auth] could not auto-configure plugin:", err);
      }
    }

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: "oauth-callback",
      action: "linear.connected",
      entityType: "secret",
      entityId: LINEAR_SECRET_NAME,
      details: { method: "oauth", teamId },
    });

    res.send(callbackPage("success", "Linear connected! Plugin configured automatically."));
    } catch (err) {
      console.error("[linear-auth] callback error:", err);
      res.status(500).send(callbackPage("error", `Server error: ${err instanceof Error ? err.message : "unknown"}`));
    }
  });

  // GET /api/auth/linear/status?companyId=xxx
  router.get("/status", async (req, res) => {
    assertBoard(req);
    const companyId = req.query.companyId as string;
    if (!companyId) {
      res.status(400).json({ error: "companyId required" });
      return;
    }
    assertCompanyAccess(req, companyId);

    const existing = await svc.getByName(companyId, LINEAR_SECRET_NAME);

    // If connected, fetch issue stats from Linear
    let openIssueCount: number | null = null;
    let highestIssueNumber: number | null = null;
    let teamKey: string | null = null;
    let currentCounter: number | null = null;
    // BLO-31227: `/status` reported `teams.nodes[0]`, which read as a real
    // scoping of the connection and sent readers after the wrong problem.
    let teamResolution: string | null = null;

    if (existing) {
      try {
        const tokenValue = await svc.resolveSecretValue(companyId, existing.id, "latest");
        const statsRes = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: { Authorization: tokenValue, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query {
              teams {
                nodes {
                  id
                  key
                  issueCount
                  issues(filter: { state: { type: { nin: ["completed", "canceled", "cancelled"] } } }, first: 250) {
                    nodes { id }
                  }
                }
              }
            }`,
          }),
        });
        if (statsRes.ok) {
          const data = (await statsRes.json()) as {
            data?: {
              teams?: { nodes?: Array<{ id: string; key: string; issueCount: number; issues: { nodes: Array<{ id: string }> } }> };
            };
            errors?: Array<{ message: string }>;
          };
          if (data.errors?.length) {
            console.warn("[linear-auth] GraphQL errors:", data.errors);
          }
          const visible = data.data?.teams?.nodes ?? [];
          const [statusCompany] = await db
            .select()
            .from(companies)
            .where(eq(companies.id, companyId))
            .limit(1);
          const resolution = resolveLinearTeam(visible, {
            configuredTeamId: await readLinearPluginSetting(db, companyId, "teamId"),
            issuePrefix: statusCompany?.issuePrefix ?? null,
          });
          teamResolution = resolution.team ? resolution.matchedBy : resolution.reason;
          const resolvedTeamId = resolution.team?.id ?? null;
          // Unresolved: omit teamKey rather than reporting an arbitrary team.
          const team = resolvedTeamId
            ? visible.find((candidate) => candidate.id === resolvedTeamId) ?? null
            : null;
          openIssueCount = team?.issues?.nodes?.length ?? null;
          teamKey = team?.key ?? null;

          // Fetch highest issue number (sort by number descending, take first)
          if (team?.id) {
            try {
              const highRes = await fetch("https://api.linear.app/graphql", {
                method: "POST",
                headers: { Authorization: tokenValue, "Content-Type": "application/json" },
                body: JSON.stringify({
                  query: `query($teamId: ID!) {
                    issues(
                      filter: { team: { id: { eq: $teamId } } }
                      orderBy: updatedAt
                      first: 100
                    ) { nodes { number } }
                  }`,
                  variables: { teamId: team.id },
                }),
              });
              if (highRes.ok) {
                const highData = (await highRes.json()) as {
                  data?: { issues?: { nodes?: Array<{ number: number }> } };
                  errors?: Array<{ message: string }>;
                };
                if (highData.errors?.length) {
                  console.warn("[linear-auth] highest number query errors:", highData.errors);
                }
                const numbers = highData.data?.issues?.nodes?.map((n) => n.number) ?? [];
                highestIssueNumber = numbers.length > 0 ? Math.max(...numbers) : null;
              }
            } catch (err) {
              console.warn("[linear-auth] failed to fetch highest issue number:", err);
            }
            if (highestIssueNumber === null) highestIssueNumber = team.issueCount;
          }
        } else {
          console.warn("[linear-auth] status fetch failed:", statsRes.status, await statsRes.text());
        }
      } catch (err) {
        console.warn("[linear-auth] status fetch error:", err);
      }

      // Get the company's current counter
      const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
      currentCounter = company?.issueCounter ?? null;
    }

    res.json({
      connected: !!existing,
      secretId: existing?.id ?? null,
      configured: !!config.clientId,
      openIssueCount,
      highestIssueNumber,
      currentCounter,
      teamKey,
      teamResolution,
    });
  });

  // POST /api/auth/linear/import?companyId=xxx
  // Server-side import with direct DB access — sets exact issue numbers from Linear
  router.post("/import", async (req, res) => {
    assertBoard(req);
    const companyId = req.query.companyId as string;
    if (!companyId) {
      res.status(400).json({ error: "companyId required" });
      return;
    }
    assertCompanyAccess(req, companyId);

    // Prefer the plugin's initial-import job — it shares secrets/teamId with
    // the working webhook sync and avoids the legacy team-key derivation bug.
    if (config.triggerPluginJob) {
      try {
        const triggered = await config.triggerPluginJob("initial-import");
        if (triggered) {
          // Include zero-valued legacy fields so the UI's
          // `${imported} issues, ${projects} projects, ${labels} labels`
          // template renders cleanly. The job runs async; real counts arrive
          // via webhook sync over time.
          res.json({
            ok: true,
            triggered: true,
            runId: triggered.runId,
            jobId: triggered.jobId,
            imported: 0,
            projects: 0,
            labels: 0,
            message: "Initial import job started in background. Issues will appear as the plugin syncs them.",
          });
          return;
        }
        res.status(503).json({
          error: "Linear plugin's initial-import job is not installed yet. Try reconnecting Linear first.",
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: `Failed to trigger initial-import: ${message}` });
        return;
      }
    }

    try {
      const { issues, pluginState } = await import("@paperclipai/db");

      // Get the Linear token
      const secret = await svc.getByName(companyId, LINEAR_SECRET_NAME);
      if (!secret) {
        res.status(400).json({ error: "Linear not connected" });
        return;
      }
      const token = await svc.resolveSecretValue(companyId, secret.id, "latest");

      // Get company info for prefix
      const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
      if (!company) {
        res.status(404).json({ error: "Company not found" });
        return;
      }

      // Get the Linear plugin for storing link state
      const [plugin] = await db
        .select()
        .from(plugins)
        .where(eq(plugins.pluginKey, "paperclip-plugin-linear"))
        .limit(1);

      // Get config for teamId
      let teamId = "";
      if (plugin) {
        const [cfg] = await db
          .select()
          .from(pluginConfig)
          .where(and(eq(pluginConfig.pluginId, plugin.id), eq(pluginConfig.companyId, companyId)));
        teamId = (cfg?.configJson as Record<string, unknown>)?.teamId as string ?? "";
      }

      if (!teamId) {
        res.status(400).json({ error: "No team ID configured" });
        return;
      }

      // ── Sync projects from Linear ──
      const projectMap = new Map<string, string>(); // Linear project ID → Paperclip project ID
      const linearProjectsRes = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: { Authorization: token, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `query { projects { nodes { id name description status { name } startDate targetDate } } }`,
        }),
      });
      if (linearProjectsRes.ok) {
        const projData = (await linearProjectsRes.json()) as {
          data?: { projects?: { nodes?: Array<{
            id: string; name: string; description: string | null;
            status: { name: string }; startDate: string | null; targetDate: string | null;
          }> } };
        };
        const linearStatusMap: Record<string, string> = {
          "Planned": "planned", "Backlog": "backlog",
          "In Progress": "in_progress", "Started": "in_progress",
          "Completed": "completed", "Done": "completed",
          "Canceled": "cancelled", "Cancelled": "cancelled",
          "Paused": "backlog",
        };
        for (const lp of projData.data?.projects?.nodes ?? []) {
          const [existing] = await db
            .select()
            .from(projects)
            .where(and(eq(projects.companyId, companyId), eq(projects.name, lp.name)))
            .limit(1);
          const status = linearStatusMap[lp.status.name] ?? "backlog";
          if (existing) {
            projectMap.set(lp.id, existing.id);
            await db.update(projects)
              .set({ description: lp.description, status, targetDate: lp.targetDate, updatedAt: new Date() })
              .where(eq(projects.id, existing.id));
          } else {
            const [created] = await db.insert(projects).values({
              companyId,
              name: lp.name,
              description: lp.description,
              status,
              targetDate: lp.targetDate,
            }).returning();
            projectMap.set(lp.id, created.id);
            console.log(`[linear-import] created project: ${lp.name}`);
          }
        }
        console.log(`[linear-import] synced ${projectMap.size} projects from Linear`);
      }

      // ── Label cache ──
      const labelCache = new Map<string, string>(); // label name → Paperclip label ID
      const existingLabels = await db
        .select()
        .from(labels)
        .where(eq(labels.companyId, companyId));
      for (const l of existingLabels) {
        labelCache.set(l.name, l.id);
      }
      const defaultColors = ["#6366f1", "#ec4899", "#f59e0b", "#10b981", "#3b82f6", "#8b5cf6", "#ef4444", "#14b8a6"];
      let colorIdx = 0;

      // Fetch all open issues from Linear with pagination
      let imported = 0;
      let cursor: string | undefined;
      let hasMore = true;
      let highestImportedNumber = 0;

      const priorityMap: Record<number, string> = {
        0: "low", 1: "critical", 2: "high", 3: "medium", 4: "low",
      };
      const statusMap: Record<string, string> = {
        backlog: "backlog", unstarted: "todo", started: "in_progress",
        completed: "done", canceled: "cancelled", cancelled: "cancelled",
      };

      while (hasMore) {
        const issuesRes = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: { Authorization: token, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query($teamId: ID!, $after: String) {
              issues(
                filter: { team: { id: { eq: $teamId } }, state: { type: { nin: ["completed", "canceled", "cancelled"] } } }
                first: 50
                after: $after
                orderBy: updatedAt
              ) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  id number identifier title description url priority estimate
                  createdAt updatedAt
                  state { name type }
                  assignee { name email }
                  labels { nodes { name color } }
                  project { id name }
                  cycle { id name number startsAt endsAt description }
                }
              }
            }`,
            variables: { teamId, after: cursor ?? null },
          }),
        });

        if (!issuesRes.ok) {
          const text = await issuesRes.text();
          console.error("[linear-import] fetch failed:", issuesRes.status, text);
          break;
        }

        const issuesData = (await issuesRes.json()) as {
          data?: {
            issues?: {
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: Array<{
                id: string; number: number; identifier: string;
                title: string; description: string | null; url: string;
                priority: number; estimate: number | null;
                createdAt: string; updatedAt: string;
                state: { name: string; type: string };
                assignee: { name: string; email: string } | null;
                labels: { nodes: Array<{ name: string; color: string }> };
                project: { id: string; name: string } | null;
                cycle: { id: string; name: string; number: number; startsAt: string; endsAt: string; description: string | null } | null;
              }>;
            };
          };
          errors?: Array<{ message: string }>;
        };

        if (issuesData.errors?.length) {
          console.error("[linear-import] GraphQL errors:", issuesData.errors);
          break;
        }

        const nodes = issuesData.data?.issues?.nodes ?? [];

        for (const li of nodes) {
          // Check if already imported (by identifier)
          const [existingIssue] = await db
            .select({ id: issues.id })
            .from(issues)
            .where(eq(issues.identifier, li.identifier))
            .limit(1);
          if (existingIssue) continue;

          const priority = priorityMap[li.priority] ?? "medium";
          const status = statusMap[li.state.type] ?? "backlog";
          const labelNames = li.labels.nodes.map((l) => l.name);

          // Build description with Linear metadata
          const metaLines = [
            `> **Linear**: [${li.identifier}](${li.url})`,
            `> **Status**: ${li.state.name}`,
            ...(li.assignee ? [`> **Assignee**: ${li.assignee.name}`] : []),
            ...(labelNames.length > 0 ? [`> **Labels**: ${labelNames.join(", ")}`] : []),
          ];
          const description = [metaLines.join("\n"), "", li.description ?? ""].join("\n").trim() || null;

          // Map project if available
          const projectId = li.project?.id ? projectMap.get(li.project.id) : undefined;

          try {
            // Insert directly with exact issue number from Linear
            await db.insert(issues).values({
              companyId,
              issueNumber: li.number,
              identifier: li.identifier,
              title: li.title,
              description,
              status,
              priority,
              estimate: li.estimate ?? null,
              originKind: "linear",
              originId: li.id,
              ...(projectId ? { projectId } : {}),
              ...(status === "in_progress" ? { startedAt: new Date() } : {}),
            });

            // Track highest number for counter update
            if (li.number > highestImportedNumber) {
              highestImportedNumber = li.number;
            }

            // Get the created issue ID
            const [created] = await db
              .select({ id: issues.id })
              .from(issues)
              .where(eq(issues.identifier, li.identifier))
              .limit(1);

            // Sync labels: create missing labels and link to issue
            if (created && li.labels.nodes.length > 0) {
              for (const ll of li.labels.nodes) {
                let labelId = labelCache.get(ll.name);
                if (!labelId) {
                  const color = ll.color || defaultColors[colorIdx % defaultColors.length];
                  colorIdx++;
                  const [createdLabel] = await db.insert(labels).values({
                    companyId,
                    name: ll.name,
                    color,
                  }).onConflictDoNothing().returning();
                  if (createdLabel) {
                    labelId = createdLabel.id;
                    labelCache.set(ll.name, createdLabel.id);
                  } else {
                    // Already exists (race condition), fetch it
                    const [existing] = await db.select().from(labels)
                      .where(and(eq(labels.companyId, companyId), eq(labels.name, ll.name)))
                      .limit(1);
                    if (existing) {
                      labelId = existing.id;
                      labelCache.set(ll.name, existing.id);
                    }
                  }
                }
                if (labelId) {
                  await db.insert(issueLabels).values({
                    issueId: created.id,
                    labelId,
                    companyId,
                  }).onConflictDoNothing();
                }
              }
            }

            // Sync cycle: find or create, then link to issue
            if (created && li.cycle) {
              const [existingCycle] = await db.select().from(cycles)
                .where(and(eq(cycles.companyId, companyId), eq(cycles.originId, li.cycle.id)))
                .limit(1);
              let cycleId: string;
              if (existingCycle) {
                cycleId = existingCycle.id;
              } else {
                const [createdCycle] = await db.insert(cycles).values({
                  companyId,
                  name: li.cycle.name,
                  description: li.cycle.description,
                  number: li.cycle.number,
                  startsAt: li.cycle.startsAt,
                  endsAt: li.cycle.endsAt,
                  originId: li.cycle.id,
                }).onConflictDoNothing().returning();
                if (createdCycle) {
                  cycleId = createdCycle.id;
                } else {
                  const [fallback] = await db.select().from(cycles)
                    .where(and(eq(cycles.companyId, companyId), eq(cycles.originId, li.cycle.id)))
                    .limit(1);
                  cycleId = fallback?.id ?? "";
                }
              }
              if (cycleId) {
                await db.insert(issueCycles).values({
                  issueId: created.id,
                  cycleId,
                  companyId,
                }).onConflictDoNothing();
              }
            }

            // Store link in plugin state if plugin exists
            if (plugin && created) {
              const linkData = {
                paperclipIssueId: created.id,
                paperclipCompanyId: companyId,
                linearIssueId: li.id,
                linearIdentifier: li.identifier,
                linearUrl: li.url,
                syncDirection: "bidirectional",
                lastSyncAt: new Date().toISOString(),
                lastLinearStateType: li.state.type,
                lastCommentSyncAt: null,
              };

              await db.insert(pluginState).values({
                pluginId: plugin.id,
                scopeKind: "instance",
                scopeId: null,
                namespace: "default",
                stateKey: `link:${created.id}`,
                valueJson: JSON.stringify(linkData),
              }).onConflictDoNothing();

              await db.insert(pluginState).values({
                pluginId: plugin.id,
                scopeKind: "instance",
                scopeId: null,
                namespace: "default",
                stateKey: `linear:${li.id}`,
                valueJson: JSON.stringify(created.id),
              }).onConflictDoNothing();
            }

            imported++;
          } catch (err) {
            console.warn(`[linear-import] failed to import ${li.identifier}:`, err);
          }
        }

        hasMore = issuesData.data?.issues?.pageInfo.hasNextPage ?? false;
        cursor = issuesData.data?.issues?.pageInfo.endCursor ?? undefined;
      }

      await raiseIssueCounterAfterImport(db, companyId, highestImportedNumber, req.actor.userId ?? "board");

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "linear.import_completed",
        entityType: "company",
        entityId: companyId,
        details: { imported, highestNumber: highestImportedNumber, projects: projectMap.size, labels: labelCache.size },
      });

      console.log(`[linear-import] imported ${imported} issues, ${projectMap.size} projects, ${labelCache.size} labels, highest number: ${highestImportedNumber}`);
      res.json({ ok: true, imported, highestNumber: highestImportedNumber, projects: projectMap.size, labels: labelCache.size });
    } catch (err) {
      console.error("[linear-import] error:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : "Import failed" });
    }
  });

  // POST /api/auth/linear/sync — re-sync all linked issues from Linear
  // Syncs: status, priority, title, description, labels, project
  router.post("/sync", async (req, res) => {
    assertBoard(req);
    const companyId = req.query.companyId as string;
    if (!companyId) {
      res.status(400).json({ error: "companyId required" });
      return;
    }
    assertCompanyAccess(req, companyId);

    // Prefer the plugin's periodic-sync job — same reason as /import above.
    // The legacy fetch derives teamKey from the first issue's identifier
    // prefix and uses a separate token store, which produces "0 synced, N
    // errors" when the legacy token is stale or the team key doesn't line up.
    if (config.triggerPluginJob) {
      try {
        const triggered = await config.triggerPluginJob("periodic-sync");
        if (triggered) {
          res.json({
            ok: true,
            triggered: true,
            runId: triggered.runId,
            jobId: triggered.jobId,
            synced: 0,
            errors: 0,
            message: "Sync job started in background. Linked issues will refresh as the plugin processes them.",
          });
          return;
        }
        res.status(503).json({
          error: "Linear plugin's periodic-sync job is not installed yet. Try reconnecting Linear first.",
        });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: `Failed to trigger periodic-sync: ${message}` });
        return;
      }
    }

    try {
      const { issues: issuesTable } = await import("@paperclipai/db");

      const secret = await svc.getByName(companyId, LINEAR_SECRET_NAME);
      if (!secret) {
        res.status(400).json({ error: "Linear not connected" });
        return;
      }
      const token = await svc.resolveSecretValue(companyId, secret.id, "latest");

      // Look up Linear plugin for link backfill
      const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, "paperclip-plugin-linear")).limit(1);

      // Get all Paperclip issues with Linear identifiers
      const paperclipIssues = await db
        .select()
        .from(issuesTable)
        .where(eq(issuesTable.companyId, companyId));

      const linearIssues = paperclipIssues.filter(
        (i) => i.identifier && /^[A-Z]+-\d+$/.test(i.identifier),
      );

      // Extract team key from first issue identifier (e.g. "LUC" from "LUC-15")
      const teamKey = linearIssues[0]?.identifier?.split("-")[0];

      if (linearIssues.length === 0) {
        res.json({ ok: true, synced: 0, message: "No linked issues found" });
        return;
      }

      // Import all Linear projects into Paperclip (not just ones with issues)
      const linearProjectsRes = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: { Authorization: token, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `query { projects { nodes { id name description status { name } startDate targetDate } } }`,
        }),
      });
      const projectMap = new Map<string, string>(); // Linear project ID → Paperclip project ID
      if (linearProjectsRes.ok) {
        const projData = (await linearProjectsRes.json()) as {
          data?: { projects?: { nodes?: Array<{
            id: string; name: string; description: string | null;
            status: { name: string }; startDate: string | null; targetDate: string | null;
          }> } };
        };
        const linearStatusMap: Record<string, string> = {
          "Planned": "planned", "Backlog": "backlog",
          "In Progress": "in_progress", "Started": "in_progress",
          "Completed": "completed", "Done": "completed",
          "Canceled": "cancelled", "Cancelled": "cancelled",
          "Paused": "backlog",
        };
        for (const lp of projData.data?.projects?.nodes ?? []) {
          const [existing] = await db
            .select()
            .from(projects)
            .where(and(eq(projects.companyId, companyId), eq(projects.name, lp.name)))
            .limit(1);
          const status = linearStatusMap[lp.status.name] ?? "backlog";
          if (existing) {
            projectMap.set(lp.id, existing.id);
            // Update status/description
            await db.update(projects)
              .set({ description: lp.description, status, targetDate: lp.targetDate, updatedAt: new Date() })
              .where(eq(projects.id, existing.id));
          } else {
            const [created] = await db.insert(projects).values({
              companyId,
              name: lp.name,
              description: lp.description,
              status,
              targetDate: lp.targetDate,
            }).returning();
            projectMap.set(lp.id, created.id);
            console.log(`[linear-sync] created project: ${lp.name}`);
          }
        }
        console.log(`[linear-sync] synced ${projectMap.size} projects from Linear`);
      }

      // Pre-fetch/create label cache
      const labelCache = new Map<string, string>(); // label name → Paperclip label ID
      const existingLabels = await db
        .select()
        .from(labels)
        .where(eq(labels.companyId, companyId));
      for (const l of existingLabels) {
        labelCache.set(l.name, l.id);
      }

      const statusMap: Record<string, string> = {
        backlog: "backlog", unstarted: "todo", started: "in_progress",
        completed: "done", canceled: "cancelled", cancelled: "cancelled",
      };
      const priorityMap: Record<number, string> = {
        0: "low", 1: "critical", 2: "high", 3: "medium", 4: "low",
      };

      // Linear label colors to Paperclip hex colors
      const defaultColors = ["#6366f1", "#ec4899", "#f59e0b", "#10b981", "#3b82f6", "#8b5cf6", "#ef4444", "#14b8a6"];
      let colorIdx = 0;

      let synced = 0;
      let errors = 0;

      // Batch-fetch all issues from Linear in pages (avoids rate limits from per-issue queries)
      type LinearIssueNode = {
        id: string; identifier: string; title: string;
        description: string | null; url: string; priority: number; estimate: number | null; number: number;
        state: { name: string; type: string };
        assignee: { name: string; email: string } | null;
        labels: { nodes: Array<{ name: string; color: string }> };
        project: { id: string; name: string } | null;
        cycle: { id: string; name: string; number: number; startsAt: string; endsAt: string; description: string | null } | null;
      };

      const linearIssueMap = new Map<string, LinearIssueNode>(); // identifier → Linear issue
      let hasMore = true;
      let cursor: string | undefined;

      while (hasMore) {
        const batchRes = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: { Authorization: token, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query($teamKey: String!, $after: String) {
              issues(
                filter: { team: { key: { eq: $teamKey } } }
                first: 100
                after: $after
                orderBy: updatedAt
              ) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  id identifier title description url priority estimate number
                  state { name type }
                  assignee { name email }
                  labels { nodes { name color } }
                  project { id name }
                  cycle { id name number startsAt endsAt description }
                }
              }
            }`,
            variables: { teamKey: teamKey ?? "LUC", after: cursor ?? null },
          }),
        });

        if (!batchRes.ok) {
          console.warn(`[linear-sync] batch fetch failed: ${batchRes.status}`);
          break;
        }

        const batchData = (await batchRes.json()) as {
          data?: { issues?: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: LinearIssueNode[];
          } };
          errors?: Array<{ message: string }>;
        };

        if (batchData.errors?.length) {
          console.warn("[linear-sync] GraphQL errors:", batchData.errors);
          break;
        }

        for (const node of batchData.data?.issues?.nodes ?? []) {
          linearIssueMap.set(node.identifier, node);
        }

        hasMore = batchData.data?.issues?.pageInfo.hasNextPage ?? false;
        cursor = batchData.data?.issues?.pageInfo.endCursor ?? undefined;
      }

      console.log(`[linear-sync] fetched ${linearIssueMap.size} issues from Linear in batch`);

      for (const pIssue of linearIssues) {
        if (!pIssue.identifier) continue;

        try {
          const li = linearIssueMap.get(pIssue.identifier);
          if (!li) { errors++; continue; }

          const newStatus = statusMap[li.state.type] ?? "backlog";
          const newPriority = priorityMap[li.priority] ?? "medium";

          // Update issue fields
          const patch: Record<string, unknown> = {
            title: li.title,
            status: newStatus,
            priority: newPriority,
            estimate: li.estimate ?? null,
            description: li.description,
            updatedAt: new Date(),
          };

          if (newStatus === "in_progress" && !pIssue.startedAt) {
            patch.startedAt = new Date();
          }
          if (newStatus === "done" && !pIssue.completedAt) {
            patch.completedAt = new Date();
          }

          // Map project
          if (li.project?.id && projectMap.has(li.project.id)) {
            patch.projectId = projectMap.get(li.project.id);
          }

          await db.update(issuesTable)
            .set(patch)
            .where(eq(issuesTable.id, pIssue.id));

          // Sync labels: create missing labels, link to issue
          if (li.labels.nodes.length > 0) {
            // Remove existing label links for this issue
            await db.delete(issueLabels)
              .where(eq(issueLabels.issueId, pIssue.id));

            for (const ll of li.labels.nodes) {
              // Find or create the label
              let labelId = labelCache.get(ll.name);
              if (!labelId) {
                const color = ll.color || defaultColors[colorIdx % defaultColors.length];
                colorIdx++;
                const [created] = await db.insert(labels).values({
                  companyId,
                  name: ll.name,
                  color,
                }).onConflictDoNothing().returning();
                if (created) {
                  labelId = created.id;
                  labelCache.set(ll.name, created.id);
                } else {
                  // Already exists (race condition), fetch it
                  const [existing] = await db.select().from(labels)
                    .where(and(eq(labels.companyId, companyId), eq(labels.name, ll.name)))
                    .limit(1);
                  if (existing) {
                    labelId = existing.id;
                    labelCache.set(ll.name, existing.id);
                  }
                }
              }

              // Link label to issue
              if (labelId) {
                await db.insert(issueLabels).values({
                  issueId: pIssue.id,
                  labelId,
                  companyId,
                }).onConflictDoNothing();
              }
            }
          }

          // Sync cycle
          if (li.cycle) {
            // Remove existing cycle links for this issue
            await db.delete(issueCycles).where(eq(issueCycles.issueId, pIssue.id));

            const [existingCycle] = await db.select().from(cycles)
              .where(and(eq(cycles.companyId, companyId), eq(cycles.originId, li.cycle.id)))
              .limit(1);
            let cycleId: string;
            if (existingCycle) {
              cycleId = existingCycle.id;
              // Update cycle details
              await db.update(cycles).set({
                name: li.cycle.name,
                number: li.cycle.number,
                startsAt: li.cycle.startsAt,
                endsAt: li.cycle.endsAt,
                description: li.cycle.description,
                updatedAt: new Date(),
              }).where(eq(cycles.id, existingCycle.id));
            } else {
              const [createdCycle] = await db.insert(cycles).values({
                companyId,
                name: li.cycle.name,
                description: li.cycle.description,
                number: li.cycle.number,
                startsAt: li.cycle.startsAt,
                endsAt: li.cycle.endsAt,
                originId: li.cycle.id,
              }).onConflictDoNothing().returning();
              if (createdCycle) {
                cycleId = createdCycle.id;
              } else {
                const [fallback] = await db.select().from(cycles)
                  .where(and(eq(cycles.companyId, companyId), eq(cycles.originId, li.cycle.id)))
                  .limit(1);
                cycleId = fallback?.id ?? "";
              }
            }
            if (cycleId) {
              await db.insert(issueCycles).values({
                issueId: pIssue.id,
                cycleId,
                companyId,
              }).onConflictDoNothing();
            }
          }

          // Backfill plugin state link if missing (needed for webhook lookups)
          if (plugin) {
            const { pluginState: pluginStateTable } = await import("@paperclipai/db");
            const [existingLink] = await db.select()
              .from(pluginStateTable)
              .where(eq(pluginStateTable.stateKey, `linear:${li.id}`))
              .limit(1);

            if (!existingLink) {
              await db.insert(pluginStateTable).values({
                pluginId: plugin.id,
                scopeKind: "instance",
                scopeId: null,
                namespace: "default",
                stateKey: `link:${pIssue.id}`,
                valueJson: JSON.stringify({
                  paperclipIssueId: pIssue.id,
                  paperclipCompanyId: companyId,
                  linearIssueId: li.id,
                  linearIdentifier: li.identifier,
                  linearUrl: li.url,
                  syncDirection: "bidirectional",
                  lastSyncAt: new Date().toISOString(),
                }),
              }).onConflictDoNothing();
              await db.insert(pluginStateTable).values({
                pluginId: plugin.id,
                scopeKind: "instance",
                scopeId: null,
                namespace: "default",
                stateKey: `linear:${li.id}`,
                valueJson: JSON.stringify(pIssue.id),
              }).onConflictDoNothing();
            }
          }

          synced++;
        } catch (err) {
          console.warn(`[linear-sync] failed to sync ${pIssue.identifier}:`, err);
          errors++;
        }
      }

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "linear.full_sync",
        entityType: "company",
        entityId: companyId,
        details: { synced, errors, total: linearIssues.length, projects: projectMap.size, labels: labelCache.size },
      });

      console.log(`[linear-sync] full sync: ${synced} issues, ${projectMap.size} projects, ${labelCache.size} labels`);
      res.json({ ok: true, synced, errors, total: linearIssues.length, projects: projectMap.size, labels: labelCache.size });
    } catch (err) {
      console.error("[linear-sync] error:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : "Sync failed" });
    }
  });

  // POST /api/auth/linear/configure — update prefix and counter.
  // 200: every requested change was applied. 409: some part was refused (a
  // counter below the stored floor). A 409 is not all-or-nothing: the other
  // part of the request may already be applied — `changed` says whether it
  // was, and `issuePrefix`/`issueCounter` are the identity as it now stands.
  router.post("/configure", async (req, res) => {
    assertBoard(req);
    const companyId = req.query.companyId as string;
    if (!companyId) {
      res.status(400).json({ error: "companyId required" });
      return;
    }
    assertCompanyAccess(req, companyId);

    const { prefix, startAt } = req.body as { prefix?: string; startAt?: number };

    // The board asking for a prefix here IS the explicit confirmation BLO-31228
    // requires; the counter floor still applies, to anyone — there is no
    // counter-reset path, because identifiers below the stored counter have
    // already been handed out.
    const identity = await setCompanyIssueIdentity(db, {
      companyId,
      prefix: prefix ?? null,
      counter: typeof startAt === "number" && startAt >= 0 ? startAt : null,
      confirmPrefixChange: true,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      reason: "linear-configure-endpoint",
    });

    // A refused change must not read as success: 409 with what was refused and
    // the identity as it now stands (`changed` says whether any other part of
    // the request was applied).
    res.status(identity.refusals.length > 0 ? 409 : 200).json({
      ...(identity.refusals.length > 0 ? { error: "Issue identity change refused" } : {}),
      issuePrefix: identity.issuePrefix,
      issueCounter: identity.issueCounter,
      changed: identity.changed,
      refusals: identity.refusals,
    });
  });

  // POST /api/auth/linear/disconnect?companyId=xxx
  router.post("/disconnect", async (req, res) => {
    assertBoard(req);
    const companyId = req.query.companyId as string;
    if (!companyId) {
      res.status(400).json({ error: "companyId required" });
      return;
    }
    assertCompanyAccess(req, companyId);

    const existing = await svc.getByName(companyId, LINEAR_SECRET_NAME);
    if (existing) {
      // Try to revoke the token with Linear
      try {
        const tokenValue = await svc.resolveSecretValue(companyId, existing.id, "latest");
        if (tokenValue) {
          await fetch(LINEAR_REVOKE_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ access_token: tokenValue }),
          });
        }
      } catch {
        // Best-effort revocation
      }

      await svc.remove(existing.id);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "linear.disconnected",
        entityType: "secret",
        entityId: LINEAR_SECRET_NAME,
      });
    }

    res.json({ disconnected: true });
  });

  // POST /api/auth/linear/webhook — inbound webhook from Linear
  // No session auth: the Linear-Signature HMAC is the authentication.
  router.post("/webhook", async (req, res) => {
    const signedCompanyIds = await companiesSigningLinearWebhook(
      db,
      (req as unknown as { rawBody?: Buffer }).rawBody,
      req.get("linear-signature"),
    );
    if (signedCompanyIds.length === 0) {
      console.warn("[linear-webhook] refused: no configured linearWebhookSigningSecret matches the signature");
      res.status(401).json({ error: "Invalid Linear webhook signature" });
      return;
    }
    const signedCompanies = signedCompanyIds.map((id) => ({ id }));

    const payload = req.body as Record<string, unknown>;
    // The timestamp is inside the signed body, so a captured delivery expires.
    const sentAt = payload?.webhookTimestamp;
    const ageMs = typeof sentAt === "number" ? Date.now() - sentAt : NaN;
    if (!(ageMs >= -LINEAR_WEBHOOK_MAX_SKEW_MS && ageMs <= LINEAR_WEBHOOK_MAX_AGE_MS)) {
      console.warn("[linear-webhook] refused: webhookTimestamp is missing, too old or in the future");
      res.status(401).json({ error: "Stale Linear webhook delivery" });
      return;
    }
    if (!payload) {
      res.status(200).json({ ok: true }); // Always return 200 to Linear
      return;
    }

    const action = payload.action as string | undefined;
    const type = payload.type as string | undefined;
    const data = payload.data as Record<string, unknown> | undefined;

    if (!data || !type || !action) {
      console.log(`[linear-webhook] skipped: missing data/type/action`);
      res.status(200).json({ ok: true });
      return;
    }

    console.log(`[linear-webhook] received: type=${type} action=${action} id=${data.id}`);

    try {
      const { issues: issuesTable, pluginState: pluginStateTable } = await import("@paperclipai/db");

      // Find the plugin to look up links
      const [plugin] = await db
        .select()
        .from(plugins)
        .where(eq(plugins.pluginKey, "paperclip-plugin-linear"))
        .limit(1);

      if (!plugin) {
        console.log(`[linear-webhook] no Linear plugin installed, skipping`);
        res.status(200).json({ ok: true });
        return;
      }

      // The body hash is signed content; the Linear-Delivery header is not.
      const deliveryKey = crypto.createHash("sha256").update((req as unknown as { rawBody: Buffer }).rawBody).digest("hex");
      const deliveries = and(
        eq(pluginStateTable.pluginId, plugin.id),
        eq(pluginStateTable.namespace, LINEAR_DELIVERY_NAMESPACE),
      );
      const [processed] = await db.select().from(pluginStateTable)
        .where(and(deliveries, eq(pluginStateTable.stateKey, deliveryKey)))
        .limit(1);
      if (processed) {
        res.status(200).json({ ok: true });
        return;
      }

      const linearIssueId = data.id as string | undefined;
      if (!linearIssueId) {
        res.status(200).json({ ok: true });
        return;
      }

      // Look up the Paperclip issue via plugin state link
      const [linkEntry] = await db
        .select()
        .from(pluginStateTable)
        .where(eq(pluginStateTable.stateKey, `linear:${linearIssueId}`))
        .limit(1);

      let paperclipIssueId: string | null = null;

      if (linkEntry) {
        // valueJson may be a JSON-encoded string ('"uuid"') or a raw string ('uuid')
        const raw = String(linkEntry.valueJson);
        try {
          paperclipIssueId = JSON.parse(raw);
        } catch {
          paperclipIssueId = raw;
        }
      } else {
        // Fallback: look up by identifier (Linear sends identifier in webhook payload)
        const identifier = data.identifier as string | undefined;
        console.log(`[linear-webhook] no link for linear:${linearIssueId}, trying identifier: ${identifier}`);
        if (identifier) {
          const [issueByIdentifier] = await db.select({ id: issuesTable.id })
            .from(issuesTable)
            .where(and(eq(issuesTable.identifier, identifier), inArray(issuesTable.companyId, signedCompanyIds)))
            .limit(1);
          if (issueByIdentifier) {
            paperclipIssueId = issueByIdentifier.id;
            // Backfill the link for future webhook lookups
            await db.insert(pluginStateTable).values({
              pluginId: plugin.id,
              scopeKind: "instance",
              scopeId: null,
              namespace: "default",
              stateKey: `linear:${linearIssueId}`,
              valueJson: JSON.stringify(paperclipIssueId),
            }).onConflictDoNothing();
            console.log(`[linear-webhook] backfilled link for ${identifier}`);
          }
        }
      }

      if (!paperclipIssueId) {
        console.log(`[linear-webhook] could not resolve issue for Linear ID ${linearIssueId}`);
        res.status(200).json({ ok: true });
        return;
      }

      // Look up the Paperclip issue for companyId (needed for activity logging)
      const [paperclipIssue] = await db
        .select({ companyId: issuesTable.companyId, identifier: issuesTable.identifier })
        .from(issuesTable)
        .where(eq(issuesTable.id, paperclipIssueId))
        .limit(1);

      const companyId = paperclipIssue?.companyId;
      if (!companyId || !signedCompanyIds.includes(companyId)) {
        res.status(200).json({ ok: true });
        return;
      }
      const issueIdentifier = paperclipIssue?.identifier ?? paperclipIssueId;

      // Handle issue updates
      if (type === "Issue" && action === "update") {
        const statusMap: Record<string, string> = {
          backlog: "backlog", unstarted: "todo", started: "in_progress",
          completed: "done", canceled: "cancelled", cancelled: "cancelled",
        };
        const priorityMap: Record<number, string> = {
          0: "low", 1: "critical", 2: "high", 3: "medium", 4: "low",
        };

        const patch: Record<string, unknown> = {};
        const changedFields: string[] = [];

        // Status
        const state = data.state as Record<string, unknown> | undefined;
        if (state?.type) {
          const newStatus = statusMap[state.type as string];
          if (newStatus) {
            patch.status = newStatus;
            changedFields.push(`status → ${newStatus}`);
            // Track timestamps for status transitions
            if (newStatus === "in_progress") patch.startedAt = new Date();
            if (newStatus === "done") patch.completedAt = new Date();
          }
        }

        // Priority
        if (data.priority !== undefined) {
          const newPriority = priorityMap[data.priority as number];
          if (newPriority) {
            patch.priority = newPriority;
            changedFields.push(`priority → ${newPriority}`);
          }
        }

        // Title
        if (data.title) {
          patch.title = data.title;
          changedFields.push("title");
        }

        // Description
        if (data.description !== undefined) {
          patch.description = data.description as string | null;
          changedFields.push("description");
        }

        // Estimate
        if (data.estimate !== undefined) {
          patch.estimate = (data.estimate as number) ?? null;
          changedFields.push(`estimate → ${data.estimate ?? "none"}`);
        }

        // Due date
        if (data.dueDate !== undefined) {
          patch.dueDate = data.dueDate as string | null;
          changedFields.push(`dueDate → ${data.dueDate ?? "none"}`);
        }

        if (Object.keys(patch).length > 0) {
          await db.update(issuesTable)
            .set({ ...patch, updatedAt: new Date() })
            .where(eq(issuesTable.id, paperclipIssueId));

          // Log activity with flat field keys for toast rendering
          if (companyId) {
            const activityDetails: Record<string, unknown> = {
              source: "linear",
              fields: changedFields,
            };
            // Include flat keys so the UI toast can describe the change
            if (patch.status) activityDetails.status = patch.status;
            if (patch.priority) activityDetails.priority = patch.priority;
            if (patch.title) activityDetails.title = patch.title;
            if (patch.description !== undefined) activityDetails.description = "updated";
            if (patch.estimate !== undefined) activityDetails.estimate = patch.estimate;

            await logActivity(db, {
              companyId,
              actorType: "user",
              actorId: "linear-webhook",
              action: "issue.updated",
              entityType: "issue",
              entityId: paperclipIssueId,
              details: activityDetails,
            });

            // Publish live event so UI updates in real-time + shows toast
            const { publishLiveEvent } = await import("../services/live-events.js");
            publishLiveEvent({
              companyId,
              type: "activity.logged",
              payload: {
                entityType: "issue",
                entityId: paperclipIssueId,
                action: "issue.updated",
                actorType: "user",
                actorId: "linear-webhook",
                details: activityDetails,
              },
            });
          }

          console.log(`[linear-webhook] updated ${issueIdentifier}: ${changedFields.join(", ")}`);
        }
      }

      // Handle issue creation from Linear (new issues created in Linear appear in Paperclip)
      if (type === "Issue" && action === "create") {
        const identifier = data.identifier as string | undefined;
        if (identifier && companyId) {
          // Check if already exists
          const [existing] = await db.select({ id: issuesTable.id }).from(issuesTable)
            .where(eq(issuesTable.identifier, identifier)).limit(1);

          if (!existing) {
            const statusMap: Record<string, string> = {
              backlog: "backlog", unstarted: "todo", started: "in_progress",
              completed: "done", canceled: "cancelled", cancelled: "cancelled",
            };
            const priorityMap: Record<number, string> = {
              0: "low", 1: "critical", 2: "high", 3: "medium", 4: "low",
            };
            const state = data.state as Record<string, unknown> | undefined;
            const status = statusMap[(state?.type as string) ?? "backlog"] ?? "backlog";
            const priority = priorityMap[(data.priority as number) ?? 0] ?? "medium";

            await db.insert(issuesTable).values({
              companyId,
              issueNumber: data.number as number,
              identifier,
              title: (data.title as string) ?? "Untitled",
              description: (data.description as string) ?? null,
              status,
              priority,
              originKind: "linear",
              originId: data.id as string,
            });

            // Create plugin state link for future webhook lookups
            await db.insert(pluginStateTable).values({
              pluginId: plugin.id,
              scopeKind: "instance",
              scopeId: null,
              namespace: "default",
              stateKey: `linear:${data.id}`,
              valueJson: JSON.stringify(paperclipIssueId),
            }).onConflictDoNothing();

            await logActivity(db, {
              companyId,
              actorType: "user",
              actorId: "linear-webhook",
              action: "issue.created",
              entityType: "issue",
              entityId: identifier,
              details: { source: "linear", identifier },
            });

            console.log(`[linear-webhook] created issue from Linear: ${identifier}`);
          }
        }
      }

      // Handle comments (create and update)
      if (type === "Comment" && (action === "create" || action === "update")) {
        const commentBody = data.body as string;
        const userName = (data.user as Record<string, unknown>)?.name as string;

        if (commentBody && !commentBody.includes("[synced from Paperclip]")) {
          const { issueComments } = await import("@paperclipai/db");

          if (companyId) {
            const insertedComments = await db.insert(issueComments).values({
              issueId: paperclipIssueId,
              companyId,
              body: `**${userName || "Linear user"}** (from Linear):\n\n${commentBody}`,
            }).returning({ id: issueComments.id });
            const insertedCommentId = insertedComments[0]?.id ?? null;

            const commentDetails = {
              source: "linear",
              author: userName || "Linear user",
              bodySnippet: commentBody.slice(0, 120),
            };

            await logActivity(db, {
              companyId,
              actorType: "user",
              actorId: "linear-webhook",
              action: "issue.comment_added",
              entityType: "issue",
              entityId: paperclipIssueId,
              details: commentDetails,
            });

            const { publishLiveEvent } = await import("../services/live-events.js");
            publishLiveEvent({
              companyId,
              type: "activity.logged",
              payload: {
                entityType: "issue",
                entityId: paperclipIssueId,
                action: "issue.comment_added",
                actorType: "user",
                actorId: "linear-webhook",
                details: commentDetails,
              },
            });

            // 2026-05-06 BLO-3182 RCA: previously, Linear comments were
            // bridged into paperclip's comment table but no wake was
            // fired -- the operator had to hope the agent's next 5-min
            // heartbeat-timer tick (a) noticed the new comment in its
            // inbox-fetch and (b) didn't classify the wake as a
            // "no change" exit. In the BLO-3182 case neither held.
            // Drive an explicit wake on the assignee with
            // wakeReason=linear_comment + the comment id so the run
            // context carries the trigger, matching what
            // /api/issues/:id/comments does for paperclip-native
            // comments.
            if (config.wakeIssueAssigneeOnComment && insertedCommentId && action === "create") {
              try {
                await config.wakeIssueAssigneeOnComment({
                  companyId,
                  issueId: paperclipIssueId,
                  commentId: insertedCommentId,
                  linearCommentBody: commentBody,
                  linearCommentAuthor: userName ?? null,
                });
              } catch (err) {
                console.error(
                  `[linear-webhook] wakeIssueAssigneeOnComment failed for ${issueIdentifier}:`,
                  err instanceof Error ? err.message : String(err),
                );
              }
            }

            console.log(`[linear-webhook] comment bridged to ${issueIdentifier}`);
          }
        }
      }
      // Handle project updates (Linear → Paperclip)
      if (type === "Project" && (action === "update" || action === "create")) {
        const projectName = data.name as string;
        const projectDesc = data.description as string | null;
        const projectState = (data.state as Record<string, unknown>)?.name as string | undefined;
        const targetDate = data.targetDate as string | null | undefined;

        if (projectName) {
          const linearStatusMap: Record<string, string> = {
            "Planned": "planned", "Backlog": "backlog",
            "In Progress": "in_progress", "Started": "in_progress",
            "Completed": "completed", "Done": "completed",
            "Canceled": "cancelled", "Cancelled": "cancelled",
            "Paused": "backlog",
          };
          const status = projectState ? (linearStatusMap[projectState] ?? "backlog") : undefined;

          for (const c of signedCompanies) {
            const [existing] = await db.select().from(projects)
              .where(and(eq(projects.companyId, c.id), eq(projects.name, projectName)))
              .limit(1);

            if (existing) {
              const patch: Record<string, unknown> = { updatedAt: new Date() };
              if (projectDesc !== undefined) patch.description = projectDesc;
              if (status) patch.status = status;
              if (targetDate !== undefined) patch.targetDate = targetDate;
              await db.update(projects).set(patch).where(eq(projects.id, existing.id));

              await logActivity(db, {
                companyId: c.id,
                actorType: "user",
                actorId: "linear-webhook",
                action: "project.updated",
                entityType: "project",
                entityId: existing.id,
                details: { source: "linear", name: projectName },
              });
              console.log(`[linear-webhook] updated project: ${projectName}`);
            } else {
              const [created] = await db.insert(projects).values({
                companyId: c.id,
                name: projectName,
                description: projectDesc,
                status: status ?? "backlog",
                targetDate: targetDate ?? null,
              }).returning();

              if (created) {
                await logActivity(db, {
                  companyId: c.id,
                  actorType: "user",
                  actorId: "linear-webhook",
                  action: "project.created",
                  entityType: "project",
                  entityId: created.id,
                  details: { source: "linear", name: projectName },
                });
              }
              console.log(`[linear-webhook] created project: ${projectName}`);
            }
          }
        }
      }

      // Handle label changes (Linear → Paperclip)
      if (type === "IssueLabel" && (action === "create" || action === "update")) {
        const labelName = data.name as string;
        const labelColor = data.color as string ?? "#6366f1";
        if (labelName) {
          for (const c of signedCompanies) {
            const [existing] = await db.select().from(labels)
              .where(and(eq(labels.companyId, c.id), eq(labels.name, labelName)))
              .limit(1);
            if (existing) {
              await db.update(labels).set({ color: labelColor, updatedAt: new Date() }).where(eq(labels.id, existing.id));
            } else {
              await db.insert(labels).values({ companyId: c.id, name: labelName, color: labelColor }).onConflictDoNothing();
              console.log(`[linear-webhook] created label: ${labelName}`);
            }
          }
        }
      }

      // Handle issue deletion/archival from Linear → archive in Paperclip
      if (type === "Issue" && action === "remove" && paperclipIssueId) {
        const removed = (await db
          .select({ companyId: issuesTable.companyId, status: issuesTable.status, cancelledAt: issuesTable.cancelledAt })
          .from(issuesTable).where(eq(issuesTable.id, paperclipIssueId)).limit(1))[0];
        const companyIdForDelete = removed?.companyId;

        await db.update(issuesTable)
          .set({
            status: "cancelled",
            // An already-cancelled issue keeps its own close time.
            cancelledAt: (removed?.status === "cancelled" && removed.cancelledAt) || new Date(),
            hiddenAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(issuesTable.id, paperclipIssueId));

        if (companyIdForDelete) {
          await logActivity(db, {
            companyId: companyIdForDelete,
            actorType: "user",
            actorId: "linear-webhook",
            action: "issue.updated",
            entityType: "issue",
            entityId: paperclipIssueId,
            details: { source: "linear", status: "cancelled", reason: "deleted in Linear" },
          });
        }
        console.log(`[linear-webhook] archived issue (deleted in Linear): ${paperclipIssueId}`);
      }

      // Handle project deletion from Linear → archive in Paperclip
      if (type === "Project" && action === "remove") {
        const projectName = data.name as string | undefined;
        if (projectName) {
          for (const c of signedCompanies) {
            const [existing] = await db.select().from(projects)
              .where(and(eq(projects.companyId, c.id), eq(projects.name, projectName)))
              .limit(1);
            if (existing) {
              await db.update(projects)
                .set({ status: "cancelled", updatedAt: new Date() })
                .where(eq(projects.id, existing.id));

              await logActivity(db, {
                companyId: c.id,
                actorType: "user",
                actorId: "linear-webhook",
                action: "project.updated",
                entityType: "project",
                entityId: existing.id,
                details: { source: "linear", status: "cancelled", reason: "deleted in Linear" },
              });
              console.log(`[linear-webhook] archived project (deleted in Linear): ${projectName}`);
            }
          }
        }
      }

      // Handle label deletion from Linear → remove in Paperclip
      if (type === "IssueLabel" && action === "remove") {
        const labelName = data.name as string | undefined;
        if (labelName) {
          for (const c of signedCompanies) {
            const [existing] = await db.select().from(labels)
              .where(and(eq(labels.companyId, c.id), eq(labels.name, labelName)))
              .limit(1);
            if (existing) {
              // Remove label associations then the label itself
              await db.delete(issueLabels).where(eq(issueLabels.labelId, existing.id));
              await db.delete(labels).where(eq(labels.id, existing.id));
              console.log(`[linear-webhook] deleted label: ${labelName}`);
            }
          }
        }
      }

      // Recorded only after processing succeeds, so a delivery cut off by a crash or timeout can be retried.
      await db.delete(pluginStateTable).where(
        and(deliveries, lt(pluginStateTable.updatedAt, new Date(Date.now() - 2 * LINEAR_WEBHOOK_MAX_AGE_MS))),
      );
      await db.insert(pluginStateTable).values({
        pluginId: plugin.id,
        scopeKind: "instance",
        scopeId: null,
        namespace: LINEAR_DELIVERY_NAMESPACE,
        stateKey: deliveryKey,
        valueJson: true,
      }).onConflictDoNothing();
    } catch (err) {
      console.error("[linear-webhook] error:", err);
    }

    res.status(200).json({ ok: true });
  });

  return router;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// A raw "<" inside an inline script can end the script element.
function scriptLiteral(value: string | null): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function linearOAuthPopupPage(query: Record<string, unknown>): string {
  const [code, state, error] = [query.code, query.state, query.error].map((v) =>
    v === undefined ? null : String(v),
  );
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Linear OAuth</title>
<style>body{background:#0a0a0a;color:#a1a1aa;font-family:ui-monospace,monospace;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}.card{text-align:center;padding:2rem}.icon{font-size:48px;margin-bottom:1rem}h1{font-size:14px;font-weight:500;margin:0 0 .5rem}p{font-size:12px;color:#52525b;margin:0}</style></head>
<body><div class="card">
<div class="icon">${error ? "&#10007;" : "&#10003;"}</div>
<h1>${error ? "OAuth Error: " + escapeHtml(error) : "Connecting to Linear..."}</h1>
<p>${error ? "Please try again." : "This window will close automatically."}</p>
</div>
<script>
if(window.opener){window.opener.postMessage({type:"linear-oauth-callback",code:${scriptLiteral(code)},state:${scriptLiteral(state)},error:${scriptLiteral(error)}},"*")}
${error ? "" : "setTimeout(function(){window.close()},2000)"}
</script></body></html>`;
}

function callbackPage(status: "success" | "error", message: string): string {
  const color = status === "success" ? "#22c55e" : "#ef4444";
  const icon = status === "success" ? "&#10003;" : "&#10007;";
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Linear — ${status}</title>
<style>
  body { background: #0a0a0a; color: #a1a1aa; font-family: ui-monospace, monospace; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; padding: 2rem; }
  .icon { font-size: 48px; color: ${color}; margin-bottom: 1rem; }
  h1 { font-size: 14px; font-weight: 500; margin: 0 0 0.5rem; }
  p { font-size: 12px; color: #52525b; margin: 0; }
</style></head>
<body><div class="card">
  <div class="icon">${icon}</div>
  <h1>${escapeHtml(message)}</h1>
  <p>${status === "success" ? "Return to Paperclip to continue." : "Please try again."}</p>
</div>
<script>if("${status}"==="success")setTimeout(()=>window.close(),2000)</script>
</body></html>`;
}
