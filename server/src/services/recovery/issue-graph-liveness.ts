import { getAgentWorkEligibility, isAgentInvokable } from "@paperclipai/shared";
import { buildIssueGraphLivenessIncidentKey } from "./origins.js";
import { isDeliberateParkActive } from "../issue-park-expiry.js";

export type IssueLivenessSeverity = "warning" | "critical";

export type IssueLivenessState =
  | "blocked_by_unassigned_issue"
  | "blocked_by_assigned_backlog_issue"
  | "blocked_by_uninvokable_assignee"
  | "blocked_by_cancelled_issue"
  | "blocked_without_blockers"
  | "invalid_review_participant"
  | "in_review_without_action_path";

export interface IssueLivenessIssueInput {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  status: string;
  projectId?: string | null;
  goalId?: string | null;
  parentId?: string | null;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
  createdByAgentId?: string | null;
  createdByUserId?: string | null;
  executionPolicy?: Record<string, unknown> | null;
  executionState?: Record<string, unknown> | null;
  // Last meaningful change to the issue (status flip, comment, assignee
  // change). Used by the auto-recovery sweep to gate "is this stale enough
  // to escalate?" — kept distinct from the row's `updatedAt` so that
  // frequent metadata-only writes don't reset the staleness clock.
  lastActivityAt?: Date | null;
  monitorNextCheckAt?: Date | string | null;
  monitorAttemptCount?: number | null;
  // BLO-27912: the row carries a deliberate-park disposition expiring at this instant, set
  // via `parkedDisposition` by the assignee OR by an actor the assignee cannot block —
  // the issue's creator, or a manager in the assignee's reporting chain. Unlike the six
  // pre-existing satisfiers, this one is reachable by somebody other than the assignee,
  // which is the whole point: a parked row's assignee is by construction not working on
  // it, so gating the only silencing mechanism on them made the invariant unsatisfiable.
  // Consumed by `hasExplicitWaitingPath` — see the note there for why it sits there rather
  // than being scoped to one rule the way `hasExternalWaitOwner` is.
  parkedUntil?: Date | string | null;
  // BLO-24662: the issue's description declares an `external owner:` / `external action:`
  // pair, i.e. a human gate narrated in prose rather than modelled as a blocker edge.
  // Consumed only by `blocked_without_blockers`, which is the one rule that
  // would otherwise read that deliberate parking as a dead end.
  hasExternalWaitOwner?: boolean | null;
}

export interface IssueLivenessRelationInput {
  companyId: string;
  blockerIssueId: string;
  blockedIssueId: string;
}

export interface IssueLivenessAgentInput {
  id: string;
  companyId: string;
  name: string;
  role: string;
  title?: string | null;
  status: string;
  pauseReason?: string | null;
  runtimeConfig?: Record<string, unknown> | null;
  reportsTo?: string | null;
}

export interface IssueLivenessExecutionPathInput {
  companyId: string;
  issueId: string | null;
  agentId?: string | null;
  status: string;
}

export interface IssueLivenessWaitingPathInput {
  companyId: string;
  issueId: string;
  status: string;
}

/**
 * BLO-22660: the one waiting path that ages out, so the only one carrying a timestamp.
 *
 * `createdAt` is a REQUIRED key whose value may be null/undefined, not an optional key. The
 * fail-open is unchanged -- null, undefined and unparseable all still read as fresh -- but
 * *omitting* the field is now a compile error. It was optional, and
 * `listIssueBlockedInboxAttentionMap` duly selected the column, typed it, and then dropped it
 * building this input, so every card read as fresh forever on the operator-facing surface
 * while the recovery sweep aged it out. That pair of producers had already drifted once on
 * `parkedUntil` (BLO-27912) and the comment asking the next author to keep them in step did
 * not prevent this one; a required key does.
 */
export interface IssueLivenessPendingInteractionInput extends IssueLivenessWaitingPathInput {
  createdAt: Date | string | null | undefined;
}

export interface IssueLivenessDependencyPathEntry {
  issueId: string;
  identifier: string | null;
  title: string;
  status: string;
}

export type IssueLivenessOwnerCandidateReason =
  | "stalled_blocker_assignee"
  | "repair_target_assignee"
  | "assignee_reporting_chain"
  | "creator_reporting_chain"
  | "root_agent"
  | "ordered_invokable_fallback";

export interface IssueLivenessOwnerCandidate {
  agentId: string;
  reason: IssueLivenessOwnerCandidateReason;
  sourceIssueId: string;
}

export interface IssueLivenessFinding {
  issueId: string;
  companyId: string;
  identifier: string | null;
  state: IssueLivenessState;
  severity: IssueLivenessSeverity;
  reason: string;
  dependencyPath: IssueLivenessDependencyPathEntry[];
  recoveryIssueId: string;
  recommendedOwnerAgentId: string | null;
  recommendedOwnerCandidateAgentIds: string[];
  recommendedOwnerCandidates: IssueLivenessOwnerCandidate[];
  recommendedAction: string;
  incidentKey: string;
}

export interface IssueGraphLivenessInput {
  issues: IssueLivenessIssueInput[];
  relations: IssueLivenessRelationInput[];
  agents: IssueLivenessAgentInput[];
  activeRuns?: IssueLivenessExecutionPathInput[];
  queuedWakeRequests?: IssueLivenessExecutionPathInput[];
  pendingInteractions?: IssueLivenessPendingInteractionInput[];
  pendingApprovals?: IssueLivenessWaitingPathInput[];
  openRecoveryIssues?: IssueLivenessWaitingPathInput[];
  /**
   * PEN-3198: rows carrying an open, webhook-written PR that is still inside the
   * attendance grace. Supplied pre-indexed by the caller because this module is pure and
   * the underlying evidence lives in `issue_work_products` — see
   * `openPullRequestWakePathConditions` in `service.ts` for the single definition of
   * which rows qualify.
   */
  openPullRequestAttendance?: IssueLivenessWaitingPathInput[];
  now?: Date | string;
}

function issueLabel(issue: IssueLivenessIssueInput) {
  return issue.identifier ?? issue.id;
}

function pathEntry(issue: IssueLivenessIssueInput): IssueLivenessDependencyPathEntry {
  return {
    issueId: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    status: issue.status,
  };
}

