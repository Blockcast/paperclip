/**
 * Linear OAuth routes for Paperclip.
 *
 * GET  /api/auth/linear/status   — Check if Linear is connected for a company
 * POST /api/auth/linear/disconnect — Remove Linear connection
 *
 * Connecting runs through the Linear plugin's settings UI; app.ts serves the popup page below.
 */

import { Router } from "express";
import crypto from "node:crypto";
import type { Db } from "@paperclipai/db";
import { plugins, pluginConfig, pluginState, companies, labels, issueLabels, projects, cycles, issueCycles, linearIssueLinks, agentWakeupRequests, heartbeatRuns, issues } from "@paperclipai/db";
import { eq, and, gt, inArray, lt, notInArray, or, sql } from "drizzle-orm";
import { isUuidLike } from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { logger } from "../middleware/logger.js";
import { heartbeatService, issueService, logActivity, secretService } from "../services/index.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { isDbError } from "../lib/db-retry.js";
import { setCompanyIssueIdentity } from "../services/company-issue-identity.js";
import { resolveLinearTeam, type LinearTeam } from "../lib/linear-team.js";
import { readInstanceState } from "../services/identifier-allocator.js";

const LINEAR_REVOKE_URL = "https://api.linear.app/oauth/revoke";

const LINEAR_SECRET_NAME = "linear-oauth-token";
// Longer than Linear's retry schedule (1m, 1h, 6h): it is not documented whether a retry is re-stamped.
const LINEAR_WEBHOOK_MAX_AGE_MS = 8 * 60 * 60_000;
// Clock error allowed between Linear and this server.
const LINEAR_WEBHOOK_MAX_SKEW_MS = 5 * 60_000;
const LINEAR_DELIVERY_NAMESPACE = "linear-webhook-delivery";
// Per Linear issue: the time of the newest event applied.
const LINEAR_APPLIED_NAMESPACE = "linear-webhook-applied";

type LinearPluginSettingKey = "teamId" | "linearWebhookSigningSecret" | "linearTokenRef";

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
    const teamId = await queryLinearPluginSetting(db, companyId, "teamId");
    if (!teamId) continue;
    // One company's unresolvable token must not end the search for the rest.
    const linearToken = await readToken(companyId).catch((err) => {
      // A database fault must not hand the shared webhook to the next company.
      if (isDbError(err)) throw err;
      logger.warn({ err, companyId }, "[linear-tunnel] could not resolve this company's Linear token");
      return null;
    });
    if (!linearToken) continue;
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

