/**
 * Cloudflare Tunnel + Linear webhook auto-registration.
 *
 * On startup (if Linear is connected):
 * 1. Starts a cloudflared quick tunnel
 * 2. Parses the public URL from cloudflared output
 * 3. Creates or updates a Linear webhook pointing to /api/auth/linear/webhook
 * 4. Tears down tunnel + deletes webhook on shutdown
 *
 * Requires OAuth token with admin scope for webhook CRUD.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { logger } from "./middleware/logger.js";

let tunnelProcess: ChildProcess | null = null;
let tunnelUrl: string | null = null;
// Every hook registered by this process: a team switch adds one, and shutdown removes them all.
const linearWebhookIds = new Set<string>();
let latestRegistration = 0;

const LINEAR_RETRY_DELAYS_MS = [1_000, 5_000, 15_000];

/** For the webhook list and update only: both are safe to repeat, a create is not. */
async function fetchLinearWithRetry(isCurrent: () => boolean, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response | null = null;
    let failure: unknown;
    try {
      res = await fetch("https://api.linear.app/graphql", init);
      if (res.status !== 429 && res.status < 500) return res;
    } catch (err) {
      failure = err;
    }
    const delayMs = LINEAR_RETRY_DELAYS_MS[attempt];
    if (delayMs !== undefined && isCurrent()) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      // A stopped tunnel or a newer registration (reconnect) must not be overwritten by this one.
      if (isCurrent()) continue;
    }
    if (res) return res;
    throw failure;
  }
}

function warnLinearRefusal(message: string, status: number, errors: Array<{ message: string }> | undefined) {
  const denied = status === 401 || status === 403
    || errors?.some((e) => /scope|permission|forbidden|unauthori[sz]ed|authenticat|admin/i.test(e.message));
  logger.warn({ status, errors }, denied ? `${message}: re-authenticate Linear to grant admin scope` : message);
}

export async function startLinearTunnel(opts: {
  port: number;
  linearToken: string;
  teamId: string;
  webhookSecret?: string;
}): Promise<string | null> {
  // Check if cloudflared is available
  try {
    const which = spawn("which", ["cloudflared"]);
    const available = await new Promise<boolean>((resolve) => {
      which.on("exit", (code) => resolve(code === 0));
      which.on("error", () => resolve(false));
    });
    if (!available) {
      logger.info("[linear-tunnel] cloudflared not found, skipping tunnel setup");
      return null;
    }
  } catch {
    return null;
  }

  return new Promise((resolve) => {
    const child = spawn("cloudflared", ["tunnel", "--url", `http://localhost:${opts.port}`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    tunnelProcess = child;

    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        logger.warn("[linear-tunnel] timed out waiting for tunnel URL");
        resolve(null);
      }
    }, 15_000);

    let stderrBuf = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match && !resolved) {
        resolved = true;
        clearTimeout(timeout);
        tunnelUrl = match[0];
        logger.info({ url: tunnelUrl }, "[linear-tunnel] tunnel started");

        void registerLinearWebhook(tunnelUrl, opts.linearToken, opts.teamId, opts.webhookSecret)
          .then((webhookId) => {
            if (webhookId) linearWebhookIds.add(webhookId);
            if (webhookId) {
              logger.info({ webhookId, url: `${tunnelUrl}/api/auth/linear/webhook` }, "[linear-tunnel] Linear webhook registered");
            } else {
              logger.warn("[linear-tunnel] webhook registration failed");
            }
          })
          .catch((err) => {
            logger.warn({ err }, "[linear-tunnel] failed to register webhook");
          });

        resolve(tunnelUrl);
      }
    });

    child.on("error", (err) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        logger.warn({ err }, "[linear-tunnel] cloudflared failed to start");
        resolve(null);
      }
    });

    child.on("exit", () => {
      tunnelProcess = null;
      tunnelUrl = null;
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve(null);
      }
    });
  });
}

interface ListedWebhook {
  id: string;
  label: string;
  url: string | null;
  allPublicTeams: boolean;
  team: { id: string } | null;
}

// An allPublicTeams webhook sends nothing for a private or restricted team.
async function allPublicCovers(token: string, teamId: string, isCurrent: () => boolean): Promise<boolean> {
  if (!teamId) return true;
  const res = await fetchLinearWithRetry(isCurrent, {
    method: "POST",
    headers: { Authorization: token, "Content-Type": "application/json" },
    body: JSON.stringify({ query: `query($teamId: String!) { team(id: $teamId) { visibility } }`, variables: { teamId } }),
  });
  const body = (await res.json().catch(() => null)) as {
    data?: { team?: { visibility?: string } };
    errors?: Array<{ message: string }>;
  } | null;
  const visibility = body?.data?.team?.visibility;
  if (visibility) return visibility === "public";
  if (body?.errors?.some((e) => /entity not found/i.test(e.message))) return true;
  throw new Error(`Linear team visibility lookup failed with status ${res.status}`);
}