/**
 * BLO-33225: memoized per `agentsById` instance, and that is the whole point of the
 * WeakMap rather than a plain call.
 *
 * `isAgentInvokable` walks the org chain, so it is not cheap, and this used to
 * re-materialize the entire agent list (`[...agentsById.values()]`) on every call. The
 * classifier calls it once per owner candidate over the full issue graph, so at ~40k
 * issues the CPU profile attributed ~1.9 s of self time per classify pass to
 * `getAgentOrgChainHealth` alone, plus the GC of one throwaway array per call. That is a
 * synchronous stall on the worker event loop — `reconcileIssueGraphLiveness` classifies
 * twice per tick — and it sat 2.2 s under the readiness timeout (BLO-31945).
 *
 * Sound because the result is a pure function of `(agent, agents)` and `agentsById` is
 * built once per classify pass and never mutated, so agent id is a complete key. Keyed on
 * the map instance so a later pass with a different agent set cannot read a stale answer.
 */
const invokableAgentMemo = new WeakMap<
  Map<string, IssueLivenessAgentInput>,
  { agents: IssueLivenessAgentInput[]; byAgentId: Map<string, boolean> }
>();

function isInvokableAgent(
  agent: IssueLivenessAgentInput | null | undefined,
  agentsById: Map<string, IssueLivenessAgentInput>,
) {
  if (!agent) return false;
  let memo = invokableAgentMemo.get(agentsById);
  if (!memo) {
    memo = { agents: [...agentsById.values()], byAgentId: new Map() };
    invokableAgentMemo.set(agentsById, memo);
  }
  const cached = memo.byAgentId.get(agent.id);
  if (cached !== undefined) return cached;
  const invokable = isAgentInvokable({ agent, agents: memo.agents });
  memo.byAgentId.set(agent.id, invokable);
  return invokable;
}

function isNonExecutingAttributionAgent(agent: IssueLivenessAgentInput) {
  const heartbeat = readRecord(readRecord(agent.runtimeConfig)?.heartbeat);
  return agent.status === "paused" && agent.pauseReason === "manual" && heartbeat?.enabled === false;
}

/**
 * BLO-33225: index a waiting-path list by `(companyId, issueId)` once per classify pass.
 *
 * These lookups used to be `.some()` linear scans, and `hasActiveExecutionPath`
 * additionally spread both of its lists into a fresh array on every call. Called from
 * `hasExplicitWaitingPath` over the whole issue graph that is O(issues x paths) with one
 * throwaway allocation per issue; the CPU profile attributed ~0.8 s of self time per
 * classify pass to it at ~40k issues, and the term grows with the number of open
 * runs/wakes/interactions/approvals/recovery rows rather than with anything bounded.
 */
const pathKey = (companyId: string, issueId: string) => `${companyId}\u0000${issueId}`;

function pathKeySet(...lists: { companyId: string; issueId: string | null }[][]) {
  const keys = new Set<string>();
  for (const list of lists) {
    for (const entry of list) {
      // `!= null`, not truthiness: the lookup side keys `pathKey(issue.companyId, issue.id)`
      // unconditionally, so dropping an empty-string id here would diverge from the
      // `entry.issueId === issueId` scan this replaced.
      if (entry.issueId != null) keys.add(pathKey(entry.companyId, entry.issueId));
    }
  }
  return keys;
}

/**
 * BLO-22660: a pending interaction stops counting as a live waiting path after 24h.
 *
 * Measured instance: BLO-22464 sat `in_review` for 17 days with no monitor, run, retry or
 * recovery action and was never classified as needing attention, because one
 * `request_confirmation` card had been pending for 32 days. `continuationPolicy` fires when the
 * card is *answered*, which has no relationship to whoever the card's prose names - so a card
 * naming a decider routes to nobody while still reading as ownership. A missing `createdAt`
 * counts as fresh: this only ever drops a path we can prove is stale.
 *
 * Exported so that detection and remediation cannot disagree about the same card: the other
 * consumer is `hasPendingWakeInteraction` in `service.ts`, which gates the sweeps that act on
 * the findings minted here. Bounding only one half means the classifier ages a card out and
 * mints a finding while the sweep declines to act because the card still reads as live.
 *
 * NOT an exhaustive list of places that believe "a pending card is a live wake path". At
 * least two others are deliberately left unbounded, because they gate WAKES rather than
 * findings and so fail in the opposite direction:
 * `listBlockedIssueAutoResumeSuppressions` (`issues.ts`, `pending_interaction` suppression)
 * and `explicitlyWaitingIssueIds` in the resolved-blocker sweep. Ageing a card out here costs
 * a finding on a row that may be genuinely waiting; ageing one out there spends agent runs
 * re-waking an assignee who cannot move the row, every tick, for as long as the human queue
 * is deep -- and it is measured in weeks. If you bound those, bound them on their own
 * evidence, not on this constant's say-so.
 */
export const PENDING_INTERACTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function readDateMs(value: unknown): number | null {
  if (!(typeof value === "string" || value instanceof Date)) return null;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isNaN(time) ? null : time;
}

function monitorFromIssue(issue: IssueLivenessIssueInput) {
  const policyMonitor = readRecord(readRecord(issue.executionPolicy)?.monitor);
  const stateMonitor = readRecord(readRecord(issue.executionState)?.monitor);
  return { policyMonitor, stateMonitor };
}

const REVIEW_STAGE_TYPES = new Set(["review", "approval"]);

/**
 * Evidence that a review workflow was actually configured on the issue.
 *
 * `executionState` is a shared envelope, not a review-only structure: arming a
 * monitor populates it on issues that never had a review stage. So a non-null
 * `executionState` is not proof of a review workflow (BLO-20725). Without this
 * gate, every `in_review` issue whose monitor fired and was never re-armed fell
 * into the unresolvable-participant branch and produced a recovery issue telling
 * its owner to repair a review participant that was never configured — while an
 * otherwise identical issue that had never armed a monitor was left alone.
 */
function hasConfiguredReviewWorkflow(issue: IssueLivenessIssueInput) {
  const state = readRecord(issue.executionState);
  if (state) {
    if (typeof state.currentStageId === "string" && state.currentStageId.length > 0) return true;
    if (typeof state.currentStageType === "string" && REVIEW_STAGE_TYPES.has(state.currentStageType)) return true;
    if (readRecord(state.reviewRequest)) return true;
  }

  const stages = readRecord(issue.executionPolicy)?.stages;
  if (!Array.isArray(stages)) return false;
  return stages.some((stage) => {
    const type = readRecord(stage)?.type;
    return typeof type === "string" && REVIEW_STAGE_TYPES.has(type);
  });
}