export interface LinearAuthConfig {
  pluginWorkerManager?: PluginWorkerManager;
  clientId: string;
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

// Same rule as the issues service, except an issue already in that state keeps its own close time.
function closeTimes(
  status: string,
  current: { status: string; completedAt: Date | null; cancelledAt: Date | null } | undefined,
) {
  const keep = (at: Date | null | undefined) => (current?.status === status && at) || new Date();
  return {
    completedAt: status === "done" ? keep(current?.completedAt) : null,
    cancelledAt: status === "cancelled" ? keep(current?.cancelledAt) : null,
  };
}

/**
 * False when this event, or a newer one for the same Linear issue, was already applied.
 * Call inside the transaction that applies it: the row lock orders concurrent deliveries,
 * and a rollback releases the claim for the retry.
 */
async function claimLinearIssueEvent(tx: Db, pluginId: string, stateKey: string, eventAt: number) {
  const claimed = await tx
    .insert(pluginState)
    .values({
      pluginId,
      scopeKind: "instance",
      namespace: LINEAR_APPLIED_NAMESPACE,
      stateKey,
      valueJson: eventAt,
    })
    .onConflictDoUpdate({
      target: [pluginState.pluginId, pluginState.scopeKind, pluginState.scopeId, pluginState.namespace, pluginState.stateKey],
      set: { valueJson: eventAt, updatedAt: new Date() },
      setWhere: sql`${pluginState.valueJson} < excluded.value_json`,
    })
    .returning({ id: pluginState.id });
  return claimed.length > 0;
}

/**
 * This company's Linear token: the plugin's `linearTokenRef`, else the OAuth secret, else the token
 * from the plugin's own OAuth connect, if this company made it. Null when none exists.
 */
async function linearApiToken(db: Db, pluginId: string, companyId: string) {
  const svc = secretService(db);
  const ref = await queryLinearPluginSetting(db, companyId, "linearTokenRef");
  // Also keeps a mispasted API key out of the logged query parameters.
  if (ref && !isUuidLike(ref)) throw new Error("Linear plugin setting linearTokenRef is not a secret ID");
  // A disconnect removes the secret but leaves the ref behind.
  const configured = ref ? await svc.getById(ref) : null;
  if (configured) {
    return svc.resolveSecretValue(companyId, configured.id, "latest").catch((cause: unknown) => {
      throw new Error("Linear plugin setting linearTokenRef names a secret that could not be resolved", { cause });
    });
  }
  const oauth = await svc.getByName(companyId, LINEAR_SECRET_NAME);
  if (oauth) return svc.resolveSecretValue(companyId, oauth.id, "latest");
  // Instance-wide: another company's webhook must not choose what is read with it.
  const owner = (await readInstanceState(db, pluginId, "oauth-token-owner")) as
    | { companyId?: string; tokenSha256?: string }
    | null;
  if (owner?.companyId !== companyId) return null;
  const stored = await readInstanceState(db, pluginId, "oauth-token");
  if (typeof stored !== "string" || !stored) return null;
  // The token can be replaced without the owner (another connect, or an older image).
  return crypto.createHash("sha256").update(stored).digest("hex") === owner.tokenSha256 ? stored : null;
}

/**
 * True only when Linear itself says the issue is trashed or archived.
 * False when there is no token to ask with, or the token finds no such issue (it may belong to
 * another workspace or lack the team), so nothing is hidden on a guess.
 * Throws on any other answer, so Linear retries the delivery.
 */
async function isGoneInLinear(token: string | Error | null, linearIssueId: string) {
  if (token instanceof Error) throw token;
  if (!token) {
    logger.warn({ linearIssueId }, "[linear-webhook] no Linear token to check a late removal with; not hiding the issue");
    return false;
  }
  const response = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { Authorization: token, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: "query($id: String!) { issue(id: $id) { trashed archivedAt } }",
      variables: { id: linearIssueId },
    }),
    // Linear gives up on a delivery after 5s.
    signal: AbortSignal.timeout(3_000),
  });
  const { data, errors } = (await response.json().catch(() => ({}))) as {
    data?: { issue?: { trashed?: boolean; archivedAt?: string } };
    errors?: Array<{ message?: string }>;
  };
  // Read before the status: "Entity not found" is an answer whatever status carries it.
  if (errors?.length && errors.every((e) => /entity not found/i.test(e.message ?? ""))) {
    logger.warn({ linearIssueId }, "[linear-webhook] Linear token finds no such issue; not hiding it");
    return false;
  }
  if (!response.ok || errors?.length || !data?.issue) {
    throw new Error(`Linear issue lookup answered ${response.status} without an issue`);
  }
  return !!(data.issue.trashed || data.issue.archivedAt);
}

