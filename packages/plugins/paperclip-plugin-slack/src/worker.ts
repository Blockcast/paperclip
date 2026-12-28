import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  definePlugin,
  startWorkerRpcHost,
  type PluginContext,
  type PluginEvent,
  type PluginWebhookInput,
  type ToolRunContext,
  type ToolResult,
} from "@paperclipai/plugin-sdk";
import {
  WEBHOOK_KEYS,
  STATE_KEYS,
  ESCALATION_NEEDS_HUMAN_DECISION_EVENT,
} from "./constants.js";
import {
  ESCALATE_TO_HUMAN_DECLARATION,
  HANDOFF_TO_AGENT_DECLARATION,
  DISCUSS_WITH_AGENT_DECLARATION,
  PROCESS_MEDIA_DECLARATION,
  REGISTER_COMMAND_DECLARATION,
  REGISTER_WATCH_DECLARATION,
  REMOVE_WATCH_DECLARATION,
  LIST_WATCH_TEMPLATES_DECLARATION,
} from "./tool-declarations.js";
import {
  authTest,
  conversationsInfo,
  openModal,
  postMessage,
  respondToAction,
  respondEphemeral,
  type SlackMessage,
} from "./slack-api.js";
import { registerTool, registerTools } from "./tools.js";
import {
  withStateLock,
  watchQueueLockKey,
  costAccumulatorLockKey,
} from "./state-lock.js";
import { SlackAdapter } from "./adapter.js";
import {
  routeMessageToAgent,
  handleAgentOutput,
  handleHandoffAction,
  handleDiscussionAction,
  handleAcpSlashCommand,
  startDiscussion,
  buildHandoffBlocks,
} from "./acp-bridge.js";
import {
  setBaseUrl,
  formatIssueCreated,
  formatAssigneeDmIssueCreated,
  formatIssueDone,
  formatApprovalCreated,
  formatIssueThreadInteractionCreated,
  formatApprovalResolved,
  formatAgentError,
  formatAgentConnected,
  formatBudgetThreshold,
  formatOnboardingMilestone,
  formatDailyDigest,
  formatEscalationMessage,
  formatEscalationResolved,
} from "./formatters.js";
import { processMediaFile, isMediaFile } from "./media-pipeline.js";
import {
  registerCommand,
  handleCommandsSlash,
  tryCustomCommand,
} from "./custom-commands.js";
import {
  registerWatch,
  removeWatch,
  listWatches,
  checkWatches,
  WatchesAlreadyDeliveredError,
  BUILTIN_WATCH_TEMPLATES,
} from "./proactive-suggestions.js";
import { resolveSlackUserId } from "./user-mapping.js";
import { postHumanDecisionEscalation } from "./escalation-watch.js";
import {
  resolveApproval,
  resolvePaperclipApproval,
  requestRevision,
  stagePendingReaction,
  handleReactionRemoved,
  commitDuePendingApprovals,
  emojiToDecision,
  parseThreadCommand,
  buildRevisionModalView,
  parseRevisionModalSubmission,
  submitRevisionModal,
  type ApprovalDecision,
} from "./approval-actions.js";
import type {
  SlackPluginConfig,
  EscalationRecord,
  CommandDefinition,
  CommandStep,
  SessionEntry,
} from "./types.js";

let pluginCtx: PluginContext;
let pluginConfig: SlackPluginConfig;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
let slackAdapter: SlackAdapter;

// --- Slack signature verification ---
// No module-level secret: on a multi-company install the bootstrap config is
// always `{}` (plugin-loader.ts), so a value resolved once at setup() time
// could only ever be one company's secret — wrongly accepted for every other
// company's requests, or (as it actually manifested) never resolved at all,
// permanently disabling verification AND `canProcessMutatingApprovalWebhook`
// for every company. Resolved fresh per delivery in `onWebhook` instead; see
// `resolveCompanySigningSecret`.

/** Why a webhook signature check failed (for diagnostic logging only). */
type SigFailReason =
  | "missing_headers"
  | "stale_timestamp"
  | "length_mismatch"
  | "hmac_mismatch";

/**
 * Result of a signature check. On failure, `meta` carries SAFE diagnostic
 * fields only — never the signing secret, the computed HMAC, or the full
 * received signature.
 */
interface SigCheckResult {
  ok: boolean;
  reason?: SigFailReason;
  meta?: Record<string, unknown>;
}

// Throttle for rejection warnings: the webhook endpoint is publicly reachable,
// so a hostile sender could otherwise spam the logs. Mirrors the
// lastDropWarnAt/droppedSinceWarn pattern in server plugin-worker-manager.ts.
let lastSigWarnAt = 0;
let suppressedSigWarns = 0;

/** True at most once per 5s; counts suppressed warns in between. */
function shouldEmitSigWarn(): boolean {
  const now = Date.now();
  if (now - lastSigWarnAt > 5_000) {
    lastSigWarnAt = now;
    return true;
  }
  suppressedSigWarns += 1;
  return false;
}

/** Reads and resets the suppressed-warning counter for inclusion in a log. */
function takeSuppressedSigCount(): number {
  const n = suppressedSigWarns;
  suppressedSigWarns = 0;
  return n;
}

/**
 * Verify a Slack request signature. Returns a discriminated result so the
 * caller can emit one structured diagnostic log on failure. The accept/reject
 * decision and branch order are identical to the original boolean version, and
 * no extra work runs on the success path (fingerprints are computed only on
 * failure branches; `timingSafeEqual` is retained).
 */
function verifySlackSignature(
  headers: Record<string, string | string[]>,
  rawBody: string,
  signingSecret: string | null,
): SigCheckResult {
  if (!signingSecret) return { ok: true }; // skip if not configured
  const timestamp = String(
    headers["x-slack-request-timestamp"] ??
      headers["X-Slack-Request-Timestamp"] ??
      "",
  );
  const signature = String(
    headers["x-slack-signature"] ?? headers["X-Slack-Signature"] ?? "",
  );
  if (!timestamp || !signature) {
    return {
      ok: false,
      reason: "missing_headers",
      meta: {
        hasTimestamp: timestamp !== "",
        hasSignature: signature !== "",
        bodyBytes: Buffer.byteLength(rawBody, "utf8"),
      },
    };
  }
  // Reject requests older than 5 minutes to prevent replay attacks
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > 300) {
    const tsNum = Number(timestamp);
    return {
      ok: false,
      reason: "stale_timestamp",
      meta: {
        skewSeconds: Number.isFinite(tsNum) ? now - tsNum : null,
        bodyBytes: Buffer.byteLength(rawBody, "utf8"),
      },
    };
  }
  const baseString = `v0:${timestamp}:${rawBody}`;
  const hmac = createHmac("sha256", signingSecret)
    .update(baseString)
    .digest("hex");
  const expected = `v0=${hmac}`;
  // Non-reversible fingerprint of the body: lets a future investigator confirm
  // whether two deliveries carried identical bytes (the Slack-side divergence
  // signal) without exposing content. Computed only on the failure paths below.
  const bodyFp = (): string =>
    createHash("sha256").update(rawBody).digest("hex").slice(0, 12);
  if (expected.length !== signature.length) {
    return {
      ok: false,
      reason: "length_mismatch",
      meta: {
        expectedLen: expected.length,
        receivedLen: signature.length,
        sigPrefix: signature.slice(0, 8), // received sig only; public
        bodyBytes: Buffer.byteLength(rawBody, "utf8"),
        bodyFp: bodyFp(),
      },
    };
  }
  if (timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: "hmac_mismatch",
    meta: {
      sigPrefix: signature.slice(0, 8), // received sig only; public
      bodyBytes: Buffer.byteLength(rawBody, "utf8"),
      bodyFp: bodyFp(),
    },
  };
}

function canProcessMutatingApprovalWebhook(
  source: string,
  signingSecret: string | null,
): boolean {
  if (signingSecret) return true;
  pluginCtx.logger.warn(
    "Rejected mutating Slack approval webhook: missing Slack signing secret",
    { source },
  );
  return false;
}

/**
 * Outcome of resolving a company's Slack signing secret.
 *
 * The three cases are kept distinct on purpose. An earlier revision collapsed
 * them all into `string | null`, where `null` reaches `verifySlackSignature`
 * and means *skip verification* — so a transient config/secret-store failure
 * silently downgraded a company that HAS configured verification to
 * unverified for that delivery, turning an infra blip into an
 * authentication-bypass window on a public endpoint.
 *
 * - `none`        — this company has configured no signing secret. The
 *                   deliberate, pre-existing "skip verification if not
 *                   configured" behavior, now evaluated per company.
 * - `secret`      — verify against this value.
 * - `unavailable` — configured (or possibly configured) but unreadable. The
 *                   caller MUST reject the delivery: we cannot tell a genuine
 *                   Slack request from a forged one, so failing closed is the
 *                   only safe reading.
 */
type SigningSecretResolution =
  | { kind: "none" }
  | { kind: "secret"; value: string }
  | { kind: "unavailable"; reason: "missing_company" | "config_read_failed" | "secret_resolve_failed" };

/**
 * Resolve the Slack signing secret this delivery's own company configured,
 * for signature verification and the mutating-approval gate. Never the
 * `setup()` bootstrap snapshot — same reasoning as `resolveInteractionScope`:
 * the host always hands the worker `{}` on a multi-company install, so a
 * secret resolved once at startup could only ever be one company's, and using
 * it to verify a DIFFERENT company's request would accept a signature that
 * was never actually produced with that company's secret.
 *
 * Never throws; a read failure is reported as `unavailable` rather than
 * conflated with "not configured". See `SigningSecretResolution`.
 */
async function resolveCompanySigningSecret(
  ctx: PluginContext,
  companyId: string,
): Promise<SigningSecretResolution> {
  if (!companyId) return { kind: "unavailable", reason: "missing_company" };
  let raw: Record<string, unknown> | null | undefined;
  try {
    raw = await ctx.config.get(companyId);
  } catch (err) {
    ctx.logger.warn(
      `Could not load config to resolve the Slack signing secret for company ${companyId}`,
      { err },
    );
    return { kind: "unavailable", reason: "config_read_failed" };
  }
  const ref = (raw as unknown as SlackPluginConfig | undefined)
    ?.slackSigningSecretRef;
  if (!ref) return { kind: "none" };
  let value: string | null;
  try {
    value = await ctx.secrets.resolve(ref, { companyId });
  } catch (err) {
    ctx.logger.warn(
      `Could not resolve slackSigningSecretRef for company ${companyId}`,
      { err },
    );
    return { kind: "unavailable", reason: "secret_resolve_failed" };
  }
  // A configured ref that resolves to an empty value is a broken secret, not
  // an opt-out of verification — treat it as unreadable rather than `none`.
  if (!value) {
    ctx.logger.warn(
      `slackSigningSecretRef for company ${companyId} resolved to an empty value`,
    );
    return { kind: "unavailable", reason: "secret_resolve_failed" };
  }
  return { kind: "secret", value };
}

// --- Helpers ---
async function resolveChannel(
  ctx: PluginContext,
  companyId: string,
  fallback?: string | null,
): Promise<string | null> {
  const override = await ctx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    stateKey: STATE_KEYS.slackChannel,
  });
  return (override as string | null) ?? fallback ?? null;
}

// --- Approval interaction helpers (Phase 1) ---

/** Look up the approval id a given (channel, ts) message belongs to. */
async function approvalIdForMessage(
  companyId: string,
  channel: string,
  ts: string,
): Promise<string | null> {
  const id = await pluginCtx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    stateKey: STATE_KEYS.approvalByTs(channel, ts),
  });
  return typeof id === "string" ? id : null;
}

function isAuthorizedReactor(
  slackUserId: string,
  config: SlackPluginConfig,
): boolean {
  const allow = config.approvalReactorSlackIds ?? [];
  return allow.includes(slackUserId);
}

function configuredCompanyId(): string | null {
  const companyId = pluginConfig.companyId?.trim();
  return companyId ? companyId : null;
}

async function listTargetCompanies(
  ctx: Pick<PluginContext, "companies">,
): Promise<Array<{ id: string }>> {
  const companyId = configuredCompanyId();
  if (companyId) return [{ id: companyId }];
  return ctx.companies.list({ limit: 100, offset: 0 });
}

/**
 * Load the company-scoped config row for one interactive delivery. Never
 * falls back to the `setup()` snapshot — see `resolveInteractionScope` for why.
 * Returns `null` (after logging one warn) for a missing companyId, a config
 * read failure, or a company with no stored config at all.
 */