function hasScheduledMonitor(issue: IssueLivenessIssueInput, nowMs: number) {
  const nextCheckAtMs = readDateMs(issue.monitorNextCheckAt);
  if (nextCheckAtMs === null || nextCheckAtMs <= nowMs) return false;

  const { policyMonitor, stateMonitor } = monitorFromIssue(issue);
  const timeoutAtMs = readDateMs(policyMonitor?.timeoutAt ?? stateMonitor?.timeoutAt);
  if (timeoutAtMs !== null && timeoutAtMs <= nowMs) return false;

  const maxAttempts = readPositiveInteger(policyMonitor?.maxAttempts ?? stateMonitor?.maxAttempts);
  const stateAttemptCount = readPositiveInteger(stateMonitor?.attemptCount) ?? 0;
  const attemptCount = issue.monitorAttemptCount ?? stateAttemptCount;
  if (maxAttempts !== null && attemptCount >= maxAttempts) return false;

  return true;
}

/**
 * BLO-27912: is a deliberate-park disposition currently in force?
 *
 * Deliberately keyed on the deadline alone rather than on a boolean or on the presence of
 * `parkedReason`, and compared with `<= nowMs` exactly as `hasScheduledMonitor` does. That
 * makes expiry the default: a park that nobody restates stops suppressing on its own, so
 * the mechanism cannot decay into permanent silence on a leaf that genuinely needs
 * escalating. Un-parking (writing `parkedDisposition: null`) clears the column and has the
 * same effect immediately.
 */
function hasActiveParkedDisposition(issue: IssueLivenessIssueInput, nowMs: number) {
  // PEN-4871: delegates rather than restates. See `isDeliberateParkActive`'s docblock for
  // why the hand-copied form was retired on this column specifically.
  return isDeliberateParkActive(issue.parkedUntil, nowMs);
}

function readPrincipalAgentId(principal: unknown): string | null {
  if (!principal || typeof principal !== "object") return null;
  const value = principal as Record<string, unknown>;
  return value.type === "agent" && typeof value.agentId === "string" && value.agentId.length > 0
    ? value.agentId
    : null;
}

function principalIsResolvableUser(principal: unknown): boolean {
  if (!principal || typeof principal !== "object") return false;
  const value = principal as Record<string, unknown>;
  return value.type === "user" && typeof value.userId === "string" && value.userId.length > 0;
}

function addOwnerCandidate(
  candidates: IssueLivenessOwnerCandidate[],
  seen: Set<string>,
  agentsById: Map<string, IssueLivenessAgentInput>,
  companyId: string,
  agentId: string | null | undefined,
  reason: IssueLivenessOwnerCandidateReason,
  sourceIssueId: string,
) {
  if (!agentId || seen.has(agentId)) return;
  const agent = agentsById.get(agentId);
  if (!agent || agent.companyId !== companyId || !isInvokableAgent(agent, agentsById)) return;
  seen.add(agentId);
  candidates.push({ agentId, reason, sourceIssueId });
}

function addAgentChainCandidates(
  candidates: IssueLivenessOwnerCandidate[],
  seen: Set<string>,
  startAgentId: string | null | undefined,
  agentsById: Map<string, IssueLivenessAgentInput>,
  companyId: string,
  reason: IssueLivenessOwnerCandidateReason,
  sourceIssueId: string,
) {
  const chainSeen = new Set<string>();
  let current = startAgentId ? agentsById.get(startAgentId) : null;

  while (current?.reportsTo) {
    if (chainSeen.has(current.reportsTo)) break;
    chainSeen.add(current.reportsTo);
    const manager = agentsById.get(current.reportsTo);
    if (!manager || manager.companyId !== companyId) break;
    addOwnerCandidate(candidates, seen, agentsById, companyId, manager.id, reason, sourceIssueId);
    current = manager;
  }
}