export function linearAuthRoutes(db: Db, config: LinearAuthConfig) {
  const router = Router();
  const svc = secretService(db);

  // Runs inside the transaction that cancels the issue. The returned runs are stopped after the
  // commit, because cancelRun writes the issue on its own connection.
  async function cancelPendingWork(tx: Db, companyId: string, issueId: string, reason: string) {
    // A deferred wake would otherwise be promoted when the running run is cancelled.
    await tx.update(agentWakeupRequests)
      .set({ status: "cancelled", finishedAt: new Date(), error: reason, updatedAt: new Date() })
      .where(and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
      ));
    await issueService(db).cancelStaleIssueContextRuns({ companyId, issueId, reason, errorCode: "issue_cancelled" }, tx);
    const [locks] = await tx
      .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues).where(eq(issues.id, issueId)).limit(1);
    const lockRunIds = [locks?.checkoutRunId, locks?.executionRunId].filter((id) => id != null);
    const running = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.status, "running"),
      eq(heartbeatRuns.contextIssueId, issueId),
    ));
    // A lock holder is stopped even if it was woken for another issue, as cancelling from the API does.
    return [...new Set([...running.map((run) => run.id), ...lockRunIds])];
  }

  async function stopRuns(issueId: string, savedRunIds: string[], reason: string) {
    // Runs started by a retry of a stopped run go too, since a retry can replace one that was
    // refused on the cancelled issue. Comment and resume runs may run on a closed issue: not these.
    let runIds = savedRunIds;
    for (;;) {
      const retries = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        inArray(heartbeatRuns.retryOfRunId, runIds),
        notInArray(heartbeatRuns.id, runIds),
        eq(heartbeatRuns.status, "running"),
      ));
      if (retries.length === 0) break;
      runIds = [...runIds, ...retries.map((run) => run.id)];
    }
    // A run an earlier attempt cancelled can still hold its lease or Job: repair, as cancelRun does.
    const running = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(and(
        inArray(heartbeatRuns.id, runIds),
        or(
          eq(heartbeatRuns.status, "running"),
          and(eq(heartbeatRuns.status, "cancelled"), eq(heartbeatRuns.errorCode, "issue_cancelled")),
        ),
      ));
    if (running.length > 0) {
      const heartbeat = heartbeatService(db, { pluginWorkerManager: config.pluginWorkerManager });
      // Every run gets its attempt; one failure still fails the delivery.
      const results = await Promise.allSettled(
        running.map((run) => heartbeat.cancelRun(run.id, reason, {
          errorCode: "issue_cancelled",
          // Not for a running run: the repair path can skip releasing its lease and locks.
          ...(run.status === "cancelled" ? { repairTerminalRelease: true } : {}),
        })),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
    await db.update(issues)
      .set({ checkoutRunId: null })
      .where(and(eq(issues.id, issueId), inArray(issues.checkoutRunId, runIds)));
    await db.update(issues)
      .set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null })
      .where(and(eq(issues.id, issueId), inArray(issues.executionRunId, runIds)));
  }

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
          Object.assign(patch, closeTimes(newStatus, pIssue));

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
  // Issue updates and removals only. Creation, Comment, Project and IssueLabel are the plugin webhook's (BLO-65679).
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
      res.status(200).json({ ok: true });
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
        .select({ valueJson: pluginStateTable.valueJson, stored: sql<string>`${pluginStateTable.valueJson}::text` })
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
      }

      // Older plugin runs wrote "undefined" here; a non-UUID would fail the lookup below on every retry.
      if (!isUuidLike(paperclipIssueId)) {
        paperclipIssueId = null;
        const identifier = data.identifier as string | undefined;
        // The link table first: a mirror's identifier can differ, and another issue can hold Linear's.
        let [match] = await db.select({ id: linearIssueLinks.paperclipIssueId })
          .from(linearIssueLinks)
          .where(and(eq(linearIssueLinks.linearIssueId, linearIssueId), inArray(linearIssueLinks.companyId, signedCompanyIds)))
          .limit(1);
        // A new Linear issue has no Paperclip counterpart yet; another issue may hold its identifier.
        if (!match && identifier && action !== "create") {
          console.log(`[linear-webhook] no link for linear:${linearIssueId}, trying identifier: ${identifier}`);
          [match] = await db.select({ id: issuesTable.id })
            .from(issuesTable)
            .where(and(eq(issuesTable.identifier, identifier), inArray(issuesTable.companyId, signedCompanyIds)))
            .limit(1);
        }
        if (match) {
          paperclipIssueId = match.id;
          // Backfill the link for future webhook lookups, replacing only the bad value read above.
          await db.insert(pluginStateTable).values({
            pluginId: plugin.id,
            scopeKind: "instance",
            scopeId: null,
            namespace: "default",
            stateKey: `linear:${linearIssueId}`,
            valueJson: JSON.stringify(paperclipIssueId),
          }).onConflictDoUpdate({
            target: [pluginStateTable.pluginId, pluginStateTable.scopeKind, pluginStateTable.scopeId, pluginStateTable.namespace, pluginStateTable.stateKey],
            set: { valueJson: JSON.stringify(paperclipIssueId), updatedAt: new Date() },
            setWhere: sql`${pluginStateTable.valueJson} = ${linkEntry?.stored ?? "null"}::jsonb`,
          });
          console.log(`[linear-webhook] backfilled link for linear:${linearIssueId}`);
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

      // Linear's time of the change. A retried delivery can arrive after newer ones.
      const eventAt = Date.parse(String(payload.createdAt));
      let publishActivity: (() => Promise<void>) | undefined;
      let finished = false;
      // Keyed on the event, not the body: a retry need not repeat every byte.
      const stopKey = `stop:${action}:${linearIssueId}:${String(payload.createdAt)}`;
      const stopReason = `Cancelled because the issue was ${action === "remove" ? "deleted" : "cancelled"} in Linear`;
      // Resolved here: a second pooled connection taken inside the transaction can exhaust the pool.
      // A failure is held, so it only fails a removal that turns out to need the lookup.
      const linearToken = type === "Issue" && action === "remove"
        ? await linearApiToken(db, plugin.id, companyId).catch((err: unknown) => err as Error)
        : null;
      await db.transaction(async (transaction) => {
        const tx = transaction as unknown as Db;
        // Recorded with the change, so Linear's retry of a failed stop stops the same runs and no
        // run started since, whatever the issue's status is by then.
        const recordRunsToStop = async () => {
          const runIds = await cancelPendingWork(tx, companyId, paperclipIssueId, stopReason);
          if (runIds.length === 0) return;
          await tx.insert(pluginStateTable).values({
            pluginId: plugin.id,
            scopeKind: "instance",
            scopeId: null,
            namespace: LINEAR_DELIVERY_NAMESPACE,
            stateKey: stopKey,
            valueJson: runIds,
          }).onConflictDoUpdate({
            target: [pluginStateTable.pluginId, pluginStateTable.scopeKind, pluginStateTable.scopeId, pluginStateTable.namespace, pluginStateTable.stateKey],
            // Without an event time two closes share the key: keep both sets of runs.
            set: { valueJson: sql`(select coalesce(jsonb_agg(distinct v), '[]'::jsonb) from jsonb_array_elements(${pluginStateTable.valueJson} || ${JSON.stringify(runIds)}::jsonb) v)` },
          });
        };
        let fresh = true;
        if (!Number.isNaN(eventAt)) {
          // Only what is applied below takes the shared key, or a failed update would be skipped on
          // retry. Anything else takes the removal key, so a restore still stops an older removal.
          const applied = type === "Issue" && (action === "update" || action === "remove");
          fresh = await claimLinearIssueEvent(tx, plugin.id, applied ? linearIssueId : `remove:${linearIssueId}`, eventAt);
          const newerApplied = !fresh;
          // A removal has its own key, so a later update cannot turn its retry into a no-op.
          // It still advances the shared key above, so older updates stay skipped.
          if (applied && action === "remove") {
            fresh = await claimLinearIssueEvent(tx, plugin.id, `remove:${linearIssueId}`, eventAt);
            // The newer change can be a restore, so ask Linear before hiding the issue.
            if (fresh && newerApplied && !(await isGoneInLinear(linearToken, linearIssueId))) fresh = false;
          }
        }
        if (!fresh) {
          console.log(`[linear-webhook] skipped: ${issueIdentifier} has this change or a newer one, or Linear does not say it is gone`);
          return;
        }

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
          // Linear lists what changed in `updatedFrom`. An edit to something else repeats a state
          // that may be older than a change made here, and must not reapply it.
          const updatedFrom = payload.updatedFrom;
          const stateChanged = typeof updatedFrom !== "object" || updatedFrom === null || "stateId" in updatedFrom;
          if (state?.type && stateChanged) {
            const newStatus = statusMap[state.type as string];
            if (newStatus) {
              patch.status = newStatus;
              changedFields.push(`status → ${newStatus}`);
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

          // Only the delivery that closes the issue stops work: later ones, and the echo of a
          // close made in Paperclip, repeat the state.
          let closes: "done" | "cancelled" | undefined;
          if (typeof patch.status === "string") {
            const current = (await tx
              .select({
                status: issuesTable.status,
                startedAt: issuesTable.startedAt,
                completedAt: issuesTable.completedAt,
                cancelledAt: issuesTable.cancelledAt,
              })
              .from(issuesTable).where(eq(issuesTable.id, paperclipIssueId)).limit(1))[0];
            Object.assign(patch, closeTimes(patch.status, current));
            // Every delivery repeats the state, so only a first start or a reopen sets the time.
            if (
              patch.status === "in_progress" &&
              (!current?.startedAt || ["backlog", "todo", "done", "cancelled"].includes(current.status))
            ) patch.startedAt = new Date();
            if ((patch.status === "done" || patch.status === "cancelled") && current?.status !== patch.status) {
              closes = patch.status;
            }
          }

          if (Object.keys(patch).length > 0) {
            await tx.update(issuesTable)
              .set({ ...patch, updatedAt: new Date() })
              .where(eq(issuesTable.id, paperclipIssueId));

            if (closes === "cancelled") await recordRunsToStop();
            // As with PATCH /api/issues/:id, `done` drops only never-started runs.
            if (closes === "done") {
              finished = true;
              await issueService(db).cancelStaleIssueContextRuns({
                companyId,
                issueId: paperclipIssueId,
                reason: "Cancelled because the issue was completed in Linear before this run could start",
                errorCode: "issue_terminal_status",
              }, tx);
            }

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

              publishActivity = await logActivity(tx, {
                companyId,
                actorType: "user",
                actorId: "linear-webhook",
                action: "issue.updated",
                entityType: "issue",
                entityId: paperclipIssueId,
                details: activityDetails,
              }, { deferPublish: true, enlistPluginOutbox: true });
            }

            console.log(`[linear-webhook] updated ${issueIdentifier}: ${changedFields.join(", ")}`);
          }
        }

        // Handle issue deletion/archival from Linear → archive in Paperclip
        if (type === "Issue" && action === "remove" && paperclipIssueId) {
          const removed = (await tx
            .select({
              companyId: issuesTable.companyId,
              status: issuesTable.status,
              completedAt: issuesTable.completedAt,
              cancelledAt: issuesTable.cancelledAt,
            })
            .from(issuesTable).where(eq(issuesTable.id, paperclipIssueId)).limit(1))[0];
          const companyIdForDelete = removed?.companyId;

          await tx.update(issuesTable)
            .set({
              status: "cancelled",
              ...closeTimes("cancelled", removed),
              hiddenAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(issuesTable.id, paperclipIssueId));

          await recordRunsToStop();

          if (companyIdForDelete) {
            publishActivity = await logActivity(tx, {
              companyId: companyIdForDelete,
              actorType: "user",
              actorId: "linear-webhook",
              action: "issue.updated",
              entityType: "issue",
              entityId: paperclipIssueId,
              details: { source: "linear", status: "cancelled", reason: "deleted in Linear" },
            }, { deferPublish: true, enlistPluginOutbox: true });
          }
          console.log(`[linear-webhook] archived issue (deleted in Linear): ${paperclipIssueId}`);
        }
      });
      await publishActivity?.();

      // Outside the event claim, so Linear's retry of a failed stop gets here too.
      const [stop] = await db.select().from(pluginStateTable)
        .where(and(deliveries, eq(pluginStateTable.stateKey, stopKey)))
        .limit(1);
      if (stop) {
        await stopRuns(paperclipIssueId, stop.valueJson as string[], stopReason);
        // Dropped only if unchanged: a later close without an event time shares this key.
        await db.delete(pluginStateTable).where(and(
          deliveries,
          eq(pluginStateTable.stateKey, stopKey),
          sql`${pluginStateTable.valueJson} = ${JSON.stringify(stop.valueJson)}::jsonb`,
        ));
      }
      // Drops the lock of a drained run.
      if (finished) await issueService(db).clearExecutionRunIfTerminal(paperclipIssueId);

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
      // Non-200 makes Linear retry; answering 200 would lose the change.
      console.error("[linear-webhook] error:", err);
      res.status(500).json({ error: "Linear webhook processing failed" });
      return;
    }

    res.status(200).json({ ok: true });
  });

  return router;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// A raw "<" inside an inline script can end the script element.
function scriptLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/** True while the plugin holds a recent `state`: a cancelled flow never deletes it. */
async function isPendingLinearOAuthState(db: Db, state: unknown): Promise<boolean> {
  if (typeof state !== "string" || !state) return false;
  const rows = await db
    .select({ id: pluginState.id })
    .from(pluginState)
    .innerJoin(plugins, eq(plugins.id, pluginState.pluginId))
    .where(and(
      eq(plugins.pluginKey, "paperclip-plugin-linear"),
      eq(pluginState.scopeKind, "instance"),
      eq(pluginState.stateKey, `oauth-state:${state}`),
      gt(pluginState.updatedAt, new Date(Date.now() - 10 * 60_000)),
    ))
    .limit(1);
  return rows.length > 0;
}

/**
 * The unauthenticated popup Linear redirects to. The opener may be on a private
 * hostname, so `trustedOrigins` are named too, but only for a pending flow: the page
 * must not list private hostnames to anyone else.
 */
export function linearOAuthPopupRoutes(db: Db, trustedOrigins: readonly string[], anyLoopbackPort: boolean) {
  const origins = trustedOrigins
    .map((value) => value.trim())
    .flatMap((value) => {
      // A Better Auth wildcard is a glob, not a URL, matched against a bare origin:
      // one with a path other than repeated "/**" matches nothing. With no scheme it covers both.
      const candidates = !WILDCARD.test(value)
        ? [value]
        : (value.includes("://") ? [value] : [`http://${value}`, `https://${value}`])
            .flatMap((v) => v.toLowerCase().match(/^[^/#]*\/\/[^/#]+(?=(\/\*\*)*$)/)?.[0] ?? []);
      return candidates.flatMap((v) => {
        if (WILDCARD.test(v)) return [v];
        // postMessage throws on a target it cannot parse, so drop those.
        const origin = URL.canParse(v) ? new URL(v).origin : "null";
        return origin === "null" ? [] : [origin];
      });
    });
  const router = Router();
  router.get("/callback", async (req, res) => {
    const pending = await isPendingLinearOAuthState(db, req.query.state).catch((err) => {
      logger.warn({ err }, "Linear OAuth popup: state lookup failed; posting to this origin only");
      return false;
    });
    res
      .status(200)
      .set("Content-Type", "text/html")
      .send(linearOAuthPopupPage(req.query, pending ? origins : [], anyLoopbackPort));
  });
  return router;
}

const WILDCARD = /[*?]/;
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/** Matches `origin` on any port (the session cookie is not port-scoped), except a loopback opener without `anyLoopbackPort`. */
function openerPattern(origin: string, anyLoopbackPort: boolean): string {
  const portless = origin.replace(/:[\d*?]+$/, "");
  // As in Better Auth, wildcards in a numeric host (`10.*`) match only an IP address.
  const any = /\/\/(?=.*\d)[\d*?.]+$/.test(portless) ? "[\\d.]" : "[^/]";
  const source = (glob: string) => glob.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "*" ? `${any}*` : c === "?" ? any : `\\${c}`));
  const onAnyPort = `${source(portless)}(:\\d+)?$`;
  // A wildcarded scheme or host can match loopback too; there the listed port still applies.
  return anyLoopbackPort
    ? `^${onAnyPort}`
    : `^(?:(?!https?://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:|$))${onAnyPort}|${source(origin)}$)`;
}

/**
 * The message goes to this page's own origin and to `openerOrigins`, never to "*".
 * An opener matching a wildcard or using another port cannot be named up front:
 * it sends a hello, and the reply goes to the origin the browser reports for it.
 * Without `anyLoopbackPort` (public deployments) a loopback opener's port must be listed.
 */
export function linearOAuthPopupPage(
  query: Record<string, unknown>,
  openerOrigins: readonly string[] = [],
  anyLoopbackPort = true,
): string {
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
if(window.opener){
var message={type:"linear-oauth-callback",code:${scriptLiteral(code)},state:${scriptLiteral(state)},error:${scriptLiteral(error)}};
new Set([window.location.origin,...${scriptLiteral(openerOrigins.filter((o) => !WILDCARD.test(o)))}]).forEach(function(origin){window.opener.postMessage(message,origin)});
var allowed=${scriptLiteral(openerOrigins.filter((o) => anyLoopbackPort || !LOOPBACK_ORIGIN.test(o)).map((o) => openerPattern(o, anyLoopbackPort)))};
window.addEventListener("message",function(e){if(e.data&&e.data.type==="linear-oauth-hello"&&allowed.some(function(p){return new RegExp(p).test(e.origin)}))window.opener.postMessage(message,e.origin)});
}
${error ? "" : "setTimeout(function(){window.close()},2000)"}
</script></body></html>`;
}