async function loadCompanyConfig(
  ctx: PluginContext,
  companyId: string,
  label: string,
): Promise<SlackPluginConfig | null> {
  if (!companyId) {
    ctx.logger.warn(
      `Slack ${label} dropped — inbound delivery carried no companyId, cannot establish tenant`,
    );
    return null;
  }
  let raw: Record<string, unknown> | null | undefined;
  try {
    raw = await ctx.config.get(companyId);
  } catch (err) {
    ctx.logger.warn(
      `Slack ${label} dropped for company ${companyId} — could not load config`,
      { err },
    );
    return null;
  }
  if (!raw || Object.keys(raw).length === 0) {
    ctx.logger.warn(
      `Slack ${label} dropped for company ${companyId} — no stored config`,
    );
    return null;
  }
  return raw as unknown as SlackPluginConfig;
}

export interface CompanyInteractionScope {
  config: SlackPluginConfig;
  token: string;
}

/**
 * Resolve the config + bot token this interactive delivery should use, scoped
 * strictly to the company the HOST attached to the delivery (`companyId`
 * below — always the webhook's own `input.companyId`, an inbound event's
 * `event.companyId`, or a downstream value threaded from one of those; never
 * a guess).
 *
 * Deliberately never falls back to the `setup()` snapshot or to any other
 * company's token. The snapshot is worthless — `plugin-loader.ts` builds the
 * bootstrap config as a literal `{}` on any install with more than one
 * configured company, so `pluginToken`/`pluginConfig` never carry real
 * per-tenant credentials — and it is dangerous, because the only thing that
 * ever populated those globals was whichever company's config the operator
 * saved most recently. Serving that value to a different company's
 * interaction would authenticate it against the wrong tenant's Slack bot
 * token. This mirrors `resolveCompanyScope` in
 * `paperclip-plugin-alertmanager/src/config-scope.ts` (BLO-20467) and
 * `resolveCompanyJobScope` above (BLO-20959): per-request resolution, fail
 * closed, one explanatory warn.
 *
 * Returns `null` — never throws — so the caller can drop the interaction
 * without risking a retry that replays the same ambiguous/unresolvable
 * tenant. `label` is folded into the warn so a log reader can tell which
 * interactive surface no-oped without needing a stack trace.
 */
async function resolveInteractionScope(
  ctx: PluginContext,
  companyId: string,
  label: string,
): Promise<CompanyInteractionScope | null> {
  const config = await loadCompanyConfig(ctx, companyId, label);
  if (!config) return null;
  if (!config.slackTokenRef) {
    ctx.logger.warn(
      `Slack ${label} dropped for company ${companyId} — config has no slackTokenRef`,
    );
    return null;
  }
  let token: string;
  try {
    token = await ctx.secrets.resolve(config.slackTokenRef, { companyId });
  } catch (err) {
    ctx.logger.warn(
      `Slack ${label} dropped for company ${companyId} — could not resolve slackTokenRef`,
      { err },
    );
    return null;
  }
  if (!token) {
    ctx.logger.warn(
      `Slack ${label} dropped for company ${companyId} — slackTokenRef resolved to an empty value`,
    );
    return null;
  }
  return { config, token };
}

/**
 * Handle a Slack `reaction_added` / `reaction_removed` event. Scoped to messages
 * that are known approval cards; reactions on anything else are ignored.
 */
async function handleReactionEvent(
  event: Record<string, unknown>,
  companyId: string,
  signingSecret: string | null,
): Promise<void> {
  const reaction = String(event.reaction ?? "");
  const decision = emojiToDecision(reaction);
  if (!decision) return; // not an approve/reject emoji

  const item = event.item as Record<string, unknown> | undefined;
  const channel = String(item?.channel ?? "");
  const ts = String(item?.ts ?? "");
  const slackUserId = String(event.user ?? "");
  if (!channel || !ts || !slackUserId) return;
  if (!companyId) return;

  const approvalId = await approvalIdForMessage(companyId, channel, ts);
  if (!approvalId) return; // reaction on a non-approval message → ignore

  if (!canProcessMutatingApprovalWebhook("reaction", signingSecret)) return;

  // Resolved only once we know this is an approval-card reaction, so the
  // common case (an emoji on an ordinary message, in a busy channel) never
  // pays for a config read + secret resolution.
  const scope = await resolveInteractionScope(
    pluginCtx,
    companyId,
    "reaction interaction",
  );
  if (!scope) return;

  if (event.type === "reaction_removed") {
    await handleReactionRemoved(pluginCtx, scope.token, {
      companyId,
      approvalId,
      decision,
      slackUserId,
      channel,
      ts,
      paperclipBaseUrl: scope.config.paperclipBaseUrl,
    });
    return;
  }

  // reaction_added → stage a pending decision (committed after the undo grace
  // window). The allowlist check is enforced inside stagePendingReaction so the
  // unauthorized note + no-op behavior is covered by direct unit tests.
  await stagePendingReaction(pluginCtx, scope.token, {
    companyId,
    approvalId,
    decision,
    slackUserId,
    channel,
    ts,
    authorized: isAuthorizedReactor(slackUserId, scope.config),
    paperclipBaseUrl: scope.config.paperclipBaseUrl,
  });
}

/**
 * Translate an inbound Slack `message` event into the synthetic
 * `plugin.slack.thread_message` event the in-process router listens for. Bot
 * messages and edit/delete subtypes are skipped. Approval thread-command
 * parsing happens in the router handler (see start()).
 */
async function handleInboundMessageEvent(
  event: Record<string, unknown>,
  companyId: string,
): Promise<void> {
  // Ignore bot messages and non-plain subtypes (edits, deletes, joins, …).
  if (event.bot_id || event.app_id) return;
  const subtype = event.subtype ? String(event.subtype) : "";
  if (subtype && subtype !== "thread_broadcast") return;

  const channel = String(event.channel ?? "");
  const ts = String(event.ts ?? "");
  const threadTs = String(event.thread_ts ?? event.ts ?? "");
  const text = String(event.text ?? "");
  if (!channel || !threadTs) return;
  if (!companyId) return;

  const files = Array.isArray(event.files)
    ? (event.files as Array<Record<string, unknown>>)
    : [];

  await pluginCtx.events.emit("plugin.slack.thread_message", companyId, {
    channel,
    threadTs,
    text,
    replyToMessageTs: ts,
    slackUserId: String(event.user ?? ""),
    files,
  });
}

interface ParsedSlashCommand {
  command: string;
  text: string;
  responseUrl: string;
  userId: string;
  channelId: string;
  threadTs: string;
}

function parseSlashCommand(rawBody: string): ParsedSlashCommand {
  const params = new URLSearchParams(rawBody);
  return {
    command: params.get("command") ?? "",
    text: params.get("text") ?? "",
    responseUrl: params.get("response_url") ?? "",
    userId: params.get("user_id") ?? "",
    channelId: params.get("channel_id") ?? "",
    threadTs: params.get("thread_ts") ?? "",
  };
}

function statusBadge(status: string): string {
  const badges: Record<string, string> = {
    active: ":large_green_circle:",
    running: ":large_green_circle:",
    idle: ":white_circle:",
    paused: ":double_vertical_bar:",
    error: ":red_circle:",
    pending_approval: ":hourglass:",
    terminated: ":black_circle:",
  };
  return badges[status] ?? ":white_circle:";
}

function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// --- Slash command routing ---
async function handleSlashCommand(
  ctx: PluginContext,
  rawBody: string,
  companyId: string,
): Promise<void> {
  const { text, responseUrl, userId, channelId, threadTs } = parseSlashCommand(rawBody);
  const parts = text.trim().split(/\s+/);
  const subcommand = parts[0]?.toLowerCase() ?? "";
  const arg = parts[1]?.toLowerCase() ?? "";
  if (!companyId) {
    ctx.logger.warn(
      `Slack slash command "${subcommand}" dropped — inbound delivery carried no companyId, cannot establish tenant`,
    );
    return;
  }
  try {
    switch (subcommand) {
      case "status":
        await handleStatusCommand(
          ctx,
          companyId,
          responseUrl,
          await resolveCompanyBaseUrl(ctx, companyId),
        );
        break;
      case "help":
      case "":
        await handleHelpCommand(
          ctx,
          responseUrl,
          await resolveCompanyBaseUrl(ctx, companyId),
        );
        break;
      case "agents":
        await handleAgentsCommand(ctx, companyId, responseUrl);
        break;
      case "issues":
        await handleIssuesCommand(ctx, companyId, responseUrl, arg);
        break;
      case "approve": {
        // Needs this company's own config for the approval allowlist —
        // `pluginConfig` is the setup()-time bootstrap snapshot, which the
        // host always hands the worker as `{}` (see plugin-loader.ts), so it
        // never carries a usable `approvalReactorSlackIds` on a multi-company
        // install.
        const config = await loadCompanyConfig(ctx, companyId, "approve slash command");
        if (!config) {
          await respondEphemeral(ctx, responseUrl, {
            text: ":warning: Slack is not fully configured for this workspace — command ignored.",
          });
          break;
        }
        await handleApproveCommand(ctx, companyId, responseUrl, arg, userId, config);
        break;
      }
      case "acp": {
        const acpText = parts.slice(1).join(" ");
        const scope = await resolveInteractionScope(ctx, companyId, "acp slash command");
        if (!scope) {
          await respondEphemeral(ctx, responseUrl, {
            text: ":warning: Slack credentials are not available for this workspace — command ignored.",
          });
          break;
        }
        await handleAcpSlashCommand(ctx, scope.token, {
          channel: channelId,
          threadTs,
          text: acpText,
          companyId,
        });
        break;
      }
      case "commands":
        await handleCommandsSlash(ctx, companyId, responseUrl);
        break;
      case "watches": {
        const watches = await listWatches(ctx, companyId);
        if (watches.length === 0) {
          await respondEphemeral(ctx, responseUrl, {
            text: "No active watches. Use the `register_watch` tool to add watches.",
          });
        } else {
          const lines = watches.map(
            (w) =>
              `:bell: \`${w.eventPattern}\` -> *${w.agentId}* (triggered ${w.triggerCount}x)`,
          );
          await respondEphemeral(ctx, responseUrl, {
            text: `${watches.length} active watch(es)`,
            blocks: [
              {
                type: "header",
                text: {
                  type: "plain_text",
                  text: `Active Watches (${watches.length})`,
                },
              },
              {
                type: "section",
                text: { type: "mrkdwn", text: lines.join("\n") },
              },
            ],
          });
        }
        break;
      }
      default:
        await respondEphemeral(ctx, responseUrl, {
          text: `Unknown command: \`${subcommand}\`. Use \`/clip help\` to see available commands.`,
        });
    }
    await ctx.metrics.write("slack.commands.handled", 1, {
      command_name: subcommand || "help",
    });
  } catch (err) {
    ctx.logger.warn("Slash command failed", { subcommand, err });
    await respondEphemeral(ctx, responseUrl, {
      text: "Something went wrong processing your command. Please try again.",
    });
  }
}

/**
 * Best-effort read of this company's dashboard base URL, for cosmetic links.
 *
 * Never `pluginConfig`: that is the setup()-time bootstrap snapshot which the
 * host always hands the worker as `{}` on a multi-company install, so
 * `pluginConfig.paperclipBaseUrl` is `undefined` on every such install — which
 * shipped a URL-less button on the status card and rendered a literal
 * `undefined` as the link target in the help card.
 *
 * Cosmetic-only, so unlike `resolveInteractionScope` this degrades instead of
 * refusing: `/clip status` and `/clip help` are read-only and still useful
 * without a dashboard link, so an unreadable or unset config returns `null`
 * and the caller omits the link rather than failing the command.
 */
async function resolveCompanyBaseUrl(
  ctx: PluginContext,
  companyId: string,
): Promise<string | null> {
  const config = await loadCompanyConfig(ctx, companyId, "dashboard link lookup");
  const base = config?.paperclipBaseUrl?.trim();
  return base ? base.replace(/\/+$/, "") : null;
}