function orderedInvokableAgents(
  agents: IssueLivenessAgentInput[],
  agentsById: Map<string, IssueLivenessAgentInput>,
  companyId: string,
) {
  return agents
    .filter((agent) => agent.companyId === companyId && isInvokableAgent(agent, agentsById))
    .sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * PEN-5851: when the prescribed repair is a write on a row OTHER than the recovery issue,
 * that row's assignee has to come first, because it is the only agent who can perform it.
 *
 * `issue:mutate` is relationship-gated: a non-assignee `PATCH /api/issues/:id` returns
 * `403 deny_missing_grant`. So an escalation whose Next Action is "edit row X" is
 * unactionable by anyone but X's assignee — the selected owner's only remaining move is to
 * comment on X and wait for its assignee to wake, which costs one extra run, minimum,
 * every time.
 *
 * This only bites where the repair target and the recovery issue differ. For the
 * assignee-shaped rules (`blocked_without_blockers`, `in_review_without_action_path`,
 * `blocked_by_assigned_backlog_issue`, …) they are the same row, and
 * `includeStalledAssignee` already puts that assignee first. The one rule where they
 * diverge is `blocked_by_cancelled_issue`: the recovery issue is the *cancelled blocker*,
 * whose assignee is deliberately skipped below — you do not wake the owner of a cancelled
 * row — while the repair (`blockedByIssueIds`) is a write on the row that HOLDS the dead
 * edge. Candidate selection then fell through to that blocker's reporting chain, which is
 * how all 6 `blocked_by_cancelled_issue` escalations with an assigned repair target
 * (2026-06-17 → 2026-11-06) went to an agent who structurally could not perform the write.
 *
 * Measured instance, PEN-5787: repair target PEN-5449 was assigned to Devops (`11b9c48f`),
 * who was in the candidate set and invokable; selection picked Cto (`29033747`), whose run
 * hit `403`, commented, and left the incident open. A second Cto run re-reached the same
 * wall. Devops made the one-line change and the sweep auto-resolved six minutes later —
 * three runs for one field write.
 *
 * Fallback is unchanged in both directions this must not regress: an absent or uninvokable
 * repair-target assignee adds nothing (`addOwnerCandidate` filters both), so the ordering
 * below applies exactly as before. That keeps PEN-1746 — a cancelled blocker whose repair
 * target had no assignee at all, the one correct non-assignee routing in the population —
 * and `blocked_by_uninvokable_assignee` on today's behaviour.
 */
function ownerCandidatesForRecoveryIssue(
  issue: IssueLivenessIssueInput,
  agents: IssueLivenessAgentInput[],
  agentsById: Map<string, IssueLivenessAgentInput>,
  options: {
    includeStalledAssignee?: boolean;
    /**
     * The row the recommended action tells the owner to WRITE, when that is not `issue`.
     * Its assignee is preferred over every other candidate. Pass only for rules whose
     * repair is a subject-row write; rules that legitimately escalate ABOVE a stuck
     * assignee must keep selecting from the chain.
     */
    repairTarget?: IssueLivenessIssueInput | null;
  } = {},
) {
  const candidates: IssueLivenessOwnerCandidate[] = [];
  const seen = new Set<string>();

  const repairTarget = options.repairTarget;
  if (
    repairTarget &&
    repairTarget.id !== issue.id &&
    repairTarget.companyId === issue.companyId &&
    repairTarget.status !== "cancelled" &&
    repairTarget.status !== "done"
  ) {
    addOwnerCandidate(
      candidates,
      seen,
      agentsById,
      issue.companyId,
      repairTarget.assigneeAgentId,
      "repair_target_assignee",
      repairTarget.id,
    );
  }

  if (options.includeStalledAssignee && issue.status !== "cancelled" && issue.status !== "done") {
    addOwnerCandidate(
      candidates,
      seen,
      agentsById,
      issue.companyId,
      issue.assigneeAgentId,
      "stalled_blocker_assignee",
      issue.id,
    );
  }

  addAgentChainCandidates(
    candidates,
    seen,
    issue.assigneeAgentId,
    agentsById,
    issue.companyId,
    "assignee_reporting_chain",
    issue.id,
  );
  addAgentChainCandidates(
    candidates,
    seen,
    issue.createdByAgentId,
    agentsById,
    issue.companyId,
    "creator_reporting_chain",
    issue.id,
  );

  const invokableAgents = orderedInvokableAgents(agents, agentsById, issue.companyId);
  for (const agent of invokableAgents) {
    if (!agent.reportsTo) {
      addOwnerCandidate(candidates, seen, agentsById, issue.companyId, agent.id, "root_agent", issue.id);
    }
  }
  for (const agent of invokableAgents) {
    addOwnerCandidate(
      candidates,
      seen,
      agentsById,
      issue.companyId,
      agent.id,
      "ordered_invokable_fallback",
      issue.id,
    );
  }

  return candidates;
}

function incidentKey(input: {
  companyId: string;
  issueId: string;
  state: IssueLivenessState;
  blockerIssueId?: string | null;
  participantAgentId?: string | null;
}) {
  return buildIssueGraphLivenessIncidentKey(input);
}

function finding(input: {
  issue: IssueLivenessIssueInput;
  state: IssueLivenessState;
  severity?: IssueLivenessSeverity;
  reason: string;
  dependencyPath: IssueLivenessIssueInput[];
  recoveryIssue: IssueLivenessIssueInput;
  recommendedOwnerCandidateAgentIds: string[];
  recommendedOwnerCandidates: IssueLivenessOwnerCandidate[];
  recommendedAction: string;
  blockerIssueId?: string | null;
  participantAgentId?: string | null;
}): IssueLivenessFinding {
  return {
    issueId: input.issue.id,
    companyId: input.issue.companyId,
    identifier: input.issue.identifier,
    state: input.state,
    severity: input.severity ?? "critical",
    reason: input.reason,
    dependencyPath: input.dependencyPath.map(pathEntry),
    recoveryIssueId: input.recoveryIssue.id,
    recommendedOwnerAgentId: input.recommendedOwnerCandidateAgentIds[0] ?? null,
    recommendedOwnerCandidateAgentIds: input.recommendedOwnerCandidateAgentIds,
    recommendedOwnerCandidates: input.recommendedOwnerCandidates,
    recommendedAction: input.recommendedAction,
    incidentKey: incidentKey({
      companyId: input.issue.companyId,
      issueId: input.issue.id,
      state: input.state,
      blockerIssueId: input.blockerIssueId,
      participantAgentId: input.participantAgentId,
    }),
  };
}

export function classifyIssueGraphLiveness(input: IssueGraphLivenessInput): IssueLivenessFinding[] {
  const nowMs = readDateMs(input.now ?? new Date()) ?? Date.now();
  const issuesById = new Map(input.issues.map((issue) => [issue.id, issue]));
  const agentsById = new Map(input.agents.map((agent) => [agent.id, agent]));
  const blockersByBlockedIssueId = new Map<string, IssueLivenessRelationInput[]>();
  const unresolvedBlockers = new Set<string>();
  const findings: IssueLivenessFinding[] = [];
  const activeRuns = input.activeRuns ?? [];
  const queuedWakeRequests = input.queuedWakeRequests ?? [];
  const pendingInteractions = input.pendingInteractions ?? [];
  const pendingApprovals = input.pendingApprovals ?? [];
  const openRecoveryIssues = input.openRecoveryIssues ?? [];
  const openPullRequestAttendance = input.openPullRequestAttendance ?? [];
  const livePendingInteractions: IssueLivenessPendingInteractionInput[] = [];
  const stalePendingInteractions: IssueLivenessPendingInteractionInput[] = [];
  for (const entry of pendingInteractions) {
    const createdAtMs = readDateMs(entry.createdAt);
    const stale = createdAtMs !== null && nowMs - createdAtMs >= PENDING_INTERACTION_MAX_AGE_MS;
    (stale ? stalePendingInteractions : livePendingInteractions).push(entry);
  }
  // Indexed once per pass rather than scanned per issue — see `pathKeySet` (BLO-33225).
  const executionPathKeys = pathKeySet(activeRuns, queuedWakeRequests);
  const interactionPathKeys = pathKeySet(livePendingInteractions);
  const staleInteractionPathKeys = pathKeySet(stalePendingInteractions);
  const approvalPathKeys = pathKeySet(pendingApprovals);
  const recoveryPathKeys = pathKeySet(openRecoveryIssues);
  const openPullRequestPathKeys = pathKeySet(openPullRequestAttendance);

  for (const relation of input.relations) {
    const list = blockersByBlockedIssueId.get(relation.blockedIssueId) ?? [];
    list.push(relation);
    blockersByBlockedIssueId.set(relation.blockedIssueId, list);

    const blocker = issuesById.get(relation.blockerIssueId);
    const blocked = issuesById.get(relation.blockedIssueId);
    if (
      blocker &&
      blocked &&
      blocker.companyId === relation.companyId &&
      blocked.companyId === relation.companyId &&
      blocker.status !== "done" &&
      blocker.status !== "cancelled" &&
      blocked.status === "blocked"
    ) {
      unresolvedBlockers.add(blocker.id);
    }
  }

  for (const relations of blockersByBlockedIssueId.values()) {
    relations.sort((left, right) => {
      const leftIssue = issuesById.get(left.blockerIssueId);
      const rightIssue = issuesById.get(right.blockerIssueId);
      const leftLabel = leftIssue ? issueLabel(leftIssue) : left.blockerIssueId;
      const rightLabel = rightIssue ? issueLabel(rightIssue) : right.blockerIssueId;
      return leftLabel.localeCompare(rightLabel);
    });
  }

  /**
   * Does somebody or something own the next action on this issue?
   *
   * Six of the eight satisfiers are reachable only by the row's own assignee, which is what
   * BLO-27912 records as a defect rather than a design: a *deliberately parked* row is by
   * construction one its assignee is not working on, so an invariant whose only escape
   * hatch is the assignee is unsatisfiable exactly where it fires hardest. Three
   * escalations landed on one leaf (BLO-24266) with a byte-identical `originFingerprint`,
   * and two correct remedies — assigning an owner, adding a `blockedBy` edge — both failed
   * because neither is on this list.
   *
   * `hasActiveParkedDisposition` is the seventh, and the only one a non-assignee can set.
   *
   * On why it belongs HERE rather than being scoped to a single rule the way BLO-24662
   * scoped `hasExternalWaitOwner` to `blocked_without_blockers`: that signal is parsed out
   * of description prose, so it is unattributed, unbounded and easy to write by accident —
   * hence the narrow blast radius. A park is the opposite on every axis. It is structured,
   * attributed to the agent that set it, and expires on a stated deadline, so it is a
   * strictly stronger claim: "this row is deliberately not being worked, by decision of a
   * named actor, until T." That claim answers every assignee-shaped rule below, not just
   * one, and `blocked_by_assigned_backlog_issue` / `blocked_by_unassigned_issue` — the two
   * that fired on BLO-24266 — are precisely the ones it must answer.
   *
   * It does NOT reach `blocked_by_cancelled_issue`, and that asymmetry is deliberate rather
   * than incidental: `blockedFindingForLeaf` tests the cancelled shape BEFORE consulting
   * this predicate, so a park cannot make a cancelled blocker acceptable. Parking says
   * nobody should be working on this yet; it does not say a dependency on a cancelled row
   * is a coherent thing to wait for.
   *
   * Nor does a park reach `in_review`'s write-side gate — `assertAgentInReviewReviewPath`
   * in routes/issues.ts, which answers this same question on the write path and accepts a
   * strict SUBSET of the paths this module honours. Four of its five are arms of this
   * predicate. The fifth, `typed_execution_state_current_participant`, is NOT: it is
   * honoured by `reviewFinding` below instead, under a stricter test than the validator's
   * (the participant must be an invokable agent of the same company, not merely a non-empty
   * agentId). Do not migrate it here to "complete" the subset: `reviewFinding` early-returns
   * on this predicate, so an arm for the participant would make its participant branch
   * unreachable and silently delete `invalid_review_participant` detection, on every status
   * and every rule. The reverse direction does not hold either and must not be "fixed":
   * BLO-33572 records why the park in particular stays off the validator's list (a park
   * asserts nobody is acting, `in_review` asserts someone is), and PEN-2853 records the same
   * asymmetry for the monitor. Widening the validator is a semantic change; go read its
   * comment first.
   *
   * `openPullRequestPathKeys` is the eighth (PEN-3198) and the only one no *person* sets
   * at all: it is written by the GitHub webhook. That matters for the BLO-27912 defect
   * above rather than merely lengthening the list. Every other satisfier is a claim by
   * somebody inside Paperclip that attention exists; this one is the external event
   * source itself saying a wake will arrive when the PR next moves.
   *
   * Why it was missing, and why that was not an oversight: the satisfier set was complete
   * with respect to Paperclip's own objects, and became incomplete with respect to company
   * policy the moment PEN-3167 moved a class of asks out to GitHub. Filed by @SecEng after
   * withdrawing a merge-press card under that policy left PEN-3006 with its next action
   * living entirely on a surface this classifier does not read — the withdrawn card had
   * been the `approval` satisfier, so obeying the policy is what tripped the invariant.
   * `service.ts`'s `hasOpenPullRequestWakePath` had already ruled that an open
   * webhook-written PR is evidence of attendance (PEN-2791); it was simply never extended
   * to this second gate.
   *
   * BOUNDED, and the bound is the load-bearing half. Openness alone would be a silent
   * unbounded wait, which is a worse failure than the noisy bounded one being fixed here:
   * a false alarm is visible and a missing alarm is not. The caller applies
   * `openPullRequestAttendanceGraceMs` (7d) so a PR nobody ever touches stops counting.
   * Measured counter-example behind that insistence: PEN-3048's PR has been open since
   * 2026-09-10 with no human ever asked to review it — under bare openness that row would
   * have gone quiet permanently.
   *
   * ⚠️ Deliberately keyed on the PR being OPEN AND RECENTLY MOVED, never on
   * `requested_reviewers`. That field was measured and rejected for this purpose:
   * `pr-review-request-ageing.ts` found 135 of 145 apparently-request-free PRs actually
   * carried a pending request whose reviewer the App token cannot read, because a request
   * against a *team* is invisible to it. A `requested_reviewers`-based rule would read
   * most live requests as absent and be largely inert on the repository generating most of
   * this traffic.
   */
  function hasExplicitWaitingPath(issue: IssueLivenessIssueInput) {
    const key = pathKey(issue.companyId, issue.id);
    return Boolean(issue.assigneeUserId) ||
      hasScheduledMonitor(issue, nowMs) ||
      hasActiveParkedDisposition(issue, nowMs) ||
      executionPathKeys.has(key) ||
      interactionPathKeys.has(key) ||
      approvalPathKeys.has(key) ||
      recoveryPathKeys.has(key) ||
      openPullRequestPathKeys.has(key);
  }

  /**
   * BLO-22660: did this issue lose its waiting path only because an interaction aged out?
   *
   * Every `hasExplicitWaitingPath` caller can now newly fire on such a row, so every finding
   * reachable from one has to say so. The default prose asserts no interaction exists and
   * recommends adding one — both false here, and the second recommends a second card of
   * exactly the kind that caused the finding.
   */
  function hasStaleInteraction(issue: IssueLivenessIssueInput) {
    return staleInteractionPathKeys.has(pathKey(issue.companyId, issue.id));
  }

  /**
   * Does this issue still have a blocker edge that could plausibly resolve?
   *
   * `done` is the only status that retires an edge here. A `cancelled` blocker
   * deliberately still counts as unresolved, because that shape has its own, more
   * specific finding (`blocked_by_cancelled_issue`) and treating it as retired would
   * reclassify it as a dead end and lose the "remove this edge" instruction.
   */
  function hasUnresolvedBlockerEdge(issue: IssueLivenessIssueInput) {
    return (blockersByBlockedIssueId.get(issue.id) ?? []).some((relation) => {
      if (relation.companyId !== issue.companyId) return false;
      const blocker = issuesById.get(relation.blockerIssueId);
      return Boolean(blocker && blocker.companyId === issue.companyId && blocker.status !== "done");
    });
  }

  /**
   * Does this issue have any blocker edge at all to a real, same-company issue?
   *
   * Distinct from `hasUnresolvedBlockerEdge`, and the difference is load-bearing. An issue
   * blocked behind a blocker set that has all gone `done` is NOT terminal: it is the
   * resolved-dependency case, and `reconcileResolvedDependencyWakeBackstop` exists to wake
   * it — in the same sweep. Reporting it here would raise a critical finding against work
   * that is already being healed automatically. The dead-end rule therefore keys on "no
   * edge exists at all", which is the shape BLO-24662 actually describes.
   */
  function hasAnyBlockerEdge(issue: IssueLivenessIssueInput) {
    return (blockersByBlockedIssueId.get(issue.id) ?? []).some((relation) => {
      if (relation.companyId !== issue.companyId) return false;
      const blocker = issuesById.get(relation.blockerIssueId);
      return Boolean(blocker && blocker.companyId === issue.companyId);
    });
  }

  /**
   * BLO-24662: `status: blocked` with no blocker edge at all is silently terminal.
   *
   * `blocked` means "waiting on a dependency to resolve". With an empty blocker set
   * there is nothing that *can* resolve, so no edge will ever fire a wake — and the row
   * is indistinguishable at a glance from a legitimately-blocked issue, which is what
   * makes it dangerous: it reads as healthy waiting. On BLO-20995 this state held for
   * ~13h and emitted nothing, while the detector fired two levels up the stack on the
   * one issue in the chain that was completely healthy.
   *
   * The bare two-field check would over-fire: an agent may legitimately set `blocked`
   * while narrating a human gate. So the caller gates this on `hasExplicitWaitingPath`
   * first, which is what distinguishes "parked with someone owning the next action"
   * (monitor armed, human assignee, pending interaction/approval, live run, open
   * recovery issue) from "parked with nothing that can ever wake it" — plus
   * `hasExternalWaitOwner`, which covers the same intent expressed in prose rather than
   * in structure. That last one is deliberately scoped to this rule instead of folded
   * into `hasExplicitWaitingPath`: an external owner named in a description does not make
   * an unassigned or cancelled blocker acceptable, so the other rules must keep firing.
   */
  function isDeadEndBlocked(issue: IssueLivenessIssueInput) {
    return issue.status === "blocked" &&
      !hasAnyBlockerEdge(issue) &&
      !issue.hasExternalWaitOwner;
  }

  function blockedWithoutBlockersFinding(
    source: IssueLivenessIssueInput,
    deadEnd: IssueLivenessIssueInput,
    dependencyPath: IssueLivenessIssueInput[],
  ): IssueLivenessFinding {
    const ownerCandidates = ownerCandidatesForRecoveryIssue(deadEnd, input.agents, agentsById, {
      includeStalledAssignee: true,
    });
    const isSelf = deadEnd.id === source.id;
    const stale = hasStaleInteraction(deadEnd);
    const pathClause = stale
      ? "no unresolved blockers and no live action path — its issue-thread interaction has been pending over 24h"
      : "no unresolved blockers and no wake, active run, human owner, interaction, approval, monitor, or recovery issue owning the next action";

    return finding({
      issue: source,
      state: "blocked_without_blockers",
      reason: isSelf
        ? `${issueLabel(deadEnd)} is blocked with ${pathClause}, so nothing can ever unblock it.`
        : `${issueLabel(source)} is blocked by ${issueLabel(deadEnd)}, which is itself blocked with ${pathClause}.`,
      dependencyPath,
      recoveryIssue: deadEnd,
      recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
      recommendedOwnerCandidates: ownerCandidates,
      recommendedAction:
        `Review ${issueLabel(deadEnd)} and give it a next action: move it back to todo/in_progress so its assignee wakes, ` +
        `add the blocker it is actually waiting on, ` +
        (stale
          ? `resolve or withdraw its stale interaction and record the current owner, `
          : `assign a human owner or interaction if it is intentionally parked, `) +
        `or close it if it is no longer required.`,
      blockerIssueId: deadEnd.id,
    });
  }

  function reviewFinding(
    source: IssueLivenessIssueInput,
    reviewIssue: IssueLivenessIssueInput,
    dependencyPath: IssueLivenessIssueInput[],
  ): IssueLivenessFinding | null {
    if (reviewIssue.status !== "in_review") return null;
    if (hasExplicitWaitingPath(reviewIssue)) return null;

    const ownerCandidates = ownerCandidatesForRecoveryIssue(reviewIssue, input.agents, agentsById, {
      includeStalledAssignee: true,
    });

    const participant = reviewIssue.executionState?.currentParticipant;
    const participantAgentId = readPrincipalAgentId(participant);
    if (participantAgentId) {
      const participantAgent = agentsById.get(participantAgentId);
      if (isInvokableAgent(participantAgent, agentsById) && participantAgent?.companyId === reviewIssue.companyId) return null;

      return finding({
        issue: source,
        state: "invalid_review_participant",
        reason: participantAgent
          ? `${issueLabel(reviewIssue)} is in review, but current participant agent is ${participantAgent.status}.`
          : `${issueLabel(reviewIssue)} is in review, but current participant agent cannot be resolved.`,
        dependencyPath,
        recoveryIssue: reviewIssue,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Repair ${issueLabel(reviewIssue)}'s review participant or return the issue to an active assignee with a clear change request.`,
        participantAgentId,
      });
    }

    if (principalIsResolvableUser(participant)) return null;

    if (hasConfiguredReviewWorkflow(reviewIssue)) {
      return finding({
        issue: source,
        state: "invalid_review_participant",
        reason: `${issueLabel(reviewIssue)} is in review, but its current participant cannot be resolved.`,
        dependencyPath,
        recoveryIssue: reviewIssue,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Repair ${issueLabel(reviewIssue)}'s review participant or return the issue to an active assignee with a clear change request.`,
      });
    }

    // Reached when no review workflow was ever configured -- "in review" here
    // means "awaiting review", not "review workflow corrupt", so the honest
    // finding is in_review_without_action_path below rather than a participant
    // repair. User-assigned reviews are operator territory -- escalation belongs
    // upstream of paperclip's automation. Agent-assigned and unassigned
    // both surface findings; routing fans out to the chain of command via
    // ownerCandidates so unassigned issues don't sit silently forever.
    if (reviewIssue.assigneeUserId) return null;

    // The assignee split stays the OUTER condition: an unassigned row needs the "no
    // assignee" fact and the "assign an owner" instruction whether or not a stale card is
    // what un-suppressed it. Leading on staleness told an unassigned row to "record the
    // current owner" -- an owner that by construction does not exist.
    const staleInteraction = hasStaleInteraction(reviewIssue);
    const reason = reviewIssue.assigneeAgentId
      ? staleInteraction
        ? `${issueLabel(reviewIssue)} is in review with an agent assignee but no live action path — its pending issue-thread interaction is older than 24h.`
        : `${issueLabel(reviewIssue)} is in review with an agent assignee but no participant, interaction, approval, user owner, wake, active run, recent open pull request, or recovery issue owning the next action.`
      : staleInteraction
      ? `${issueLabel(reviewIssue)} is in review with no assignee and no live action path — its pending issue-thread interaction is older than 24h.`
      : `${issueLabel(reviewIssue)} is in review with no assignee and no participant, interaction, approval, user owner, wake, active run, recent open pull request, or recovery issue owning the next action.`;
    const recommendedAction = reviewIssue.assigneeAgentId
      ? staleInteraction
        ? `Resolve or withdraw ${issueLabel(reviewIssue)}'s stale interaction, then record the current owner and the next action.`
        : `Review ${issueLabel(reviewIssue)} and make the next action explicit: add a reviewer/interaction or request a review on its linked pull request, return it to active work with a change request, mark it done if accepted, or open a bounded recovery issue.`
      : staleInteraction
      ? `Assign ${issueLabel(reviewIssue)} to a clear owner from the project / chain-of-command, then resolve or withdraw its stale interaction, or move it back to an active status with a change request.`
      : `Assign ${issueLabel(reviewIssue)} to a clear owner from the project / chain-of-command, or move it back to an active status with a change request.`;

    return finding({
      issue: source,
      state: "in_review_without_action_path",
      reason,
      dependencyPath,
      recoveryIssue: reviewIssue,
      recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
      recommendedOwnerCandidates: ownerCandidates,
      recommendedAction,
      blockerIssueId: reviewIssue.id,
    });
  }

  /**
   * `edgeHolder` is the row that actually carries the `blockedBy` edge to `blocker` —
   * `source` at depth 1, and a descendant of it further down the chain walk. `source` is
   * the row the finding is REPORTED against; they are the same row only at depth 1.
   *
   * The distinction matters for `blocked_by_cancelled_issue`, whose repair is a write on
   * whichever row holds the dead edge. Naming `source` there was wrong at depth > 1 in
   * both halves at once: it told the owner to edit a row whose blocker set does not
   * contain the cancelled issue, and (PEN-5851) it is the input to owner selection.
   */
  function blockedFindingForLeaf(
    source: IssueLivenessIssueInput,
    edgeHolder: IssueLivenessIssueInput,
    blocker: IssueLivenessIssueInput,
    dependencyPath: IssueLivenessIssueInput[],
  ): IssueLivenessFinding | null {
    if (blocker.status === "cancelled") {
      // PEN-5851: the recovery issue is the cancelled blocker, but every write this
      // action prescribes lands on `edgeHolder` — so its assignee leads the candidates.
      const cancelledOwnerCandidates = ownerCandidatesForRecoveryIssue(blocker, input.agents, agentsById, {
        includeStalledAssignee: true,
        repairTarget: edgeHolder,
      });

      return finding({
        issue: source,
        state: "blocked_by_cancelled_issue",
        reason: `${issueLabel(source)} is still blocked by cancelled issue ${issueLabel(blocker)}.`,
        dependencyPath,
        recoveryIssue: blocker,
        recommendedOwnerCandidateAgentIds: cancelledOwnerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: cancelledOwnerCandidates,
        recommendedAction:
          `Inspect ${issueLabel(blocker)} and either remove it from ${issueLabel(edgeHolder)}'s blockers or replace it with an actionable unblock issue.`,
        blockerIssueId: blocker.id,
      });
    }

    const ownerCandidates = ownerCandidatesForRecoveryIssue(blocker, input.agents, agentsById, {
      includeStalledAssignee: true,
    });

    if (hasExplicitWaitingPath(blocker)) return null;

    // Before the assignee-shaped checks below: a blocked blocker with nothing left to
    // wait on is a dead end regardless of who it is assigned to, and saying so names the
    // real defect. The invokable-assignee path in particular returns null further down,
    // which is exactly how BLO-20995 stayed silent.
    if (blocker.status === "blocked" && isDeadEndBlocked(blocker)) {
      return blockedWithoutBlockersFinding(source, blocker, dependencyPath);
    }

    if (blocker.status === "in_review") {
      return reviewFinding(source, blocker, dependencyPath);
    }

    if (blocker.status === "backlog" && blocker.assigneeAgentId) {
      const stale = hasStaleInteraction(blocker);
      return finding({
        issue: source,
        state: "blocked_by_assigned_backlog_issue",
        reason: stale
          ? `${issueLabel(source)} is blocked by assigned backlog issue ${issueLabel(blocker)} with no live action path — its issue-thread interaction has been pending over 24h.`
          : `${issueLabel(source)} is blocked by assigned backlog issue ${issueLabel(blocker)} with no wake, active run, human owner, interaction, approval, monitor, or recovery issue owning the next action.`,
        dependencyPath,
        recoveryIssue: blocker,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Review ${issueLabel(blocker)} and either move it to todo so the assignee wakes, ` +
          (stale
            ? `resolve or withdraw its stale interaction and record the current owner, `
            : `assign a human owner or interaction if it is intentionally parked, `) +
          `or remove it from ${issueLabel(source)}'s blockers if it is no longer required.`,
        blockerIssueId: blocker.id,
      });
    }

    if (!blocker.assigneeAgentId && !blocker.assigneeUserId) {
      return finding({
        issue: source,
        state: "blocked_by_unassigned_issue",
        reason: `${issueLabel(source)} is blocked by unassigned issue ${issueLabel(blocker)} with no user owner.`,
        dependencyPath,
        recoveryIssue: blocker,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Assign ${issueLabel(blocker)} to an owner who can complete it, or remove it from ${issueLabel(source)}'s blockers if it is no longer required.`,
        blockerIssueId: blocker.id,
      });
    }

    if (!blocker.assigneeAgentId) return null;

    /**
     * BLO-15200: an assignee's invokability only gates a blocker that is otherwise ready
     * to be worked.
     *
     * A blocker that is itself `blocked` behind its own unresolved edges is waiting on
     * those edges, not on its owner. The chain walk above has already descended through
     * them and come back empty, which means every issue further down has a live owner or
     * an explicit waiting path — so the dependency is progressing and the assignee is
     * simply not the thing holding it. Escalating here states the wrong fact and, worse,
     * recommends a remedy that provably cannot work: a freshly-assigned active owner
     * would be blocked on exactly the same edges the moment it woke.
     *
     * This defers the finding rather than discarding it. When the blocker's own edges
     * clear, `hasUnresolvedBlockerEdge` goes false, the blocker becomes genuinely
     * dispatchable, and an uninvokable assignee is then the real defect — so the next
     * sweep escalates it, at the point where "assign it to an active owner" is finally
     * actionable.
     *
     * Deliberately scoped to this rule. `blocked_by_cancelled_issue` names a broken edge
     * and `blocked_by_assigned_backlog_issue` names a status that never dispatches; both
     * stay true regardless of what the blocker is waiting on, so both must keep firing.
     */
    if (blocker.status === "blocked" && hasUnresolvedBlockerEdge(blocker)) return null;

    const blockerAgent = agentsById.get(blocker.assigneeAgentId);
    const blockerEligibility = blockerAgent
      ? getAgentWorkEligibility({ agent: blockerAgent, agents: input.agents })
      : null;
    if (
      !blockerAgent ||
      blockerAgent.companyId !== source.companyId ||
      (!blockerEligibility?.invokable && !(
        isNonExecutingAttributionAgent(blockerAgent) &&
        blockerEligibility?.orgChainHealth.status !== "invalid_org_chain"
      ))
    ) {
      return finding({
        issue: source,
        state: "blocked_by_uninvokable_assignee",
        reason: blockerAgent
          ? `${issueLabel(source)} is blocked by ${issueLabel(blocker)}, but its assignee is ${blockerEligibility?.invokabilityReason === "invalid_org_chain" ? "in an invalid org chain" : blockerAgent.status}.`
          : `${issueLabel(source)} is blocked by ${issueLabel(blocker)}, but its assignee no longer exists.`,
        dependencyPath,
        recoveryIssue: blocker,
        recommendedOwnerCandidateAgentIds: ownerCandidates.map((candidate) => candidate.agentId),
        recommendedOwnerCandidates: ownerCandidates,
        recommendedAction:
          `Review ${issueLabel(blocker)} and assign it to an active owner or replace the blocker with an actionable issue.`,
        blockerIssueId: blocker.id,
      });
    }

    return null;
  }

  // Rows whose whole blocker subtree produced no finding, shared by every source in this pass.
  const barren = new Set<string>();

  function firstBlockedChainFinding(
    source: IssueLivenessIssueInput,
    current: IssueLivenessIssueInput,
    dependencyPath: IssueLivenessIssueInput[],
    seen: Set<string>,
  ): IssueLivenessFinding | null {
    if (seen.has(current.id) || barren.has(current.id)) return null;
    seen.add(current.id);

    const relations = blockersByBlockedIssueId.get(current.id) ?? [];
    for (const relation of relations) {
      if (relation.companyId !== current.companyId || relation.companyId !== source.companyId) continue;
      const blocker = issuesById.get(relation.blockerIssueId);
      if (!blocker || blocker.companyId !== source.companyId || blocker.status === "done") continue;
      const path = [...dependencyPath, blocker];

      if (blocker.status === "blocked") {
        // `seen` is shared, never copied: a copy re-walks a shared blocker once per path (BLO-66808).
        const nested = firstBlockedChainFinding(source, blocker, path, seen);
        if (nested) return nested;
        if (hasExplicitWaitingPath(blocker)) continue;
      }

      const leafFinding = blockedFindingForLeaf(source, current, blocker, path);
      if (leafFinding) return leafFinding;
    }

    return null;
  }

  for (const issue of input.issues) {
    const shouldInspectBlockedChain = issue.status === "blocked" || (
      issue.status !== "done" &&
      issue.status !== "cancelled" &&
      Boolean(issue.assigneeAgentId) &&
      hasUnresolvedBlockerEdge(issue)
    );

    let chainFinding: IssueLivenessFinding | null = null;
    if (shouldInspectBlockedChain) {
      if (unresolvedBlockers.has(issue.id)) continue;
      const seen = new Set<string>();
      chainFinding = firstBlockedChainFinding(issue, issue, [issue], seen);
      if (!chainFinding) for (const id of seen) barren.add(id);

      // The dead-end shape has no blocker edge to walk, so the chain search above cannot
      // reach it — `firstBlockedChainFinding` iterates relations and this issue has none
      // that still matter. Reported against the issue itself, which is the node that is
      // actually stuck (BLO-24662). Issues that ARE somebody's unresolved blocker took
      // the `continue` above and surface through their blocked parent instead, so the
      // finding still names this leaf without being emitted twice.
      if (
        !chainFinding &&
        isDeadEndBlocked(issue) &&
        !hasExplicitWaitingPath(issue)
      ) {
        chainFinding = blockedWithoutBlockersFinding(issue, issue, [issue]);
      }

      if (chainFinding) findings.push(chainFinding);
    }

    if (issue.status === "in_review" && !chainFinding && !unresolvedBlockers.has(issue.id)) {
      const review = reviewFinding(issue, issue, [issue]);
      if (review) findings.push(review);
    }
  }

  return findings;
}
