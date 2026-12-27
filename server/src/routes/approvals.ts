import { isDeepStrictEqual } from "node:util";
import { Router, type Request } from "express";
import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import {
  addApprovalCommentSchema,
  approvalGateRef,
  createApprovalSchema,
  isUuidLike,
  listApprovalsQuerySchema,
  parseApprovalGate,
  requestApprovalRevisionSchema,
  resolveApprovalSchema,
  resubmitApprovalSchema,
  updateApprovalPayloadSchema,
  withdrawApprovalSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { parseUnsupportedPaginationParams } from "../lib/issue-list-query.js";
import {
  accessService,
  agentService,
  approvalService,
  issueApprovalService,
  issueService,
  logActivity,
  secretService,
} from "../services/index.js";
import {
  evaluateAgentIssueApprovalLinkAuthorization,
  type IssueApprovalLinkSubject,
} from "./issue-approval-link-authorization.js";
import { actorCanReadAgentConfig, assertBoard, assertCompanyAccess, getAccessibleResource, getActorInfo, hasCompanyAccess } from "./authz.js";
import { projectApprovalPayloadForRead, type AgentWorkspaceCommandViewer } from "../agent-redaction.js";
import { forbidden, unprocessable } from "../errors.js";
import {
  changedAgentActorUnwritableConfigKeys,
  changedPinnedModelProfileKeys,
} from "../services/agent-config-key-pins.js";
import { assertNoAgentHostExecutionChange } from "./workspace-command-authz.js";
import { resolveWorkspaceRuntimeViewer } from "./workspace-response.js";
import {
  BUDGET_POLICY_AMOUNT_ASSERTION,
  extractEnforcementAssertions,
  loadEnforcedBudgetPolicies,
  stampAssertionPriors,
} from "../services/approval-enforcement-reconciler.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { resolveApprovalWithSideEffects } from "../services/approval-resolution.js";
import {
  approvalGatesEquivalent,
  classifyGateLookup,
  classifyPullRequestGateLookup,
} from "../services/approval-gate-reconciler.js";
import { githubGetPullRequestGate, githubGetWorkflowRun } from "../services/github-app-auth.js";
import { applyApprovalEnforcement } from "../services/approval-enforcement-executor.js";
import { heartbeatService } from "../services/heartbeat.js";
import {
  isPlanningOnlyRecoveryContextSnapshot,
  isStatusOnlyRecoveryContextSnapshot,
  statusOnlyEscalationSourceIssueId,
  STATUS_ONLY_RECOVERY_RESUME_GUIDANCE,
} from "../services/recovery/model-profile-hint.js";
import {
  buildIssueGraphLivenessBoardEscalationKey,
  parseIssueGraphLivenessIncidentKey,
  RECOVERY_KEY_PREFIXES,
  RECOVERY_ORIGIN_KINDS,
} from "../services/recovery/origins.js";

/**
 * Both verdicts are REQUIRED arguments, not formatting preferences, so a new
 * approval-serializing route has to state which side of each gate it is on
 * rather than inheriting a permissive default:
 *
 *  - `includeAgentConfig` is `agent_config:read` — see
 *    `withholdAgentConfigFromApprovalPayload` (PEN-2777).
 *  - `workspaceCommandViewer` is `workspace_runtime:read` — see
 *    `projectApprovalPayloadForRead` (PEN-5225). The two are independent: the
 *    grants that clear the first (`agents:configure`, `agents:suggest-changes`)
 *    say nothing about the second, which no agent can hold at all.
 *
 * The projection itself is shared with `services/issue-approvals.ts`, the third
 * path to this same payload, so a correction lands on every exit at once.
 */
function redactApprovalPayload<T extends { type: string; payload: Record<string, unknown> }>(
  approval: T,
  options: { includeAgentConfig: boolean; workspaceCommandViewer: AgentWorkspaceCommandViewer },
): T & { redactedFields: string[]; withheldFields: string[] } {
  const { payload, redactedFields, withheldFields } = projectApprovalPayloadForRead(
    approval.type,
    approval.payload,
    options,
  );
  return { ...approval, payload, redactedFields, withheldFields };
}

function approvalResolutionResponse<T extends { type: string; payload: Record<string, unknown> }>(
  approval: T,
  applied: boolean,
  options: { includeAgentConfig: boolean; workspaceCommandViewer: AgentWorkspaceCommandViewer },
): T & { redactedFields: string[]; withheldFields: string[]; applied: boolean } {
  return {
    ...redactApprovalPayload(approval, options),
    applied,
  };
}

// A status-only recovery run is barred from approval work because approvals carry expensive or
// destructive side effects once resolved. Filing a board escalation is the one exception: the card
// is inert until a human resolves it, and it is the only channel that reaches a human at all.
//
// A manager delivering the productivity-review verdict "block with an unblock owner" has to be able
// to execute that verdict in the same run that reaches it. Without this escape the review can state
// a gate it cannot escalate, and the natural failure mode — believing the escalation implied by the
// verdict exists — silently reproduces the stall the review was created to catch. See BLO-23036.
//
// Deliberately create-only: resubmit/withdraw/comment never pass a requested type, so they stay
// barred regardless of the target approval's type.
const BOARD_ESCALATION_APPROVAL_TYPE = "request_board_approval";

// BLO-34008: refuse a budget card that declares no machine-checkable target.
//
// Approving this type writes nothing to `budget_policies` — approvalService
// .approve() special-cases only `hire_agent` — so the only thing that can ever
// notice an approved-but-unapplied budget decision is the enforcement reconciler,
// and it can only see a card that declares its figures. Card `304ea443` is the
// cost of accepting one that does not: its eight decided figures went into
// `payload.raises`/`payload.cuts` as prose keyed by agent display name, it was
// approved, and all eight changes were still unapplied five days later with
// nothing able to raise a word. It remains unparseable and always will be.
// Refusing is the only repair that does not reduce to regexing a figure out of
// English, which BLO-32796's first guardrail forbids outright.
//
// Shared by create and resubmit because the guard has to hold on every route that
// can leave a card `pending`, not just the one that files it. Resubmit replaces the
// payload wholesale and returns the card to `pending`, so guarding creation alone
// left the whole failure mode reachable in two calls: file a compliant card, have
// the board send it back, then resubmit it prose-only and have it approved.
//
// Deliberately scoped to caller-supplied payloads. The budget watcher's own
// threshold cards are filed through insertApproval() (services/budgets.ts) and
// reach neither route — correctly, because such a card records that a cap was
// *crossed*, not a decided figure to raise it *to*. There is no target to declare
// until the board writes one at /costs, and inventing one here would be precisely
// the guess this refusal exists to prevent.
function budgetAssertionRefusal(type: string, payload: unknown) {
  if (type !== "budget_override_required") return null;
  if (extractEnforcementAssertions(payload).length > 0) return null;

  return {
    error:
      "`budget_override_required` requires at least one machine-checkable entry in " +
      "`payload.enforcement_assertions`; prose figures cannot be verified against enforcement",
    details: {
      code: "budget_approval_missing_enforcement_assertion",
      // The `enforcement_assertions` fragment to merge into the payload — not a
      // whole card. The refusal has to be fixable in a single retry: these cards
      // are filed when a cap is about to stop an agent, so a guard that costs a
      // round of guesswork is its own outage.
      //
      // Every field here is either forced to be replaced or safe to copy. A
      // fragment built to be copied has to assume it *will* be, verbatim, minus
      // only what the caller is obliged to touch:
      //   - `policyId` — the one field the server cannot supply, so it is spelled
      //     to be unusable rather than plausible: a copied placeholder passes here
      //     and is then refused by the reconciler as `missing_policy`, which is
      //     coverage in name only.
      //   - `label` — same treatment, for the same reason one layer out. It is not
      //     inert: extractEnforcementAssertions() reads it and describeDrift()
      //     prepends it to the raised issue ("- CTO `<id>` — decided ..."), so a
      //     real-looking name that survives the copy misattributes another agent's
      //     drift to whoever the example happened to name.
      //   - `expected_usd` — the figure the caller came to state, so it cannot
      //     survive by accident.
      //   - no `from_usd`: the remediation below says never to invent one, and an
      //     example that ships a concrete starting figure invites exactly that.
      example_assertions: [
        {
          kind: BUDGET_POLICY_AMOUNT_ASSERTION,
          policyId: "<replace with the budget_policies.id uuid>",
          expected_usd: 32000,
          label: "<replace with the agent or scope this policy caps>",
        },
      ],
      remediation:
        "Add one entry per policy this decision changes, under `payload.enforcement_assertions`. " +
        "`policyId` is a `budget_policies.id` uuid — NOT an agent id; read it from the budget " +
        "policy that enforces the cap. Give the target as `expected_usd` (dollars) or " +
        "`expected_amount_cents` (integer cents). `label` is printed into the drift report this " +
        "assertion raises, so set it to the agent or scope this policy actually caps — a label " +
        "left over from the example misattributes the drift. You do not need the figure the change " +
        "starts from: the server reads it off the policy you named and records it as " +
        "`from_amount_cents`, which is what lets a later reader tell 'never applied' from " +
        "'applied and then superseded'. State `from_usd` / `from_amount_cents` yourself only if " +
        "you know a prior the policy row no longer shows — never invent one. On resubmit, send the " +
        "corrected assertions in the resubmit body: the check runs against the payload that will " +
        "end up pending, and a card filed before this guard existed has none stored.",
    },
  };
}

// PEN-5103: refuse a card whose `payload.gate` names an event that is ALREADY over.
//
// `payload.gate` means one specific thing: "the ask IS this event" — a human clicking
// this Actions gate, or this pull request merging. The approval-gate reconciler then
// closes the card the moment that event terminates — correct, and the whole point of
// BLO-29359. But it is only correct when the gate IS the ask. Attach a gate to an ask
// it does not describe and the card is retired by an event that has nothing to do
// with it.
//
// Measured twice in eight days, by two different agents, both on the same shape —
// the ask was "a human must put an approving review on PR #N", the gate named an
// ordinary CI run on that PR, and CI did what CI does:
//
//   c60dacd5 (devops, 2026-10-30)   filed 08:41:46Z, closed 08:48:23Z — 6m37s
//   e0fba0c6 (security, 2026-10-23) filed 15:30:07Z, closed 15:37:38Z — 7m31s
//
// Both escalations were real and neither was ever seen by a human: one had already
// sat three days on an unattended review gate, the other was unblocking a security
// detector that was suppressed at the time.
//
// Why a guard rather than a documented rule. The sweep runs every 10 minutes, so both
// cards were closed on the FIRST sweep after filing — meaning the run was already
// terminal when the card was filed, and the card was dead on arrival. That also means
// the author never saw it: the card outlived its own filing run by under eight
// minutes. Caller discipline cannot be learned from a failure that is over before the
// author stops running, which is why this refusal is synchronous — it is the only
// point at which the rule reaches the agent that needs it.
//
// PEN-5254 extended this to `github_pr_merged`, and the extension is not optional.
// Until then the field's safety came substantially from SCARCITY: an agent has an
// Actions `runId` only when the ask genuinely is a deployment gate, which is why only
// 7 of 854 cards carried a well-formed gate at all. A PR number is available for
// nearly every card an agent files, so the new kind removes that accidental brake —
// and without a file-time refusal the first PR-gated card naming yesterday's merge is
// dead on arrival, reproducing PEN-5103 at the new default rate. The mirror below is
// what keeps the door and the sweep agreeing for both kinds.
//
// Deliberately narrow, and deliberately fails OPEN. It refuses exactly two things,
// both of which describe a card that can never be acted on by anyone:
//
//   1. a gate that is *already terminal* — a finished run, or a pull request already
//      merged or already closed;
//   2. PEN-5254 — a `github_pr_merged` gate naming a pull request that DOES NOT EXIST,
//      established by a 404 whose repository probe came back readable. That card is
//      not dead on arrival, it is undead: nothing can ever resolve its gate, so every
//      sweep defers it for ever.
//
// It does NOT try to decide whether a live gate "relates to" the ask — the ask is free
// text and that judgement is not mechanisable. A live gate, a rate-limited lookup, a
// 401, a 403, a 404 on a repository this installation cannot read, or any thrown error
// all still pass: a throttled or mis-installed GitHub must not be able to block
// escalations, the same fail-safe direction the reconciler takes when it declines to
// retire gates it cannot read.
async function gateAlreadyTerminalRefusal(payload: unknown) {
  const gate = parseApprovalGate(payload);
  if (!gate) return null;

  let disposition;
  try {
    disposition =
      gate.kind === "github_actions_run"
        ? classifyGateLookup(
            await githubGetWorkflowRun({
              repoFullName: gate.repoFullName,
              runId: gate.runId,
            }),
          )
        : classifyPullRequestGateLookup(
            await githubGetPullRequestGate({
              repoFullName: gate.repoFullName,
              prNumber: gate.prNumber,
            }),
          );
  } catch {
    return null;
  }

  const ref = approvalGateRef(gate);
  const subject = gate.kind === "github_pr_merged" ? "pull request" : "run";
  const gateDetail =
    gate.kind === "github_actions_run"
      ? { repoFullName: gate.repoFullName, runId: gate.runId }
      : { repoFullName: gate.repoFullName, prNumber: gate.prNumber };

  // PEN-5254: a gate naming a pull request that does not EXIST is refused too, and
  // for a different reason than an already-terminal one. Such a card is filed `201`,
  // then deferred by every sweep for ever — it can never be retired by its own gate,
  // because there is nothing for the gate to resolve to. That is a worse outcome than
  // the dead-on-arrival card this guard was built for: at least that one closes.
  //
  // ⚠ Narrow on purpose, and narrower than "the lookup failed". Only a 404 whose
  // repository probe came back readable reaches here (see `classifyPullRequestNotFound`).
  // Refusing on `retryable === false` instead would also catch 401 and non-rate-limit
  // 403 — so a broken installation token would refuse EVERY PR-gated escalation at the
  // door, which is precisely what the fail-open contract above forbids. A rate limit, a
  // 5xx, a 403, a transport error and a 404 on an unreadable repo all still file.
  if (disposition.kind === "unreadable") {
    return {
      error:
        `payload.gate names ${ref}, which does not exist. The repository is readable, so this ` +
        "is not a transient lookup failure: a card gated on a pull request that is not there " +
        "can never be retired by that gate and would be deferred on every sweep indefinitely",
      details: {
        code: "approval_gate_unreadable",
        gate: gateDetail,
        remediation:
          "Check the number. `payload.gate` for a `github_pr_merged` kind takes a PULL REQUEST " +
          "number, and `/pulls/{n}` returns 404 for an ISSUE number — which is the likeliest " +
          "way this fires, since the issue number is the one you have to hand. Confirm the PR " +
          "exists and is open, then re-file. If you cannot name a live pull request, do not set " +
          "`payload.gate` at all: put the link in `payload.title`, where it informs a human " +
          "without binding the card's lifetime to it.",
      },
    };
  }

  if (disposition.kind !== "terminal") return null;

  return {
    error:
      `payload.gate names ${ref}, which is not a live gate (${disposition.summary}). A card ` +
      `bound to a ${subject} that is already over is closed by the approval-gate reconciler on ` +
      "its next sweep and can never be approved",
    details: {
      code: "approval_gate_already_terminal",
      gate: gateDetail,
      remediation:
        "`payload.gate` means the gate IS the ask, and the card is retired the moment the named " +
        "event ends whether or not your ask was ever read. Pick the kind that matches what you " +
        "are actually asking for. If the ask is a human clicking an Actions deployment gate, use " +
        "`github_actions_run` and name the run that is actually WAITING on that gate — not a CI " +
        "run on the same PR, and not a run that has already finished. If the ask is a specific " +
        "pull request merging, use `github_pr_merged` with `{repoFullName, prNumber}` — and name " +
        "a PR that is still open, because one already merged or already closed retires the card " +
        "immediately. If the ask is anything else — a PR review that is not itself the merge, a " +
        "credential grant, an operator action — do not set `payload.gate` at all. It is not a " +
        "general 'related link' field. Put the PR or run URL in `payload.title` instead, where " +
        "it informs a human without binding the card's lifetime to it.",
    },
  };
}

// PEN-3275: both predicates are now derived from the canonical tuples in `model-profile-hint.ts`
// rather than hand-repeated here. This file carried the last two hand-written copies — the exact
// shape BLO-32774 removed from the status-only guard in `issues.ts`, and dangerous in the same
// direction: a key added to either tuple would leave these guards testing the old shape and
// failing OPEN on a write-containment control.
const isStatusOnlyCheapRecoveryContext = isStatusOnlyRecoveryContextSnapshot;
const isPlanningOnlyRecoveryContext = isPlanningOnlyRecoveryContextSnapshot;

type ApprovalRunContextDecision =
  | { allowed: false }
  | { allowed: true; boardEscalationCoalesceKey?: string };

const ALLOWED: ApprovalRunContextDecision = { allowed: true };

/**
 * Approving a hire writes this config to the agent, so it gets the check `POST /agents` makes. Returns
 * the payload to store. The agent that filed the card may be shown its config as `{}`, so that means
 * the stored one, and a pinned or instructions key that is left out keeps its stored value.
 */
function checkAgentHirePayload(
  req: Request,
  payload: Record<string, unknown>,
  existing?: Record<string, unknown>,
  pendingAdapterType?: string,
): Record<string, unknown> {
  if (req.actor.type !== "agent") return payload;
  // Approval reads only a string.
  if (payload.adapterType != null && typeof payload.adapterType !== "string") {
    throw unprocessable("adapterType must be a string");
  }
  if (payload.agentId && existing?.adapterConfig && isDeepStrictEqual(payload.adapterConfig ?? {}, {})) {
    payload = { ...payload, adapterConfig: existing.adapterConfig };
  }
  // Approval creates the agent from the payload, with `process` as the default type. Once the agent
  // exists, a field the payload leaves out keeps the agent's own value.
  // The type a payload leaves out is the pending agent's, which the previous payload may not name.
  let effective: Record<string, unknown> = payload.agentId
    ? { ...existing, ...payload, adapterType: payload.adapterType ?? pendingAdapterType }
    : payload;
  const configOf = (value: Record<string, unknown> | undefined) => (value?.adapterConfig ?? {}) as Record<string, unknown>;
  const stored = configOf(existing);
  const sent = configOf(effective);
  const changed = changedAgentActorUnwritableConfigKeys(stored, sent);
  const omitted = changed.filter((key) => !Object.hasOwn(sent, key));
  if (omitted.length > 0) {
    const adapterConfig = { ...sent, ...Object.fromEntries(omitted.map((key) => [key, stored[key]])) };
    payload = { ...payload, adapterConfig };
    effective = { ...effective, adapterConfig };
  }
  const pinned = [
    ...changed.filter((key) => Object.hasOwn(sent, key)),
    ...changedPinnedModelProfileKeys(configOf(effective), existing?.runtimeConfig, effective.runtimeConfig),
  ];
  if (pinned.length > 0) throw forbidden(`Agents cannot set these adapter configuration keys: ${pinned.join(", ")}.`);
  const typeOf = (config: Record<string, unknown>) => String(config.adapterType ?? "process");
  assertNoAgentHostExecutionChange(
    req,
    existing ? { ...existing, adapterType: typeOf({ adapterType: existing.adapterType ?? pendingAdapterType }) } : null,
    { ...effective, adapterType: typeOf(effective) },
  );
  return payload;
}

export function approvalRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  const router = Router();
  const svc = approvalService(db);
  const pendingAdapterType = async (agentId: string | null) =>
    agentId ? (await agentService(db).getById(agentId))?.adapterType : undefined;
  const access = accessService(db);
  const issueApprovalsSvc = issueApprovalService(db);
  const issuesSvc = issueService(db);
  const secretsSvc = secretService(db);
  // Built once, like `costRoutes` does for the sibling budget-writing route
  // (`costs.ts`), rather than rebuilding the whole heartbeat closure graph on
  // every apply just to reach one method.
  const heartbeat = heartbeatService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const strictSecretsMode = process.env.PAPERCLIP_SECRETS_STRICT_MODE === "true";

  // Stamp the pre-decision figure onto any canonical assertion that omits one,
  // reading it from the policy the assertion names (BLO-34008). Runs on both
  // routes that can leave a card `pending`, for the same reason the refusal
  // does: what matters is the payload that ends up decided.
  //
  // Called only after `budgetAssertionRefusal` has passed, so a payload with no
  // usable assertion never reaches the lookup.
  async function stampPriors(companyId: string, type: string, payload: unknown) {
    if (type !== "budget_override_required") return payload;
    const policyIds = extractEnforcementAssertions(payload).map((a) => a.policyId);
    if (policyIds.length === 0) return payload;
    return stampAssertionPriors(payload, await loadEnforcedBudgetPolicies(db, companyId, policyIds));
  }

  async function requireApprovalAccess(req: Request, id: string) {
    const approval = await svc.getById(id);
    if (!approval || !hasCompanyAccess(req, approval.companyId)) {
      return null;
    }
    assertCompanyAccess(req, approval.companyId);
    return approval;
  }

  async function assertApprovalAccessAllowed(req: Request, res: any, companyId: string) {
    const decision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (decision.allowed) return true;
    res.status(403).json({ error: "Approvals are outside this actor's authorization boundary" });
    return false;
  }

  /**
   * `company_scope:read` gets you the card; it does not get you the hire's
   * embedded agent configuration, and clearing THAT does not get you the
   * host-executed command strings inside it. Two further verdicts, narrower in
   * that order, resolved per request and threaded into every approval
   * serialization. PEN-2777, PEN-5225.
   */
  async function approvalReadOptions(req: Request, companyId: string) {
    // Two decisions, resolved independently and threaded together. PEN-5225: a peer holding
    // `agents:configure` clears the first and never the second, so collapsing them into one
    // lookup would re-disclose the host-executed command strings this card carries.
    const [includeAgentConfig, workspaceCommandViewer] = await Promise.all([
      actorCanReadAgentConfig(req, access, companyId),
      resolveWorkspaceRuntimeViewer(access, req, companyId),
    ]);
    return { includeAgentConfig, workspaceCommandViewer };
  }

  // PEN-3275: `recoveryRunWriteClassNotice` (`services/recovery/model-profile-hint.ts`) RESTATES
  // this verdict in the wake prompt — the full approval refusal list, the `request_board_approval`
  // carve-out, and the "no source issue ⇒ no approval write at all" branch all claim what this
  // function does. Change what is admitted here and update those sentences in the same edit.
  //
  // ADDING A CALL SITE counts as changing it, and that is the case this comment was written for:
  // the notice enumerates one entry per call site in `REFUSED_APPROVAL_OPERATIONS`, and round 6 of
  // that PR found `apply` refused here but absent from the enumeration — a list that presents
  // itself as exhaustive while omitting an operation licenses the agent to plan around it. Add the
  // guard to a new route, add the operation to that constant.
  //
  // BLO-23040: there is a THIRD restatement, and it is the one a productivity reviewer actually
  // reads — the "Block with an unblock owner" paragraph in `productivity-review.ts`'s Manager
  // Decision block, which tells that run it may create a `request_board_approval` and may not
  // comment on, resubmit, withdraw or apply it. That paragraph is prose in another service, so
  // nothing here fails when it drifts; it is pinned by `productivity-review-service.test.ts`.
  // Widen or narrow this guard and update it in the same edit.
  async function assertApprovalMutationAllowedByRunContext(
    req: Request,
    res: any,
    companyId: string,
    options: { requestedType?: unknown; requestedIssueIds?: unknown } = {},
  ): Promise<ApprovalRunContextDecision> {
    if (req.actor.type !== "agent") return ALLOWED;
    const runId = req.actor.runId?.trim();
    if (!runId || !req.actor.agentId) return ALLOWED;

    const run = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
    if (!run || run.companyId !== companyId || run.agentId !== req.actor.agentId) return ALLOWED;
    const statusOnly = isStatusOnlyCheapRecoveryContext(run.contextSnapshot);
    const planningOnly = isPlanningOnlyRecoveryContext(run.contextSnapshot);
    if (!statusOnly && !planningOnly) return ALLOWED;

    const refuse = (error: string, extra: Record<string, unknown> = {}): ApprovalRunContextDecision => {
      res.status(403).json({
        error,
        details: {
          companyId,
          runId: run.id,
          ...(statusOnly ? {
            modelProfile: "cheap",
            allowedApprovalType: BOARD_ESCALATION_APPROVAL_TYPE,
            ...STATUS_ONLY_RECOVERY_RESUME_GUIDANCE,
          } : {}),
          recoveryIntent: planningOnly ? "planning_only" : "status_only",
          resumeRequiresNormalModel: statusOnly,
          ...extra,
        },
      });
      return { allowed: false };
    };

    if (planningOnly) {
      return refuse("Planning-only recovery runs cannot create or modify approvals");
    }

    if (options.requestedType !== BOARD_ESCALATION_APPROVAL_TYPE) {
      return refuse(
        "Cheap status-only recovery runs can only create `request_board_approval` approvals; " +
        "every other approval create/modify action requires a normal-model run",
      );
    }

    const sourceIssueId = statusOnlyEscalationSourceIssueId(run.contextSnapshot);
    if (!sourceIssueId) {
      return refuse(
        "This status-only run cannot file a board escalation: its run context has no source issue",
      );
    }

    const requestedIssueIds = Array.isArray(options.requestedIssueIds)
      ? Array.from(new Set(options.requestedIssueIds.filter((value): value is string => typeof value === "string")))
      : [];
    if (!requestedIssueIds.includes(sourceIssueId)) {
      return refuse(
        "A status-only run must link its board escalation to the source issue from its run context",
        { sourceIssueId },
      );
    }

    const unrelatedIssueIds = requestedIssueIds.filter((issueId) => issueId !== sourceIssueId);
    if (unrelatedIssueIds.length > 0) {
      return refuse(
        "A status-only run may only link a board escalation to its source issue",
        { sourceIssueId, unrelatedIssueIds },
      );
    }

    // Do not authorize from an ID alone: authorization decisions depend on the source issue's
    // current assignee, origin, and scope. Passing a partial resource would make an assigned source
    // look unassigned and could trigger the generic company-agent allow path. The source is looked
    // up and authorized before the approval is created or linked.
    const sourceIssue = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        createdByAgentId: issues.createdByAgentId,
        status: issues.status,
        originKind: issues.originKind,
        originId: issues.originId,
      })
      .from(issues)
      .where(and(eq(issues.id, sourceIssueId), eq(issues.companyId, companyId)))
      .then((rows) => rows[0] ?? null);
    if (!sourceIssue) {
      return refuse(
        "This status-only run cannot file a board escalation: its source issue is unavailable in this company",
        { sourceIssueId },
      );
    }

    const sourceAuthorization = await access.decide({
      actor: req.actor,
      action: "issue:mutate",
      resource: {
        type: "issue",
        companyId: sourceIssue.companyId,
        issueId: sourceIssue.id,
        projectId: sourceIssue.projectId,
        parentIssueId: sourceIssue.parentId,
        assigneeAgentId: sourceIssue.assigneeAgentId,
        assigneeUserId: sourceIssue.assigneeUserId,
        createdByAgentId: sourceIssue.createdByAgentId ?? null,
        status: sourceIssue.status,
        originKind: sourceIssue.originKind,
        originId: sourceIssue.originId ?? null,
      },
      scope: {
        issueId: sourceIssue.id,
        projectId: sourceIssue.projectId,
        parentIssueId: sourceIssue.parentId,
        assigneeAgentId: sourceIssue.assigneeAgentId,
        assigneeUserId: sourceIssue.assigneeUserId,
        originKind: sourceIssue.originKind ?? null,
        originId: sourceIssue.originId ?? null,
      },
    });
    if (!sourceAuthorization.allowed) {
      return refuse(
        "This status-only run is not authorized to escalate its source issue",
        { sourceIssueId, authorizationReason: sourceAuthorization.reason },
      );
    }

    const boardEscalationCoalesceKey = await resolveBoardEscalationCoalesceKey(sourceIssue);
    return boardEscalationCoalesceKey ? { allowed: true, boardEscalationCoalesceKey } : ALLOWED;
  }

  /**
   * The key that makes one incident raise one card (BLO-24744).
   *
   * Only liveness escalations get one: they are the run class minted per repair target by a
   * detector, so N of them can be dispatched for one root cause with no filer able to see the
   * others. Every other status-only escalation is filed by an agent that chose to file it and can
   * pass its own `idempotencyKey`.
   *
   * For `blocked_by_uninvokable_assignee` the human decides about the AGENT, so that is the key —
   * one pause, one card, however many of its issues are blocking. The repair-target issue is the
   * fallback: still enough to collapse repeat filings for that one incident across runs.
   */
  async function resolveBoardEscalationCoalesceKey(sourceIssue: {
    companyId: string;
    originKind: string | null;
    originId: string | null;
  }): Promise<string | null> {
    if (sourceIssue.originKind !== RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation) return null;
    const incident = parseIssueGraphLivenessIncidentKey(sourceIssue.originId);
    if (!incident || incident.companyId !== sourceIssue.companyId) return null;

    // The last key component is `blockerIssueId ?? participantAgentId ?? "none"`, so it is an issue
    // id for the blocked_by_* states and an agent id (or the "none" sentinel) for the others. Only
    // look up an id that can be one — `issues.id` is a uuid column and would raise on the sentinel.
    const repairTarget = isUuidLike(incident.leafIssueId)
      ? await db
        .select({ assigneeAgentId: issues.assigneeAgentId })
        .from(issues)
        .where(and(eq(issues.id, incident.leafIssueId), eq(issues.companyId, sourceIssue.companyId)))
        .then((rows) => rows[0] ?? null)
      : null;

    return buildIssueGraphLivenessBoardEscalationKey({
      companyId: sourceIssue.companyId,
      state: incident.state,
      rootCauseId: repairTarget?.assigneeAgentId ?? incident.leafIssueId,
    });
  }

  /**
   * BLO-23763: the issue-scoped boundary for `issueIds` on approval create.
   *
   * `linkManyForApproval` validates only that each id exists and belongs to the
   * approval's company. That left this route able to reach the same end state as
   * `POST /issues/:id/approvals` — a row in `issue_approvals` — without the
   * issue-side check that route runs, so the boundary was bypassable by choosing
   * the other entry point. Both doors now decide through
   * `evaluateAgentIssueApprovalLinkAuthorization`.
   *
   * Every id is evaluated before responding, rather than short-circuiting on the
   * first refusal, so the refusal can name the whole refused set. An agent that
   * learned about its refusals one id per request would file one approval per
   * round trip just to enumerate them.
   *
   * Ids that do not resolve, or that resolve into another company, are
   * deliberately passed through untouched: `linkManyForApproval` already rejects
   * them (404 / 422), and duplicating that here would change this route's error
   * semantics for a case that is not an authorization question.
   *
   * ## Why the response status is not always 403
   *
   * The evaluator distinguishes a *retryable* refusal — the issue is `in_progress`
   * under another agent's checkout — and reports it as 409, matching the conflict
   * contract `assertAgentIssueMutationAllowed` establishes on the dedicated link
   * route. Collapsing that to 403 would tell a caller its request can never
   * succeed when in fact it succeeds once the other agent's checkout ends, so the
   * verdict's status is preserved here.
   *
   * A set can mix the two. The response then takes the *stricter* reading, 403:
   * "retry this" is only true if every refusal clears on its own, and a set
   * containing one permanent boundary refusal never does. Each entry still carries
   * its own `status`, so a caller splitting a mixed batch can see which ids were
   * merely conflicting.
   */
  async function assertIssueLinksAllowed(
    req: Request,
    res: any,
    companyId: string,
    issueIds: string[],
  ) {
    if (req.actor.type !== "agent" || issueIds.length === 0) return true;

    // PEN-5511: at this door the card does not exist yet and the actor IS its
    // requester — `requestedByAgentId` is derived from the authenticated actor a few
    // lines below in the create handler and can never be nominated by the body — so
    // the filer-of-the-card relation holds by construction for every id in the set.
    //
    // One case is worth naming: a create that collapses onto an existing card under
    // a server-derived coalescing key (`dedupeScope: "company"`) attaches THAT card,
    // which another agent may have filed. That is intended. The caller attempted to
    // file its own card about the same incident, the server chose to collapse the
    // two, and the reserved key namespace is unforgeable (see the guard on the
    // create route), so the link it gets is the one its own card would have made.
    const subject: IssueApprovalLinkSubject = {
      approvalId: null,
      companyId,
      requestedByAgentId: req.actor.agentId ?? null,
    };

    const refusals: Array<{ issueId: string; status: 403 | 409 } & Record<string, unknown>> = [];
    for (const issueId of issueIds) {
      const issue = await issuesSvc.getById(issueId);
      if (!issue || issue.companyId !== companyId) continue;
      const verdict = await evaluateAgentIssueApprovalLinkAuthorization(
        { access, db },
        req,
        issue,
        subject,
      );
      if (verdict.allowed) continue;
      refusals.push({
        issueId,
        status: verdict.status,
        reason: verdict.reason,
        boundary: verdict.boundary,
        error: verdict.error,
      });
    }

    if (refusals.length === 0) return true;

    const everyRefusalIsCheckoutConflict = refusals.every((refusal) => refusal.status === 409);
    const refusedIssueIds = refusals.map((refusal) => refusal.issueId);

    res.status(everyRefusalIsCheckoutConflict ? 409 : 403).json({
      error: everyRefusalIsCheckoutConflict
        ? "Approval cannot be linked to issues checked out by another agent: " +
          refusedIssueIds.join(", ")
        : "Approval cannot be linked to issues this actor is not authorized on: " +
          refusedIssueIds.join(", "),
      details: {
        companyId,
        refusedIssueIds,
        refusals,
        securityPrinciples: ["Least Privilege", "Complete Mediation", "Fail Securely"],
      },
    });
    return false;
  }

  router.get("/companies/:companyId/approvals", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertApprovalAccessAllowed(req, res, companyId))) return;

    // BLO-24495/BLO-40714 one route over: `page`/`perPage`/`per_page` are not
    // implemented here either, and Express hands an undeclared param through
    // unread, so they returned the whole corpus with no error. `limit`/`offset`
    // are NOT in this list — PEN-6425 implements them below rather than
    // rejecting them, which is the same split the issue-list route carries.
    const unsupportedPaginationParams = parseUnsupportedPaginationParams(req.query);
    if (unsupportedPaginationParams.length > 0) {
      res.status(400).json({
        error: "page/perPage/per_page pagination is not supported on this endpoint; use limit and offset instead",
        unsupportedParams: unsupportedPaginationParams,
      });
      return;
    }

    const parsed = listApprovalsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid query", details: parsed.error.flatten() });
      return;
    }
    const { view, status, type, issueId, requestedByAgentId, idempotencyKey, limit, offset } = parsed.data;

    // PEN-6425: a count answers over the whole matching set by construction, so a
    // window on it is not a narrower answer — it is a different question nobody
    // asked. Honouring it would report a page size as a population, and ignoring
    // it is the silent-wrong-answer this change exists to remove, so refuse.
    if (view === "count" && (limit !== undefined || offset !== undefined)) {
      res.status(400).json({
        error:
          "limit/offset are not supported with view=count; a count is already computed over every matching row. " +
          "Drop them, or use view=summary to page the rows themselves.",
        unsupportedParams: [
          ...(limit !== undefined ? ["limit"] : []),
          ...(offset !== undefined ? ["offset"] : []),
        ],
      });
      return;
    }

    // `count` and `summary` exist so that checking whether an ask is already filed is
    // cheaper than filing it again. The default `full` view is unchanged.
    const filters = {
      status,
      type,
      issueId,
      requestedByAgentId,
      idempotencyKey,
    };
    if (view === "count") {
      const count = await svc.countBy(companyId, filters);
      // PEN-5511: the one view on this route whose body is already an object, so it
      // is the one that can report its own completeness without breaking a consumer
      // that indexes the array views. An `issueId`-filtered count reads only LINKED
      // cards; `linkCoverage` says how partial that may be. See
      // `issueApprovalService.linkCoverageForIssue` for what the candidate count does and
      // does not establish — in particular, `false` is not proof of completeness.
      if (issueId) {
        const issue = await issuesSvc.getById(issueId);
        if (issue && issue.companyId === companyId) {
          res.json({
            count,
            linkCoverage: await issueApprovalsSvc.linkCoverageForIssue(
              companyId,
              { id: issue.id, identifier: issue.identifier ?? null },
              {
                // Unconditionally true here, and only here: this whole route is
                // already behind `assertApprovalAccessAllowed`, which is the same
                // `company_scope:read` decision the coverage probe needs. An actor
                // that could not read approvals never reached this line.
                approvalReadAllowed: true,
              },
            ),
          });
          return;
        }
      }
      res.json({ count });
      return;
    }

    if (view === "summary") {
      const rows = await svc.listSummary(companyId, filters, { limit, offset });
      res.json(rows);
      return;
    }

    const result = await svc.list(companyId, filters, { limit, offset });
    const readOptions = await approvalReadOptions(req, companyId);
    res.json(result.map((approval) => redactApprovalPayload(approval, readOptions)));
  });

  router.get("/approvals/:id", async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    if (!(await assertApprovalAccessAllowed(req, res, approval.companyId))) return;
    res.json(redactApprovalPayload(approval, await approvalReadOptions(req, approval.companyId)));
  });

  router.post("/companies/:companyId/approvals", validate(createApprovalSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!(await assertApprovalAccessAllowed(req, res, companyId))) return;
    const rawIssueIds = req.body.issueIds;
    const issueIds = Array.isArray(rawIssueIds)
      ? rawIssueIds.filter((value: unknown): value is string => typeof value === "string")
      : [];
    const uniqueIssueIds = Array.from(new Set(issueIds));
    // Two independent gates, narrowest first. The run-context gate refuses a cheap
    // status-only recovery run outright unless it is filing a board escalation bound to
    // its own trusted source issue (BLO-23036); it reports that refusal in its own terms,
    // so it must decide before the general check can answer with a less specific message.
    // The link gate then authorizes every requested id for every agent actor (BLO-23763).
    const runContextDecision = await assertApprovalMutationAllowedByRunContext(req, res, companyId, {
      requestedType: req.body.type,
      requestedIssueIds: uniqueIssueIds,
    });
    if (!runContextDecision.allowed) return;
    if (!(await assertIssueLinksAllowed(req, res, companyId, uniqueIssueIds))) return;
    // The coalescing key below is company-scoped, which means it deliberately ignores who filed the
    // card. That is only safe while the namespace is unforgeable: a caller that could plant a row
    // under `harness_liveness_board:<company>:<state>:<agent>` would have the next genuine
    // escalation for that incident silently replay ITS card instead of raising one. The ids are all
    // guessable by any company agent, so reserve the namespace rather than rely on obscurity.
    if (
      !runContextDecision.boardEscalationCoalesceKey &&
      typeof req.body.idempotencyKey === "string" &&
      req.body.idempotencyKey.startsWith(`${RECOVERY_KEY_PREFIXES.issueGraphLivenessBoardEscalation}:`)
    ) {
      res.status(422).json({
        error: "`idempotencyKey` may not use the server-reserved liveness board-escalation namespace",
        details: {
          reservedPrefix: `${RECOVERY_KEY_PREFIXES.issueGraphLivenessBoardEscalation}:`,
          remediation:
            "Choose your own idempotency key. Paperclip derives this key itself for approvals filed " +
            "from a `harness_liveness_escalation` issue, so that one incident raises one card.",
        },
      });
      return;
    }
    const { issueIds: _issueIds, ...approvalInput } = req.body;
    const normalizedPayload =
      approvalInput.type === "hire_agent"
        ? await secretsSvc.normalizeHireApprovalPayloadForPersistence(
            companyId,
            approvalInput.payload,
            { strictMode: strictSecretsMode },
          )
        : approvalInput.payload;
    if (
      approvalInput.type === "hire_agent" &&
      Object.prototype.hasOwnProperty.call(normalizedPayload, "agentId")
    ) {
      res.status(422).json({
        error: "Generic hire approvals cannot bind an existing agent; use the agent hire endpoint",
      });
      return;
    }

    if (approvalInput.type === "hire_agent") checkAgentHirePayload(req, normalizedPayload);

    const budgetRefusal = budgetAssertionRefusal(approvalInput.type, normalizedPayload);
    if (budgetRefusal) {
      res.status(422).json(budgetRefusal);
      return;
    }

    const gateRefusal = await gateAlreadyTerminalRefusal(normalizedPayload);
    if (gateRefusal) {
      res.status(422).json(gateRefusal);
      return;
    }
    const persistedPayload = await stampPriors(companyId, approvalInput.type, normalizedPayload);

    const actor = getActorInfo(req);
    const requestedByAgentId = actor.actorType === "agent" ? actor.actorId : null;
    const requestedByUserId = actor.actorType === "user" ? actor.actorId : null;
    const payloadObj =
      typeof persistedPayload === "object" && persistedPayload !== null
        ? (persistedPayload as Record<string, unknown>)
        : {};
    const approvalTitle =
      typeof payloadObj.title === "string" ? payloadObj.title : undefined;
    const approvalDescription =
      typeof payloadObj.description === "string"
        ? payloadObj.description
        : typeof payloadObj.note === "string"
          ? payloadObj.note
          : undefined;

    const publishCreatedActivityRef: { current: (() => void) | null } = { current: null };
    // A liveness escalation's card is the incident's, not the filer's: the detector mints one
    // escalation per repair target, so the run filing this one cannot see its siblings and cannot
    // pick a key that collapses with theirs. The server picks it, and overrides any caller key —
    // deferring to the caller here is exactly how one pause becomes N identical cards (BLO-24744).
    const coalesceKey = runContextDecision.boardEscalationCoalesceKey;
    const { approval, deduplicated } = await svc.createWithIdempotency(companyId, {
      ...approvalInput,
      payload: persistedPayload,
      // Requester identity is derived only from the authenticated actor, and exactly one
      // requester column is populated. Letting a user also nominate `requestedByAgentId`
      // makes the idempotency key ambiguous because both requester-scoped unique indexes
      // would apply to the same row.
      requestedByAgentId,
      requestedByUserId,
      status: "pending",
      decisionNote: null,
      decidedByUserId: null,
      decidedAt: null,
      updatedAt: new Date(),
      ...(coalesceKey ? { idempotencyKey: coalesceKey } : {}),
    }, {
      ...(coalesceKey ? { dedupeScope: "company" as const } : {}),
      afterCreate: async (txDb, createdApproval) => {
        if (uniqueIssueIds.length > 0) {
          await issueApprovalService(txDb).linkManyForApproval(createdApproval.id, uniqueIssueIds, {
            agentId: actor.agentId,
            userId: actor.actorType === "user" ? actor.actorId : null,
          });
        }

        publishCreatedActivityRef.current = await logActivity(txDb, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          action: "approval.created",
          entityType: "approval",
          entityId: createdApproval.id,
          details: {
            type: createdApproval.type,
            approvalId: createdApproval.id,
            issueIds: uniqueIssueIds,
            ...(approvalTitle !== undefined ? { title: approvalTitle } : {}),
            ...(approvalDescription !== undefined
              ? { description: approvalDescription }
              : {}),
          },
        }, { deferPublish: true });
      },
    });

    // Issue links are applied on both paths. The insert is onConflictDoNothing, so
    // re-linking the same issues is a no-op, and a retry that names a new issue still
    // gets it attached rather than silently losing it. New filings link inside the
    // create transaction above, with the human-facing activity log; replays must not
    // emit another activity card.
    if (deduplicated && uniqueIssueIds.length > 0) {
      await issueApprovalsSvc.linkManyForApproval(approval.id, uniqueIssueIds, {
        agentId: actor.agentId,
        userId: actor.actorType === "user" ? actor.actorId : null,
      });
    }

    publishCreatedActivityRef.current?.();

    // A replay is not a new filing. Answer with the original plus a readback so the
    // requester learns it is still pending without having to file again to find out —
    // silence is otherwise indistinguishable from "not yet decided", which is what
    // makes retrying the only way to get information, and the queue flood downstream.
    if (deduplicated) {
      const pendingForMs = Date.now() - new Date(approval.createdAt).getTime();
      res.status(200).json({
        ...redactApprovalPayload(approval, await approvalReadOptions(req, companyId)),
        deduplicated: true,
        deduplicationReason: "idempotency_key",
        pendingSince: approval.createdAt,
        pendingForMs,
        statusReadback:
          `Approval ${approval.id} (${approval.type}) is still ${approval.status}, filed ` +
          `${new Date(approval.createdAt).toISOString()} (${Math.floor(pendingForMs / 60000)} min ago). ` +
          `No duplicate was created.`,
      });
      return;
    }

    res.status(201).json(redactApprovalPayload(approval, await approvalReadOptions(req, companyId)));
  });

  router.get("/approvals/:id/issues", async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    if (!(await assertApprovalAccessAllowed(req, res, approval.companyId))) return;
    const issues = await issueApprovalsSvc.listIssuesForApproval(id);
    res.json(issues);
  });

  router.post("/approvals/:id/approve", validate(resolveApprovalSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    if (!(await requireApprovalAccess(req, id))) {
      res.status(404).json({ error: "Approval not found" });
      return;
    }
    const decidedByUserId = req.actor.userId ?? "board";
    const { approval, applied } = await resolveApprovalWithSideEffects(db, options, {
      approvalId: id,
      decision: "approve",
      decidedByUserId,
      decisionNote: req.body.decisionNote,
      actor: {
        activityActorType: "user",
        activityActorId: req.actor.userId ?? "board",
        requesterWakeActorType: "user",
        requesterWakeActorId: req.actor.userId ?? "board",
      },
    });

    res.json(approvalResolutionResponse(approval, applied, await approvalReadOptions(req, approval.companyId)));
  });

  router.post("/approvals/:id/reject", validate(resolveApprovalSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    if (!(await requireApprovalAccess(req, id))) {
      res.status(404).json({ error: "Approval not found" });
      return;
    }
    const decidedByUserId = req.actor.userId ?? "board";
    const { approval, applied } = await resolveApprovalWithSideEffects(db, options, {
      approvalId: id,
      decision: "reject",
      decidedByUserId,
      decisionNote: req.body.decisionNote,
      actor: {
        activityActorType: "user",
        activityActorId: req.actor.userId ?? "board",
        requesterWakeActorType: "user",
        requesterWakeActorId: req.actor.userId ?? "board",
      },
    });

    res.json(approvalResolutionResponse(approval, applied, await approvalReadOptions(req, approval.companyId)));
  });

  router.post(
    "/approvals/:id/request-revision",
    validate(requestApprovalRevisionSchema),
    async (req, res) => {
      assertBoard(req);
      const id = req.params.id as string;
      if (!(await requireApprovalAccess(req, id))) {
        res.status(404).json({ error: "Approval not found" });
        return;
      }
      const decidedByUserId = req.actor.userId ?? "board";
      const { approval, applied } = await resolveApprovalWithSideEffects(db, options, {
        approvalId: id,
        decision: "revise",
        decidedByUserId,
        decisionNote: req.body.decisionNote,
        actor: {
          activityActorType: "user",
          activityActorId: req.actor.userId ?? "board",
          requesterWakeActorType: "user",
          requesterWakeActorId: req.actor.userId ?? "board",
        },
      });

      res.json(approvalResolutionResponse(approval, applied, await approvalReadOptions(req, approval.companyId)));
    },
  );

  router.post("/approvals/:id/resubmit", validate(resubmitApprovalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!existing) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, existing.companyId)).allowed) return;

    if (req.actor.type === "agent" && req.actor.agentId !== existing.requestedByAgentId) {
      res.status(403).json({ error: "Only requesting agent can resubmit this approval" });
      return;
    }

    let normalizedPayload = req.body.payload
      ? existing.type === "hire_agent"
        ? await secretsSvc.normalizeHireApprovalPayloadForPersistence(
            existing.companyId,
            req.body.payload,
            { strictMode: strictSecretsMode },
          )
        : req.body.payload
      : undefined;
    if (existing.type === "hire_agent" && normalizedPayload) {
      const submittedAgentId = normalizedPayload.agentId;
      if (
        (existing.linkedAgentId && submittedAgentId !== undefined && submittedAgentId !== existing.linkedAgentId) ||
        (!existing.linkedAgentId && Object.prototype.hasOwnProperty.call(normalizedPayload, "agentId"))
      ) {
        res.status(422).json({ error: "Hire approval agent binding cannot be changed" });
        return;
      }
      if (existing.linkedAgentId) {
        normalizedPayload = { ...normalizedPayload, agentId: existing.linkedAgentId };
      }
      normalizedPayload = checkAgentHirePayload(
        req,
        normalizedPayload,
        existing.payload,
        await pendingAdapterType(existing.linkedAgentId),
      );
    }
    // Guard the payload that will actually end up `pending`. `svc.resubmit()` keeps
    // the existing one when the caller supplies none, so checking only the supplied
    // payload would let a card filed before this guard existed — every one of them,
    // including `304ea443` — walk back to `pending` unverifiable on an empty body.
    //
    // Two carve-outs, both from Ally's review of `ee43166`:
    //
    // Status first, because only a `revision_requested` card can reach `pending`.
    // Anything else fails in `svc.resubmit()` on status, and answering that with an
    // assertion complaint points the caller at the wrong problem. The transactional
    // check in the service stays authoritative; this only picks the error.
    //
    // Then: the stored-payload half must not apply to the budget watcher's own
    // threshold cards. Those record that a cap was *crossed*, not a figure to raise
    // it *to*, so they have no target to declare — the same reason creation exempts
    // them (they are filed through insertApproval() and never reach that route).
    // Applying it here refused the board's only resubmit affordance (ApprovalDetail
    // sends no payload) for a card no payload can satisfy, leaving it recoverable
    // only by API — and both `budget_override_required` cards sitting in
    // `revision_requested` today are watcher cards. Server-filed is not forgeable:
    // the create route derives requester identity from the authenticated actor and
    // always populates exactly one of the two columns, so both-null means
    // insertApproval(). A *supplied* payload is still checked — an operator who
    // states a figure has stated one that must be verifiable.
    const serverFiled = !existing.requestedByAgentId && !existing.requestedByUserId;
    const skipBudgetGuard =
      existing.status !== "revision_requested" || (serverFiled && normalizedPayload === undefined);
    const budgetRefusal = skipBudgetGuard
      ? null
      : budgetAssertionRefusal(existing.type, normalizedPayload ?? existing.payload);
    if (budgetRefusal) {
      res.status(422).json(budgetRefusal);
      return;
    }

    // Guarded here as well as on create for the reason the budget guard states above:
    // resubmit replaces the payload wholesale and returns the card to `pending`, so a
    // create-only guard leaves the whole failure mode reachable in two calls. Scoped to
    // a caller-SUPPLIED payload — re-checking a stored gate would refuse a resubmit for
    // a run that has terminated since, which is a card the board asked to see again and
    // is not the mistake this guard is about.
    //
    // Status first, for the same reason the budget guard gives above: only a
    // `revision_requested` card can reach `pending`, so anything else fails in
    // `svc.resubmit()` on status, and answering that with a gate complaint points the
    // caller at the wrong problem. Raised by Ally reviewing `3105e66`.
    if (existing.status === "revision_requested" && normalizedPayload !== undefined) {
      const gateRefusal = await gateAlreadyTerminalRefusal(normalizedPayload);
      if (gateRefusal) {
        res.status(422).json(gateRefusal);
        return;
      }
    }

    // Stamp whichever payload will actually end up `pending`, for the same reason
    // the refusal checks that one. Stamping only a *supplied* payload left the
    // motivating cohort uncovered: a card filed before the creation stamp existed
    // carries an assertion with no prior, which passes the refusal above (that
    // only requires *an* assertion, not a prior) and walks back to `pending`
    // classifying as `unverifiable_mismatch` — the exact state this exists to
    // eliminate. Found by Ally reviewing `b8d4f5e`.
    //
    // `stampAssertionPriors` returns its argument by reference when it changes
    // nothing, so keep-vs-overwrite semantics are untouched: an empty resubmit
    // still sends `undefined` and lets `svc.resubmit()` keep the stored payload
    // unless there was genuinely a prior to add.
    const stamped = await stampPriors(
      existing.companyId,
      existing.type,
      normalizedPayload ?? existing.payload,
    );
    const resubmitPayload =
      normalizedPayload === undefined && stamped === existing.payload
        ? undefined
        : (stamped as Record<string, unknown> | undefined);

    const approval = await svc.resubmit(id, resubmitPayload);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: approval.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.resubmitted",
      entityType: "approval",
      entityId: approval.id,
      details: { type: approval.type },
    });
    res.json(redactApprovalPayload(approval, await approvalReadOptions(req, approval.companyId)));
  });

  /**
   * Correct a PENDING card's payload in place (PEN-5766).
   *
   * ## What this closes
   *
   * A pending card's payload was immutable to the agent that filed it: `resubmit`
   * is gated on `revision_requested`, and nothing else writes `payload`. A filer
   * whose evidence had gone stale could therefore only leave false evidence in
   * front of a human decider, or `withdraw` and re-file — and a re-file mints a new
   * row with a new `createdAt`. Board service is measurably recency-skewed
   * (PEN-3918 cmt `d00b4081` §4: the 11-03 burst decided 17 cards, 16 of them newer
   * than the oldest card it left pending), so re-filing for accuracy took queue
   * position from specific, older cards. **Correcting your evidence and jumping the
   * queue were the same keystroke.**
   *
   * This route separates them. `createdAt` and row identity are untouched, and the
   * default list view now has an explicit `ORDER BY created_at` (see
   * `services/approvals.ts`) so that preservation is something a reader can
   * actually observe — without it, the UPDATE would relocate the row in heap order
   * and the guarantee would be vacuous.
   *
   * ## Refusals, narrowest first
   *
   * 1. not the requesting agent → 403
   * 2. card not `pending`        → 409 (naming `allowedStatuses`)
   * 3. `gate` changed or dropped → 422 `approval_payload_gate_immutable`
   * 4. payload a create would refuse → 422, the create's own refusal verbatim
   *
   * ## ⚠️ The trade this makes, named rather than buried
   *
   * An editable payload means a decider can approve a card whose text changed after
   * they read it. That is a real regression against the immutability it replaces,
   * which was doing that safety work for free. The mitigation here is DISCLOSURE,
   * not prevention: `payloadRevision` / `payloadEditedAt` on the card and the full
   * prior text behind `GET /approvals/:id/payload-revisions`. It is worth making
   * only because the failure it replaces — false evidence that CANNOT be corrected
   * — is silent, while this one is visible. Prevention (an `expectedPayloadRevision`
   * interlock on the decision routes) is deliberately NOT in this change; see the
   * pull request for why it was priced and deferred rather than skipped.
   */
  router.patch("/approvals/:id", validate(updateApprovalPayloadSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!existing) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, existing.companyId)).allowed) return;

    // Scoped tighter than `withdraw`/`resubmit`, which also admit board actors. The
    // board already has a payload-editing path of its own — `requestRevision` then
    // the requester's `resubmit` — and that one is visible to the filer, who is the
    // party answerable for the card's evidence. A board actor silently rewriting a
    // filer's ask is a different power than the one this row asked for, so it is not
    // granted here.
    if (req.actor.type !== "agent" || req.actor.agentId !== existing.requestedByAgentId) {
      res.status(403).json({
        error: "Only the requesting agent can edit this approval's payload",
        details: {
          code: "approval_payload_edit_forbidden",
          remediation:
            "A board actor changes a card by requesting revision (`POST /approvals/:id/request-revision`), " +
            "which returns it to its filer to resubmit. That keeps the filer answerable for the card's evidence.",
        },
      });
      return;
    }

    if (existing.status !== "pending") {
      res.status(409).json({
        error: "Only pending approvals can have their payload edited",
        details: {
          code: "approval_payload_edit_status",
          approvalId: id,
          status: existing.status,
          allowedStatuses: ["pending"],
          remediation:
            existing.status === "revision_requested"
              ? "This card was sent back for revision: use `POST /approvals/:id/resubmit`, which takes a replacement payload."
              : "This card is already decided. Editing it would change an ask a human has answered; file a new one if the situation changed.",
        },
      });
      return;
    }

    // The gate is the card's retirement contract, so it is not editable: a card that
    // retires on a different event than the one it was filed against is PEN-5103 by
    // construction. Omission is refused rather than treated as "keep the stored
    // gate" — a caller that believes it just removed a gate must not receive a 200
    // for an operation that did not happen, which is the same class of
    // correct-looking-but-wrong artifact this route exists to remove.
    //
    // Compared STRUCTURALLY, not textually. `payload` is jsonb and Postgres sorts
    // jsonb keys shortest-first, so the stored gate reads back in a different key
    // order than the zod-parsed submitted one — a `JSON.stringify` comparison finds
    // two renderings of identical data unequal and refuses every edit to a gated
    // card, which is this route's main use case. See `approvalGatesEquivalent`.
    const submittedGate = (req.body.payload as Record<string, unknown>).gate ?? null;
    const storedGate = (existing.payload as Record<string, unknown>).gate ?? null;
    if (!approvalGatesEquivalent(submittedGate, storedGate)) {
      res.status(422).json({
        error:
          "`payload.gate` cannot be changed by an edit: it is the card's retirement contract, and a card " +
          "that retires on a different event than the one it was filed against can be closed for a reason " +
          "that has nothing to do with its ask",
        details: {
          code: "approval_payload_gate_immutable",
          storedGate,
          submittedGate,
          remediation:
            storedGate === null
              ? "This card was filed without a gate. Retrofitting one changes what the ask IS, so it stays a " +
                "withdraw-and-refile. Send the payload without `gate` to edit the rest of the text."
              : "Resend `payload.gate` exactly as stored (shown above) alongside your edits. To change or remove " +
                "the gate, withdraw this card and file a new one — that is the correct cost for changing the ask.",
        },
      });
      return;
    }

    // Revalidate exactly as a create would. An edit must not be able to land a
    // payload `POST /companies/:id/approvals` would have refused — in particular a
    // `budget_override_required` card must not shed its `enforcement_assertions` by
    // editing them away (BLO-34008), and a gate must not go terminal between filing
    // and edit.
    let normalizedPayload =
      existing.type === "hire_agent"
        ? await secretsSvc.normalizeHireApprovalPayloadForPersistence(
            existing.companyId,
            req.body.payload,
            { strictMode: strictSecretsMode },
          )
        : req.body.payload;

    // Mirrors the resubmit guard: a hire card's agent binding is not re-pointable,
    // and an edit is no more entitled to move it than a resubmit is.
    if (existing.type === "hire_agent") {
      const submittedAgentId = (normalizedPayload as Record<string, unknown>).agentId;
      if (
        (existing.linkedAgentId && submittedAgentId !== undefined && submittedAgentId !== existing.linkedAgentId) ||
        (!existing.linkedAgentId && Object.prototype.hasOwnProperty.call(normalizedPayload, "agentId"))
      ) {
        res.status(422).json({ error: "Hire approval agent binding cannot be changed" });
        return;
      }
      // And mirrors resubmit's RE-STAMP, not only its refusal (`resubmit` above).
      // The guard rejects a payload that moves the binding, but an edit REPLACES
      // the stored payload wholesale, so one that merely OMITS `agentId` passes the
      // guard and then drops the binding out of the persisted payload.
      // `agentService` falls back to `payload.agentId` when the linked column is
      // not consulted, so the omission is not guaranteed to be harmless — and
      // keeping it costs one line.
      if (existing.linkedAgentId) {
        normalizedPayload = { ...normalizedPayload, agentId: existing.linkedAgentId };
      }
      normalizedPayload = checkAgentHirePayload(
        req,
        normalizedPayload,
        existing.payload,
        await pendingAdapterType(existing.linkedAgentId),
      );
    }

    const budgetRefusal = budgetAssertionRefusal(existing.type, normalizedPayload);
    if (budgetRefusal) {
      res.status(422).json(budgetRefusal);
      return;
    }

    const gateRefusal = await gateAlreadyTerminalRefusal(normalizedPayload);
    if (gateRefusal) {
      res.status(422).json(gateRefusal);
      return;
    }

    const stamped = await stampPriors(existing.companyId, existing.type, normalizedPayload);
    const actor = getActorInfo(req);
    const approval = await svc.updatePayload(id, stamped as Record<string, unknown>, {
      agentId: actor.agentId,
      userId: actor.actorType === "user" ? actor.actorId : null,
    });

    await logActivity(db, {
      companyId: approval.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.payload_edited",
      entityType: "approval",
      entityId: approval.id,
      details: {
        type: approval.type,
        approvalId: approval.id,
        payloadRevision: approval.payloadRevision,
      },
    });

    res.json(redactApprovalPayload(approval, await approvalReadOptions(req, approval.companyId)));
  });

  /**
   * Superseded payloads for a card, oldest first — the readable half of the
   * disclosure this route's edit marker advertises. An edit marker that a reader
   * cannot expand is a claim, not evidence.
   */
  router.get("/approvals/:id/payload-revisions", async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    if (!(await assertApprovalAccessAllowed(req, res, approval.companyId))) return;

    const readOptions = await approvalReadOptions(req, approval.companyId);
    const revisions = await svc.listPayloadRevisions(id);
    // Archived payloads run through the SAME projection as the live one. A prior
    // revision is not less sensitive than the current text, and a history endpoint
    // that skipped redaction would be a way to read withheld fields by editing the
    // card once.
    res.json(
      revisions.map((revision) => ({
        ...revision,
        ...redactApprovalPayload(
          { type: approval.type, payload: revision.payload },
          readOptions,
        ),
      })),
    );
  });

  router.post("/approvals/:id/withdraw", validate(withdrawApprovalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!existing) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, existing.companyId)).allowed) return;

    // Scoped exactly like resubmit: a requester may rescind its own ask, but
    // never another agent's. Board actors retain full reach.
    if (req.actor.type === "agent" && req.actor.agentId !== existing.requestedByAgentId) {
      res.status(403).json({ error: "Only requesting agent can withdraw this approval" });
      return;
    }

    const actor = getActorInfo(req);
    const reason = req.body.reason as string;
    const approval = await svc.withdraw(id, reason, {
      userId: actor.actorType === "user" ? actor.actorId : null,
      activity: {
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
      },
    });

    res.json(redactApprovalPayload(approval, await approvalReadOptions(req, approval.companyId)));
  });

  /**
   * Apply the values an approved card recorded to the objects that enforce
   * them (BLO-32796).
   *
   * Requester-scoped rather than `assertBoard`-gated, and that is the whole
   * point: it executes a decision a board actor already made. Approval
   * authority is untouched — `approve`/`reject`/`requestRevision` above remain
   * board-only, and this route cannot express any figure that is not already in
   * the approved payload, because it takes no figures at all.
   */
  router.post("/approvals/:id/apply", async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, approval.companyId)).allowed) return;

    const actor = getActorInfo(req);
    const result = await applyApprovalEnforcement(
      db,
      id,
      {
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId ?? null,
        isBoard: req.actor.type === "board",
      },
      { cancelWorkForScope: heartbeat.cancelBudgetScopeWork },
    );

    res.json(result);
  });

  router.get("/approvals/:id/comments", async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    const comments = await svc.listComments(id);
    res.json(comments);
  });

  router.post("/approvals/:id/comments", validate(addApprovalCommentSchema), async (req, res) => {
    const id = req.params.id as string;
    const approval = await getAccessibleResource(req, res, svc.getById(id), "Approval not found");
    if (!approval) return;
    if (!(await assertApprovalMutationAllowedByRunContext(req, res, approval.companyId)).allowed) return;
    const actor = getActorInfo(req);
    const comment = await svc.addComment(id, req.body.body, {
      agentId: actor.agentId ?? undefined,
      userId: actor.actorType === "user" ? actor.actorId : undefined,
    });

    await logActivity(db, {
      companyId: approval.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "approval.comment_added",
      entityType: "approval",
      entityId: approval.id,
      details: { commentId: comment.id },
    });

    res.status(201).json(comment);
  });

  return router;
}