async function handleStatusCommand(
  ctx: PluginContext,
  companyId: string,
  responseUrl: string,
  baseUrl: string | null,
): Promise<void> {
  const agents = await ctx.agents.list({ companyId, limit: 100, offset: 0 });
  const activeAgents = agents.filter(
    (a) => a.status === "active" || a.status === "running",
  );
  const recentDone = await ctx.issues.list({
    companyId,
    status: "done",
    limit: 5,
    offset: 0,
  });
  const agentSummary =
    activeAgents.length > 0
      ? activeAgents
          .map((a) => `${statusBadge(a.status)} ${a.name}`)
          .join("\n")
      : "_No active agents_";
  const issueSummary =
    recentDone.length > 0
      ? recentDone.map((i) => `:white_check_mark: ${i.title}`).join("\n")
      : "_No recent completions_";
  await respondEphemeral(ctx, responseUrl, {
    text: `Status: ${activeAgents.length} active agents, ${recentDone.length} recent completions`,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "Paperclip Status" },
      },
      {
        type: "section",
        fields: [
          {
            type: "mrkdwn",
            text: `*Active Agents (${activeAgents.length})*\n${agentSummary}`,
          },
          { type: "mrkdwn", text: `*Recent Completions*\n${issueSummary}` },
        ],
      },
      // Omitted entirely when this company has no readable dashboard URL: a
      // Block Kit button with no `url` renders as a dead control, which is a
      // worse answer than not offering the button at all.
      ...(baseUrl
        ? [
            {
              type: "actions",
              elements: [
                {
                  type: "button",
                  text: { type: "plain_text", text: "View Dashboard" },
                  url: baseUrl,
                  action_id: "view_dashboard",
                },
              ],
            },
          ]
        : []),
    ],
  });
}

async function handleHelpCommand(
  ctx: PluginContext,
  responseUrl: string,
  baseUrl: string | null,
): Promise<void> {
  await respondEphemeral(ctx, responseUrl, {
    text: "Available /clip commands",
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "Paperclip Slash Commands" },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            "`/clip status` - Show active agents and recent completions",
            "`/clip agents` - List all agents with status badges",
            "`/clip issues [open|done]` - List issues filtered by status",
            "`/clip approve <id>` - Approve a pending approval",
            "`/clip acp spawn <agent> [display]` - Add an agent to this thread",
            "`/clip acp status` - Show all agents in this thread",
            "`/clip acp close [name]` - Close a specific agent (or most recent)",
            "`/clip commands` - List registered custom commands",
            "`/clip watches` - List active event watches",
            "`/clip help` - Show this help message",
          ].join("\n"),
        },
      },
      // Omitted when this company has no readable dashboard URL, rather than
      // interpolating an undefined base into the link target.
      ...(baseUrl
        ? [
            {
              type: "context",
              elements: [
                {
                  type: "mrkdwn",
                  text: `<${baseUrl}|Open Paperclip Dashboard>`,
                },
              ],
            },
          ]
        : []),
    ],
  });
}

async function handleAgentsCommand(
  ctx: PluginContext,
  companyId: string,
  responseUrl: string,
): Promise<void> {
  const agents = await ctx.agents.list({ companyId, limit: 100, offset: 0 });
  if (agents.length === 0) {
    await respondEphemeral(ctx, responseUrl, { text: "No agents found." });
    return;
  }
  const lines = agents.map(
    (a) => `${statusBadge(a.status)} *${a.name}* - \`${a.status}\``,
  );
  await respondEphemeral(ctx, responseUrl, {
    text: `${agents.length} agents`,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: `Agents (${agents.length})` },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: lines.join("\n") },
      },
    ],
  });
}

async function handleIssuesCommand(
  ctx: PluginContext,
  companyId: string,
  responseUrl: string,
  filter: string,
): Promise<void> {
  const status =
    filter === "done" ? "done" : filter === "open" ? "todo" : undefined;
  const issues = await ctx.issues.list({
    companyId,
    status,
    limit: 10,
    offset: 0,
  });
  if (issues.length === 0) {
    await respondEphemeral(ctx, responseUrl, {
      text: `No ${status ?? ""} issues found.`,
    });
    return;
  }
  const lines = issues.map((i) => {
    const badge = i.status === "done" ? ":white_check_mark:" : ":blue_book:";
    return `${badge} *${i.title}* - \`${i.status}\``;
  });
  await respondEphemeral(ctx, responseUrl, {
    text: `${issues.length} issues`,
    blocks: [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: `Issues${status ? ` (${status})` : ""} - showing ${issues.length}`,
        },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: lines.join("\n") },
      },
    ],
  });
}

async function handleApproveCommand(
  ctx: PluginContext,
  companyId: string,
  responseUrl: string,
  approvalId: string,
  slackUserId: string,
  config: SlackPluginConfig,
): Promise<void> {
  if (!approvalId) {
    await respondEphemeral(ctx, responseUrl, {
      text: "Usage: `/clip approve <approval-id>`",
    });
    return;
  }
  if (!companyId) {
    await respondEphemeral(ctx, responseUrl, {
      text: ":x: Could not resolve the Paperclip company for this approval.",
    });
    return;
  }
  if (!slackUserId || !isAuthorizedReactor(slackUserId, config)) {
    await respondEphemeral(ctx, responseUrl, {
      text: slackUserId
        ? `:warning: <@${slackUserId}> is not on the approval allowlist - command ignored.`
        : ":warning: Command ignored because Slack did not include a user id.",
    });
    return;
  }
  try {
    const result = await resolvePaperclipApproval(ctx, {
      companyId,
      approvalId,
      decision: "approve",
      slackUserId,
    });
    if (result.applied === false) {
      await respondEphemeral(ctx, responseUrl, {
        text: `:information_source: Approval \`${approvalId}\` was already resolved server-side.`,
      });
      return;
    }
    await respondEphemeral(ctx, responseUrl, {
      text: `:white_check_mark: Approval \`${approvalId}\` approved.`,
    });
    await ctx.metrics.write("slack.approvals.decided", 1, {
      decision: "approve",
      source: "slash_command",
    });
  } catch (err) {
    ctx.logger.warn("Approve command failed", { approvalId, err });
    await respondEphemeral(ctx, responseUrl, {
      text: `:x: Failed to approve \`${approvalId}\`. Check the ID and try again.`,
    });
  }
}

async function validateSlackConfig(
  rawConfig: Record<string, unknown>,
): Promise<{ ok: boolean; warnings?: string[]; errors?: string[] }> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const config = rawConfig as unknown as SlackPluginConfig;

  if (!pluginCtx) {
    errors.push("Plugin worker not initialized");
    return { ok: false, errors };
  }

  if (!config.slackTokenRef) {
    errors.push("Slack Bot Token (secret reference) is required");
    return { ok: false, errors };
  }

  let token: string;
  try {
    token = await pluginCtx.secrets.resolve(config.slackTokenRef);
  } catch (err) {
    errors.push(
      `Could not resolve Slack Bot Token secret: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false, errors };
  }

  const auth = await authTest(pluginCtx, token);
  if (!auth.ok) {
    errors.push(`Slack auth.test failed: ${auth.error ?? "unknown error"}`);
    return { ok: false, errors };
  }

  warnings.push(`Connected as ${auth.user ?? "?"} on team ${auth.team ?? "?"}`);

  if (!config.slackSigningSecretRef) {
    warnings.push("No signing secret configured — incoming webhook signature verification is disabled");
  } else {
    try {
      await pluginCtx.secrets.resolve(config.slackSigningSecretRef);
    } catch (err) {
      errors.push(
        `Could not resolve Slack Signing Secret: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!config.slackUserTokenRef) {
    warnings.push("No user token — slack_search_messages tool is disabled");
  }

  const channelChecks: Array<{ key: keyof SlackPluginConfig; label: string }> = [
    { key: "defaultChannelId", label: "Default channel" },
    { key: "approvalsChannelId", label: "Approvals channel" },
    { key: "errorsChannelId", label: "Errors channel" },
    { key: "pipelineChannelId", label: "Pipeline channel" },
    { key: "escalationChatId", label: "Escalation channel" },
  ];

  if (!config.defaultChannelId) {
    warnings.push("No default channel — notifications will not post anywhere by default");
  }

  // Errors that mean "the channel id might still be valid, but we can't verify
  // it from this token" — surface as warnings so a chat:write-only token doesn't
  // false-fail the whole test.
  const UNVERIFIABLE_CHANNEL_ERRORS = new Set([
    "missing_scope",
    "not_in_channel",
    "channel_not_visible",
  ]);

  for (const { key, label } of channelChecks) {
    const channelId = config[key];
    if (typeof channelId !== "string" || channelId.length === 0) continue;
    const info = await conversationsInfo(pluginCtx, token, channelId);
    if (info.ok) {
      if (info.channel?.is_archived) {
        warnings.push(`${label} (${channelId}) is archived`);
      }
      continue;
    }
    const slackError = info.error ?? "not accessible";
    if (UNVERIFIABLE_CHANNEL_ERRORS.has(slackError)) {
      warnings.push(
        `${label} (${channelId}): could not verify (${slackError}); the channel may still work for posting if the bot is a member and has chat:write`,
      );
    } else {
      errors.push(`${label} (${channelId}): ${slackError}`);
    }
  }

  return { ok: errors.length === 0, warnings, errors };
}

/**
 * Is the daily digest enabled for this company?
 *
 * Answered from the company's own config row for the same reason
 * `resolveCompanyJobScope` does: the `setup()` snapshot is always `{}`, so the
 * old `if (config.enableDailyDigest)` gate around the listener registration was
 * never true and the digest could only ever report 0.00.
 *
 * `cost_event.created` is high-frequency, so the answer is cached per company
 * for `DIGEST_FLAG_TTL_MS`. That bounds config RPCs to one per company per
 * minute while still keeping cost state out of companies that have the digest
 * switched off. A config change takes effect within the TTL.
 */
const DIGEST_FLAG_TTL_MS = 60_000;
const digestEnabledCache = new Map<
  string,
  { value: boolean; expiresAt: number }
>();

async function isDailyDigestEnabled(
  ctx: PluginContext,
  companyId: string,
): Promise<boolean> {
  const cached = digestEnabledCache.get(companyId);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.value;
  let value = false;
  try {
    const raw = await ctx.config.get(companyId);
    value = Boolean(
      (raw as unknown as SlackPluginConfig | null)?.enableDailyDigest,
    );
  } catch (err) {
    // Treat an unreadable config as "off" rather than accumulating state we
    // may never use; retried after the TTL.
    ctx.logger.debug("Could not read digest flag for company", {
      companyId,
      err,
    });
  }
  digestEnabledCache.set(companyId, {
    value,
    expiresAt: now + DIGEST_FLAG_TTL_MS,
  });
  return value;
}

export interface CompanyJobScope {
  config: SlackPluginConfig;
  token: string;
}

/**
 * Resolve the config + bot token a scheduled job should use for one company.
 *
 * Deliberately does NOT read the `setup()` snapshot. `plugin-loader.ts` builds
 * the worker's bootstrap config as a literal `{}` ("Plugin configuration is
 * company-scoped. Workers receive an empty bootstrap config and must use
 * ctx.config.get(companyId) at runtime"), so the snapshot never carries a
 * `slackTokenRef` and `setup()` can never populate a module-level token. A job
 * that trusted that snapshot would no-op forever on every install — registered
 * but permanently inert, which is a quieter version of the same outage
 * BLO-20959 reported. This mirrors the per-delivery resolution BLO-20467 landed
 * for paperclip-plugin-alertmanager (`config-scope.ts`).
 *
 * Returns `null` — never throws — so one company's bad config cannot abort the
 * tick for the others in the loop. Log level is graded by whether an operator
 * needs to act: a company that simply does not use Slack is `debug`, an actual
 * misconfiguration or a failed secret resolution is `warn`.
 */
async function resolveCompanyJobScope(
  ctx: PluginContext,
  companyId: string,
  jobKey: string,
): Promise<CompanyJobScope | null> {
  let raw: Record<string, unknown> | null | undefined;
  try {
    raw = await ctx.config.get(companyId);
  } catch (err) {
    ctx.logger.warn(
      `Slack job "${jobKey}" skipped for company ${companyId} — could not load config`,
      { err },
    );
    return null;
  }
  if (!raw || Object.keys(raw).length === 0) {
    // Expected steady state for any company that has not installed Slack.
    ctx.logger.debug(
      `Slack job "${jobKey}" skipped for company ${companyId} — no stored config`,
    );
    return null;
  }
  const config = raw as unknown as SlackPluginConfig;
  if (!config.slackTokenRef) {
    ctx.logger.warn(
      `Slack job "${jobKey}" skipped for company ${companyId} — config has no slackTokenRef`,
    );
    return null;
  }
  let token: string;
  try {
    token = await ctx.secrets.resolve(config.slackTokenRef, { companyId });
  } catch (err) {
    ctx.logger.warn(
      `Slack job "${jobKey}" skipped for company ${companyId} — could not resolve slackTokenRef`,
      { err },
    );
    return null;
  }
  if (!token) {
    ctx.logger.warn(
      `Slack job "${jobKey}" skipped for company ${companyId} — slackTokenRef resolved to an empty value`,
    );
    return null;
  }
  return { config, token };
}

