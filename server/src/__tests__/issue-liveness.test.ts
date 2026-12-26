import { describe, expect, it } from "vitest";
import { classifyIssueGraphLiveness } from "../services/issue-liveness.js";

const companyId = "company-1";
const managerId = "manager-1";
const coderId = "coder-1";
const blockerId = "blocker-1";
const blockedId = "blocked-1";

function issue(overrides: Record<string, unknown> = {}) {
  return {
    id: blockedId,
    companyId,
    identifier: "PAP-1703",
    title: "Parent work",
    status: "blocked",
    assigneeAgentId: coderId,
    assigneeUserId: null,
    createdByAgentId: null,
    createdByUserId: null,
    executionState: null,
    ...overrides,
  };
}

function agent(overrides: Record<string, unknown> = {}) {
  return {
    id: coderId,
    companyId,
    name: "Coder",
    role: "engineer",
    title: null,
    status: "idle",
    reportsTo: managerId,
    ...overrides,
  };
}

const manager = agent({
  id: managerId,
  name: "CTO",
  role: "cto",
  reportsTo: null,
});
const blocks = [{ companyId, blockerIssueId: blockerId, blockedIssueId: blockedId }];

describe("issue graph liveness classifier", () => {
  it("walks a shared blocker once per pass, not once per dependency path (BLO-66808)", () => {
    // Every rung is blocked by both rows of the rung below: 2^layers paths from a source to the leaf.
    const layers = 12;
    const rung = (layer: number) => [`rung-${layer}-a`, `rung-${layer}-b`];
    let leafReads = 0;
    const leaf = issue({ id: "leaf", status: "todo" });
    Object.defineProperty(leaf, "assigneeUserId", { get: () => (leafReads++, "user-1") });
    const sources = ["source-a", "source-b"];
    const issues = [...sources.map((id) => issue({ id })), leaf];
    const relations: typeof blocks = [];
    let above = sources;
    for (let layer = 0; layer < layers; layer++) {
      for (const blockedIssueId of above) {
        for (const blockerIssueId of rung(layer)) relations.push({ companyId, blockerIssueId, blockedIssueId });
      }
      above = rung(layer);
      issues.push(...above.map((id) => issue({ id })));
    }
    for (const blockedIssueId of above) relations.push({ companyId, blockerIssueId: "leaf", blockedIssueId });

    expect(classifyIssueGraphLiveness({ issues, relations, agents: [agent(), manager] })).toEqual([]);
    // One read per edge into the leaf.
    expect(leafReads).toBe(2);
  });

  it("reports every source behind a shared blocked chain that has a finding (BLO-66808)", () => {
    const sources = ["source-a", "source-b"];
    const findings = classifyIssueGraphLiveness({
      issues: [
        ...sources.map((id) => issue({ id })),
        issue({ id: "middle" }),
        issue({ id: blockerId, status: "todo", assigneeAgentId: null }),
      ],
      relations: [
        ...sources.map((blockedIssueId) => ({ companyId, blockerIssueId: "middle", blockedIssueId })),
        { companyId, blockerIssueId: blockerId, blockedIssueId: "middle" },
      ],
      agents: [agent(), manager],
    });

    expect(findings).toMatchObject(sources.map((issueId) => ({ issueId, recoveryIssueId: blockerId })));
  });

  it("detects a PAP-1703-style blocked chain with an unassigned blocker and stable incident key", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue(),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Missing unblock work",
          status: "todo",
          assigneeAgentId: null,
        }),
      ],
      relations: blocks,
      agents: [agent(), manager],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      issueId: blockedId,
      identifier: "PAP-1703",
      state: "blocked_by_unassigned_issue",
      recoveryIssueId: blockerId,
      recommendedOwnerAgentId: managerId,
      dependencyPath: [
        expect.objectContaining({ issueId: blockedId }),
        expect.objectContaining({ issueId: blockerId }),
      ],
      incidentKey: `harness_liveness:${companyId}:${blockedId}:blocked_by_unassigned_issue:${blockerId}`,
    });
  });

  it("does not use free-form executive role or name matching for recovery ownership", () => {
    const rootAgentId = "root-agent";
    const spoofedExecutiveId = "spoofed-executive";

    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({
          assigneeAgentId: null,
          createdByAgentId: null,
        }),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Missing unblock work",
          status: "todo",
          assigneeAgentId: null,
          createdByAgentId: null,
        }),
      ],
      relations: blocks,
      agents: [
        agent({
          id: spoofedExecutiveId,
          name: "Chief Executive Recovery",
          role: "cto",
          title: "CEO",
          reportsTo: rootAgentId,
        }),
        agent({
          id: rootAgentId,
          name: "Root Operator",
          role: "operator",
          title: null,
          reportsTo: null,
        }),
      ],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]?.recommendedOwnerAgentId).toBe(rootAgentId);
    expect(findings[0]?.recommendedOwnerCandidates[0]).toMatchObject({
      agentId: rootAgentId,
      reason: "root_agent",
      sourceIssueId: blockerId,
    });
    expect(findings[0]?.recommendedOwnerCandidateAgentIds).toEqual([
      rootAgentId,
      spoofedExecutiveId,
    ]);
  });

  it("does not flag a live blocked chain with an active assignee and wake path", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue(),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Live unblock work",
          status: "todo",
          assigneeAgentId: "blocker-agent",
        }),
      ],
      relations: blocks,
      agents: [
        agent(),
        manager,
        agent({ id: "blocker-agent", name: "Blocker Agent", reportsTo: managerId }),
      ],
      queuedWakeRequests: [{ companyId, issueId: blockerId, agentId: "blocker-agent", status: "queued" }],
    });

    expect(findings).toEqual([]);
  });

  it("detects an assigned backlog blocker leaf with no action path", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue(),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Parked assigned unblock work",
          status: "backlog",
          assigneeAgentId: "blocker-agent",
        }),
      ],
      relations: blocks,
      agents: [
        agent(),
        manager,
        agent({ id: "blocker-agent", name: "Blocker Agent", reportsTo: managerId }),
      ],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      issueId: blockedId,
      identifier: "PAP-1703",
      state: "blocked_by_assigned_backlog_issue",
      recoveryIssueId: blockerId,
      recommendedOwnerAgentId: "blocker-agent",
      dependencyPath: [
        expect.objectContaining({ issueId: blockedId }),
        expect.objectContaining({ issueId: blockerId, status: "backlog" }),
      ],
      incidentKey: `harness_liveness:${companyId}:${blockedId}:blocked_by_assigned_backlog_issue:${blockerId}`,
    });
  });

  it("does not flag an assigned backlog blocker that has an explicit waiting path", () => {
    const backlogBlocker = issue({
      id: blockerId,
      identifier: "PAP-1704",
      title: "Explicitly parked unblock work",
      status: "backlog",
      assigneeAgentId: "blocker-agent",
    });
    const baseInput = {
      issues: [issue(), backlogBlocker],
      relations: blocks,
      agents: [
        agent(),
        manager,
        agent({ id: "blocker-agent", name: "Blocker Agent", reportsTo: managerId }),
      ],
    };

    expect(classifyIssueGraphLiveness({
      ...baseInput,
      issues: [issue(), { ...backlogBlocker, assigneeAgentId: null, assigneeUserId: "board-user-1" }],
    })).toEqual([]);
    expect(classifyIssueGraphLiveness({
      ...baseInput,
      activeRuns: [{ companyId, issueId: blockerId, agentId: "blocker-agent", status: "running" }],
    })).toEqual([]);
    expect(classifyIssueGraphLiveness({
      ...baseInput,
      openRecoveryIssues: [{ companyId, issueId: blockerId, status: "todo" }],
    })).toEqual([]);
  });

  // BLO-27912: the deliberate-park disposition — the seventh satisfier on
  // `hasExplicitWaitingPath`, and the only one an actor other than the row's assignee can
  // set. Every assertion here is paired with its negative: a suppression test that does not
  // also prove the detector still fires cannot distinguish "the park works" from "the
  // detector is off", which is the failure mode the row's verifying signal calls out by name.
  describe("deliberate-park disposition (BLO-27912)", () => {
    const parkedBlocker = (overrides: Record<string, unknown> = {}) =>
      issue({
        id: blockerId,
        identifier: "PAP-1704",
        title: "Deliberately parked unblock work",
        status: "backlog",
        assigneeAgentId: "blocker-agent",
        ...overrides,
      });
    const baseInput = (blocker: ReturnType<typeof parkedBlocker>) => ({
      issues: [issue(), blocker],
      relations: blocks,
      agents: [
        agent(),
        manager,
        agent({ id: "blocker-agent", name: "Blocker Agent", reportsTo: managerId }),
      ],
    });
    const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 60 * 60 * 1000);

    it("suppresses blocked_by_assigned_backlog_issue while a park is in force, and fires without one", () => {
      // The positive and negative halves differ in exactly one field, so the pair isolates
      // the disposition rather than the surrounding fixture.
      expect(classifyIssueGraphLiveness(
        baseInput(parkedBlocker({ parkedUntil: hoursFromNow(72) })),
      )).toEqual([]);

      const unparked = classifyIssueGraphLiveness(baseInput(parkedBlocker()));
      expect(unparked).toHaveLength(1);
      expect(unparked[0]).toMatchObject({
        issueId: blockedId,
        state: "blocked_by_assigned_backlog_issue",
        recoveryIssueId: blockerId,
      });
    });

    it("suppresses blocked_by_unassigned_issue too, since a park answers every assignee-shaped rule", () => {
      // BLO-24266 tripped both invariants, and the row's AC names both. An unassigned
      // blocker is the harder case: there is no assignee to be "not working on it", so the
      // park is the only thing standing between the leaf and a finding.
      const unassigned = { status: "todo", assigneeAgentId: null };

      expect(classifyIssueGraphLiveness(
        baseInput(parkedBlocker({ ...unassigned, parkedUntil: hoursFromNow(24) })),
      )).toEqual([]);

      const unparked = classifyIssueGraphLiveness(baseInput(parkedBlocker(unassigned)));
      expect(unparked.map((entry) => entry.state)).toEqual(["blocked_by_unassigned_issue"]);
    });

    it("restores detection once the park lapses, so suppression cannot become permanent", () => {
      // The anti-silence guarantee. `parkedUntil` is compared against `now` by the
      // classifier itself, so an elapsed park needs no un-parking write to stop suppressing
      // — nobody has to remember to clean it up.
      const lapsed = classifyIssueGraphLiveness(
        baseInput(parkedBlocker({ parkedUntil: hoursFromNow(-1) })),
      );
      expect(lapsed.map((entry) => entry.state)).toEqual(["blocked_by_assigned_backlog_issue"]);

      // And an explicit un-park (the column cleared) is detectable immediately.
      expect(classifyIssueGraphLiveness(
        baseInput(parkedBlocker({ parkedUntil: null })),
      ).map((entry) => entry.state)).toEqual(["blocked_by_assigned_backlog_issue"]);
    });

    it("reads the deadline as the DB and the API supply it, and ignores an unparsable one", () => {
      // `readDateMs` accepts Date | string; the projection in recovery/service.ts hands over
      // a Date, while a serialized input arrives as an ISO string. Both must suppress, or
      // the park works on one caller and not the other.
      expect(classifyIssueGraphLiveness(
        baseInput(parkedBlocker({ parkedUntil: hoursFromNow(48).toISOString() })),
      )).toEqual([]);

      // Fails closed: garbage in the column suppresses nothing.
      expect(classifyIssueGraphLiveness(
        baseInput(parkedBlocker({ parkedUntil: "not-a-timestamp" })),
      ).map((entry) => entry.state)).toEqual(["blocked_by_assigned_backlog_issue"]);
    });

    it("does not make a cancelled blocker acceptable", () => {
      // The deliberate asymmetry documented on `hasExplicitWaitingPath`: parking says nobody
      // should be working on this yet, not that depending on a cancelled row is coherent.
      // `blockedFindingForLeaf` tests the cancelled shape before consulting the predicate,
      // so this must keep reporting regardless of the park.
      const findings = classifyIssueGraphLiveness(
        baseInput(parkedBlocker({ status: "cancelled", parkedUntil: hoursFromNow(72) })),
      );
      expect(findings.map((entry) => entry.state)).toEqual(["blocked_by_cancelled_issue"]);
    });

    // The two rules below are not named by the row's ACs, but they changed behaviour when
    // `hasActiveParkedDisposition` went into `hasExplicitWaitingPath` rather than being
    // scoped to a single rule. The broad placement is deliberate — a park is a structured,
    // attributed, expiring claim that answers every assignee-shaped rule — but an
    // undiscussed behaviour change is exactly the kind that regresses unnoticed, so pin
    // both directions here. Unlike the `blocked_by_*` pairs above, these two fire against
    // the row ITSELF rather than against its blocker, so each needs its own fixture.
    it("suppresses in_review_without_action_path on a parked row, and fires without the park", () => {
      const stalledReview = (overrides: Record<string, unknown> = {}) => issue({
        id: "review-parked-1",
        identifier: "PAP-1705",
        title: "Parked review awaiting an upstream decision",
        status: "in_review",
        assigneeAgentId: coderId,
        executionState: null,
        ...overrides,
      });
      const input = (parked: ReturnType<typeof stalledReview>) => ({
        issues: [parked],
        relations: [],
        agents: [agent(), manager],
      });

      expect(classifyIssueGraphLiveness(
        input(stalledReview({ parkedUntil: hoursFromNow(72) })),
      )).toEqual([]);

      const unparked = classifyIssueGraphLiveness(input(stalledReview()));
      expect(unparked.map((entry) => entry.state)).toEqual(["in_review_without_action_path"]);
      expect(unparked[0]).toMatchObject({ issueId: "review-parked-1" });
    });

    it("suppresses blocked_without_blockers on a parked dead end, and fires without the park", () => {
      // The dead-end shape: `blocked` with no blocker edges at all, so nothing can ever
      // unblock it. A park is the honest answer here — `blockedWithoutBlockersFinding`'s own
      // recommended action already says "assign a human owner or interaction if it is
      // intentionally parked", so the park is the structured form of that instruction.
      const deadEnd = (overrides: Record<string, unknown> = {}) => issue({
        id: "dead-end-parked-1",
        identifier: "PAP-1706",
        title: "Parked dead end pending an upstream decision",
        status: "blocked",
        assigneeAgentId: coderId,
        ...overrides,
      });
      const input = (parked: ReturnType<typeof deadEnd>) => ({
        issues: [parked],
        relations: [],
        agents: [agent(), manager],
      });

      expect(classifyIssueGraphLiveness(
        input(deadEnd({ parkedUntil: hoursFromNow(72) })),
      )).toEqual([]);

      const unparked = classifyIssueGraphLiveness(input(deadEnd()));
      expect(unparked.map((entry) => entry.state)).toEqual(["blocked_without_blockers"]);
      expect(unparked[0]).toMatchObject({ issueId: "dead-end-parked-1" });
    });

    // Both of the above must also come back on their own once the deadline passes — the
    // anti-silence guarantee has to hold for every rule the park reaches, not just the two
    // the ACs name.
    it("restores detection on both extra rules once the park lapses", () => {
      const lapsed = hoursFromNow(-1);

      expect(classifyIssueGraphLiveness({
        issues: [issue({
          id: "review-parked-1",
          identifier: "PAP-1705",
          status: "in_review",
          assigneeAgentId: coderId,
          executionState: null,
          parkedUntil: lapsed,
        })],
        relations: [],
        agents: [agent(), manager],
      }).map((entry) => entry.state)).toEqual(["in_review_without_action_path"]);

      expect(classifyIssueGraphLiveness({
        issues: [issue({
          id: "dead-end-parked-1",
          identifier: "PAP-1706",
          status: "blocked",
          assigneeAgentId: coderId,
          parkedUntil: lapsed,
        })],
        relations: [],
        agents: [agent(), manager],
      }).map((entry) => entry.state)).toEqual(["blocked_without_blockers"]);
    });
  });

  it("does not flag an unassigned blocker that already has an active execution path", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue(),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Unassigned but already running",
          status: "todo",
          assigneeAgentId: null,
        }),
      ],
      relations: blocks,
      agents: [agent(), manager],
      activeRuns: [{ companyId, issueId: blockerId, agentId: coderId, status: "running" }],
    });

    expect(findings).toEqual([]);
  });

  it("detects cancelled blockers and uninvokable blocker assignees deterministically", () => {
    const cancelled = classifyIssueGraphLiveness({
      issues: [
        issue(),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Cancelled unblock work",
          status: "cancelled",
          assigneeAgentId: "blocker-agent",
        }),
      ],
      relations: blocks,
      agents: [agent(), manager, agent({ id: "blocker-agent", name: "Paused", status: "paused" })],
    });
    expect(cancelled[0]?.state).toBe("blocked_by_cancelled_issue");

    const paused = classifyIssueGraphLiveness({
      issues: [
        issue(),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Paused unblock work",
          status: "todo",
          assigneeAgentId: "blocker-agent",
        }),
      ],
      relations: blocks,
      agents: [agent(), manager, agent({ id: "blocker-agent", name: "Paused", status: "paused" })],
    });
    expect(paused[0]?.state).toBe("blocked_by_uninvokable_assignee");
  });

  it("detects a cancelled blocker on an assigned todo source", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({ status: "todo" }),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Cancelled unblock work",
          status: "cancelled",
          assigneeAgentId: "blocker-agent",
        }),
      ],
      relations: blocks,
      agents: [agent(), manager, agent({ id: "blocker-agent", name: "Cancelled owner" })],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      issueId: blockedId,
      state: "blocked_by_cancelled_issue",
      recoveryIssueId: blockerId,
    });
  });

  it("prefers the blocker finding for an in-review source with a cancelled blocker", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({ status: "in_review" }),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Cancelled unblock work",
          status: "cancelled",
          assigneeAgentId: "blocker-agent",
        }),
      ],
      relations: blocks,
      agents: [agent(), manager, agent({ id: "blocker-agent", name: "Cancelled owner" })],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]?.state).toBe("blocked_by_cancelled_issue");
  });

  describe("PEN-5851: cancelled-blocker ownership follows the row the repair writes", () => {
    // The repair for `blocked_by_cancelled_issue` is a `blockedByIssueIds` write on the row
    // holding the dead edge. `issue:mutate` is relationship-gated, so only that row's
    // assignee can perform it — routing anywhere else buys a wake-and-wait round trip.
    const cancelledBlocker = (overrides: Record<string, unknown> = {}) => issue({
      id: blockerId,
      identifier: "PAP-1704",
      title: "Cancelled unblock work",
      status: "cancelled",
      assigneeAgentId: "blocker-agent",
      ...overrides,
    });
    const blockerAgent = agent({ id: "blocker-agent", name: "Cancelled owner" });

    it("routes to the edge holder's assignee rather than the cancelled blocker's chain", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [issue(), cancelledBlocker()],
        relations: blocks,
        agents: [agent(), manager, blockerAgent],
      });

      expect(findings).toHaveLength(1);
      expect(findings[0]?.state).toBe("blocked_by_cancelled_issue");
      // Pre-fix this was `managerId` — the cancelled blocker's reporting chain, reached
      // because `includeStalledAssignee` correctly declines to wake a cancelled row's
      // owner and nothing then preferred the row that actually gets written.
      expect(findings[0]?.recommendedOwnerAgentId).toBe(coderId);
      expect(findings[0]?.recommendedOwnerCandidates[0]).toMatchObject({
        agentId: coderId,
        reason: "repair_target_assignee",
        sourceIssueId: blockedId,
      });
      // The chain is still present behind it, so budget-blocked selection still has
      // somewhere to fall through to.
      expect(findings[0]?.recommendedOwnerCandidateAgentIds).toContain(managerId);
    });

    it("keeps today's fallback when the edge holder has no assignee (PEN-1746)", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [
          issue({ assigneeAgentId: null, createdByAgentId: null }),
          cancelledBlocker(),
        ],
        relations: blocks,
        agents: [agent(), manager, blockerAgent],
      });

      expect(findings).toHaveLength(1);
      expect(findings[0]?.state).toBe("blocked_by_cancelled_issue");
      expect(findings[0]?.recommendedOwnerAgentId).toBe(managerId);
      expect(
        findings[0]?.recommendedOwnerCandidates.map((candidate) => candidate.reason),
      ).not.toContain("repair_target_assignee");
    });

    it("keeps today's fallback when the edge holder's assignee is not invokable", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [issue(), cancelledBlocker()],
        relations: blocks,
        agents: [agent({ status: "paused" }), manager, blockerAgent],
      });

      expect(findings).toHaveLength(1);
      expect(findings[0]?.state).toBe("blocked_by_cancelled_issue");
      expect(findings[0]?.recommendedOwnerAgentId).toBe(managerId);
      expect(findings[0]?.recommendedOwnerCandidateAgentIds).not.toContain(coderId);
    });

    it("names the descendant that holds the edge, not the reported source, deeper in a chain", () => {
      // source -> middle -> cancelled. The dead edge is on `middle`, so `middle`'s
      // assignee is the only agent who can remove it, and the action text has to say
      // `middle` too — naming the source told the owner to edit a row whose blocker set
      // does not contain the cancelled issue.
      const middleId = "middle-1";
      const middleAgentId = "middle-agent";

      const findings = classifyIssueGraphLiveness({
        issues: [
          issue(),
          issue({
            id: middleId,
            identifier: "PAP-1705",
            title: "Middle of the chain",
            status: "blocked",
            assigneeAgentId: middleAgentId,
          }),
          cancelledBlocker(),
        ],
        relations: [
          { companyId, blockerIssueId: middleId, blockedIssueId: blockedId },
          { companyId, blockerIssueId: blockerId, blockedIssueId: middleId },
        ],
        agents: [agent(), manager, blockerAgent, agent({ id: middleAgentId, name: "Middle owner" })],
      });

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        issueId: blockedId,
        state: "blocked_by_cancelled_issue",
        recoveryIssueId: blockerId,
        recommendedOwnerAgentId: middleAgentId,
      });
      expect(findings[0]?.recommendedOwnerCandidates[0]).toMatchObject({
        agentId: middleAgentId,
        reason: "repair_target_assignee",
        sourceIssueId: middleId,
      });
      expect(findings[0]?.recommendedAction).toContain("PAP-1705's blockers");
      expect(findings[0]?.recommendedAction).not.toContain("PAP-1703's blockers");
    });

    it("leaves the other blocker invariants' ownership untouched", () => {
      // `blocked_by_assigned_backlog_issue` and `blocked_by_unassigned_issue` both
      // prescribe a write on the BLOCKER, so their ownership must not move.
      const backlog = classifyIssueGraphLiveness({
        issues: [
          issue(),
          cancelledBlocker({ status: "backlog", assigneeAgentId: "blocker-agent" }),
        ],
        relations: blocks,
        agents: [agent(), manager, blockerAgent],
      });
      expect(backlog[0]?.state).toBe("blocked_by_assigned_backlog_issue");
      expect(backlog[0]?.recommendedOwnerAgentId).toBe("blocker-agent");

      const unassigned = classifyIssueGraphLiveness({
        issues: [
          issue(),
          cancelledBlocker({ status: "todo", assigneeAgentId: null }),
        ],
        relations: blocks,
        agents: [agent(), manager, blockerAgent],
      });
      expect(unassigned[0]?.state).toBe("blocked_by_unassigned_issue");
      expect(unassigned[0]?.recommendedOwnerAgentId).toBe(managerId);

      const uninvokable = classifyIssueGraphLiveness({
        issues: [issue(), cancelledBlocker({ status: "todo" })],
        relations: blocks,
        agents: [agent(), manager, agent({ id: "blocker-agent", name: "Paused", status: "paused" })],
      });
      expect(uninvokable[0]?.state).toBe("blocked_by_uninvokable_assignee");
      expect(uninvokable[0]?.recommendedOwnerAgentId).toBe(managerId);
    });
  });

  it("detects blocker assignees under terminated org ancestors as uninvokable", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue(),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Invalid tree unblock work",
          status: "todo",
          assigneeAgentId: "qa-2",
        }),
      ],
      relations: blocks,
      agents: [
        agent(),
        manager,
        agent({ id: "qa-2", name: "QA 2", status: "active", reportsTo: "cto-2" }),
        agent({ id: "cto-2", name: "CTO 2", status: "terminated", reportsTo: "ceo-2" }),
        agent({ id: "ceo-2", name: "CEO 2", status: "terminated", reportsTo: null }),
      ],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "blocked_by_uninvokable_assignee",
      reason: "PAP-1703 is blocked by PAP-1704, but its assignee is in an invalid org chain.",
      recommendedOwnerAgentId: managerId,
    });
  });

  it("does not exempt attribution agents under terminated org ancestors", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue(),
        issue({
          id: blockerId,
          identifier: "PAP-1704",
          title: "Invalid attribution tree unblock work",
          status: "todo",
          assigneeAgentId: "operator-agent",
        }),
      ],
      relations: blocks,
      agents: [
        agent(),
        manager,
        agent({
          id: "operator-agent",
          name: "Operator",
          status: "paused",
          pauseReason: "manual",
          runtimeConfig: { heartbeat: { enabled: false } },
          reportsTo: "cto-2",
        }),
        agent({ id: "cto-2", name: "CTO 2", status: "terminated", reportsTo: "ceo-2" }),
        agent({ id: "ceo-2", name: "CEO 2", status: "terminated", reportsTo: null }),
      ],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "blocked_by_uninvokable_assignee",
      reason: "PAP-1703 is blocked by PAP-1704, but its assignee is paused.",
      recommendedOwnerAgentId: managerId,
    });
  });

  it("detects invalid in_review execution participant", () => {
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({
          status: "in_review",
          executionState: {
            status: "pending",
            currentStageId: "stage-1",
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: "missing-agent" },
            returnAssignee: { type: "agent", agentId: coderId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        }),
      ],
      relations: [],
      agents: [agent(), manager],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "invalid_review_participant",
      incidentKey: `harness_liveness:${companyId}:${blockedId}:invalid_review_participant:missing-agent`,
    });
  });

  it("detects the PAP-2239-style blocked chain at the first stalled in_review leaf without duplicate findings", () => {
    const phaseIssueId = "phase-issue-1";
    const reviewLeafId = "review-leaf-1";

    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({
          id: "pap-2239",
          identifier: "PAP-2239",
          title: "External object reference project",
          status: "blocked",
        }),
        issue({
          id: phaseIssueId,
          identifier: "PAP-2276",
          title: "UX acceptance review phase",
          status: "blocked",
          assigneeAgentId: coderId,
        }),
        issue({
          id: reviewLeafId,
          identifier: "PAP-2279",
          title: "Screenshot acceptance review",
          status: "in_review",
          assigneeAgentId: coderId,
          executionState: null,
        }),
      ],
      relations: [
        { companyId, blockerIssueId: phaseIssueId, blockedIssueId: "pap-2239" },
        { companyId, blockerIssueId: reviewLeafId, blockedIssueId: phaseIssueId },
      ],
      agents: [agent(), manager],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      issueId: "pap-2239",
      identifier: "PAP-2239",
      state: "in_review_without_action_path",
      recoveryIssueId: reviewLeafId,
      recommendedOwnerAgentId: coderId,
      dependencyPath: [
        expect.objectContaining({ issueId: "pap-2239" }),
        expect.objectContaining({ issueId: phaseIssueId }),
        expect.objectContaining({ issueId: reviewLeafId }),
      ],
      incidentKey: `harness_liveness:${companyId}:pap-2239:in_review_without_action_path:${reviewLeafId}`,
    });
  });

  it("skips paused stalled review assignees when choosing recovery owner candidates", () => {
    const reviewIssueId = "review-1";

    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({
          id: reviewIssueId,
          identifier: "PAP-2279",
          title: "Screenshot acceptance review",
          status: "in_review",
          assigneeAgentId: coderId,
          executionState: null,
        }),
      ],
      relations: [],
      agents: [agent({ status: "paused" }), manager],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "in_review_without_action_path",
      recommendedOwnerAgentId: managerId,
    });
    expect(findings[0]?.recommendedOwnerCandidates).toEqual([
      {
        agentId: managerId,
        reason: "assignee_reporting_chain",
        sourceIssueId: reviewIssueId,
      },
    ]);
  });

  it("does not flag healthy in_review issues with an explicit action path", () => {
    const reviewIssueId = "review-1";
    const baseReviewIssue = issue({
      id: reviewIssueId,
      identifier: "PAP-2279",
      title: "Screenshot acceptance review",
      status: "in_review",
      assigneeAgentId: coderId,
      executionState: null,
    });

    const cases = [
      {
        name: "typed agent participant",
        issue: {
          ...baseReviewIssue,
          executionState: {
            currentParticipant: { type: "agent", agentId: coderId },
          },
        },
      },
      {
        name: "typed user participant",
        issue: {
          ...baseReviewIssue,
          executionState: {
            currentParticipant: { type: "user", userId: "board-user-1" },
          },
        },
      },
      {
        name: "user owner",
        issue: { ...baseReviewIssue, assigneeAgentId: null, assigneeUserId: "board-user-1" },
      },
      {
        name: "active run",
        issue: baseReviewIssue,
        activeRuns: [{ companyId, issueId: reviewIssueId, agentId: coderId, status: "running" }],
      },
      {
        name: "queued wake",
        issue: baseReviewIssue,
        queuedWakeRequests: [{ companyId, issueId: reviewIssueId, agentId: coderId, status: "queued" }],
      },
      {
        name: "pending interaction",
        issue: baseReviewIssue,
        pendingInteractions: [{
          companyId,
          issueId: reviewIssueId,
          status: "pending",
          createdAt: new Date(),
        }],
      },
      // BLO-22660 fail-open: only a provably-stale card is dropped, so an unreadable
      // createdAt must keep counting as a live path.
      {
        name: "pending interaction with null createdAt",
        issue: baseReviewIssue,
        pendingInteractions: [{ companyId, issueId: reviewIssueId, status: "pending", createdAt: null }],
      },
      {
        name: "pending interaction with absent createdAt",
        issue: baseReviewIssue,
        pendingInteractions: [{ companyId, issueId: reviewIssueId, status: "pending" }],
      },
      {
        name: "pending interaction with unparseable createdAt",
        issue: baseReviewIssue,
        pendingInteractions: [{ companyId, issueId: reviewIssueId, status: "pending", createdAt: "not-a-date" }],
      },
      {
        name: "pending approval",
        issue: baseReviewIssue,
        pendingApprovals: [{ companyId, issueId: reviewIssueId, status: "pending" }],
      },
      {
        name: "open recovery issue",
        issue: baseReviewIssue,
        openRecoveryIssues: [{ companyId, issueId: reviewIssueId, status: "todo" }],
      },
    ];

    for (const testCase of cases) {
      const findings = classifyIssueGraphLiveness({
        issues: [testCase.issue],
        relations: [],
        agents: [agent(), manager],
        activeRuns: testCase.activeRuns,
        queuedWakeRequests: testCase.queuedWakeRequests,
        pendingInteractions: testCase.pendingInteractions,
        pendingApprovals: testCase.pendingApprovals,
        openRecoveryIssues: testCase.openRecoveryIssues,
      });

      expect(findings, testCase.name).toEqual([]);
    }
  });

  it("flags an in_review issue whose only pending interaction is 24h old (BLO-22660)", () => {
    const reviewIssueId = "review-stale-interaction-1";
    const now = new Date("2026-06-02T00:00:00.000Z");
    const classify = (...createdAts: Date[]) => classifyIssueGraphLiveness({
      issues: [issue({
        id: reviewIssueId,
        identifier: "PAP-2281",
        title: "Stale confirmation",
        status: "in_review",
        assigneeAgentId: coderId,
        executionState: null,
      })],
      relations: [],
      agents: [agent(), manager],
      pendingInteractions: createdAts.map((createdAt) => ({
        companyId,
        issueId: reviewIssueId,
        status: "pending",
        createdAt,
      })),
      now,
    });

    // One second under the threshold still owns the next action.
    expect(classify(new Date("2026-06-01T00:00:01.000Z"))).toEqual([]);

    // A single live card carries the row even when a stale one sits beside it. Pinned
    // because today this holds by partition, not by evaluation order.
    expect(classify(new Date("2026-06-01T00:00:01.000Z"), new Date("2026-05-31T23:00:00.000Z"))).toEqual([]);

    const findings = classify(new Date("2026-06-01T00:00:00.000Z"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "in_review_without_action_path",
      recoveryIssueId: reviewIssueId,
      reason: expect.stringContaining("older than 24h"),
      recommendedAction: expect.stringContaining("Resolve or withdraw"),
    });
  });

  // Aging a card out reaches every hasExplicitWaitingPath caller, not just reviewFinding.
  // The default dead-end prose asserts no interaction exists and tells the operator to add
  // one — both wrong on a row a stale card just un-suppressed.
  it("names the stale card in the blocked_without_blockers prose (BLO-22660)", () => {
    const deadEndId = "dead-end-stale-interaction-1";
    const findings = classifyIssueGraphLiveness({
      issues: [issue({
        id: deadEndId,
        identifier: "PAP-2282",
        title: "Dead end behind a stale card",
        status: "blocked",
        assigneeAgentId: coderId,
      })],
      relations: [],
      agents: [agent(), manager],
      pendingInteractions: [{
        companyId,
        issueId: deadEndId,
        status: "pending",
        createdAt: new Date("2026-05-31T23:00:00.000Z"),
      }],
      now: new Date("2026-06-02T00:00:00.000Z"),
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "blocked_without_blockers",
      reason: expect.stringContaining("pending over 24h"),
      recommendedAction: expect.stringContaining("resolve or withdraw its stale interaction"),
    });
    expect(findings[0].reason).not.toContain("interaction, approval, monitor");
    expect(findings[0].recommendedAction).not.toContain("assign a human owner or interaction");
  });

  // The third hasExplicitWaitingPath caller a stale card can newly un-suppress. Its default
  // prose tells the operator to "assign a human owner or interaction" -- the second half of
  // which is the very thing that stranded the row.
  it("names the stale card in the blocked_by_assigned_backlog_issue prose (BLO-22660)", () => {
    const sourceId = "source-stale-backlog-1";
    const blockerId = "backlog-stale-interaction-1";
    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({ id: sourceId, identifier: "PAP-2283", title: "Blocked source", status: "blocked", assigneeAgentId: coderId }),
        issue({
          id: blockerId,
          identifier: "PAP-2284",
          title: "Backlog blocker behind a stale card",
          status: "backlog",
          assigneeAgentId: coderId,
        }),
      ],
      relations: [{ companyId, blockerIssueId: blockerId, blockedIssueId: sourceId }],
      agents: [agent(), manager],
      pendingInteractions: [{
        companyId,
        issueId: blockerId,
        status: "pending",
        createdAt: new Date("2026-05-31T23:00:00.000Z"),
      }],
      now: new Date("2026-06-02T00:00:00.000Z"),
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "blocked_by_assigned_backlog_issue",
      recoveryIssueId: blockerId,
      reason: expect.stringContaining("pending over 24h"),
      recommendedAction: expect.stringContaining("resolve or withdraw its stale interaction"),
    });
    expect(findings[0].reason).not.toContain("interaction, approval, monitor");
    expect(findings[0].recommendedAction).not.toContain("assign a human owner or interaction");
  });

  // An unassigned row behind a stale card still has no owner, so it must keep the "no
  // assignee" fact and the assign instruction rather than being told to record an owner
  // that does not exist.
  it("keeps the assign-an-owner instruction for an unassigned in_review row (BLO-22660)", () => {
    const reviewIssueId = "review-stale-unassigned-1";
    const findings = classifyIssueGraphLiveness({
      issues: [issue({
        id: reviewIssueId,
        identifier: "PAP-2285",
        title: "Unassigned stale confirmation",
        status: "in_review",
        assigneeAgentId: null,
        executionState: null,
      })],
      relations: [],
      agents: [agent(), manager],
      pendingInteractions: [{
        companyId,
        issueId: reviewIssueId,
        status: "pending",
        createdAt: new Date("2026-05-31T23:00:00.000Z"),
      }],
      now: new Date("2026-06-02T00:00:00.000Z"),
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "in_review_without_action_path",
      reason: expect.stringContaining("no assignee"),
      recommendedAction: expect.stringContaining("clear owner from the project / chain-of-command"),
    });
    expect(findings[0].reason).toContain("older than 24h");
    expect(findings[0].recommendedAction).not.toContain("record the current owner");
  });

  it("still flags a stalled in_review issue when its blocker has an active run", () => {
    const reviewIssueId = "review-1";
    const activeBlockerId = "active-blocker-1";

    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({
          id: reviewIssueId,
          identifier: "PAP-2279",
          title: "Screenshot acceptance review",
          status: "in_review",
          assigneeAgentId: coderId,
          executionState: null,
        }),
        issue({
          id: activeBlockerId,
          identifier: "PAP-2280",
          title: "Active blocker",
          status: "in_progress",
          assigneeAgentId: coderId,
        }),
      ],
      relations: [{ companyId, blockerIssueId: activeBlockerId, blockedIssueId: reviewIssueId }],
      agents: [agent(), manager],
      activeRuns: [{ companyId, issueId: activeBlockerId, agentId: coderId, status: "running" }],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      issueId: reviewIssueId,
      state: "in_review_without_action_path",
      recoveryIssueId: reviewIssueId,
    });
  });

  it("ignores cross-company waiting paths for stalled in_review issues", () => {
    const reviewIssueId = "review-1";

    const findings = classifyIssueGraphLiveness({
      issues: [
        issue({
          id: reviewIssueId,
          identifier: "PAP-2279",
          title: "Screenshot acceptance review",
          status: "in_review",
          assigneeAgentId: coderId,
          executionState: null,
        }),
      ],
      relations: [],
      agents: [agent(), manager],
      pendingInteractions: [{ companyId: "other-company", issueId: reviewIssueId, status: "pending" }],
      openRecoveryIssues: [{ companyId: "other-company", issueId: reviewIssueId, status: "todo" }],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "in_review_without_action_path",
      recoveryIssueId: reviewIssueId,
    });
  });

  it("does not flag a monitored in_review issue when the service projection carries monitor columns (BLO-8140)", () => {
    // Regression: the issueRows SELECT in collectIssueGraphLivenessFindings() previously omitted
    // monitorNextCheckAt/monitorAttemptCount/executionPolicy, causing hasScheduledMonitor() to
    // return false for any validly-monitored in_review issue and spuriously emit
    // invalid_review_participant findings.
    const now = new Date("2026-06-01T00:00:00.000Z");
    const reviewIssueId = "review-monitored-1";

    // Mirror exactly what collectIssueGraphLivenessFindings() projects from the DB:
    // a row that includes executionPolicy, monitorNextCheckAt, monitorAttemptCount.
    const projectedIssue = {
      id: reviewIssueId,
      companyId,
      identifier: "BLO-7934",
      title: "Monitor trafficcontrol builder",
      status: "in_review",
      projectId: null,
      goalId: null,
      parentId: null,
      assigneeAgentId: coderId,
      assigneeUserId: null,
      createdByAgentId: null,
      createdByUserId: null,
      executionPolicy: {
        monitor: {
          timeoutAt: "2026-06-03T00:00:00.000Z",
          maxAttempts: 3,
        },
      },
      executionState: {
        status: "pending",
        currentStageId: "stage-1",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "missing-agent" },
        returnAssignee: { type: "agent", agentId: coderId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          timeoutAt: "2026-06-03T00:00:00.000Z",
          attemptCount: 1,
        },
      },
      lastActivityAt: new Date("2026-05-30T00:00:00.000Z"),
      monitorNextCheckAt: new Date("2026-06-02T00:00:00.000Z"),
      monitorAttemptCount: 1,
    };

    const findings = classifyIssueGraphLiveness({
      issues: [projectedIssue],
      relations: [],
      agents: [agent(), manager],
      now,
    });

    expect(findings.filter((f) => f.state === "invalid_review_participant")).toEqual([]);
    expect(findings).toEqual([]);
  });

  describe("monitor-only executionState is not a review workflow (BLO-20725)", () => {
    const now = new Date("2026-08-02T00:00:00.000Z");
    const reviewIssueId = "review-monitor-only-1";

    // The exact BLO-19001 shape that produced the false BLO-20627 escalation: no
    // execution policy, no stages, no participant -- the monitor is the only
    // populated substructure, and it has already fired without being re-armed.
    function monitorOnlyIssue(overrides: Record<string, unknown> = {}) {
      return issue({
        id: reviewIssueId,
        identifier: "BLO-19001",
        title: "Parked in review behind a monitor",
        status: "in_review",
        assigneeAgentId: coderId,
        executionPolicy: null,
        executionState: {
          status: "idle",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: null,
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          monitor: {
            status: "triggered",
            nextCheckAt: null,
            lastTriggeredAt: "2026-08-01T22:00:00.000Z",
            attemptCount: 4,
          },
        },
        monitorNextCheckAt: null,
        monitorAttemptCount: 4,
        ...overrides,
      });
    }

    it("does not report invalid_review_participant when an expired monitor is the only executionState content", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [monitorOnlyIssue()],
        relations: [],
        agents: [agent(), manager],
        now,
      });

      expect(findings.filter((f) => f.state === "invalid_review_participant")).toEqual([]);
    });

    it("classifies the monitor-only issue exactly like an executionState: null issue", () => {
      const monitorFindings = classifyIssueGraphLiveness({
        issues: [monitorOnlyIssue()],
        relations: [],
        agents: [agent(), manager],
        now,
      });
      const bareFindings = classifyIssueGraphLiveness({
        issues: [monitorOnlyIssue({ executionState: null, monitorAttemptCount: null })],
        relations: [],
        agents: [agent(), manager],
        now,
      });

      // The inconsistency this fixes: arming a monitor was the only difference
      // between these two issues, and it flipped the finding to a participant
      // repair for a review workflow that never existed.
      expect(monitorFindings).toEqual(bareFindings);
      expect(monitorFindings).toHaveLength(1);
      expect(monitorFindings[0]).toMatchObject({
        state: "in_review_without_action_path",
        recoveryIssueId: reviewIssueId,
      });
    });

    it("still reports invalid_review_participant when a participant names an unresolvable agent", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [
          monitorOnlyIssue({
            executionState: {
              status: "pending",
              currentStageId: "stage-1",
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: "missing-agent" },
              returnAssignee: { type: "agent", agentId: coderId },
              reviewRequest: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
              monitor: { status: "triggered", nextCheckAt: null, attemptCount: 4 },
            },
          }),
        ],
        relations: [],
        agents: [agent(), manager],
        now,
      });

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        state: "invalid_review_participant",
        incidentKey: `harness_liveness:${companyId}:${reviewIssueId}:invalid_review_participant:missing-agent`,
      });
    });

    it("still reports invalid_review_participant when a configured review stage has an unresolvable participant", () => {
      // No participant agent id and no resolvable participant user, but the
      // policy carries a real review stage -- the genuine "review workflow is
      // corrupt" case that must keep firing.
      const findings = classifyIssueGraphLiveness({
        issues: [
          monitorOnlyIssue({
            executionPolicy: {
              mode: "normal",
              commentRequired: true,
              stages: [{ id: "stage-1", type: "review", approvalsNeeded: 1, participants: [] }],
            },
            executionState: {
              status: "pending",
              currentStageId: null,
              currentStageIndex: null,
              currentStageType: null,
              currentParticipant: { type: "agent" },
              returnAssignee: null,
              reviewRequest: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
              monitor: { status: "triggered", nextCheckAt: null, attemptCount: 4 },
            },
          }),
        ],
        relations: [],
        agents: [agent(), manager],
        now,
      });

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        state: "invalid_review_participant",
        recoveryIssueId: reviewIssueId,
      });
    });

    it("keeps suppressing every finding while the monitor is still scheduled", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [
          monitorOnlyIssue({
            executionState: {
              status: "idle",
              currentStageId: null,
              currentStageIndex: null,
              currentStageType: null,
              currentParticipant: null,
              returnAssignee: null,
              reviewRequest: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
              monitor: { status: "scheduled", nextCheckAt: "2026-08-02T01:00:00.000Z", attemptCount: 1 },
            },
            monitorNextCheckAt: new Date("2026-08-02T01:00:00.000Z"),
            monitorAttemptCount: 1,
          }),
        ],
        relations: [],
        agents: [agent(), manager],
        now,
      });

      expect(findings).toEqual([]);
    });
  });

  describe("blocked with no unresolved blockers (BLO-24662)", () => {
    const deadEndId = "dead-end-1";

    function deadEnd(overrides: Record<string, unknown> = {}) {
      return issue({
        id: deadEndId,
        identifier: "BLO-20995",
        title: "Contrast tokens for --success and --error fills",
        status: "blocked",
        assigneeAgentId: coderId,
        ...overrides,
      });
    }

    it("surfaces a standalone blocked issue that has no blocker edges at all", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [deadEnd()],
        relations: [],
        agents: [agent(), manager],
      });

      expect(findings).toHaveLength(1);
      const [finding] = findings;
      expect(finding!.state).toBe("blocked_without_blockers");
      expect(finding!.severity).toBe("critical");
      // AC4: both the finding subject and the recovery target are the stuck node itself.
      expect(finding!.issueId).toBe(deadEndId);
      expect(finding!.recoveryIssueId).toBe(deadEndId);
      expect(finding!.reason).toContain("BLO-20995");
      expect(finding!.reason).toContain("nothing can ever unblock it");
      expect(finding!.incidentKey).toContain("blocked_without_blockers");
    });

    it("surfaces it even when the assignee is perfectly invokable", () => {
      // The regression that kept BLO-20995 silent for ~13h: every assignee-shaped rule
      // returned null because the assignee was healthy, so the dead end emitted nothing.
      const findings = classifyIssueGraphLiveness({
        issues: [deadEnd({ assigneeAgentId: coderId })],
        relations: [],
        agents: [agent({ status: "running" }), manager],
      });

      expect(findings.map((entry) => entry.state)).toEqual(["blocked_without_blockers"]);
      expect(findings[0]!.recommendedOwnerAgentId).toBe(coderId);
    });

    it("defers a fully-done blocker set to the resolved-dependency backstop", () => {
      // NOT a dead end. `reconcileResolvedDependencyWakeBackstop` wakes this issue in the
      // same sweep, so raising a critical finding here would duplicate an automatic heal.
      // The dead-end rule is about an issue with no blocker edge at all.
      const findings = classifyIssueGraphLiveness({
        issues: [
          deadEnd(),
          issue({ id: blockerId, identifier: "BLO-1", title: "Shipped", status: "done" }),
        ],
        relations: [{ companyId, blockerIssueId: blockerId, blockedIssueId: deadEndId }],
        agents: [agent(), manager],
      });

      expect(findings).toEqual([]);
    });

    it("names the stuck leaf, not the healthy ancestor blocked behind it (AC4)", () => {
      // The BLO-22927 -> BLO-20995 shape. The ancestor is correctly blocked and waiting;
      // the dead end is two levels down and is what an operator has to act on.
      const ancestorId = "ancestor-1";
      const findings = classifyIssueGraphLiveness({
        issues: [
          issue({ id: ancestorId, identifier: "BLO-22927", title: "Coverage gaps", status: "blocked" }),
          deadEnd(),
        ],
        relations: [{ companyId, blockerIssueId: deadEndId, blockedIssueId: ancestorId }],
        agents: [agent(), manager],
      });

      expect(findings).toHaveLength(1);
      const [finding] = findings;
      expect(finding!.state).toBe("blocked_without_blockers");
      // Reported against the ancestor (that is the issue being inspected) but the
      // recovery target -- the node an operator is sent to -- is the actual dead end.
      expect(finding!.issueId).toBe(ancestorId);
      expect(finding!.recoveryIssueId).toBe(deadEndId);
      expect(finding!.dependencyPath.map((entry) => entry.issueId)).toEqual([ancestorId, deadEndId]);
      expect(finding!.reason).toContain("BLO-20995");
    });

    it("stays silent when a human owns the next action", () => {
      const findings = classifyIssueGraphLiveness({
        issues: [deadEnd({ assigneeAgentId: null, assigneeUserId: "user-1" })],
        relations: [],
        agents: [agent(), manager],
      });

      expect(findings).toEqual([]);
    });

    it("stays silent when a monitor is still scheduled", () => {
      const now = new Date("2026-08-09T00:00:00.000Z");
      const findings = classifyIssueGraphLiveness({
        issues: [deadEnd({ monitorNextCheckAt: new Date("2026-08-09T01:00:00.000Z") })],
        relations: [],
        agents: [agent(), manager],
        now,
      });

      expect(findings).toEqual([]);
    });

    it("stays silent when a run is active or a wake is queued", () => {
      const base = { issues: [deadEnd()], relations: [], agents: [agent(), manager] };

      expect(classifyIssueGraphLiveness({
        ...base,
        activeRuns: [{ companyId, issueId: deadEndId, agentId: coderId, status: "running" }],
      })).toEqual([]);
      expect(classifyIssueGraphLiveness({
        ...base,
        queuedWakeRequests: [{ companyId, issueId: deadEndId, agentId: coderId, status: "queued" }],
      })).toEqual([]);
    });

    it("stays silent when an interaction, approval, or recovery issue owns the next action", () => {
      const base = { issues: [deadEnd()], relations: [], agents: [agent(), manager] };
      const waiting = [{ companyId, issueId: deadEndId, status: "pending" }];

      expect(classifyIssueGraphLiveness({ ...base, pendingInteractions: waiting })).toEqual([]);
      expect(classifyIssueGraphLiveness({ ...base, pendingApprovals: waiting })).toEqual([]);
      expect(classifyIssueGraphLiveness({ ...base, openRecoveryIssues: waiting })).toEqual([]);
    });

    it("does not fire for non-blocked statuses", () => {
      for (const status of ["todo", "in_progress", "in_review", "backlog", "done", "cancelled"]) {
        const findings = classifyIssueGraphLiveness({
          issues: [deadEnd({ status })],
          relations: [],
          agents: [agent(), manager],
        });
        expect(
          findings.some((entry) => entry.state === "blocked_without_blockers"),
          `status ${status} should not produce a dead-end finding`,
        ).toBe(false);
      }
    });

    it("stays silent when the description parks the issue on an external human owner", () => {
      // The ticket's own caveat: an agent may set `blocked` while narrating a human gate
      // rather than modelling it as an edge. `hasExternalWaitOwner` carries that signal in.
      const findings = classifyIssueGraphLiveness({
        issues: [deadEnd({ hasExternalWaitOwner: true })],
        relations: [],
        agents: [agent(), manager],
      });

      expect(findings).toEqual([]);
    });

    it("still reports other states for an externally-parked issue", () => {
      // The external-wait signal is scoped to the dead-end rule only. An external owner
      // named in prose does not make a cancelled blocker acceptable.
      const findings = classifyIssueGraphLiveness({
        issues: [
          deadEnd({ hasExternalWaitOwner: true }),
          issue({ id: blockerId, identifier: "BLO-2", title: "Abandoned", status: "cancelled" }),
        ],
        relations: [{ companyId, blockerIssueId: blockerId, blockedIssueId: deadEndId }],
        agents: [agent(), manager],
      });

      expect(findings.map((entry) => entry.state)).toEqual(["blocked_by_cancelled_issue"]);
    });

    it("defers to blocked_by_cancelled_issue when the only blocker is cancelled", () => {
      // A cancelled blocker is still an edge that has to be removed, and that rule
      // carries the "replace this blocker" instruction -- reclassifying it as a dead
      // end would lose it.
      const findings = classifyIssueGraphLiveness({
        issues: [
          deadEnd(),
          issue({ id: blockerId, identifier: "BLO-2", title: "Abandoned", status: "cancelled" }),
        ],
        relations: [{ companyId, blockerIssueId: blockerId, blockedIssueId: deadEndId }],
        agents: [agent(), manager],
      });

      expect(findings.map((entry) => entry.state)).toEqual(["blocked_by_cancelled_issue"]);
    });
  });

  describe("uninvokable assignee on a blocker that is itself blocked (BLO-15200)", () => {
    const midId = "mid-1";
    const pausedOwner = agent({ id: "blocker-agent", name: "Paused owner", status: "paused" });

    // source -> blocker (blocked, paused owner) -> mid
    const chain = [
      { companyId, blockerIssueId: blockerId, blockedIssueId: blockedId },
      { companyId, blockerIssueId: midId, blockedIssueId: blockerId },
    ];

    function blockedBlocker() {
      return issue({
        id: blockerId,
        identifier: "BLO-14424",
        title: "Operator-gated unblock work",
        status: "blocked",
        assigneeAgentId: "blocker-agent",
      });
    }

    it("does not escalate while the blocker is still waiting on its own unresolved edge", () => {
      // The storm shape: 53 of the 58 blockers in the 2026-08-18 census carried their
      // own unresolved blockedBy edges, so "assign it to an active owner" could not have
      // helped any of them -- a fresh owner wakes straight back into the same wait.
      const findings = classifyIssueGraphLiveness({
        issues: [
          issue(),
          blockedBlocker(),
          issue({ id: midId, identifier: "BLO-14430", title: "Real upstream work", status: "todo" }),
        ],
        relations: chain,
        agents: [agent(), manager, pausedOwner],
      });

      expect(findings).toEqual([]);
    });

    it("escalates once that edge resolves and the assignee is the thing holding it", () => {
      // Deferred, not discarded. With the upstream edge done the blocker is genuinely
      // dispatchable, so the paused assignee is now the real defect and the rule must
      // fire -- this is what separates the fix from simply muting the invariant.
      const findings = classifyIssueGraphLiveness({
        issues: [
          issue(),
          blockedBlocker(),
          issue({ id: midId, identifier: "BLO-14430", title: "Real upstream work", status: "done" }),
        ],
        relations: chain,
        agents: [agent(), manager, pausedOwner],
      });

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        issueId: blockedId,
        state: "blocked_by_uninvokable_assignee",
        recoveryIssueId: blockerId,
        incidentKey: `harness_liveness:${companyId}:${blockedId}:blocked_by_uninvokable_assignee:${blockerId}`,
      });
    });

    it("still surfaces a real defect further down the chain", () => {
      // Suppression must not swallow the chain walk: the cancelled edge under the
      // blocker is a broken dependency that stays broken no matter who owns anything.
      const findings = classifyIssueGraphLiveness({
        issues: [
          issue(),
          blockedBlocker(),
          issue({ id: midId, identifier: "BLO-14430", title: "Abandoned upstream", status: "cancelled" }),
        ],
        relations: chain,
        agents: [agent(), manager, pausedOwner],
      });

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        state: "blocked_by_cancelled_issue",
        recoveryIssueId: midId,
      });
    });
  });
});
