import { describe, expect, it, vi } from "vitest";

import {
  ADAPTER_TYPE_LABEL,
  createSweepGate,
  DEFAULT_SWEEP_AGE_FLOOR_SEC,
  deriveOwningJobName,
  LAUNCH_AT_ANNOTATION,
  MANAGED_BY_LABEL,
  MIN_SWEEP_AGE_FLOOR_SEC,
  RUN_ID_LABEL,
  sweepOrphanedRunSecrets,
  type SecretSweepObjectMeta,
} from "./secret-sweep.js";

const NOW = Date.parse("2026-08-22T02:00:00.000Z");
const AGE_FLOOR_MS = DEFAULT_SWEEP_AGE_FLOOR_SEC * 1000;

function secret(
  name: string,
  opts: {
    runId?: string | null;
    ageSec?: number;
    owned?: boolean;
    deleting?: boolean;
    creationTimestamp?: Date | string;
    launchAt?: string;
    /** `null` lists the Secret without one, which no real API server does. */
    resourceVersion?: string | null;
  } = {},
): { metadata: SecretSweepObjectMeta } {
  const labels: Record<string, string> = {
    [MANAGED_BY_LABEL]: "paperclip",
    [ADAPTER_TYPE_LABEL]: "claude_k8s",
  };
  if (opts.runId !== null) labels[RUN_ID_LABEL] = opts.runId ?? "run-abc";
  const metadata: SecretSweepObjectMeta = { name, labels };
  if (opts.resourceVersion !== null) metadata.resourceVersion = opts.resourceVersion ?? "1001";
  if (opts.owned) {
    metadata.ownerReferences = [{ apiVersion: "batch/v1", kind: "Job", name: "ac-x", uid: "u1" }];
  }
  if (opts.deleting) metadata.deletionTimestamp = new Date(NOW);
  if (opts.launchAt !== undefined) metadata.annotations = { [LAUNCH_AT_ANNOTATION]: opts.launchAt };
  metadata.creationTimestamp =
    "creationTimestamp" in opts
      ? opts.creationTimestamp
      : new Date(NOW - (opts.ageSec ?? 3600) * 1000);
  return { metadata };
}

function job(name: string, runId?: string | null): { metadata: SecretSweepObjectMeta } {
  const labels: Record<string, string> = {
    [MANAGED_BY_LABEL]: "paperclip",
    [ADAPTER_TYPE_LABEL]: "claude_k8s",
  };
  if (runId) labels[RUN_ID_LABEL] = runId;
  return { metadata: { name, labels } };
}

/** What the API server returns for a Job that is not there. */
function notFound(): Error & { code: number } {
  return Object.assign(new Error("jobs.batch \"x\" not found"), { code: 404 });
}

/** What the API server returns when a delete's resourceVersion precondition fails. */
function conflict(): Error & { code: number } {
  return Object.assign(
    new Error("Operation cannot be fulfilled on secrets: the object has been modified"),
    { code: 409 },
  );
}

type DeleteReq = {
  name: string;
  namespace: string;
  body?: { preconditions?: { resourceVersion?: string } };
};

function harness(
  secrets: { metadata: SecretSweepObjectMeta }[],
  jobs: { metadata: SecretSweepObjectMeta }[] = [],
  deleteImpl?: (req: DeleteReq) => Promise<unknown>,
  readImpl?: (req: { name: string; namespace: string }) => Promise<unknown>,
) {
  const deleted: string[] = [];
  const logs: { stream: string; message: string }[] = [];
  const listNamespacedSecret = vi.fn(async () => ({ items: secrets }));
  const listNamespacedJob = vi.fn(async () => ({ items: jobs }));
  // Default: agree with the list snapshot, so the pre-delete re-read confirms
  // absence for anything the snapshot did not show.
  const readNamespacedJob = vi.fn(async (req: { name: string; namespace: string }) => {
    if (readImpl) return readImpl(req);
    if (jobs.some((j) => j.metadata.name === req.name)) return {};
    throw notFound();
  });
  const deleteNamespacedSecret = vi.fn(async (req: DeleteReq) => {
    if (deleteImpl) return deleteImpl(req);
    deleted.push(req.name);
    return {};
  });
  return {
    deleted,
    logs,
    secrets,
    listNamespacedSecret,
    listNamespacedJob,
    readNamespacedJob,
    deleteNamespacedSecret,
    opts: {
      namespace: "paperclip",
      coreApi: { listNamespacedSecret, deleteNamespacedSecret },
      batchApi: { listNamespacedJob, readNamespacedJob },
      onLog: (stream: string, message: string) => {
        logs.push({ stream, message });
      },
      ageFloorMs: AGE_FLOOR_MS,
      now: NOW,
    },
  };
}