const WATCH_QUEUE_MAX = 100;

/**
 * Drain one company's watch-event queue and process the batch.
 *
 * The drain is an atomic swap — take the queue and reset it in one locked step,
 * then do the slow work outside the lock. Reading, awaiting `checkWatches` and
 * only then writing `[]` destroys every event that arrives while `checkWatches`
 * is invoking agents and posting to Slack (BLO-23143, Ally finding 2 on #996).
 *
 * Emptying the queue up front means a `checkWatches` failure would drop the
 * batch, so it is put back. That re-queue is itself `ctx.state` I/O against the
 * backend that just failed, and `checkWatches` swallows every per-watch error
 * internally — so the only failures that reach it come from the watch-registry
 * state calls, i.e. it runs almost exclusively when the backend is unhealthy.
 * An unguarded re-queue therefore rethrows on exactly the occasions it exists to
 * handle, and the batch is gone (BLO-28764).
 *
 * **Delivery guarantee: at-most-once, and it is the re-queue condition that
 * makes it true — not the absence of a retry.** The watch-registry calls that
 * are `checkWatches`'s only escaping failures sit on *both* sides of the paid
 * side effects: the registry read precedes them, the registry write follows
 * them. Re-queueing on the second kind restores a batch whose agents have
 * already been invoked and whose Slack messages have already been posted, so
 * the next tick pays for them again. That is at-least-once on a path that
 * spends money, and it is reachable from a telemetry blip alone
 * (BLO-29663, Ally on #1374).
 *
 * So `checkWatches` distinguishes the two and this function re-queues only the
 * first. Three outcomes, all bounded here rather than escaping to the caller:
 *
 * - Backend unhealthy for the whole tick: the swap's `set([])` fails too, so the
 *   queue is never emptied and the batch survives untouched. Nothing is lost.
 * - Swap completed, then failure *before* anything was delivered: nothing has
 *   been paid for, so the batch is re-queued ahead of whatever arrived
 *   meanwhile and retried on the next tick.
 * - Swap completed, then failure *after* delivery
 *   (`WatchesAlreadyDeliveredError`): the batch is deliberately **not**
 *   re-queued. Any of its events that had not yet matched a watch are lost, and
 *   that is the price of the guarantee — logged at `error` with the company id,
 *   the delivered count and the event count, never silently. Retrying instead
 *   would duplicate real agent invocations and real Slack posts, which is the
 *   larger harm and the one the caller cannot undo.
 */
async function drainAndCheckWatches(
  ctx: PluginContext,
  token: string,
  companyId: string,
): Promise<void> {
  const queueKey = {
    scopeKind: "company" as const,
    scopeId: companyId,
    stateKey: "recent-watch-events",
  };
  const recentEvents = await withStateLock(
    watchQueueLockKey(companyId),
    async () => {
      const recentEventsRaw = await ctx.state.get(queueKey);
      const drained = Array.isArray(recentEventsRaw)
        ? (recentEventsRaw as Array<{
            eventType: string;
            payload: Record<string, unknown>;
          }>)
        : [];
      if (drained.length > 0) await ctx.state.set(queueKey, []);
      return drained;
    },
  );
  if (recentEvents.length === 0) return;
  try {
    await checkWatches(ctx, token, companyId, recentEvents);
  } catch (err) {
    if (err instanceof WatchesAlreadyDeliveredError) {
      // Agents were invoked and Slack was posted to before this threw. The
      // batch is unrecoverable by design: re-queueing it would buy back the
      // undelivered tail at the price of duplicating everything already
      // delivered (BLO-29663).
      ctx.logger.error(
        "check-watches failed after delivering; batch dropped rather than re-queued to avoid duplicate agent invocations",
        {
          companyId,
          deliveredCount: err.delivered,
          droppedEventCount: recentEvents.length,
          err: err.cause ?? err,
        },
      );
      return;
    }
    try {
      await withStateLock(watchQueueLockKey(companyId), async () => {
        const currentRaw = await ctx.state.get(queueKey);
        const current = Array.isArray(currentRaw)
          ? (currentRaw as typeof recentEvents)
          : [];
        // Keep the head, not the tail, on overflow. The whole point of this
        // block is to preserve the drained batch, and `slice(-N)` would discard
        // precisely that in favour of whatever arrived during the failed run.
        const restored = [...recentEvents, ...current];
        if (restored.length > WATCH_QUEUE_MAX) {
          // The one case where the cap actually bites, and it bites hardest
          // here: a full re-queue discards everything that arrived during the
          // failed run. Silent truncation at a known-lossy point reads as
          // "nothing was dropped" (BLO-29663).
          ctx.logger.warn(
            "re-queued watch batch exceeds the queue cap; dropping the newest events",
            {
              companyId,
              droppedEventCount: restored.length - WATCH_QUEUE_MAX,
              queueMax: WATCH_QUEUE_MAX,
            },
          );
        }
        await ctx.state.set(queueKey, restored.slice(0, WATCH_QUEUE_MAX));
      });
      ctx.logger.error(
        "check-watches failed for company; re-queued its events",
        { companyId, err },
      );
    } catch (requeueErr) {
      ctx.logger.error(
        "check-watches failed for company and its drained events could not be re-queued; batch lost",
        { companyId, droppedEventCount: recentEvents.length, err, requeueErr },
      );
    }
  }
}

