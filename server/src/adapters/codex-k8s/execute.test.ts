import { readFileSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { dirname } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

const api = vi.hoisted(() => ({
  calls: [] as string[],
  batch: {
    listNamespacedJob: vi.fn(),
    createNamespacedJob: vi.fn(),
    readNamespacedJob: vi.fn(),
    deleteNamespacedJob: vi.fn(),
  },
  core: {
    createNamespacedSecret: vi.fn(),
    deleteNamespacedSecret: vi.fn(),
    patchNamespacedSecret: vi.fn(),
    listNamespacedSecret: vi.fn(),
    listNamespacedPod: vi.fn(),
  },
  log: vi.fn(),
  review: vi.fn(),
  kubeconfigs: [] as Array<string | undefined>,
}));

vi.mock("./k8s-client.js", () => ({
  getSelfPodInfo: async () => ({
    namespace: "paperclip",
    image: "paperclip:latest",
    imagePullSecrets: [],
    nodeSelector: {},
    tolerations: [],
    inheritedEnv: {},
    inheritedEnvValueFrom: [{ name: "OPENAI_API_KEY", valueFrom: { secretKeyRef: { name: "org", key: "token" } } }],
    inheritedEnvFrom: [],
    pvcClaimName: "paperclip-data",
    dnsConfig: undefined,
    secretVolumes: [],
  }),
  getBatchApi: (kubeconfigPath?: string) => {
    api.kubeconfigs.push(kubeconfigPath);
    return api.batch;
  },
  getCoreApi: () => api.core,
  getAuthzApi: () => ({ createSelfSubjectAccessReview: api.review }),
  getLogApi: () => ({ log: api.log }),
}));

import { execute, tailPodContainerLogs, waitForJobCompletion } from "./execute.js";
import { testEnvironment } from "./test.js";

const output = [
  { type: "thread.started", thread_id: "thread-1" },
  { type: "item.completed", item: { type: "agent_message", text: "done" } },
  { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } },
].map((event) => JSON.stringify(event)).join("\n") + "\n";

const stamped = output.replace(/^(?=.)/gm, "2026-01-01T00:00:00.5Z ");

function context(overrides: Record<string, unknown> = {}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "co-1", name: "A", adapterType: "codex_k8s", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { model: "gpt-6-luna", paperclipRuntimeSkills: [] },
    context: { paperclipWorkspace: { cwd: "/paperclip/ws" } },
    authToken: "run-jwt",
    onLog: async () => {},
    onExternalRuntimeLaunched: async () => {},
    ...overrides,
  } as unknown as AdapterExecutionContext;
}

const secretNames = (mock: typeof api.core.createNamespacedSecret) =>
  mock.mock.calls.map(([request]) => request.body?.metadata?.name ?? request.name).sort();

beforeEach(() => {
  vi.clearAllMocks();
  api.calls.length = 0;
  api.kubeconfigs.length = 0;
  api.batch.listNamespacedJob.mockResolvedValue({ items: [] });
  api.batch.createNamespacedJob.mockImplementation(async ({ body }) => {
    api.calls.push("job");
    return { ...body, metadata: { ...body.metadata, uid: "job-uid" } };
  });
  api.batch.readNamespacedJob.mockResolvedValue({ status: { conditions: [{ type: "Complete", status: "True" }] } });
  api.batch.deleteNamespacedJob.mockResolvedValue({});
  api.core.createNamespacedSecret.mockImplementation(async () => {
    api.calls.push("secret");
    return {};
  });
  api.core.deleteNamespacedSecret.mockResolvedValue({});
  api.core.patchNamespacedSecret.mockResolvedValue({});
  api.core.listNamespacedSecret.mockResolvedValue({ items: [] });
  api.core.listNamespacedPod.mockResolvedValue({
    items: [{
      metadata: { name: "pod-1" },
      spec: { nodeName: "n" },
      status: { phase: "Succeeded", containerStatuses: [{ name: "codex", state: { terminated: { exitCode: 0 } } }] },
    }],
  });
  api.log.mockImplementation(async (_ns, _pod, _container, stream) => {
    stream.end(stamped);
    return new AbortController();
  });
});