async function registerLinearWebhook(
  publicUrl: string,
  token: string,
  teamId: string,
  secret: string | undefined,
): Promise<string | null> {
  const webhookUrl = `${publicUrl}/api/auth/linear/webhook`;
  const label = "Paperclip Sync (auto)";
  const registration = ++latestRegistration;
  const isCurrent = () => tunnelUrl === publicUrl && registration === latestRegistration;
  if (!secret) {
    logger.error("[linear-tunnel] linearWebhookSigningSecret is unset: every delivery to this webhook will be refused with 401");
  }

  // Find existing Paperclip webhook to update
  try {
    let existing: ListedWebhook | undefined;
    let fallback: ListedWebhook | undefined;
    let after: string | null = null;
    do {
      const listRes: Response = await fetchLinearWithRetry(isCurrent, {
        method: "POST",
        headers: { Authorization: token, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `query($after: String) {
            webhooks(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes { id label url allPublicTeams team { id } }
            }
          }`,
          variables: { after },
        }),
      });

      // Create only once a list proves there is none to update: a second webhook delivers every event twice.
      const listData = (await listRes.json().catch(() => null)) as {
        data?: {
          webhooks?: {
            pageInfo?: { hasNextPage: boolean; endCursor: string | null };
            nodes?: ListedWebhook[];
          };
        };
        errors?: Array<{ message: string }>;
      } | null;
      const nodes = listRes.ok ? listData?.data?.webhooks?.nodes : undefined;
      if (!nodes) {
        warnLinearRefusal("[linear-tunnel] webhook list failed", listRes.status, listData?.errors);
        return null;
      }
      // WebhookUpdateInput has no teamId, so only a webhook already covering the team can be reused.
      // The plugin's webhook shares the label, so only this route's path marks a hook as the tunnel's.
      const ours = nodes.filter((w) => w.url?.includes("/api/auth/linear/webhook"));
      existing = ours.find((w) => w.team?.id === teamId);
      fallback ??= ours.find((w) => w.allPublicTeams);
      const page = listData?.data?.webhooks?.pageInfo;
      after = !existing && page?.hasNextPage ? page.endCursor : null;
    } while (after);
    // Decided after the last page: a team hook on a later one wins over an all-public hook.
    if (!existing && fallback && (await allPublicCovers(token, teamId, isCurrent))) existing = fallback;

    if (existing) {
      const updateRes = await fetchLinearWithRetry(isCurrent, {
        method: "POST",
        headers: { Authorization: token, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `mutation($id: String!, $input: WebhookUpdateInput!) {
            webhookUpdate(id: $id, input: $input) { webhook { id url } }
          }`,
          variables: { id: existing.id, input: { url: webhookUrl, enabled: true, secret } },
        }),
      });
      // Linear reports mutation failures as 200 + errors.
      const updated = (await updateRes.json().catch(() => null)) as
        | { errors?: Array<{ message: string }> }
        | null;
      if (!updateRes.ok || !updated || updated.errors?.length) {
        warnLinearRefusal("[linear-tunnel] webhook update failed", updateRes.status, updated?.errors);
        return null;
      }
      logger.info({ id: existing.id }, "[linear-tunnel] updated existing webhook URL");
      return existing.id;
    }
  } catch (err) {
    logger.warn({ err }, "[linear-tunnel] webhook list or update request failed");
    return null;
  }

  // Create new webhook
  try {
    const createRes = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `mutation($input: WebhookCreateInput!) {
          webhookCreate(input: $input) { webhook { id url } }
        }`,
        variables: {
          input: {
            url: webhookUrl,
            label,
            teamId,
            resourceTypes: ["Issue"],
            enabled: true,
            secret,
          },
        },
      }),
    });

    const data = (await createRes.json().catch(() => null)) as {
      data?: { webhookCreate?: { webhook?: { id: string } } };
      errors?: Array<{ message: string }>;
    } | null;
    if (!createRes.ok || data?.errors?.length) {
      warnLinearRefusal("[linear-tunnel] webhook create failed", createRes.status, data?.errors);
      return null;
    }
    const id = data?.data?.webhookCreate?.webhook?.id ?? null;
    if (id) logger.info({ id }, "[linear-tunnel] created new webhook");
    return id;
  } catch (err) {
    logger.warn({ err }, "[linear-tunnel] webhook create request failed");
  }

  return null;
}

/**
 * Stop the tunnel and delete the Linear webhook.
 */
export async function stopLinearTunnel(linearToken?: string): Promise<void> {
  // Delete the webhooks (clean up)
  if (linearToken) {
    for (const id of linearWebhookIds) {
      try {
        const res = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: { Authorization: linearToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `mutation($id: String!) {
            webhookDelete(id: $id) { success }
          }`,
            variables: { id },
          }),
        });
        const body = (await res.json().catch(() => null)) as { errors?: Array<{ message: string }> } | null;
        if (!res.ok || !body || body.errors?.length) {
          warnLinearRefusal("[linear-tunnel] webhook delete failed", res.status, body?.errors);
        } else {
          logger.info({ id }, "[linear-tunnel] Linear webhook deleted");
        }
      } catch {
        // Best effort
      }
    }
    linearWebhookIds.clear();
  }

  if (tunnelProcess) {
    tunnelProcess.kill();
    tunnelProcess = null;
    tunnelUrl = null;
    logger.info("[linear-tunnel] tunnel stopped");
  }
}

export function getTunnelUrl(): string | null {
  return tunnelUrl;
}

/**
 * Register or update webhook using a specific token (e.g. after reconnecting Linear).
 */
export async function registerWebhookWithToken(
  publicUrl: string,
  token: string,
  teamId: string,
  webhookSecret?: string,
): Promise<void> {
  const id = await registerLinearWebhook(publicUrl, token, teamId, webhookSecret);
  if (id) {
    linearWebhookIds.add(id);
    logger.info({ webhookId: id, url: `${publicUrl}/api/auth/linear/webhook` }, "[linear-tunnel] webhook registered after reconnect");
  }
}