// --- Plugin definition ---
const plugin = definePlugin({
  async setup(ctx) {
    const rawConfig = await ctx.config.get();
    const config = rawConfig as unknown as SlackPluginConfig;
    pluginCtx = ctx;
    pluginConfig = config;
    // Deliberately NOT converted to a per-delivery call, unlike the two
    // `paperclipBaseUrl` reads on the slash-command path. `setBaseUrl` mutates
    // a module-level global in formatters.ts (`dashboardBase`) that twelve URL
    // builders read, so calling it per delivery would let two concurrent
    // deliveries race and stamp company A's dashboard host into company B's
    // message — converting a cosmetic wrong-host default into exactly the
    // cross-tenant leak this change exists to remove.
    //
    // Left as-is because it is correct where it fires: `bootstrapCompanyId` is
    // set only on a single-company install, which is the one case where this
    // snapshot carries that company's real value. On a multi-company install
    // it never fires and the formatters keep their localhost default, which is
    // wrong-but-inert. Making those links correct per company means threading
    // the base URL through the formatter signatures — a wider refactor tracked
    // separately, not smuggled into a credential-scoping fix.
    if (config.paperclipBaseUrl) {
      setBaseUrl(config.paperclipBaseUrl);
    }

    // =========================================================================
    // Jobs
    // =========================================================================
    // Registered unconditionally, before the slackTokenRef check below, so a
    // worker start with an unresolved config still leaves the scheduler with
    // a handler for every jobKey in manifest.ts (BLO-20959).
    //
    // Registration alone is not enough to make a job *work*: the `config` in
    // scope here is the setup() snapshot, which the host always builds as `{}`.
    // Each handler therefore resolves the delivering company's own config and
    // token via resolveCompanyJobScope() on every tick, and skips just that
    // company when it has none — rather than reading a module-level token that
    // nothing on this path can ever populate.
    ctx.jobs.register("daily-digest", async () => {
      const companies = await listTargetCompanies(ctx);
      let posted = false;
      for (const company of companies) {
        // Each company's whole body is isolated: an unreachable Slack channel,
        // a revoked token or a failing host call for one tenant must not abort
        // the loop and silently deny every later tenant its digest (BLO-23143,
        // Ally finding 1 on #996).
        try {
          // Check the flag before resolving anything. Secret resolution draws on
          // a shared budget, so a company that has the digest switched off should
          // not cost one every day just to be skipped.
          if (!(await isDailyDigestEnabled(ctx, company.id))) continue;
          const scope = await resolveCompanyJobScope(
            ctx,
            company.id,
            "daily-digest",
          );
          if (!scope) continue;
          const { config, token } = scope;
          const channelId = await resolveChannel(
            ctx,
            company.id,
            config.defaultChannelId,
          );
          if (!channelId) continue;
          const issues = await ctx.issues.list({
            companyId: company.id,
            limit: 200,
            offset: 0,
          });
          const now = new Date();
          const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          let tasksCompleted = 0;
          let tasksCreated = 0;
          for (const issue of issues) {
            const updated = new Date(issue.updatedAt);
            const created = new Date(issue.createdAt);
            if (issue.status === "done" && updated >= dayAgo) tasksCompleted++;
            if (created >= dayAgo) tasksCreated++;
          }
          const agents = await ctx.agents.list({
            companyId: company.id,
            limit: 100,
            offset: 0,
          });
          const agentsActive = agents.filter(
            (a) => a.status === "active" || a.status === "running",
          ).length;
          const dateKey = now.toISOString().slice(0, 10);
          const dailyCost = await ctx.state.get({
            scopeKind: "company",
            scopeId: company.id,
            stateKey: STATE_KEYS.dailyCost(dateKey),
          });
          const totalCost = dailyCost
            ? String((dailyCost as number).toFixed(2))
            : "0.00";
          const topAgentCosts = await ctx.state.get({
            scopeKind: "company",
            scopeId: company.id,
            stateKey: STATE_KEYS.dailyAgentCosts(dateKey),
          });
          let topAgent = "";
          if (topAgentCosts && typeof topAgentCosts === "object") {
            const costs = topAgentCosts as Record<string, number>;
            let maxCost = 0;
            for (const [name, cost] of Object.entries(costs)) {
              if (cost > maxCost) {
                maxCost = cost;
                topAgent = name;
              }
            }
          }
          await postMessage(
            ctx,
            token,
            channelId,
            formatDailyDigest({
              tasksCompleted,
              tasksCreated,
              agentsActive,
              totalCost,
              topAgent,
            }),
          );
          posted = true;
          // Clean up previous day's cost state
          const yesterday = new Date(now.getTime() - 86400000)
            .toISOString()
            .slice(0, 10);
          await ctx.state.delete({
            scopeKind: "company",
            scopeId: company.id,
            stateKey: STATE_KEYS.dailyCost(yesterday),
          });
          await ctx.state.delete({
            scopeKind: "company",
            scopeId: company.id,
            stateKey: STATE_KEYS.dailyAgentCosts(yesterday),
          });
        } catch (err) {
          ctx.logger.error(
            "Daily digest failed for company; continuing with remaining companies",
            { companyId: company.id, err },
          );
        }
      }
      if (posted) {
        ctx.logger.info("Daily digest posted to Slack");
        await ctx.metrics.write("slack.digest.sent", 1);
      }
    });
    // Accumulate costs for the daily digest. Registered unconditionally — the
    // old `if (config.enableDailyDigest)` gate read the always-empty setup
    // snapshot, so it never fired and the digest had no data to report. The
    // per-company flag is checked inside instead (cached; see
    // isDailyDigestEnabled), so no state is written for companies that have
    // the digest switched off.
    ctx.events.on("cost_event.created", async (event) => {
      const payload = event.payload as Record<string, unknown>;
      const cost = Number(payload.cost ?? 0);
      if (cost <= 0) return;
      if (!(await isDailyDigestEnabled(ctx, event.companyId))) return;
      const dateKey = new Date().toISOString().slice(0, 10);
      const agentName = String(
        payload.agentName ?? payload.name ?? event.entityId,
      );
      // Both accumulators are read-modify-write against a state API with no
      // atomic increment, so concurrent cost events for one company would
      // otherwise each read the same total and the last `set` would win —
      // silently under-reporting the digest (BLO-23143, Ally finding 3 on
      // #996). Serialize the whole sequence per company+day.
      await withStateLock(
        costAccumulatorLockKey(event.companyId, dateKey),
        async () => {
          const currentTotal = await ctx.state.get({
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: STATE_KEYS.dailyCost(dateKey),
          });
          await ctx.state.set(
            {
              scopeKind: "company",
              scopeId: event.companyId,
              stateKey: STATE_KEYS.dailyCost(dateKey),
            },
            ((currentTotal as number | null) ?? 0) + cost,
          );
          const agentCosts = await ctx.state.get({
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: STATE_KEYS.dailyAgentCosts(dateKey),
          });
          const costs = (agentCosts as Record<string, number> | null) ?? {};
          costs[agentName] = (costs[agentName] ?? 0) + cost;
          await ctx.state.set(
            {
              scopeKind: "company",
              scopeId: event.companyId,
              stateKey: STATE_KEYS.dailyAgentCosts(dateKey),
            },
            costs,
          );
        },
      );
    });
    // Collect watchable events before the bootstrap credential gate below.
    // Workers start with an empty bootstrap config, so registering these
    // producers after that gate leaves check-watches permanently starved even
    // though the scheduled consumer itself is registered and resolves company
    // credentials at tick time (BLO-20959).
    const watchableEvents = [
      "issue.created",
      "issue.updated",
      "agent.run.failed",
      "agent.run.finished",
      "agent.status_changed",
      "cost_event.created",
      "approval.created",
      "issue.thread_interaction.created",
    ] as const;
    for (const eventType of watchableEvents) {
      ctx.events.on(eventType, async (event) => {
        // No watch for this company means nothing can ever match: skip the
        // queue entirely. Otherwise every event re-reads and rewrites the whole
        // up-to-100-event array, and a company that never drains (no Slack
        // config) pins it at the cap -- ~1.1 MB rewritten per event, which was
        // ~27% of paperclip-pg's WAL and a 12 GB plugin_state TOAST (2026-11-05).
        if ((await listWatches(ctx, event.companyId)).length === 0) return;
        // Append under the company's queue lock. Without it two events
        // arriving together both read the same array and the second `set`
        // drops the first (BLO-23143, Ally finding 2 on #996). The drain in
        // check-watches takes the same lock, so an append can never be
        // clobbered by the queue reset either.
        await withStateLock(watchQueueLockKey(event.companyId), async () => {
          const recentEventsRaw = await ctx.state.get({
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: "recent-watch-events",
          });
          const recentEvents = Array.isArray(recentEventsRaw)
            ? (recentEventsRaw as Array<{
                eventType: string;
                payload: Record<string, unknown>;
              }>)
            : [];
          // Keep last 100 events
          recentEvents.push({
            eventType: event.eventType,
            payload: event.payload as Record<string, unknown>,
          });
          if (recentEvents.length > WATCH_QUEUE_MAX) {
            recentEvents.splice(0, recentEvents.length - WATCH_QUEUE_MAX);
          }
          await ctx.state.set(
            {
              scopeKind: "company",
              scopeId: event.companyId,
              stateKey: "recent-watch-events",
            },
            recentEvents,
          );
        });
      });
    }
    // Escalation timeout job
    ctx.jobs.register("check-escalation-timeouts", async () => {
      const companies = await listTargetCompanies(ctx);
      const now = Date.now();
      for (const company of companies) {
        const scope = await resolveCompanyJobScope(
          ctx,
          company.id,
          "check-escalation-timeouts",
        );
        if (!scope) continue;
        const { config, token } = scope;
        const timeoutMs = config.escalationTimeoutMs ?? 900000;
        const openEscalationsRaw = await ctx.state.get({
          scopeKind: "company",
          scopeId: company.id,
          stateKey: "escalation-records-index",
        });
        const escalationIds = Array.isArray(openEscalationsRaw)
          ? (openEscalationsRaw as string[])
          : [];
        for (const escalationKey of escalationIds) {
          const record = (await ctx.state.get({
            scopeKind: "company",
            scopeId: company.id,
            stateKey: STATE_KEYS.escalationRecord(escalationKey),
          })) as EscalationRecord | null;
          if (!record || record.status !== "open") continue;
          const createdAt = new Date(String(record.createdAt)).getTime();
          if (now - createdAt < timeoutMs) continue;
          const escalationId = String(record.id);
          const defaultAction = config.escalationDefaultAction ?? "defer";
          await ctx.state.set(
            {
              scopeKind: "company",
              scopeId: company.id,
              stateKey: STATE_KEYS.escalationRecord(escalationId),
            },
            {
              ...record,
              status: "timed_out",
              resolvedAt: new Date().toISOString(),
              resolvedBy: "system:timeout",
            },
          );
          const channelId = await ctx.state.get({
            scopeKind: "company",
            scopeId: company.id,
            stateKey: STATE_KEYS.escalationChannel(escalationId),
          });
          const threadTs = await ctx.state.get({
            scopeKind: "company",
            scopeId: company.id,
            stateKey: STATE_KEYS.escalationTs(escalationId),
          });
          if (channelId && threadTs) {
            await postMessage(
              ctx,
              token,
              String(channelId),
              {
                text: `Escalation timed out - default action: ${defaultAction}`,
                blocks: [
                  {
                    type: "section",
                    text: {
                      type: "mrkdwn",
                      text: `:hourglass: *Escalation timed out*\nDefault action applied: \`${defaultAction}\``,
                    },
                  },
                ],
              },
              { threadTs: String(threadTs) },
            );
          }
          await ctx.metrics.write("slack.escalations.timed_out", 1, {
            action: defaultAction,
          });
          ctx.logger.info("Escalation timed out", {
            escalationId,
            defaultAction,
          });
        }
      }
    });
    // Phase 5: Check watches job
    ctx.jobs.register("check-watches", async () => {
      const companies = await listTargetCompanies(ctx);
      for (const company of companies) {
        // Each company's whole body is isolated, exactly as daily-digest above
        // is. The atomic swap and the re-queue inside drainAndCheckWatches are
        // both `ctx.state` I/O, so an unhealthy state backend throws here — and
        // an unguarded throw aborts the loop and skips every later tenant for
        // this tick. That is the same bug class as Ally finding 1 on #996,
        // reintroduced on this path by the very fix for finding 2 (BLO-28764).
        try {
          const scope = await resolveCompanyJobScope(
            ctx,
            company.id,
            "check-watches",
          );
          if (!scope) continue;
          const { token } = scope;
          await drainAndCheckWatches(ctx, token, company.id);
        } catch (err) {
          ctx.logger.error(
            "check-watches failed for company; continuing with remaining companies",
            { companyId: company.id, err },
          );
        }
      }
    });
    // Commit reaction-staged approval decisions whose undo grace window has
    // elapsed (BLO-8861 two-phase resolve). Backstop for reactors who add ✅/❌
    // and never remove it; durable across worker restarts via the pending index.
    ctx.jobs.register("commit-pending-approvals", async () => {
      const companies = await listTargetCompanies(ctx);
      for (const company of companies) {
        const scope = await resolveCompanyJobScope(
          ctx,
          company.id,
          "commit-pending-approvals",
        );
        if (!scope) continue;
        const { config, token } = scope;
        try {
          const { committed } = await commitDuePendingApprovals(ctx, token, {
            companyId: company.id,
            paperclipBaseUrl: config.paperclipBaseUrl,
          });
          if (committed > 0) {
            ctx.logger.info("Committed due pending approval decisions", {
              companyId: company.id,
              committed,
            });
          }
        } catch (err) {
          ctx.logger.warn("Failed to commit pending approvals", {
            companyId: company.id,
            err,
          });
        }
      }
    });

    if (!config.slackTokenRef) {
      ctx.logger.warn("No slackTokenRef configured, notifications disabled");
      return;
    }
    // Guarded: an unhandled rejection here would reject setup() itself, which
    // on a retry-capable host can leave the worker failed rather than running
    // with the handlers registered above. Degrade to "no interactive surface"
    // instead — the scheduled jobs resolve their own credentials per company
    // and keep working regardless of what happens on this path.
    let token: string;
    try {
      token = await ctx.secrets.resolve(config.slackTokenRef);
    } catch (err) {
      ctx.logger.warn(
        "Could not resolve slackTokenRef — tools and webhooks disabled; scheduled jobs continue with per-company credentials",
        { err },
      );
      return;
    }
    // BLO-29455: the thread-message router used to resolve a signing secret
    // here, once, from the setup() snapshot. It now resolves the DELIVERING
    // company's secret per event via `resolveCompanySigningSecret` — the same
    // way `onWebhook` already did — so there is deliberately nothing left to
    // resolve at setup time. Do not reintroduce a bootstrap-scoped secret:
    // a plugin config change does not restart the worker, so any credential
    // captured here outlives the tenancy it was resolved for.

    // =========================================================================
    // PHASE 1: Escalation - using 3-arg ctx.tools.register with ToolRunContext
    // =========================================================================
    registerTool(
      ctx,
      ESCALATE_TO_HUMAN_DECLARATION,
      async (params: unknown, runCtx: ToolRunContext): Promise<ToolResult> => {
        const p = params as Record<string, unknown>;
        const companyId = runCtx.companyId;
        const escalationId = genId("esc");
        const record: EscalationRecord = {
          id: escalationId,
          reason: String(p.reason ?? ""),
          confidence: p.confidence != null ? Number(p.confidence) : undefined,
          agentName: p.agentName != null ? String(p.agentName) : undefined,
          conversationHistory: p.conversationHistory as
            | EscalationRecord["conversationHistory"]
            | undefined,
          agentReasoning:
            p.agentReasoning != null ? String(p.agentReasoning) : undefined,
          suggestedReply:
            p.suggestedReply != null ? String(p.suggestedReply) : undefined,
          status: "open",
          createdAt: new Date().toISOString(),
        };
        const channelId =
          config.escalationChatId ||
          config.approvalsChannelId ||
          config.defaultChannelId;
        if (!channelId) {
          return { error: "No escalation channel configured" };
        }
        const message = formatEscalationMessage(record);
        const result = await postMessage(ctx, token, channelId, message);
        if (result.ok && result.ts) {
          await ctx.state.set(
            {
              scopeKind: "company",
              scopeId: companyId,
              stateKey: STATE_KEYS.escalationTs(escalationId),
            },
            result.ts,
          );
          await ctx.state.set(
            {
              scopeKind: "company",
              scopeId: companyId,
              stateKey: STATE_KEYS.escalationChannel(escalationId),
            },
            channelId,
          );
          await ctx.state.set(
            {
              scopeKind: "company",
              scopeId: companyId,
              stateKey: STATE_KEYS.escalationRecord(escalationId),
            },
            record,
          );
          await ctx.activity.log({
            companyId,
            message: `Escalation posted to Slack: ${record.reason}`,
            entityType: "plugin",
            entityId: escalationId,
          });
          await ctx.metrics.write("slack.escalations.created", 1);
        }
        if (config.escalationHoldMessage) {
          return {
            content: JSON.stringify({
              escalationId,
              holdMessage: config.escalationHoldMessage,
            }),
          };
        }
        return { content: JSON.stringify({ escalationId }) };
      },
    );

    // =========================================================================
    // PHASE 2: Multi-Agent - handoff and discuss tools
    // =========================================================================
    registerTool(
      ctx,
      HANDOFF_TO_AGENT_DECLARATION,
      async (params: unknown, runCtx: ToolRunContext): Promise<ToolResult> => {
        const p = params as Record<string, unknown>;
        const companyId = runCtx.companyId;
        const fromAgent = String(p.fromAgent ?? "");
        const toAgent = String(p.toAgent ?? "");
        const reason = String(p.reason ?? "");
        const channelId = String(p.channelId ?? "");
        const threadTs = String(p.threadTs ?? "");
        const context = p.context != null ? String(p.context) : undefined;
        const handoffId = genId("hoff");
        await ctx.state.set(
          {
            scopeKind: "company",
            scopeId: companyId,
            stateKey: STATE_KEYS.handoff(handoffId),
          },
          {
            id: handoffId,
            fromAgent,
            toAgent,
            reason,
            context,
            channelId,
            threadTs,
            companyId,
            status: "pending",
            createdAt: new Date().toISOString(),
          },
        );
        const blocks = buildHandoffBlocks(fromAgent, toAgent, reason, handoffId);
        await postMessage(
          ctx,
          token,
          channelId,
          {
            text: `Handoff: ${fromAgent} -> ${toAgent}: ${reason}`,
            blocks,
          },
          threadTs ? { threadTs } : undefined,
        );
        return {
          content: JSON.stringify({ handoffId, status: "pending" }),
        };
      },
    );

    registerTool(
      ctx,
      DISCUSS_WITH_AGENT_DECLARATION,
      async (params: unknown, runCtx: ToolRunContext): Promise<ToolResult> => {
        const p = params as Record<string, unknown>;
        const companyId = runCtx.companyId;
        const result = await startDiscussion(ctx, token, companyId, {
          initiatorAgent: String(p.initiatorAgent ?? ""),
          targetAgent: String(p.targetAgent ?? ""),
          topic: String(p.topic ?? ""),
          channelId: String(p.channelId ?? ""),
          threadTs: String(p.threadTs ?? ""),
          maxTurns: Number(p.maxTurns ?? 10),
        });
        return { content: JSON.stringify(result) };
      },
    );

    // =========================================================================
    // PHASE 3: Media Pipeline tool
    // =========================================================================
    registerTool(
      ctx,
      PROCESS_MEDIA_DECLARATION,
      async (params: unknown, runCtx: ToolRunContext): Promise<ToolResult> => {
        const p = params as Record<string, unknown>;
        const result = await processMediaFile(
          ctx,
          token,
          runCtx.companyId,
          String(p.fileId),
          String(p.channelId),
          String(p.threadTs),
          p.briefAgentId ? String(p.briefAgentId) : undefined,
        );
        if (!result) {
          return { error: "Failed to process media file" };
        }
        return { content: JSON.stringify(result) };
      },
    );

    // =========================================================================
    // PHASE 4: Custom Commands tool
    // =========================================================================
    registerTool(
      ctx,
      REGISTER_COMMAND_DECLARATION,
      async (params: unknown, runCtx: ToolRunContext): Promise<ToolResult> => {
        const p = params as Record<string, unknown>;
        const command: CommandDefinition = {
          name: String(p.name),
          description: String(p.description),
          usage: String(p.usage),
          steps: (p.steps as CommandStep[] | undefined) ?? [],
        };
        const ok = await registerCommand(ctx, runCtx.companyId, command);
        return {
          content: JSON.stringify({ registered: ok, name: command.name }),
        };
      },
    );

    // =========================================================================
    // PHASE 5: Proactive Suggestions tool
    // =========================================================================
    registerTool(
      ctx,
      REGISTER_WATCH_DECLARATION,
      async (params: unknown, runCtx: ToolRunContext): Promise<ToolResult> => {
        const p = params as Record<string, unknown>;
        const watch = await registerWatch(ctx, runCtx.companyId, {
          channelId: String(p.channelId),
          threadTs: String(p.threadTs ?? ""),
          companyId: runCtx.companyId,
          eventPattern: String(p.eventPattern),
          agentId: String(p.agentId),
          prompt: String(p.prompt),
          createdBy: runCtx.agentId ?? "tool",
        });
        return {
          content: JSON.stringify({
            watchId: watch.id,
            eventPattern: watch.eventPattern,
          }),
        };
      },
    );

    registerTool(
      ctx,
      REMOVE_WATCH_DECLARATION,
      async (params: unknown, _runCtx: ToolRunContext): Promise<ToolResult> => {
        const p = params as Record<string, unknown>;
        const removed = await removeWatch(ctx, String(p.watchId));
        return {
          content: JSON.stringify({ removed, watchId: String(p.watchId) }),
        };
      },
    );

    registerTool(
      ctx,
      LIST_WATCH_TEMPLATES_DECLARATION,
      async (
        _params: unknown,
        _runCtx: ToolRunContext,
      ): Promise<ToolResult> => {
        const templates = BUILTIN_WATCH_TEMPLATES.map((t) => ({
          name: t.name,
          eventPattern: t.eventPattern,
          description: t.description,
        }));
        return { content: JSON.stringify({ templates }) };
      },
    );

    // =========================================================================
    // Slack-API tools (Task 9): 11 direct, agent-callable Slack handlers.
    // =========================================================================
    registerTools(ctx, {
      slackTokenRef: config.slackTokenRef,
      slackUserTokenRef: config.slackUserTokenRef,
    });

    // =========================================================================
    // Notification helper (supports per-type channel override + threading)
    // =========================================================================
    const notify = async (
      event: PluginEvent,
      formatter: (event: PluginEvent) => SlackMessage,
      overrideChannelId?: string,
      opts?: { threadTs?: string },
    ) => {
      const fallback = overrideChannelId || config.defaultChannelId;
      const channelId = await resolveChannel(ctx, event.companyId, fallback);
      if (!channelId) {
        await ctx.metrics.write("slack.notifications.failed", 1, {
          event_type: event.eventType,
          error_code: "no_channel",
        });
        return;
      }
      const result = await postMessage(
        ctx,
        token,
        channelId,
        formatter(event),
        opts,
      );
      if (result.ok) {
        await ctx.activity.log({
          companyId: event.companyId,
          message: `Forwarded ${event.eventType} to Slack`,
          entityType: "plugin",
          entityId: event.entityId,
        });
        await ctx.metrics.write("slack.notifications.sent", 1, {
          event_type: event.eventType,
        });
      } else {
        await ctx.metrics.write("slack.notifications.failed", 1, {
          event_type: event.eventType,
          error_code: result.error ?? "unknown",
        });
      }
      return result;
    };

    // =========================================================================
    // Core event subscriptions (existing notifications)
    // =========================================================================
    ctx.events.on(ESCALATION_NEEDS_HUMAN_DECISION_EVENT as any, async (event) => {
      const result = await postHumanDecisionEscalation(ctx, token, config, event);
      if (result.error) {
        ctx.logger.warn("Failed to forward human-decision escalation", {
          issueId: event.entityId,
          error: result.error,
        });
      }
    });

    if (config.notifyOnIssueCreated) {
      ctx.events.on("issue.created", async (event) => {
        const result = await notify(event, formatIssueCreated);
        if (result?.ok && result.ts) {
          await ctx.state.set(
            {
              scopeKind: "company",
              scopeId: event.companyId,
              stateKey: STATE_KEYS.threadIssue(event.entityId ?? ""),
            },
            result.ts,
          );
        }
      });
    }
    if (config.notifyOnIssueDone) {
      ctx.events.on("issue.updated", async (event) => {
        const payload = event.payload as Record<string, unknown>;
        if (payload.status !== "done") return;
        const threadTs = await ctx.state.get({
          scopeKind: "company",
          scopeId: event.companyId,
          stateKey: STATE_KEYS.threadIssue(event.entityId ?? ""),
        });
        await notify(
          event,
          formatIssueDone,
          undefined,
          threadTs ? { threadTs: String(threadTs) } : undefined,
        );
      });
    }
    if (config.notifyOnApprovalCreated) {
      ctx.events.on("approval.created", async (event) => {
        const result = await notify(
          event,
          formatApprovalCreated,
          config.approvalsChannelId,
        );
        // Persist the posted card's ts so reactions/thread-replies can resolve
        // it later (mirrors the issue.created → threadIssue ts persistence).
        const approvalId = event.entityId;
        if (result?.ok && result.ts && approvalId) {
          const channelId = await resolveChannel(
            ctx,
            event.companyId,
            config.approvalsChannelId || config.defaultChannelId,
          );
          if (channelId) {
            await ctx.state.set(
              {
                scopeKind: "company",
                scopeId: event.companyId,
                stateKey: STATE_KEYS.approvalMessage(approvalId),
              },
              { channel: channelId, ts: result.ts },
            );
            await ctx.state.set(
              {
                scopeKind: "company",
                scopeId: event.companyId,
                stateKey: STATE_KEYS.approvalByTs(channelId, result.ts),
              },
              approvalId,
            );
          }
        }
      });
      ctx.events.on("issue.thread_interaction.created", async (event) => {
        await notify(event, formatIssueThreadInteractionCreated, config.approvalsChannelId);
      });
    }
    if (config.notifyOnAgentError) {
      ctx.events.on("agent.run.failed", async (event) => {
        await notify(event, formatAgentError, config.errorsChannelId);
      });
    }
    if (config.notifyOnAgentConnected) {
      ctx.events.on("agent.status_changed", async (event) => {
        const payload = event.payload as Record<string, unknown>;
        if (payload.status === "active" || payload.status === "online") {
          await notify(event, formatAgentConnected, config.pipelineChannelId);
        }
      });
      ctx.events.on("agent.run.finished", async (event) => {
        const payload = event.payload as Record<string, unknown>;
        const key = STATE_KEYS.firstRunNotified(event.entityId ?? "");
        const alreadyNotified = await ctx.state.get({
          scopeKind: "company",
          scopeId: event.companyId,
          stateKey: key,
        });
        if (alreadyNotified) return;
        await ctx.state.set(
          {
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: key,
          },
          true,
        );
        const milestoneEvent: PluginEvent = {
          ...event,
          payload: { ...payload, milestone: "first successful run" },
        };
        await notify(
          milestoneEvent,
          formatOnboardingMilestone,
          config.pipelineChannelId,
        );
      });
    }
    if (config.notifyOnBudgetThreshold) {
      ctx.events.on("cost_event.created", async (event) => {
        const payload = event.payload as Record<string, unknown>;
        const pct = Number(payload.percentUsed ?? 0);
        if (pct < 80) return;
        const bucket = pct >= 100 ? 100 : pct >= 90 ? 90 : 80;
        const key = STATE_KEYS.budgetAlert(event.entityId ?? "", bucket);
        const alreadySent = await ctx.state.get({
          scopeKind: "company",
          scopeId: event.companyId,
          stateKey: key,
        });
        if (alreadySent) return;
        await ctx.state.set(
          {
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: key,
          },
          true,
        );
        await notify(event, formatBudgetThreshold, config.pipelineChannelId);
        await ctx.metrics.write("slack.budget_alerts.sent", 1, {
          threshold: String(bucket),
        });
      });
    }

    // =========================================================================
    // Per-company channel overrides
    // =========================================================================
    ctx.data.register("channel-mapping", async (params) => {
      const companyId = String(params.companyId);
      const saved = await ctx.state.get({
        scopeKind: "company",
        scopeId: companyId,
        stateKey: STATE_KEYS.slackChannel,
      });
      return { channelId: saved ?? config.defaultChannelId };
    });
    ctx.actions.register("set-channel", async (params) => {
      const companyId = String(params.companyId);
      const channelId = String(params.channelId);
      await ctx.state.set(
        {
          scopeKind: "company",
          scopeId: companyId,
          stateKey: STATE_KEYS.slackChannel,
        },
        channelId,
      );
      ctx.logger.info("Updated Slack channel mapping", { companyId, channelId });
      return { ok: true };
    });

    // =========================================================================
    // Agent output listeners (native streaming + ACP events)
    // =========================================================================
    // Native agent streaming output
    ctx.events.on("plugin.slack.agent-stream-chunk", async (event) => {
      const p = event.payload as Record<string, unknown>;
      // Agent routing itself is credential-free, but this listener posts the
      // resulting output to Slack. Resolve the delivering company's token at
      // the side-effect boundary so a native session created for company B can
      // never reuse the setup-time bootstrap token from company A.
      const scope = await resolveInteractionScope(
        ctx,
        event.companyId,
        "agent output",
      );
      if (!scope) return;
      await handleAgentOutput(ctx, scope.token, event.companyId, {
        channel: String(p.channel ?? ""),
        threadTs: String(p.threadTs ?? ""),
        text: String(p.text ?? ""),
        agentName: p.agentName != null ? String(p.agentName) : undefined,
        agentDisplayName:
          p.agentDisplayName != null ? String(p.agentDisplayName) : undefined,
        toolName: p.toolName != null ? String(p.toolName) : undefined,
      });
    });
    // ACP output events (from cross-plugin)
    ctx.events.on(`plugin.paperclip-plugin-acp.output`, async (event) => {
      const p = event.payload as Record<string, unknown>;
      // ACP output is also a Slack side effect; keep it on the same
      // per-company credential path as native streaming output.
      const scope = await resolveInteractionScope(
        ctx,
        event.companyId,
        "agent output",
      );
      if (!scope) return;
      await handleAgentOutput(ctx, scope.token, event.companyId, {
        channel: String(p.channel ?? ""),
        threadTs: String(p.threadTs ?? ""),
        text: String(p.text ?? ""),
        agentName: p.agentName != null ? String(p.agentName) : undefined,
        agentDisplayName:
          p.agentDisplayName != null ? String(p.agentDisplayName) : undefined,
        toolName: p.toolName != null ? String(p.toolName) : undefined,
      });
    });
    // Escalation thread reply routing (from Slack Events API)
    ctx.events.on("plugin.slack.thread_reply_escalation", async (event) => {
      const p = event.payload as Record<string, unknown>;
      const escalationId = String(p.escalationId ?? "");
      const replyText = String(p.text ?? "");
      const userId = String(p.userId ?? "unknown");
      if (!escalationId || !replyText) return;
      const record = (await ctx.state.get({
        scopeKind: "company",
        scopeId: event.companyId,
        stateKey: STATE_KEYS.escalationRecord(escalationId),
      })) as
        | (EscalationRecord & {
            sessionId?: string;
            channelId?: string;
            threadTs?: string;
          })
        | null;
      if (record) {
        await ctx.state.set(
          {
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: STATE_KEYS.escalationRecord(escalationId),
          },
          {
            ...record,
            status: "resolved",
            resolvedAt: new Date().toISOString(),
            resolvedBy: `slack:${userId}`,
          },
        );
      }
      // Route reply to agent session if we have one
      if (record?.sessionId && record?.agentName) {
        const sessions = await ctx.state.get({
          scopeKind: "company",
          scopeId: event.companyId,
          stateKey: STATE_KEYS.sessionRegistry(
            String(record.channelId ?? ""),
            String(record.threadTs ?? ""),
          ),
        });
        // Find session and send reply back
        if (Array.isArray(sessions)) {
          const session = (sessions as SessionEntry[]).find(
            (s) =>
              s.agentName === String(record.agentName) && s.status === "active",
          );
          if (session && session.transport === "native") {
            await ctx.agents.sessions.sendMessage(
              session.sessionId,
              event.companyId,
              {
                prompt: `Human reply to escalation: ${replyText}`,
                reason: "Escalation reply from Slack",
              },
            );
          }
        }
      }
      await ctx.metrics.write("slack.escalations.resolved", 1, {
        action: "human_reply",
      });
    });
    // Thread message routing (multi-agent + custom commands + media)
    ctx.events.on("plugin.slack.thread_message", async (event) => {
      const p = event.payload as Record<string, unknown>;
      const channel = String(p.channel ?? "");
      const threadTs = String(p.threadTs ?? "");
      const text = String(p.text ?? "");
      const replyToMessageTs =
        p.replyToMessageTs != null ? String(p.replyToMessageTs) : undefined;
      const files = Array.isArray(p.files)
        ? (p.files as Array<Record<string, unknown>>)
        : [];
      if (!channel || !threadTs) return;
      // BLO-29455: resolved from THIS event's own company, never from the
      // `token`/`config`/`routerSigningSecret` captured by setup(). That
      // snapshot is only ever populated on a single-company install, and a
      // plugin config change does NOT restart the worker (the host's restart
      // path keys off a METHOD_NOT_IMPLEMENTED error the SDK never raises for
      // a plugin without `onConfigChanged`). So on a 1->2-company transition
      // the closure keeps company A's bot token AND A's approval allowlist
      // while `event.companyId` is now B — a cross-tenant authorization
      // defect, not just a wrong-credential one.
      //
      // Lazy + memoized: at most one config read and one secret resolution
      // per event, and none at all for ordinary thread chatter that only
      // routes to an agent. Same reasoning as handleReactionEvent, which
      // defers resolution until it knows the message is an approval card.
      let scopePromise: Promise<CompanyInteractionScope | null> | undefined;
      const scopeFor = () =>
        (scopePromise ??= resolveInteractionScope(
          ctx,
          event.companyId,
          "thread message",
        ));
      // Only `kind === "secret"` yields a value: both "not configured" and
      // "configured but unreadable" must leave the mutating-approval gate
      // closed. Signature verification itself already happened in onWebhook
      // against this same company's secret before the event was emitted.
      let secretPromise: Promise<string | null> | undefined;
      const signingSecretFor = () =>
        (secretPromise ??= resolveCompanySigningSecret(
          ctx,
          event.companyId,
        ).then((resolution) =>
          resolution.kind === "secret" ? resolution.value : null,
        ));
      // Phase 1 approval interactions: if this thread is an approval card,
      // parse !approve/!reject/!revise/!status and resolve commands, then stop
      // (don't fall through to agent routing for command replies).
      const approvalId = await approvalIdForMessage(
        event.companyId,
        channel,
        threadTs,
      );
      if (approvalId && text) {
        const parsed = parseThreadCommand(text);
        if (parsed.kind === "ignore") return;
        // Every remaining branch posts to Slack, so the token is needed from
        // here on. Refuse rather than fall back to another company's.
        const scope = await scopeFor();
        if (!scope) return;
        const { config, token } = scope;
        if (parsed.kind === "usage") {
          await postMessage(ctx, token, channel, { text: parsed.message }, { threadTs });
          return;
        }
        if (parsed.kind === "freeform_revision") {
          // A freeform (non-`!`) reply on an approval thread is a revision
          // comment (BLO-8568). Only act for an authorized approver on a
          // still-unresolved approval; otherwise treat it as ordinary thread
          // chatter and stop (approval threads do not route to agents).
          const freeformUserId = p.slackUserId ? String(p.slackUserId) : "";
          if (!freeformUserId || !isAuthorizedReactor(freeformUserId, config)) return;
          const resolvedLock = await ctx.state.get({
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: STATE_KEYS.approvalResolved(approvalId),
          });
          const pendingDecision = await ctx.state.get({
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: STATE_KEYS.approvalPending(approvalId),
          });
          if (resolvedLock || pendingDecision) return;
          if (!canProcessMutatingApprovalWebhook("freeform_revision", await signingSecretFor())) return;
          await requestRevision(ctx, token, {
            companyId: event.companyId,
            approvalId,
            slackUserId: freeformUserId,
            channel,
            ts: threadTs,
            reason: parsed.reason,
            threadTs,
            paperclipBaseUrl: config.paperclipBaseUrl,
          });
          return;
        }
        if (parsed.kind === "status") {
          const lock = (await ctx.state.get({
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: STATE_KEYS.approvalResolved(approvalId),
          })) as { decision: ApprovalDecision; by: string } | null;
          const pending = (await ctx.state.get({
            scopeKind: "company",
            scopeId: event.companyId,
            stateKey: STATE_KEYS.approvalPending(approvalId),
          })) as { decision: ApprovalDecision; by: string } | null;
          let statusText: string;
          if (lock) {
            statusText = `:information_source: This approval was ${lock.decision} by <@${lock.by}>.`;
          } else if (pending) {
            statusText = `:hourglass_flowing_sand: A *${pending.decision}* by <@${pending.by}> is pending in its undo window (not committed yet). Remove the reaction to cancel it.`;
          } else {
            statusText =
              ":hourglass: This approval is still pending. React :white_check_mark: / :x:, or reply `!approve` / `!reject` / `!revise <reason>`.";
          }
          await postMessage(ctx, token, channel, { text: statusText }, { threadTs });
          return;
        }
        // parsed.kind === "decision"
        if (!canProcessMutatingApprovalWebhook("thread_command", await signingSecretFor())) return;
        const slackUserId = p.slackUserId ? String(p.slackUserId) : "";
        if (!slackUserId || !isAuthorizedReactor(slackUserId, config)) {
          const text = slackUserId
            ? `:warning: <@${slackUserId}> is not on the approval allowlist — command ignored.`
            : ":warning: Command ignored because Slack did not include a user id, so approval allowlist membership could not be verified.";
          await postMessage(
            ctx,
            token,
            channel,
            { text },
            { threadTs },
          );
          return;
        }
        await resolveApproval(ctx, token, {
          companyId: event.companyId,
          approvalId,
          decision: parsed.decision,
          slackUserId: slackUserId ?? "unknown",
          channel,
          ts: threadTs,
          reason: parsed.reason,
          threadTs,
          paperclipBaseUrl: config.paperclipBaseUrl,
        });
        return;
      }
      // Phase 3: Check for media files
      for (const file of files) {
        const fileId = String(file.id ?? "");
        const mimetype = String(file.mimetype ?? "");
        if (fileId && isMediaFile(mimetype)) {
          const mediaScope = await scopeFor();
          if (!mediaScope) break;
          await processMediaFile(
            ctx,
            mediaScope.token,
            event.companyId,
            fileId,
            channel,
            threadTs,
          );
        }
      }
      // Phase 4: Check for custom commands
      if (text) {
        const commandScope = await scopeFor();
        if (commandScope) {
          const handled = await tryCustomCommand(
            ctx,
            commandScope.token,
            event.companyId,
            channel,
            threadTs,
            text,
          );
          if (handled) return;
        }
      }
      // Phase 2: Route to agent sessions. Deliberately NOT gated on a
      // resolvable scope — this path posts nothing to Slack and needs no bot
      // token, so a company with no Slack credential still gets its thread
      // replies delivered to the agent session.
      if (text) {
        await routeMessageToAgent(
          ctx,
          event.companyId,
          channel,
          threadTs,
          text,
          replyToMessageTs,
        );
      }
    });
    slackAdapter = new SlackAdapter(ctx, token);

    // Expose paperclip-user → slack-user mapping to this plugin's UI via
    // usePluginData("slack:resolve-user", { paperclipUserId }). Cross-plugin
    // invocation (e.g. from the Linear plugin) is not yet wired in the SDK
    // — until it is, sibling plugins reach assignees via `issue.created` /
    // `issue.updated` event payloads carrying assigneeUserId, which the
    // subscriber below acts on.
    ctx.data.register("slack:resolve-user", async (params) => {
      const paperclipUserId = (params as { paperclipUserId?: string })
        .paperclipUserId;
      if (!paperclipUserId) {
        return { slackUserId: null, source: "missing-email" };
      }
      return resolveSlackUserId(ctx, token, paperclipUserId);
    });

    // DM the human assignee when an issue is created OR reassigned to a
    // user. Linear-imported issues hit issue.created; UI-driven assignment
    // changes and Linear webhook reassignments hit issue.updated. The
    // Linear plugin resolves assignee email → paperclip user id at create
    // time; the Slack plugin completes the chain by mapping that paperclip
    // user id → slack user id. resolveSlackUserId caches per paperclip
    // user, so the email→Slack lookup runs at most once per assignee per
    // install. Per-(issue, assignee) dedup state prevents double-DMs from
    // racing webhook delivery (Linear can fire issue.create + issue.update
    // close together) and from re-import passes.
    //
    // Backfill caveat: re-running a Linear import that finds existing
    // unassigned Paperclip issues and sets assigneeUserId fires
    // issue.updated with _previous.assigneeUserId === null. Those DM the
    // assignee just like a real-time assignment. Disable
    // notifyAssigneeOnAssignment temporarily before triggering a backfill
    // if you don't want the historical-assignment DMs to go out.
    if (config.notifyAssigneeOnAssignment) {
      const dmAssignee = async (
        event: PluginEvent,
        paperclipUserId: string,
        formatter: (event: PluginEvent) => SlackMessage,
      ) => {
        const dedupRef = {
          scopeKind: "instance" as const,
          stateKey: STATE_KEYS.assigneeDmSent(event.entityId ?? "", paperclipUserId),
        };
        if (await ctx.state.get(dedupRef)) return;

        const resolved = await resolveSlackUserId(ctx, token, paperclipUserId);
        if (!resolved.slackUserId) {
          if (resolved.source === "slack-error") {
            ctx.logger.warn(
              `Skipped assignee DM for issue ${event.entityId}: slack lookup error (${resolved.error ?? "unknown"})`,
            );
          }
          return;
        }

        const result = await postMessage(ctx, token, resolved.slackUserId, formatter(event));
        if (result.ok) {
          await ctx.state.set(dedupRef, true);
          await ctx.metrics.write("slack.assignee_dm.sent", 1, {
            event_type: event.eventType,
          });
        } else {
          await ctx.metrics.write("slack.assignee_dm.failed", 1, {
            event_type: event.eventType,
            error_code: result.error ?? "unknown",
          });
        }
      };

      ctx.events.on("issue.created", async (event) => {
        const payload = event.payload as Record<string, unknown>;
        const assigneeUserId = payload.assigneeUserId;
        if (typeof assigneeUserId !== "string" || !assigneeUserId) return;
        await dmAssignee(event, assigneeUserId, formatAssigneeDmIssueCreated);
      });

      ctx.events.on("issue.updated", async (event) => {
        const payload = event.payload as Record<string, unknown>;
        const patch = (payload.patch as Record<string, unknown> | undefined) ?? {};
        const previous = (payload._previous as Record<string, unknown> | undefined) ?? {};
        // Only act if the patch actually carries a new assigneeUserId. Skip
        // no-op updates and the unassign case (null/empty new value).
        if (!("assigneeUserId" in patch)) return;
        const newAssignee = patch.assigneeUserId;
        if (typeof newAssignee !== "string" || !newAssignee) return;
        if (newAssignee === previous.assigneeUserId) return;
        await dmAssignee(event, newAssignee, formatAssigneeDmIssueCreated);
      });
    }

    ctx.logger.info("Slack Chat OS plugin started (v2.0.0) - all 5 phases active");
  },
  // =========================================================================
  // Webhook handler (Slack Events, Slash Commands, Interactivity)
  // =========================================================================
  async onWebhook(input: PluginWebhookInput) {
    // Verify Slack request signature. Only the Events endpoint skips it, for
    // the url_verification handshake, and that request ends without an action.
    // Resolved from THIS delivery's own company, never the setup() bootstrap
    // snapshot — see resolveCompanySigningSecret.
    const body = input.parsedBody as Record<string, unknown> | undefined;
    const isVerificationChallenge =
      input.endpointKey === WEBHOOK_KEYS.slackEvents && body?.type === "url_verification";
    let signingSecret: string | null = null;
    if (!isVerificationChallenge) {
      const resolution = await resolveCompanySigningSecret(
        pluginCtx,
        input.companyId,
      );
      // Fail closed: "configured but unreadable" is NOT "not configured". If
      // we cannot read the secret we cannot distinguish a genuine Slack
      // delivery from a forged one, so drop it rather than processing an
      // unverified request on a public endpoint. Only the explicit `none`
      // case keeps the documented skip-if-unconfigured behavior.
      if (resolution.kind === "unavailable") {
        if (shouldEmitSigWarn()) {
          pluginCtx.logger.warn(
            "Rejected webhook: Slack signing secret unavailable, cannot verify signature",
            {
              reason: resolution.reason,
              companyId: input.companyId,
              endpointKey: input.endpointKey,
              requestId: input.requestId,
              suppressedSince: takeSuppressedSigCount(),
            },
          );
        }
        return;
      }
      signingSecret = resolution.kind === "secret" ? resolution.value : null;
      const sig = verifySlackSignature(input.headers, input.rawBody, signingSecret);
      if (!sig.ok) {
        // Throttle: at most one rejection warn per 5s (public endpoint).
        if (shouldEmitSigWarn()) {
          pluginCtx.logger.warn("Rejected webhook: invalid Slack signature", {
            reason: sig.reason,
            endpointKey: input.endpointKey,
            requestId: input.requestId,
            suppressedSince: takeSuppressedSigCount(),
            ...sig.meta,
          });
        }
        return;
      }
    }
    // Slack Events API (url_verification + event callbacks)
    if (input.endpointKey === WEBHOOK_KEYS.slackEvents) {
      if (body?.type === "url_verification") {
        return;
      }
      // Handle file_shared events for Phase 3 media pipeline
      if (body?.type === "event_callback") {
        const event = body.event as Record<string, unknown> | undefined;
        if (event?.type === "file_shared") {
          const fileId = String(event.file_id ?? "");
          const channelId = String(event.channel_id ?? "");
          if (fileId && channelId) {
            const scope = await resolveInteractionScope(
              pluginCtx,
              input.companyId,
              "file_shared event",
            );
            if (scope) {
              await processMediaFile(
                pluginCtx,
                scope.token,
                input.companyId,
                fileId,
                channelId,
                "",
              );
            }
          }
        }
        // Approval interactions via emoji reaction (Phase 1)
        if (
          event?.type === "reaction_added" ||
          event?.type === "reaction_removed"
        ) {
          await handleReactionEvent(event, input.companyId, signingSecret);
        }
        // Thread replies → emit the synthetic thread_message event so the
        // existing router (and approval thread-command parsing) activates.
        if (event?.type === "message") {
          await handleInboundMessageEvent(event, input.companyId);
        }
      }
    }
    // Slash commands
    if (input.endpointKey === WEBHOOK_KEYS.slashCommand) {
      const slash = parseSlashCommand(input.rawBody);
      if (
        slash.text.trim().split(/\s+/)[0]?.toLowerCase() === "approve" &&
        !canProcessMutatingApprovalWebhook("slash_command", signingSecret)
      ) {
        return;
      }
      await handleSlashCommand(pluginCtx, input.rawBody, input.companyId);
      return;
    }
    // Interactivity (button clicks)
    if (input.endpointKey === WEBHOOK_KEYS.interactivity) {
      const payload = (
        body?.payload
          ? JSON.parse(String(body.payload))
          : body
      ) as Record<string, unknown> | undefined;
      if (!payload) return;
      const user = payload.user as Record<string, unknown> | undefined;
      const userId = user
        ? String(user.id ?? user.username ?? "unknown")
        : "unknown";

      // Resolved once per delivery: every branch below either checks the
      // approval allowlist against this company's config or calls a Slack API
      // that needs this company's bot token, so there is no cheaper path that
      // would justify deferring it per-branch (contrast handleReactionEvent,
      // where most reactions never reach an approval card at all).
      const companyId = input.companyId;
      const scope = await resolveInteractionScope(
        pluginCtx,
        companyId,
        "interactivity",
      );
      if (!scope) return;

      // --- Revision modal submit (view_submission) ---
      // The "Request changes" button opens a modal; submitting it lands here as
      // a view_submission (not a block_actions). Route it to the revision path.
      if (payload.type === "view_submission") {
        if (!canProcessMutatingApprovalWebhook("interactivity", signingSecret)) return;
        const submission = parseRevisionModalSubmission(payload);
        if (!submission) return;
        try {
          if (!userId || !isAuthorizedReactor(userId, scope.config)) {
            // No response_url for a modal submit; the unauthorized case is
            // dropped silently (the allowlist is also enforced when the modal
            // is opened, so reaching here requires a mid-flight allowlist change).
            return;
          }
          await submitRevisionModal(pluginCtx, scope.token, {
            companyId,
            slackUserId: userId,
            metadata: submission.metadata,
            reason: submission.reason,
            paperclipBaseUrl: scope.config.paperclipBaseUrl,
          });
        } catch (err) {
          pluginCtx.logger.warn("Failed to handle revision modal submit", {
            err,
            approvalId: submission.metadata.approvalId,
          });
        }
        return;
      }

      if (payload.type !== "block_actions") return;
      const actions = payload.actions as
        | Array<Record<string, unknown>>
        | undefined;
      const responseUrl = String(payload.response_url ?? "");
      const triggerId = String(payload.trigger_id ?? "");
      if (!actions?.length || !responseUrl) return;
      const action = actions[0];
      const actionId = String(action.action_id ?? "");
      const actionValue = String(action.value ?? "");
      if (!actionValue) return;
      // --- Approval buttons ---
      if (actionId === "approval_approve" || actionId === "approval_reject") {
        if (!canProcessMutatingApprovalWebhook("interactivity", signingSecret)) return;
        const approved = actionId === "approval_approve";
        const decision = approved ? "approve" : "reject";
        try {
          if (!userId || !isAuthorizedReactor(userId, scope.config)) {
            await respondToAction(pluginCtx, scope.token, responseUrl, {
              text: userId
                ? `:warning: <@${userId}> is not on the approval allowlist - action ignored.`
                : ":warning: Action ignored because Slack did not include a user id.",
            });
            return;
          }
          const result = await resolvePaperclipApproval(pluginCtx, {
            companyId,
            approvalId: actionValue,
            decision,
            slackUserId: userId,
          });
          if (result.applied === false) {
            await respondToAction(pluginCtx, scope.token, responseUrl, {
              text: `:information_source: Approval \`${actionValue}\` was already resolved server-side.`,
            });
            return;
          }
          await respondToAction(
            pluginCtx,
            scope.token,
            responseUrl,
            formatApprovalResolved(actionValue, approved, userId),
          );
          await pluginCtx.metrics.write("slack.approvals.decided", 1, {
            decision,
            source: "interactivity",
          });
        } catch (err) {
          pluginCtx.logger.warn("Failed to handle approval action", {
            err,
            approvalId: actionValue,
          });
        }
        return;
      }
      // --- Request changes (open revision modal) ---
      // Opens a modal with a reason field; the reason is posted to the approval
      // on view_submission (handled above). The card's channel/ts ride through
      // private_metadata so the revision comment lands on the right thread.
      if (actionId === "approval_request_changes") {
        if (!canProcessMutatingApprovalWebhook("interactivity", signingSecret)) return;
        try {
          if (!userId || !isAuthorizedReactor(userId, scope.config)) {
            await respondToAction(pluginCtx, scope.token, responseUrl, {
              text: userId
                ? `:warning: <@${userId}> is not on the approval allowlist - action ignored.`
                : ":warning: Action ignored because Slack did not include a user id.",
            });
            return;
          }
          if (!triggerId) {
            pluginCtx.logger.warn("Request-changes click had no trigger_id", {
              approvalId: actionValue,
            });
            return;
          }
          const channelObj = payload.channel as
            | Record<string, unknown>
            | undefined;
          const messageObj = payload.message as
            | Record<string, unknown>
            | undefined;
          const cardChannel = String(channelObj?.id ?? "");
          const cardTs = String(messageObj?.ts ?? "");
          if (!cardChannel || !cardTs) {
            pluginCtx.logger.warn("Request-changes click missing card location", {
              approvalId: actionValue,
            });
            return;
          }
          await openModal(
            pluginCtx,
            scope.token,
            triggerId,
            buildRevisionModalView({
              approvalId: actionValue,
              channel: cardChannel,
              ts: cardTs,
            }),
          );
        } catch (err) {
          pluginCtx.logger.warn("Failed to open revision modal", {
            err,
            approvalId: actionValue,
          });
        }
        return;
      }
      // --- Escalation buttons ---
      if (
        actionId === "escalation_use_suggested" ||
        actionId === "escalation_reply" ||
        actionId === "escalation_override" ||
        actionId === "escalation_dismiss"
      ) {
        try {
          const record = (await pluginCtx.state.get({
            scopeKind: "company",
            scopeId: companyId,
            stateKey: STATE_KEYS.escalationRecord(actionValue),
          })) as EscalationRecord | null;
          if (record) {
            await pluginCtx.state.set(
              {
                scopeKind: "company",
                scopeId: companyId,
                stateKey: STATE_KEYS.escalationRecord(actionValue),
              },
              {
                ...record,
                status: "resolved",
                resolvedAt: new Date().toISOString(),
                resolvedBy: `slack:${userId}`,
              },
            );
          }
          await respondToAction(
            pluginCtx,
            scope.token,
            responseUrl,
            formatEscalationResolved(actionValue, actionId, userId),
          );
          await pluginCtx.metrics.write("slack.escalations.resolved", 1, {
            action: actionId,
          });
        } catch (err) {
          pluginCtx.logger.warn("Failed to handle escalation action", {
            err,
            escalationId: actionValue,
          });
        }
        return;
      }
      // --- Handoff buttons ---
      if (actionId === "handoff_approve" || actionId === "handoff_reject") {
        try {
          const approved = actionId === "handoff_approve";
          await handleHandoffAction(
            pluginCtx,
            scope.token,
            companyId,
            actionValue,
            approved,
            userId,
          );
          const emoji = approved ? ":white_check_mark:" : ":x:";
          const label = approved ? "Approved" : "Rejected";
          await respondToAction(pluginCtx, scope.token, responseUrl, {
            text: `Handoff ${label} by ${userId}`,
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `${emoji} *Handoff ${label}* by <@${userId}>`,
                },
              },
            ],
          });
        } catch (err) {
          pluginCtx.logger.warn("Failed to handle handoff action", {
            err,
            handoffId: actionValue,
          });
        }
        return;
      }
      // --- Discussion loop buttons ---
      if (
        actionId === "discussion_continue" ||
        actionId === "discussion_stop"
      ) {
        try {
          const discAction =
            actionId === "discussion_continue" ? "continue" : "stop";
          await handleDiscussionAction(
            pluginCtx,
            scope.token,
            companyId,
            actionValue,
            discAction,
            userId,
          );
          const emoji =
            discAction === "continue" ? ":arrow_forward:" : ":stop_button:";
          const label = discAction === "continue" ? "Resumed" : "Stopped";
          await respondToAction(pluginCtx, scope.token, responseUrl, {
            text: `Discussion ${label} by ${userId}`,
            blocks: [
              {
                type: "section",
                text: {
                  type: "mrkdwn",
                  text: `${emoji} *Discussion ${label}* by <@${userId}>`,
                },
              },
            ],
          });
        } catch (err) {
          pluginCtx.logger.warn("Failed to handle discussion action", {
            err,
            discussionId: actionValue,
          });
        }
        return;
      }
      // --- Command step approval buttons (Phase 4) ---
      if (
        actionId === "command_step_approve" ||
        actionId === "command_step_reject"
      ) {
        const approved = actionId === "command_step_approve";
        const emoji = approved ? ":white_check_mark:" : ":x:";
        const label = approved ? "Approved" : "Rejected";
        await respondToAction(pluginCtx, scope.token, responseUrl, {
          text: `Step ${label} by ${userId}`,
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `${emoji} *Step ${label}* by <@${userId}>`,
              },
            },
          ],
        });
        return;
      }
    }
  },
  onValidateConfig: validateSlackConfig,
  async onHealth() {
    return { status: "ok" };
  },
});

export default plugin;

// Start the RPC host unconditionally. The SDK's runWorker(plugin, import.meta.url)
// helper gates on a path match between argv[1] and the module URL, which fails
// when the host spawns the worker via a symlinked install dir (the symlink target
// resolves but argv[1] stays as the symlink path). startWorkerRpcHost bypasses
// that check; safe because this file is only ever loaded as the worker entrypoint.
if (!process.env.VITEST) {
  startWorkerRpcHost({ plugin });
}
