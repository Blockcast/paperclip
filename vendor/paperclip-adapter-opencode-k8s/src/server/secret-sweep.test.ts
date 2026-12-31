import { describe, expect, it, vi } from "vitest";
import {
  createRunSecret,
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

it.each([404, 409])("reports a delete that loses a race (%i) as skipped, not failed", async (code) => {
  const onLog = vi.fn().mockResolvedValue(undefined);
  await sweepOrphanedRunSecrets({
    namespace: "ns",
    coreApi: {
      listNamespacedSecret: vi.fn().mockResolvedValue({ items: [secret("job-env")] }),
      deleteNamespacedSecret: vi.fn().mockRejectedValue(Object.assign(new Error("lost"), { code })),
    },
    batchApi: { readNamespacedJob: vi.fn(gone) },
    onLog,
  } as unknown as SweepOptions);
  expect(onLog.mock.calls).toEqual([["stdout", expect.stringContaining("Skipped")]]);
});

describe("createRunSecret", () => {
  const labels = { "paperclip.io/run-id": "run-1", "paperclip.io/adapter-type": "opencode_k8s" };
  const body = { metadata: { name: "job-env", namespace: "ns", labels } };
  const exists = Object.assign(new Error("exists"), { code: 409 });

  it.each([
    ["belongs to another run", { labels: { ...labels, "paperclip.io/run-id": "run-2" } }, gone],
    ["is another adapter's", { labels: { ...labels, "paperclip.io/adapter-type": "claude_k8s" } }, gone],
    ["has an owner", { labels, ownerReferences: [{}] }, gone],
    ["is used by a Job", { labels }, () => Promise.resolve({})],
  ])("leaves an existing Secret that %s", async (_why, metadata, readJob) => {
    const coreApi = {
      createNamespacedSecret: vi.fn().mockRejectedValue(exists),
      readNamespacedSecret: vi.fn().mockResolvedValue({ metadata }),
      deleteNamespacedSecret: vi.fn(),
    };
    await expect(
      createRunSecret(coreApi as never, { readNamespacedJob: vi.fn(readJob) } as never, body, new Map()),
    ).rejects.toBe(exists);
    expect(coreApi.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  const unavailable = Object.assign(new Error("gateway timeout"), { code: 504 });
  const reject = (err: Error) => () => Promise.reject(err);

  it.each([
    ["Secret", reject(unavailable), gone],
    ["Job", () => Promise.resolve({ metadata: { labels } }), reject(unavailable)],
  ])("reports the failed %s read, not the 409, while reclaiming", async (_what, readSecret, readJob) => {
    const coreApi = {
      createNamespacedSecret: vi.fn().mockRejectedValue(exists),
      readNamespacedSecret: vi.fn(readSecret),
      deleteNamespacedSecret: vi.fn(),
    };
    await expect(
      createRunSecret(coreApi as never, { readNamespacedJob: vi.fn(readJob) } as never, body, new Map()),
    ).rejects.toBe(unavailable);
    expect(coreApi.deleteNamespacedSecret).not.toHaveBeenCalled();
  });

  it.each([
    ["the failed Secret read", reject(unavailable), 1],
    ["the reclaim", () => Promise.resolve({ metadata: { labels } }), 2],
  ])("does not wait on a hung Job read after %s, and does not invite a retry", async (_after, readSecret, reads) => {
    vi.useFakeTimers();
    const coreApi = {
      createNamespacedSecret: vi.fn().mockRejectedValue(exists),
      readNamespacedSecret: vi.fn(readSecret),
      deleteNamespacedSecret: vi.fn(),
    };
    const batchApi = { readNamespacedJob: vi.fn(() => new Promise(() => {})) };
    const outcome = expect(
      createRunSecret(coreApi as never, batchApi as never, body, new Map()),
    ).rejects.toMatchObject({ runHasJob: true });
    await vi.advanceTimersByTimeAsync(reads * 15_000);
    await outcome;
    expect(batchApi.readNamespacedJob).toHaveBeenCalledTimes(reads);
    expect(coreApi.deleteNamespacedSecret).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  const leftover = () => Promise.resolve({ metadata: { labels } });

  it.each(["delete", "recreate"])("does not invite a retry when the %s finds another writer (409)", async (step) => {
    const coreApi = {
      createNamespacedSecret: vi.fn().mockRejectedValue(exists),
      readNamespacedSecret: vi.fn(leftover),
      deleteNamespacedSecret: vi.fn(step === "delete" ? reject(exists) : () => Promise.resolve({})),
    };
    await expect(
      createRunSecret(coreApi as never, { readNamespacedJob: vi.fn(gone) } as never, body, new Map()),
    ).rejects.toMatchObject({ code: 409, runHasJob: true });
    expect(coreApi.createNamespacedSecret).toHaveBeenCalledTimes(step === "delete" ? 1 : 2);
  });

  it.each(["create", "read", "delete", "recreate"])("does not wait on a hung Secret %s", async (step) => {
    vi.useFakeTimers();
    const hang = () => new Promise(() => {});
    const coreApi = {
      createNamespacedSecret: vi.fn()
        .mockImplementationOnce(step === "create" ? hang : reject(exists))
        .mockImplementation(hang),
      readNamespacedSecret: vi.fn(step === "read" ? hang : leftover),
      deleteNamespacedSecret: vi.fn(step === "delete" ? hang : () => Promise.resolve({})),
    };
    const outcome = expect(
      createRunSecret(coreApi as never, { readNamespacedJob: vi.fn(gone) } as never, body, new Map()),
    ).rejects.toMatchObject({ message: "Kubernetes API call timed out after 15s" });
    await vi.advanceTimersByTimeAsync(15_000);
    await outcome;
    vi.useRealTimers();
  });

  it.each([
    ["read", reject(Object.assign(new Error("not found"), { code: 404 })), () => Promise.resolve({})],
    ["delete", () => Promise.resolve({ metadata: { labels } }), gone],
  ])("creates the Secret when the leftover is gone by the %s", async (_step, readSecret, deleteSecret) => {
    const coreApi = {
      createNamespacedSecret: vi.fn().mockRejectedValueOnce(exists).mockResolvedValue({ metadata: { uid: "u" } }),
      readNamespacedSecret: vi.fn(readSecret),
      deleteNamespacedSecret: vi.fn(deleteSecret),
    };
    const created = new Map<string, string>();
    await createRunSecret(coreApi as never, { readNamespacedJob: vi.fn(gone) } as never, body, created);
    expect(coreApi.createNamespacedSecret).toHaveBeenCalledTimes(2);
    expect(created.size).toBe(0);
  });

  it("does not record a Secret returned without a uid, which could only be deleted by name", async () => {
    const created = new Map<string, string>();
    const coreApi = { createNamespacedSecret: vi.fn().mockResolvedValue({ metadata: {} }) };
    await createRunSecret(coreApi as never, { readNamespacedJob: vi.fn(gone) } as never, body, created);
    expect(created.size).toBe(0);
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
    // Nor is another cluster or identity using the same namespace name.
    const kubeconfig = maybeSweepOrphanedRunSecrets({ ...opts, kubeconfigPath: "/kube/b" });
    await vi.advanceTimersByTimeAsync(SWEEP_TIMEOUT_MS);
    await kubeconfig;
    expect(coreApi.listNamespacedSecret).toHaveBeenCalledTimes(3);
    expect(onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("timed out"));
    vi.useRealTimers();
  });
});
