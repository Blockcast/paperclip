import { readFileSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import path, { dirname } from "node:path";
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

// Creating directories is covered in data-mounts.test.ts; here it would touch the
// host's /paperclip.
const volume = vi.hoisted(() => ({ prepare: vi.fn(async (..._args: unknown[]) => {}), files: {} as Record<string, string | Error> }));
vi.mock("./data-mounts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./data-mounts.js")>()),
  prepareDataDirs: volume.prepare,
  readVisibleFile: async (file: string) => {
    const content = volume.files[file] ?? Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    if (content instanceof Error) throw content;
    return content;
  },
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

const WORKSPACE = "/paperclip/instances/default/projects/co-1/project-1/repo";
const AGENT_DIR = "/paperclip/instances/default/companies/co-1/agents/agent-1";

function context(overrides: Record<string, unknown> = {}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "co-1", name: "A", adapterType: "codex_k8s", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { model: "gpt-6-luna", paperclipRuntimeSkills: [] },
    context: { paperclipWorkspace: { cwd: WORKSPACE } },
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
  volume.files = {};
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

  it("warns while the Job is unreadable, then times out with the read error", async () => {
    vi.useFakeTimers();
    try {
      api.batch.readNamespacedJob.mockRejectedValue(new Error("jobs is forbidden"));
      const warnings: string[] = [];
      const outcome = waitForJobCompletion("ns", "job", 12 * 60_000, undefined, async (stream, chunk) => {
        if (stream === "stderr") warnings.push(chunk);
      });
      await vi.advanceTimersByTimeAsync(12 * 60_000);
      expect(await outcome).toEqual({ succeeded: false, timedOut: true, jobGone: false, statusError: "jobs is forbidden" });
      // At once, then every five minutes.
      expect(warnings).toHaveLength(3);
      expect(warnings[0]).toContain("jobs is forbidden");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["finished", { status: { conditions: [{ type: "Complete", status: "True" }] } }, { succeeded: true, timedOut: false }],
    ["killed at its deadline", { status: { conditions: [{ type: "Failed", status: "True", reason: "DeadlineExceeded" }] } }, { succeeded: false, timedOut: true }],
    ["still running", { status: {} }, { succeeded: false, timedOut: true }],
  ])("reads the Job once more at the deadline: %s", async (_label, job, expected) => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      api.batch.readNamespacedJob.mockImplementation(async () => {
        if (Date.now() - start < 60_000) throw new Error("down");
        return job;
      });
      const outcome = waitForJobCompletion("ns", "job", 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await outcome).toEqual({ ...expected, jobGone: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the read error of a run that timed out unread, whatever the pod's exit code", async () => {
    api.batch.readNamespacedJob.mockRejectedValue(new Error("jobs is forbidden"));
    api.core.listNamespacedPod.mockResolvedValue({
      items: [{
        metadata: { name: "pod-1" },
        spec: { nodeName: "n" },
        status: { phase: "Failed", containerStatuses: [{ name: "codex", state: { terminated: { exitCode: 1 } } }] },
      }],
    });
    const result = await execute(context({ config: { timeoutSec: 1, graceSec: 0, paperclipRuntimeSkills: [] } }));
    expect(result).toMatchObject({ timedOut: true, errorCode: "timeout" });
    expect(result.errorMessage).toBe("Timed out after 1s; the Job status could not be read: jobs is forbidden");
  }, 30_000);

  it("stays a timeout when the pod cannot be read either", async () => {
    api.batch.readNamespacedJob.mockRejectedValue(new Error("down"));
    api.core.listNamespacedPod
      .mockResolvedValueOnce({ items: [{ metadata: { name: "pod-1" }, spec: { nodeName: "n" }, status: { phase: "Running" } }] })
      .mockRejectedValue(new Error("down"));
    const result = await execute(context({ config: { timeoutSec: 1, graceSec: 0, paperclipRuntimeSkills: [] } }));
    expect(result).toMatchObject({ timedOut: true, errorMessage: "Timed out after 1s; the Job status could not be read: down" });
  }, 30_000);

  it("does not let a Job read that never answers outlive the deadline", async () => {
    vi.useFakeTimers();
    try {
      api.batch.readNamespacedJob.mockImplementation(() => new Promise(() => {}));
      const outcome = waitForJobCompletion("ns", "job", 60_000);
      await vi.advanceTimersByTimeAsync(80_000);
      expect(await outcome).toMatchObject({ timedOut: true, statusError: "Job status read timed out after 15s" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an evicted pod as evicted, over a stray warning line", async () => {
    api.batch.readNamespacedJob.mockResolvedValue({ status: { conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded" }] } });
    api.log.mockImplementation(async (_ns, _pod, _container, stream) => {
      stream.end("2026-01-01T00:00:00.5Z WARN something harmless\n");
      return new AbortController();
    });
    api.core.listNamespacedPod.mockResolvedValue({
      items: [{
        metadata: { name: "pod-1" },
        spec: { nodeName: "n" },
        status: { phase: "Failed", reason: "Evicted", message: "The node was low on resource: ephemeral-storage." },
      }],
    });
    const result = await execute(context());
    expect(result.errorMessage).toBe("Pod exited: Evicted: The node was low on resource: ephemeral-storage. (exit -1)");
  });

  it.each([
    ["another agent's file", "/paperclip/instances/default/companies/co-1/agents/agent-2/instructions/AGENTS.md"],
    ["another company's file", "/paperclip/instances/default/companies/co-2/agents/agent-1/instructions/AGENTS.md"],
    ["a server file", "/paperclip/.env"],
    ["the server process", "/proc/self/environ"],
    ["traversal", `${AGENT_DIR}/../agent-2/instructions/AGENTS.md`],
  ])("does not put %s into the prompt", async (_label, instructionsFilePath) => {
    volume.files[instructionsFilePath] = "not yours";
    await expect(execute(context({ config: { instructionsFilePath, paperclipRuntimeSkills: [] } }))).rejects.toThrow(
      /refusing instructionsFilePath/,
    );
    const instructionsRootPath = instructionsFilePath;
    await expect(execute(context({
      config: { instructionsRootPath, instructionsBundleMode: "external", paperclipRuntimeSkills: [] },
    }))).rejects.toThrow(/refusing instructionsRootPath/);
    expect(api.core.createNamespacedSecret).not.toHaveBeenCalled();
    expect(api.batch.createNamespacedJob).not.toHaveBeenCalled();
  });

  const sentPrompt = () =>
    (api.core.createNamespacedSecret.mock.calls.map(([r]) => r.body.stringData?.prompt).find(Boolean) as string | undefined) ??
    JSON.stringify(api.batch.createNamespacedJob.mock.calls[0]![0]);
  const sharedDocs = () =>
    api.core.createNamespacedSecret.mock.calls.map(([r]) => r.body).find((b) => b.metadata.name.endsWith("-shared-docs"))?.stringData;

  it("resolves a relative instructions path against the configured cwd", async () => {
    volume.files[`${AGENT_DIR}/instructions/AGENTS.md`] = "Follow these rules. Read docs/a.md";
    volume.files[`${AGENT_DIR}/instructions/docs/a.md`] = "# A";
    await execute(context({ config: { cwd: `${AGENT_DIR}/instructions`, instructionsFilePath: "AGENTS.md", paperclipRuntimeSkills: [] } }));
    expect(sentPrompt()).toContain("Follow these rules.");
    expect(sentPrompt()).toContain(`loaded from ${AGENT_DIR}/instructions/AGENTS.md`);
    expect(sharedDocs()).toEqual({ "doc-0": "# A" });
  });

  it.each([
    ["without a cwd", undefined, "AGENTS.md"],
    ["with a cwd that is not on the volume", "/home/someone/repo", "AGENTS.md"],
    ["that leaves the run's own trees", `${AGENT_DIR}/instructions`, "../../agent-2/instructions/AGENTS.md"],
  ])("runs without a relative instructions path %s, and says so", async (_label, cwd, instructionsFilePath) => {
    volume.files[path.posix.resolve(cwd ?? "/", instructionsFilePath)] = "not yours";
    const warnings: string[] = [];
    const result = await execute(context({
      config: { cwd, instructionsFilePath, paperclipRuntimeSkills: [] },
      onLog: async (stream: string, chunk: string) => void (stream === "stderr" && warnings.push(chunk)),
    }));
    expect(result.exitCode).toBe(0);
    expect(sentPrompt()).not.toContain("not yours");
    expect(warnings.join("")).toContain(`running without instructionsFilePath "${instructionsFilePath}"`);
  });

  it("delivers the docs named by the entry file of a bundle configured by its root only", async () => {
    const instructionsRootPath = `${AGENT_DIR}/instructions`;
    volume.files[`${instructionsRootPath}/AGENTS.md`] = "Read docs/a.md";
    volume.files[`${instructionsRootPath}/ROLE.md`] = "Read docs/b.md";
    volume.files[`${instructionsRootPath}/docs/a.md`] = "# A";
    volume.files[`${instructionsRootPath}/docs/b.md`] = "# B";
    await execute(context({ config: { instructionsRootPath, paperclipRuntimeSkills: [] } }));
    expect(sharedDocs()).toEqual({ "doc-0": "# A" });
    expect(sentPrompt()).not.toContain("agent instructions were loaded from");

    api.core.createNamespacedSecret.mockClear();
    await execute(context({ config: { instructionsRootPath, instructionsEntryFile: "ROLE.md", paperclipRuntimeSkills: [] } }));
    expect(sharedDocs()).toEqual({ "doc-0": "# B" });
  });

  it.each([
    ["missing", `${AGENT_DIR}/instructions`],
    ["another agent's", "/paperclip/instances/default/companies/co-1/agents/agent-2/instructions"],
  ])("runs without shared docs when a root-only bundle is %s, and says so", async (_label, instructionsRootPath) => {
    if (_label !== "missing") volume.files[`${instructionsRootPath}/AGENTS.md`] = "Read docs/a.md";
    const warnings: string[] = [];
    const result = await execute(context({
      config: { instructionsRootPath, paperclipRuntimeSkills: [] },
      onLog: async (stream: string, chunk: string) => void (stream === "stderr" && warnings.push(chunk)),
    }));
    expect(result.exitCode).toBe(0);
    expect(sharedDocs()).toBeUndefined();
    expect(warnings.join("")).toContain("no shared docs");
  });

  it("cleans up when the pod read after completion never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      api.core.listNamespacedPod
        .mockResolvedValueOnce({ items: [{ metadata: { name: "pod-1" }, spec: { nodeName: "n" }, status: { phase: "Running" } }] })
        .mockImplementation(() => new Promise(() => {}));
      let settled = false;
      const outcome = execute(context()).finally(() => (settled = true));
      // Real I/O happens between the timers.
      while (!settled) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await outcome;
      expect(api.batch.deleteNamespacedJob).toHaveBeenCalledTimes(1);
      expect(api.core.deleteNamespacedSecret).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it("fails the run when the instructions file resolves outside the run's own trees", async () => {
    const instructionsFilePath = `${AGENT_DIR}/instructions/AGENTS.md`;
    volume.files[instructionsFilePath] = new Error("codex_k8s: refusing file: it resolves outside");
    await expect(execute(context({ config: { instructionsFilePath, paperclipRuntimeSkills: [] } }))).rejects.toThrow(/resolves outside/);
    expect(api.batch.createNamespacedJob).not.toHaveBeenCalled();
  });

  it("delivers the company docs the instructions name in a Secret, from the run's own trees", async () => {
    const instructionsFilePath = `${AGENT_DIR}/instructions/AGENTS.md`;
    volume.files[instructionsFilePath] = "Read: docs/conventions.md and docs/missing.md";
    volume.files["/paperclip/instances/default/companies/co-1/docs/conventions.md"] = "# Conventions";
    await execute(context({ config: { instructionsFilePath, paperclipRuntimeSkills: [] } }));
    const docs = api.core.createNamespacedSecret.mock.calls.map(([r]) => r.body).find((b) => b.metadata.name.endsWith("-shared-docs"));
    expect(docs.stringData).toEqual({ "doc-0": "# Conventions" });
    const [container] = api.batch.createNamespacedJob.mock.calls[0]![0].body.spec.template.spec.containers;
    expect(container.command[2]).toContain("for __pcdoc in 'docs/conventions.md' 'docs/missing.md'");
  });

  it("creates the mount targets before the Job, on the server's own volume only", async () => {
    await execute(context());
    expect(volume.prepare).toHaveBeenCalledTimes(1);
    const prepared = volume.prepare.mock.calls[0]![0] as Array<{ subPath: string }>;
    expect(prepared.map((mount) => mount.subPath)).toContain("instances/default/projects/co-1/project-1");
    volume.prepare.mockRejectedValueOnce(new Error("refusing data directory"));
    await expect(execute(context())).rejects.toThrow("refusing data directory");
    expect(api.batch.createNamespacedJob).toHaveBeenCalledTimes(1);

    volume.prepare.mockClear();
    const environment = (config: Record<string, unknown>) => ({ executionTarget: { kind: "remote", transport: "k8s", config } });
    await execute(context(environment({ workspaceVolumeClaim: "other" })));
    await execute(context(environment({ namespace: "agents" })));
    expect(volume.prepare).not.toHaveBeenCalled();
  });

  it("takes the claim and mount path from the environment, never from agent config", async () => {
    const config = { workspaceVolumeClaim: "postgres-data", workspaceMountPath: "/x", paperclipRuntimeSkills: [] };
    await execute(context({ config, executionTarget: { kind: "remote", transport: "k8s", config: { workspaceVolumeClaim: null } } }));
    const spec = api.batch.createNamespacedJob.mock.calls[0]![0].body.spec.template.spec;
    expect(JSON.stringify(spec)).not.toContain("postgres-data");
    expect(spec.containers[0].volumeMounts.some((mount: { mountPath: string }) => mount.mountPath.startsWith("/x"))).toBe(false);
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