describe("sweepOrphanedRunSecrets", () => {
  // The two tests named in BLO-21857's Verifying signal.
  it("deletes an ownerless Secret with no matching Job past the age floor", async () => {
    // Simulates a control-plane crash between createNamespacedSecret and the
    // ownerReferences patch: the Secret exists, carries the run-id label, has
    // no owner, and no Job was ever created for it.
    const h = harness([secret("ac-agent-run-abc123-prompt", { runId: "run-abc", ageSec: 3600 })]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual(["ac-agent-run-abc123-prompt"]);
    expect(h.deleted).toEqual(["ac-agent-run-abc123-prompt"]);
    expect(h.deleteNamespacedSecret).toHaveBeenCalledWith({
      name: "ac-agent-run-abc123-prompt",
      namespace: "paperclip",
      body: { preconditions: { resourceVersion: "1001" } },
    });
    expect(h.logs.some((l) => l.stream === "stdout" && l.message.includes("Swept ownerless Secret"))).toBe(true);
  });

  it("does not collect a fresh ownerless Secret inside the age floor", async () => {
    // The normal launch path: Secret created seconds ago, its Job is about to
    // be created. The sweep must never race this.
    const h = harness([secret("ac-agent-run-fresh-prompt", { runId: "run-fresh", ageSec: 5 })]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-fresh-prompt", reason: "too_young" }]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
    // No candidates => the Job list is never even fetched.
    expect(h.listNamespacedJob).not.toHaveBeenCalled();
  });

  // BLO-21857 review follow-up (PR #1459, allyblockcast[bot]): the reviewer's
  // objection was that the age floor did not bound the launch window, so age
  // alone could authorise deleting the Secrets of a launch still in flight. The
  // floor is now sized to that window (DEFAULT_SWEEP_AGE_FLOOR_SEC, 15 min)
  // rather than to the happy path, which is what makes age sufficient. A
  // renewable lease was tried instead and removed: it let a cleanup path abort
  // healthy launches. The second half of the objection — that one Job-list
  // snapshot can be stale by the time the delete runs — is answered by the
  // pre-delete re-read, tested below.
  it("does not collect the Secrets of a launch wedged past the old 120s floor", async () => {
    // A launch stalled in a slow or retrying K8s API call between
    // createNamespacedSecret and createNamespacedJob. Nothing in execute.ts
    // bounds that gap, so this Secret is ownerless with no Job and would have
    // been swept under the previous 120s floor.
    const h = harness([secret("ac-agent-run-slow-prompt", { runId: "run-slow", ageSec: 600 })]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([
      { name: "ac-agent-run-slow-prompt", reason: "too_young" },
    ]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
    // The floor has to actually cover the launch window for that to hold.
    expect(DEFAULT_SWEEP_AGE_FLOOR_SEC).toBeGreaterThanOrEqual(900);
  });

  // BLO-21857 review follow-up (PR #1459, allyblockcast[bot]): the age floor is
  // the *sole* protection for a launch in flight, so config must not be able to
  // set it to nothing. `orphanSecretSweepAgeFloorSec: 0` reaches the sweep as
  // `ageFloorMs: 0`, under which `now - createdMs < 0` is false for every Secret
  // — including the three a live launch wrote seconds ago, whose Job does not
  // exist yet and so fails both Job checks and the pre-delete re-read.
  it("keeps a seconds-old ownerless Secret even when the caller passes ageFloorMs: 0", async () => {
    const h = harness([secret("ac-agent-run-fresh-prompt", { runId: "run-fresh", ageSec: 5 })]);

    const result = await sweepOrphanedRunSecrets({ ...h.opts, ageFloorMs: 0 });

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([
      { name: "ac-agent-run-fresh-prompt", reason: "too_young" },
    ]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
    // Clamped, not defaulted: `?? DEFAULT` would not catch an explicit 0.
    expect(MIN_SWEEP_AGE_FLOOR_SEC).toBeGreaterThanOrEqual(300);
  });

  it("clamps up to the minimum floor, not down to a caller's unsafe value", async () => {
    // Older than the 60s the caller asked for, younger than the enforced floor.
    const h = harness([secret("ac-agent-run-mid-prompt", { runId: "run-mid", ageSec: 120 })]);

    const result = await sweepOrphanedRunSecrets({ ...h.opts, ageFloorMs: 60_000 });

    expect(result.retained).toEqual([{ name: "ac-agent-run-mid-prompt", reason: "too_young" }]);
  });

  // BLO-21857 review follow-up (PR #1459, allyblockcast[bot]): Math.max is
  // NaN-transparent, so `Math.max(MIN, NaN)` is NaN and `now - createdMs < NaN`
  // is false for *every* Secret — the age check is not merely lowered, it is
  // switched off, which is the one outcome the clamp exists to prevent. The
  // execute.ts call site cannot produce NaN (asNumber filters it), but this
  // function is exported with `ageFloorMs?: number`, so the guard must hold
  // without relying on a caller one module away.
  //
  // it.each, not a `for` loop: both values shared one `it`, so a failure named
  // neither and the loop short-circuited — a broken NaN arm meant you never
  // learned whether Infinity had also regressed.
  //
  // `%s`, not `%p`: `%p` is Jest-only and vitest leaves it verbatim, so both
  // cases printed the same literal title and a failure still named neither —
  // the very defect the `for` loop was split up to fix.
  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects %s as a caller floor instead of disarming the age check",
    async (bad) => {
      // Tagged per arm so the fixture in a failure matches the title above it.
      const tag = String(bad).toLowerCase();
      const h = harness([secret(`ac-agent-run-${tag}-prompt`, { runId: `run-${tag}`, ageSec: 5 })]);

      const result = await sweepOrphanedRunSecrets({ ...h.opts, ageFloorMs: bad });

      // Survives because the floor fell back to the default, not because a NaN
      // comparison happened to be false — `reason` distinguishes the two.
      expect(result.swept).toEqual([]);
      expect(result.retained).toEqual([
        { name: `ac-agent-run-${tag}-prompt`, reason: "too_young" },
      ]);
      expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
      // And the rejection is reported: `NaN < x` is false, so a `<` test here
      // would be silently skipped. This assertion is also the ONLY one that
      // fails on the Infinity arm — every other observable reads like correct
      // behaviour there — so it is not incidental to a test about age floors.
      expect(h.logs).toHaveLength(1);
      expect(h.logs[0].message).toContain("age floor overridden");
    },
  );

  it("still honours a caller floor above the minimum", async () => {
    // The clamp is one-directional: it raises an unsafe floor, and must not
    // lower a deliberately conservative one.
    const h = harness([secret("ac-agent-run-conservative-prompt", { runId: "run-c", ageSec: 3600 })]);

    const result = await sweepOrphanedRunSecrets({ ...h.opts, ageFloorMs: 7_200_000 });

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([
      { name: "ac-agent-run-conservative-prompt", reason: "too_young" },
    ]);
  });

  // BLO-21857 review follow-up (PR #1459, allyblockcast[bot]): the clamp log had
  // zero coverage — deleting the whole `onLog` block left this file green, so the
  // one signal an operator gets that their configured floor was overridden could
  // be removed silently. Both halves matter: it must speak on an override, and
  // must stay quiet otherwise, or it is noise on every default sweep.
  it("logs the clamp when a caller floor is raised, and stays silent when it is not", async () => {
    const h = harness([secret("ac-agent-run-mid-prompt", { runId: "run-mid", ageSec: 120 })]);

    await sweepOrphanedRunSecrets({ ...h.opts, ageFloorMs: 60_000 });
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0].stream).toBe("stderr");
    expect(h.logs[0].message).toContain("requested 60000");
    expect(h.logs[0].message).toContain(`${MIN_SWEEP_AGE_FLOOR_SEC * 1000}ms`);

    // Above the minimum, and the default path (ageFloorMs undefined): no clamp
    // happened, so there is nothing to report.
    const quiet = harness([secret("ac-agent-run-c-prompt", { runId: "run-c", ageSec: 120 })]);
    await sweepOrphanedRunSecrets({ ...quiet.opts, ageFloorMs: 7_200_000 });
    await sweepOrphanedRunSecrets({ ...quiet.opts, ageFloorMs: undefined });
    expect(quiet.logs).toEqual([]);
  });

  it("re-reads the Job before deleting, so one created after the list snapshot is honoured", async () => {
    // The cross-replica race: replica A's createNamespacedJob lands between this
    // sweep's Job list and its delete. The snapshot says no Job; the point read
    // says otherwise, and the point read wins.
    const h = harness(
      [secret("ac-agent-run-racy-prompt", { runId: "run-racy", ageSec: 3600 })],
      [],
      undefined,
      async () => ({ metadata: { name: "ac-agent-run-racy" } }),
    );

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-racy-prompt", reason: "unverifiable" }]);
    expect(h.readNamespacedJob).toHaveBeenCalledWith({
      name: "ac-agent-run-racy",
      namespace: "paperclip",
    });
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it("keeps the Secret when the pre-delete re-read fails for any reason but 404", async () => {
    // Throttling, a timeout, an RBAC change. We do not know the Job is gone, and
    // not knowing is not grounds for deleting a credential.
    const h = harness(
      [secret("ac-agent-run-throttled-prompt", { runId: "run-throttled", ageSec: 3600 })],
      [],
      undefined,
      async () => {
        throw Object.assign(new Error("too many requests"), { code: 429 });
      },
    );

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([
      { name: "ac-agent-run-throttled-prompt", reason: "unverifiable" },
    ]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it("retains a run Secret whose name yields no Job to re-read", async () => {
    // No derivable Job name means absence can never be proven, so the snapshot
    // alone must not authorise a delete.
    const h = harness([secret("ac-agent-run-oddname", { runId: "run-odd", ageSec: 3600 })]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-oddname", reason: "unnamed" }]);
    expect(h.readNamespacedJob).not.toHaveBeenCalled();
  });

  it("leaves a Secret alone while a Job with its run-id still exists", async () => {
    // Crash after Job create, before the ownerReferences patch. The Job is
    // still around, so the Secret is retained; it becomes collectable only
    // once ttlSecondsAfterFinished removes the Job.
    const h = harness(
      [secret("ac-agent-run-live-env", { runId: "run-live", ageSec: 3600 })],
      [job("ac-agent-run-live", "run-live")],
    );

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-live-env", reason: "job_exists" }]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it("leaves a Secret alone on the job-name check even when the Job has no run-id label", async () => {
    // sanitizeLabelValue(runId) can yield null, in which case job-manifest
    // omits paperclip.io/run-id from the Job entirely. The name-derived check
    // must still protect the Secret.
    const h = harness(
      [secret("ac-agent-run-nolabel-mcp", { runId: "run-nolabel", ageSec: 3600 })],
      [job("ac-agent-run-nolabel", null)],
    );

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-nolabel-mcp", reason: "job_exists" }]);
  });

  it("never deletes an owned Secret", async () => {
    const h = harness([secret("ac-agent-run-owned-prompt", { owned: true, ageSec: 3600 })]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-owned-prompt", reason: "owned" }]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it("retains an ownerless Secret whose run-id label is empty rather than guessing", async () => {
    const h = harness([secret("ac-agent-run-norunid-prompt", { runId: "", ageSec: 3600 })]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-norunid-prompt", reason: "no_run_id" }]);
  });

  it("treats an unreadable creation timestamp as too young", async () => {
    const h = harness([
      secret("ac-agent-run-badts-prompt", { runId: "run-badts", creationTimestamp: "not-a-date" }),
    ]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-badts-prompt", reason: "too_young" }]);
  });

  // PR #2325 review C1. A retry that adopts an orphan merge-PATCHes it, which
  // keeps the orphan's hours-old creationTimestamp and leaves it ownerless, and
  // its Job does not exist yet -- so creationTimestamp alone would delete a live
  // launch's credentials. The adopt write stamps launch-at; the floor must use it.
  it("keeps an adopted Secret whose creationTimestamp is old but whose launch is fresh", async () => {
    const h = harness([
      secret("ac-agent-run-adopt-prompt", {
        runId: "run-adopt",
        ageSec: 3600,
        launchAt: new Date(NOW - 5_000).toISOString(),
      }),
    ]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.retained).toEqual([{ name: "ac-agent-run-adopt-prompt", reason: "too_young" }]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  // Positive control for the test above: a stale launch-at (the launch crashed
  // again) must not make the Secret immune, or the annotation would trade a
  // deleted credential for a permanent orphan.
  it("still collects an orphan whose launch-at is itself past the floor", async () => {
    const h = harness([
      secret("ac-agent-run-stale-prompt", {
        runId: "run-stale",
        ageSec: 7200,
        launchAt: new Date(NOW - 3_600_000).toISOString(),
      }),
    ]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual(["ac-agent-run-stale-prompt"]);
  });

  it("treats an unreadable launch-at as too young", async () => {
    const h = harness([
      secret("ac-agent-run-badlaunch-prompt", { runId: "run-badlaunch", ageSec: 3600, launchAt: "not-a-date" }),
    ]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.retained).toEqual([{ name: "ac-agent-run-badlaunch-prompt", reason: "too_young" }]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it("skips a Secret already being deleted", async () => {
    const h = harness([
      secret("ac-agent-run-going-prompt", { runId: "run-going", ageSec: 3600, deleting: true }),
    ]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it("sweeps all three run Secrets for one dead run with a single Job list call", async () => {
    const h = harness([
      secret("ac-agent-run-dead-prompt", { runId: "run-dead", ageSec: 3600 }),
      secret("ac-agent-run-dead-env", { runId: "run-dead", ageSec: 3600 }),
      secret("ac-agent-run-dead-mcp", { runId: "run-dead", ageSec: 3600 }),
    ]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toHaveLength(3);
    // A cleanup path must not multiply load on the API server.
    expect(h.listNamespacedJob).toHaveBeenCalledTimes(1);
  });

  // PR #2370 review I1. Check 3 judges age from the list snapshot, so a
  // Secret adopted (merge-PATCHed, launch-at refreshed) by another agent's
  // execute() between the list and the delete looks old, and its Job does not
  // exist yet. The delete must be conditional on the snapshot it was judged on.
  it("makes the delete conditional on the resourceVersion it was judged on", async () => {
    const h = harness([
      secret("ac-agent-run-a-prompt", { runId: "run-a", ageSec: 3600, resourceVersion: "7731" }),
    ]);

    await sweepOrphanedRunSecrets(h.opts);

    expect(h.deleteNamespacedSecret).toHaveBeenCalledTimes(1);
    expect(h.deleteNamespacedSecret.mock.calls[0][0].body).toEqual({
      preconditions: { resourceVersion: "7731" },
    });
  });

  it("keeps a Secret adopted between the list and the delete (precondition 409)", async () => {
    const h = harness(
      [
        secret("ac-agent-run-a-prompt", { runId: "run-a", ageSec: 3600 }),
        secret("ac-agent-run-b-prompt", { runId: "run-b", ageSec: 3600 }),
      ],
      [],
      async (req) => {
        if (req.name === "ac-agent-run-a-prompt") throw conflict();
        return {};
      },
    );

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.retained).toEqual([{ name: "ac-agent-run-a-prompt", reason: "changed" }]);
    expect(result.failed).toEqual([]);
    expect(result.swept).toEqual(["ac-agent-run-b-prompt"]);
    expect(h.logs.some((l) => l.message.includes("changed after the sweep listed it"))).toBe(true);
  });

  it("retains a listed Secret that carries no resourceVersion rather than deleting unconditionally", async () => {
    const h = harness([
      secret("ac-agent-run-a-prompt", { runId: "run-a", ageSec: 3600, resourceVersion: null }),
    ]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([]);
    expect(result.retained).toEqual([{ name: "ac-agent-run-a-prompt", reason: "unverifiable" }]);
    expect(h.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it("records a failed delete without throwing or aborting the sweep", async () => {
    const h = harness(
      [
        secret("ac-agent-run-a-prompt", { runId: "run-a", ageSec: 3600 }),
        secret("ac-agent-run-b-prompt", { runId: "run-b", ageSec: 3600 }),
      ],
      [],
      async (req) => {
        if (req.name === "ac-agent-run-a-prompt") throw new Error("403 forbidden");
        return {};
      },
    );

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.failed).toEqual([{ name: "ac-agent-run-a-prompt", error: "403 forbidden" }]);
    expect(result.swept).toEqual(["ac-agent-run-b-prompt"]);
    expect(h.logs.some((l) => l.stream === "stderr")).toBe(true);
  });

  it.each(["-shared-docs", "-prompt-bundle"])("sweeps an ownerless %s Secret with no Job", async (suffix) => {
    const h = harness([secret(`ac-agent-run-abc${suffix}`)]);

    const result = await sweepOrphanedRunSecrets(h.opts);

    expect(result.swept).toEqual([`ac-agent-run-abc${suffix}`]);
    expect(h.readNamespacedJob).toHaveBeenCalledWith({ name: "ac-agent-run-abc", namespace: "paperclip" });
  });

  it("scopes the Secret query to paperclip-managed claude_k8s run Secrets", async () => {
    const h = harness([]);

    await sweepOrphanedRunSecrets(h.opts);

    expect(h.listNamespacedSecret).toHaveBeenCalledWith({
      namespace: "paperclip",
      labelSelector: `${MANAGED_BY_LABEL}=paperclip,${ADAPTER_TYPE_LABEL}=claude_k8s,${RUN_ID_LABEL}`,
    });
  });
});

describe("deriveOwningJobName", () => {
  it("strips each known run-Secret suffix", () => {
    expect(deriveOwningJobName("ac-agent-run-abc-prompt")).toBe("ac-agent-run-abc");
    expect(deriveOwningJobName("ac-agent-run-abc-env")).toBe("ac-agent-run-abc");
    expect(deriveOwningJobName("ac-agent-run-abc-mcp")).toBe("ac-agent-run-abc");
    expect(deriveOwningJobName("ac-agent-run-abc-shared-docs")).toBe("ac-agent-run-abc");
    expect(deriveOwningJobName("ac-agent-run-abc-prompt-bundle")).toBe("ac-agent-run-abc");
  });

  it("returns null for a name that does not follow the convention", () => {
    expect(deriveOwningJobName("some-other-secret")).toBeNull();
    expect(deriveOwningJobName("-prompt")).toBeNull();
  });
});

describe("createSweepGate", () => {
  it("sweeps on first call and then rate-limits until the interval elapses", async () => {
    const gate = createSweepGate();
    const h = harness([secret("ac-agent-run-x-prompt", { runId: "run-x", ageSec: 3600 })]);
    const intervalMs = 300_000;

    const first = await gate({ ...h.opts, intervalMs, now: NOW });
    expect(first?.swept).toEqual(["ac-agent-run-x-prompt"]);

    const second = await gate({ ...h.opts, intervalMs, now: NOW + intervalMs - 1 });
    expect(second).toBeNull();
    expect(h.listNamespacedSecret).toHaveBeenCalledTimes(1);

    const third = await gate({ ...h.opts, intervalMs, now: NOW + intervalMs });
    expect(third).not.toBeNull();
    expect(h.listNamespacedSecret).toHaveBeenCalledTimes(2);
  });

  it("swallows a listing failure so a run is never failed by cleanup", async () => {
    const gate = createSweepGate();
    const logs: { stream: string; message: string }[] = [];

    const result = await gate({
      namespace: "paperclip",
      coreApi: {
        listNamespacedSecret: async () => {
          throw new Error("apiserver unreachable");
        },
        deleteNamespacedSecret: async () => ({}),
      },
      batchApi: { listNamespacedJob: async () => ({ items: [] }) },
      onLog: (stream, message) => {
        logs.push({ stream, message });
      },
      now: NOW,
    });

    expect(result).toBeNull();
    expect(logs.some((l) => l.stream === "stderr" && l.message.includes("sweep failed (non-fatal)"))).toBe(true);
  });

  // PR #2325 review I1. The log call inside the gate's own catch was unguarded,
  // and execute()'s try around this await has no catch, so a rejecting onLog
  // (it streams to the control plane) aborted a healthy run before its Job.
  it("never throws when onLog itself rejects on the failure path", async () => {
    const gate = createSweepGate();

    const result = await gate({
      namespace: "paperclip",
      coreApi: {
        listNamespacedSecret: async () => {
          throw new Error("apiserver unreachable");
        },
        deleteNamespacedSecret: async () => ({}),
      },
      batchApi: { listNamespacedJob: async () => ({ items: [] }) },
      onLog: async () => {
        throw new Error("log sink gone");
      },
      now: NOW,
    });

    expect(result).toBeNull();
  });

  // A hang is not a rejection, so the catch above cannot cover this. The gate is
  // awaited inside execute()'s per-agent creation mutex, so an unbounded wait
  // here wedges that agent for the process lifetime (PR #1459 review).
  it("abandons a sweep whose listing never settles, rather than hanging the caller", async () => {
    const gate = createSweepGate();
    const logs: { stream: string; message: string }[] = [];
    let settled = false;

    const result = await gate({
      namespace: "paperclip",
      // Never resolves and never rejects — the shape a stuck API call takes.
      coreApi: {
        listNamespacedSecret: () => new Promise(() => {}),
        deleteNamespacedSecret: async () => ({}),
      },
      batchApi: { listNamespacedJob: async () => ({ items: [] }) },
      onLog: (stream, message) => {
        logs.push({ stream, message });
      },
      timeoutMs: 50,
      now: NOW,
    });
    settled = true;

    expect(settled).toBe(true);
    expect(result).toBeNull();
    expect(
      logs.some((l) => l.stream === "stderr" && l.message.includes("timed out after 50ms")),
    ).toBe(true);
  });

  // PR #2370 review I2. The gate's own failure-path log sat outside the race,
  // so a log sink that never settles held execute()'s per-agent mutex exactly
  // as a hung listing would. Rejection alone is covered above; this is the hang.
  it("does not wait on a log sink that never settles after a failed listing", async () => {
    const gate = createSweepGate();
    let logCalls = 0;

    const result = await gate({
      namespace: "paperclip",
      coreApi: {
        listNamespacedSecret: async () => {
          throw new Error("apiserver unreachable");
        },
        deleteNamespacedSecret: async () => ({}),
      },
      batchApi: { listNamespacedJob: async () => ({ items: [] }) },
      onLog: () => {
        logCalls += 1;
        return new Promise<void>(() => {});
      },
      timeoutMs: 60_000,
      now: NOW,
    });

    // Resolving at all is the assertion: awaiting the sink would never return,
    // and vitest's per-test timeout would fail this instead.
    expect(result).toBeNull();
    expect(logCalls).toBe(1);
  });

  it("does not wait on a log sink that never settles after the sweep times out", async () => {
    const gate = createSweepGate();

    const result = await gate({
      namespace: "paperclip",
      coreApi: {
        listNamespacedSecret: () => new Promise(() => {}),
        deleteNamespacedSecret: async () => ({}),
      },
      batchApi: { listNamespacedJob: async () => ({ items: [] }) },
      onLog: () => new Promise<void>(() => {}),
      timeoutMs: 50,
      now: NOW,
    });

    expect(result).toBeNull();
  });

  it("falls back to the default bound rather than disabling it on a non-positive timeout", async () => {
    const gate = createSweepGate();
    const h = harness([secret("ac-agent-run-x-prompt", { runId: "run-x", ageSec: 3600 })]);
    // The listing must cost at least one macrotask, or a 0ms timer loses the
    // race to the mock's microtask resolution and the test passes without the
    // guard. `?? DEFAULT` does not catch an explicit 0 — that is the defect.
    h.listNamespacedSecret.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ items: h.secrets }), 10),
        ) as ReturnType<typeof h.listNamespacedSecret>,
    );

    const result = await gate({ ...h.opts, timeoutMs: 0, now: NOW });

    expect(result?.swept).toEqual(["ac-agent-run-x-prompt"]);
  });
});
