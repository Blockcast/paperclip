import { describe, expect, it, vi } from "vitest";
import {
  maybeSweepOrphanedRunSecrets,
  SWEEP_TIMEOUT_MS,
  sweepOrphanedRunSecrets,
  type SweepOptions,
} from "./secret-sweep.js";

const OLD = new Date(Date.now() - 60 * 60_000);
const secret = (name: string, extra: Record<string, unknown> = {}) => ({
  metadata: { name, resourceVersion: "7", creationTimestamp: OLD, ...extra },
});

async function sweep(items: unknown[], readJob: () => Promise<unknown>) {
  const coreApi = {
    listNamespacedSecret: vi.fn().mockResolvedValue({ items }),
    deleteNamespacedSecret: vi.fn().mockResolvedValue({}),
  };
  const batchApi = { readNamespacedJob: vi.fn(readJob) };
  await sweepOrphanedRunSecrets({
    namespace: "ns",
    coreApi,
    batchApi,
    onLog: vi.fn().mockResolvedValue(undefined),
  } as unknown as SweepOptions);
  return { coreApi, batchApi };
}

const gone = () => Promise.reject(Object.assign(new Error("not found"), { code: 404 }));

describe("sweepOrphanedRunSecrets", () => {
  it("deletes each kind of ownerless run Secret whose Job is gone, only if unchanged", async () => {
    const names = ["job-prompt", "job-env", "job-mcp", "job-shared-docs"];
    const { coreApi, batchApi } = await sweep(names.map((name) => secret(name)), gone);

    expect(coreApi.listNamespacedSecret).toHaveBeenCalledWith({
      namespace: "ns",
      labelSelector: expect.stringContaining("paperclip.io/adapter-type=opencode_k8s"),
    });
    expect(batchApi.readNamespacedJob.mock.calls).toEqual(names.map(() => [{ name: "job", namespace: "ns" }]));
    expect(coreApi.deleteNamespacedSecret.mock.calls).toEqual(
      names.map((name) => [{ name, namespace: "ns", body: { preconditions: { resourceVersion: "7" } } }]),
    );
  });

  it.each([
    ["owned", secret("job-env", { ownerReferences: [{}] })],
    ["being deleted", secret("job-env", { deletionTimestamp: OLD })],
    ["too young", secret("job-env", { creationTimestamp: new Date() })],
    ["of unreadable age", secret("job-env", { creationTimestamp: "nonsense" })],
    ["not named like a run Secret", secret("job-token")],
  ])("keeps a Secret that is %s", async (_why, item) => {
    const { coreApi } = await sweep([item], gone);
    expect(coreApi.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it.each([
    ["exists", () => Promise.resolve({})],
    ["cannot be read", () => Promise.reject(Object.assign(new Error("forbidden"), { code: 403 }))],
  ])("keeps a Secret whose Job %s", async (_why, readJob) => {
    const { coreApi } = await sweep([secret("job-env")], readJob);
    expect(coreApi.deleteNamespacedSecret).not.toHaveBeenCalled();
  });
});

describe("maybeSweepOrphanedRunSecrets", () => {
  it("gives up on a hung API call without failing the run, then waits out the interval", async () => {
    vi.useFakeTimers();
    const coreApi = { listNamespacedSecret: vi.fn(() => new Promise(() => {})) };
    const onLog = vi.fn().mockResolvedValue(undefined);
    const opts = { namespace: "ns", coreApi, onLog } as unknown as SweepOptions;

    const first = maybeSweepOrphanedRunSecrets(opts);
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
    await first;
    await maybeSweepOrphanedRunSecrets(opts);

    expect(coreApi.listNamespacedSecret).toHaveBeenCalledTimes(1);
    // Another namespace is not held back by this one's interval.
    const other = maybeSweepOrphanedRunSecrets({ ...opts, namespace: "other" });
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
    await other;
    expect(coreApi.listNamespacedSecret).toHaveBeenCalledTimes(2);
    expect(onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("timed out"));
    vi.useRealTimers();
  });
});