describe("codex_k8s execute", () => {
  it("stages Secrets before the Job, owns them by it, and removes everything afterwards", async () => {
    const result = await execute(context());

    expect(result).toMatchObject({ exitCode: 0, errorMessage: null, sessionId: "thread-1", summary: "done", provider: "openai" });
    expect(api.calls).toEqual(["secret", "secret", "job"]);
    const created = secretNames(api.core.createNamespacedSecret);
    expect(created.map((name) => name.replace(/^.*-(env|codex)$/, "$1"))).toEqual(["codex", "env"]);
    const env = api.core.createNamespacedSecret.mock.calls.map(([r]) => r.body).find((b) => b.metadata.name.endsWith("-env"));
    expect(env.stringData.PAPERCLIP_API_KEY).toBe("run-jwt");
    expect(JSON.stringify(api.batch.createNamespacedJob.mock.calls[0]![0])).not.toContain("run-jwt");
    expect(secretNames(api.core.patchNamespacedSecret)).toEqual(created);
    expect(secretNames(api.core.deleteNamespacedSecret)).toEqual(created);
    expect(api.batch.deleteNamespacedJob).toHaveBeenCalledTimes(1);
  });

  it("creates no Job and deletes staged Secrets when a Secret fails", async () => {
    api.core.createNamespacedSecret.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("forbidden"));
    const result = await execute(context());
    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(api.batch.createNamespacedJob).not.toHaveBeenCalled();
    expect(api.core.deleteNamespacedSecret).toHaveBeenCalledTimes(2);
  });

  it("deletes the Secrets when the Job cannot be created", async () => {
    api.batch.createNamespacedJob.mockRejectedValueOnce(new Error("quota"));
    const result = await execute(context());
    expect(result.errorCode).toBe("k8s_job_create_failed");
    expect(api.core.deleteNamespacedSecret).toHaveBeenCalledTimes(2);
  });

  it("tears the Job down when the host does not acknowledge the launch", async () => {
    const result = await execute(context({ onExternalRuntimeLaunched: undefined }));
    expect(result.errorCode).toBe("k8s_job_identity_unacknowledged");
    expect(api.batch.deleteNamespacedJob).toHaveBeenCalledTimes(1);
    expect(api.core.deleteNamespacedSecret).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["inline content", "apiVersion: v1\nkind: Config\n"],
    ["a path", "/etc/hosts"],
  ])("takes cluster credentials only from the environment config (%s)", async (_label, kubeconfig) => {
    const environment = { kind: "remote", transport: "k8s", config: { kubeconfig: null } };
    for (const executionTarget of [undefined, environment]) {
      await execute(context({ config: { kubeconfig, paperclipRuntimeSkills: [] }, executionTarget }));
    }
    expect(api.kubeconfigs.length).toBeGreaterThan(0);
    expect(api.kubeconfigs.every((value) => value === undefined)).toBe(true);
  });

  it("uses the environment's kubeconfig, over anything in adapter config", async () => {
    const content = "apiVersion: v1\nkind: Config\n# from-environment\n";
    await execute(context({
      config: { kubeconfig: "/etc/hosts", paperclipRuntimeSkills: [] },
      executionTarget: { kind: "remote", transport: "k8s", config: { kubeconfig: content } },
    }));
    const used = new Set(api.kubeconfigs);
    expect(used.size).toBe(1);
    expect(readFileSync([...used][0]!, "utf8")).toBe(content.trim());
    rmSync(dirname([...used][0]!), { recursive: true, force: true });
  });

  it("reopens a log follow that ends while the Job is running, without repeating lines", async () => {
    api.batch.readNamespacedJob
      .mockResolvedValueOnce({ status: {} })
      .mockResolvedValue({ status: { conditions: [{ type: "Complete", status: "True" }] } });
    const lines = stamped.split("\n").filter(Boolean);
    let call = 0;
    api.log.mockImplementation(async (_ns, _pod, _container, stream) => {
      call += 1;
      stream.end(`${(call === 1 ? lines.slice(0, 1) : lines).join("\n")}\n`);
      return new AbortController();
    });

    const result = await execute(context());

    expect(result).toMatchObject({ exitCode: 0, errorMessage: null, summary: "done" });
    expect(api.log.mock.calls.length).toBeGreaterThan(1);
    expect(api.log.mock.calls[1]![4]).toMatchObject({ sinceTime: "2026-01-01T00:00:00Z", timestamps: true });
    expect((result.resultJson as { stdout: string }).stdout).toBe(output);
  }, 20_000);

  it("reopens a follow whose response stream fails", async () => {
    const stopSignal = { stopped: false };
    let call = 0;
    api.log.mockImplementation(async (_ns, _pod, _container, stream) => {
      call += 1;
      if (call === 1) {
        const source = new PassThrough();
        source.pipe(stream);
        source.write(stamped.split("\n")[0] + "\n");
        setImmediate(() => source.destroy(new Error("reset")));
      } else {
        stopSignal.stopped = true;
        stream.end(stamped);
      }
      return new AbortController();
    });

    const stdout = await tailPodContainerLogs("ns", "pod-1", "codex", { onLog: async () => {}, stopSignal });

    expect(stdout).toBe(output);
    expect(call).toBeGreaterThan(1);
  }, 20_000);

  it("retries a final log read that is cut short, and says so if it never completes", async () => {
    const warnings: string[] = [];
    api.log.mockImplementation(async (_ns, _pod, _container, stream) => {
      const source = new PassThrough();
      source.pipe(stream);
      source.write(stamped.split("\n")[0] + "\n");
      setImmediate(() => source.destroy(new Error("reset")));
      return new AbortController();
    });

    const stdout = await tailPodContainerLogs("ns", "pod-1", "codex", {
      onLog: async (_stream, chunk) => void warnings.push(chunk),
      stopSignal: { stopped: true },
    });

    expect(api.log).toHaveBeenCalledTimes(3);
    expect(stdout).toBe(output.split("\n")[0] + "\n");
    expect(warnings.join("")).toContain("may be missing");
  }, 20_000);

  it("keeps polling an unreadable Job, and gives up only after a sustained outage", async () => {
    vi.useFakeTimers();
    try {
      api.batch.readNamespacedJob.mockRejectedValue(new Error("down"));
      let settled = false;
      const outcome = waitForJobCompletion("ns", "job", 0).catch((err: Error) => err.message);
      void outcome.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(await outcome).toBe("down");
    } finally {
      vi.useRealTimers();
    }
  });

  it("tests the environment's namespace and claim, as a run would use them", async () => {
    api.review.mockResolvedValue({ status: { allowed: true } });
    await testEnvironment({
      companyId: "co-1",
      adapterType: "codex_k8s",
      config: {},
      executionTarget: { kind: "remote", transport: "k8s", config: { namespace: "agents" } },
    } as never);
    const namespaces = api.review.mock.calls.map(([r]) => r.body.spec.resourceAttributes.namespace);
    expect(new Set(namespaces)).toEqual(new Set(["agents"]));
  });

  it("fails closed when the concurrency guard cannot list Jobs", async () => {
    api.batch.listNamespacedJob.mockRejectedValue(new Error("down"));
    const result = await execute(context());
    expect(result.errorCode).toBe("k8s_concurrency_guard_unreachable");
    expect(api.core.createNamespacedSecret).not.toHaveBeenCalled();
  });

  it("keeps a retained Job but never its Secrets", async () => {
    await execute(context({ config: { retainJobs: true, paperclipRuntimeSkills: [] } }));
    expect(api.batch.deleteNamespacedJob).not.toHaveBeenCalled();
    expect(api.core.deleteNamespacedSecret).toHaveBeenCalledTimes(2);
  });

  it("reattaches to its own Job after a restart and still deletes that Job's Secrets", async () => {
    await execute(context());
    const job = api.batch.createNamespacedJob.mock.calls[0]![0].body;
    vi.clearAllMocks();
    api.batch.listNamespacedJob.mockResolvedValue({ items: [{ ...job, metadata: { ...job.metadata, uid: "job-uid" } }] });

    const result = await execute(context({ externalRuntime: { jobName: job.metadata.name, jobUid: "job-uid" } }));

    expect(result.summary).toBe("done");
    expect(api.batch.createNamespacedJob).not.toHaveBeenCalled();
    expect(secretNames(api.core.deleteNamespacedSecret)).toEqual([`${job.metadata.name}-codex`, `${job.metadata.name}-env`]);
  });
});
