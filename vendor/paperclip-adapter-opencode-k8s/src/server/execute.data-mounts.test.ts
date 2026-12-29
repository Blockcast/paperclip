import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as k8s from "@kubernetes/client-node";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { getBatchApi, getCoreApi, getSelfPodInfo } from "./k8s-client.js";
import { locateExternalBundle, prepareDataDirs, readVisibleFile } from "./data-mounts.js";
import { execute } from "./execute.js";

/** execute() with the real manifest builder, up to the Job it would create. */

vi.mock("./k8s-client.js", () => ({
  getSelfPodInfo: vi.fn(),
  getBatchApi: vi.fn(),
  getCoreApi: vi.fn(),
  getLogApi: vi.fn(),
  getPvc: vi.fn(),
  createPvc: vi.fn(),
}));

// Only the functions that touch the disk: /paperclip may exist where the tests run.
vi.mock("./data-mounts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./data-mounts.js")>()),
  locateExternalBundle: vi.fn(async (bundle: unknown) => bundle),
  prepareDataDirs: vi.fn().mockResolvedValue(undefined),
  readVisibleFile: vi.fn().mockResolvedValue("Do the work."),
}));

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY = "22222222-2222-4222-8222-222222222222";
const AGENT = "aaaaaaaa-1111-4111-8111-111111111111";
const HOME = `/paperclip/instances/default/workspaces/${AGENT}`;
const INSTRUCTIONS = `/paperclip/instances/default/companies/${COMPANY}/agents/${AGENT}/instructions/AGENTS.md`;
const BUNDLE = `/paperclip/.paperclip/instances/default/companies/${COMPANY}/agents/devops`;

const createNamespacedJob = vi.fn();

function run(config: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return execute({
    runId: "run-1",
    agent: { id: AGENT, companyId: COMPANY, name: "A", adapterType: "opencode_k8s", adapterConfig: config },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task-1", isolation: { isolationMode: "shared" } },
    config,
    context: { paperclipWorkspace: { cwd: HOME } },
    onLog: vi.fn().mockResolvedValue(undefined),
    ...extra,
  } as unknown as AdapterExecutionContext);
}

function createdPod(): k8s.V1PodSpec {
  return createNamespacedJob.mock.calls[0]![0].body.spec.template.spec;
}

describe("execute and the data volume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME = "test-default-sa";
    vi.mocked(getSelfPodInfo).mockResolvedValue({
      namespace: "paperclip",
      image: "paperclip:latest",
      imagePullSecrets: [],
      nodeSelector: {},
      tolerations: [],
      inheritedEnv: {},
      inheritedEnvValueFrom: [],
      inheritedEnvFrom: [],
      pvcClaimName: "paperclip-data",
      dnsConfig: undefined,
      secretVolumes: [],
    });
    createNamespacedJob.mockRejectedValue(new Error("stop here"));
    vi.mocked(getBatchApi).mockReturnValue({
      listNamespacedJob: vi.fn().mockResolvedValue({ items: [] }),
      createNamespacedJob,
    } as never);
    vi.mocked(getCoreApi).mockReturnValue({
      createNamespacedSecret: vi.fn().mockResolvedValue({}),
      deleteNamespacedSecret: vi.fn().mockResolvedValue({}),
    } as never);
  });

  it("creates every mount target first, the database's included, and mounts no volume root", async () => {
    await run({ instructionsFilePath: INSTRUCTIONS });
    const pod = createdPod();
    const subPaths = pod.containers[0]!.volumeMounts!.filter((mount) => mount.name === "data").map((mount) => mount.subPath);
    expect(subPaths).toContain(`.opencode-db/${COMPANY}/${AGENT}/task-1`);
    expect(subPaths).not.toContain(undefined);
    expect([...vi.mocked(prepareDataDirs).mock.calls[0]![0]].sort()).toEqual([...subPaths].sort());
    expect(vi.mocked(readVisibleFile).mock.calls[0]![0]).toBe(INSTRUCTIONS);
  });

  it("mounts an external bundle that is set on the agent", async () => {
    await run({ instructionsBundleMode: "external", instructionsRootPath: BUNDLE, instructionsFilePath: `${BUNDLE}/AGENTS.md` });
    expect(locateExternalBundle).toHaveBeenCalledOnce();
    expect(createdPod().containers[0]!.volumeMounts).toContainEqual({
      name: "data", mountPath: BUNDLE, subPath: BUNDLE.slice("/paperclip/".length),
    });
  });

  it("reads instructions in the company's scratch directory where the server has it", async () => {
    await run({ instructionsRootPath: INSTRUCTIONS.replace("/AGENTS.md", ""), instructionsFilePath: "/paperclip/work/notes/AGENTS.md" });
    expect(vi.mocked(readVisibleFile).mock.calls[0]![0]).toBe(`/paperclip/work/${COMPANY}/notes/AGENTS.md`);
  });

  it("warns about instructions that are not a readable file and still runs", async () => {
    const { readVisibleFile: read } = await vi.importActual<typeof import("./data-mounts.js")>("./data-mounts.js");
    vi.mocked(readVisibleFile).mockImplementationOnce(() => read("/usr/share/doc", [{ subPath: "share", podPath: "share", readOnly: true }], "/usr"));
    const onLog = vi.fn().mockResolvedValue(undefined);
    await run({ instructionsFilePath: INSTRUCTIONS }, { onLog });
    expect(onLog.mock.calls.map(([, line]) => line).join("")).toContain("instructionsFilePath not readable");
    expect(createNamespacedJob).toHaveBeenCalledOnce();
  });

  it("does not follow a bundle's links on the server when the Job mounts another claim", async () => {
    await run(
      { instructionsRootPath: BUNDLE, instructionsFilePath: `${BUNDLE}/AGENTS.md` },
      { executionTarget: { kind: "remote", transport: "k8s", config: { workspaceVolumeClaim: "other" } } },
    );
    expect(locateExternalBundle).not.toHaveBeenCalled();
    expect(createdPod().containers[0]!.volumeMounts!.some((mount) => mount.mountPath === BUNDLE)).toBe(true);
  });

  it("starts in the agent's workspace on the volume when the run has no cwd", async () => {
    await run({}, { context: {} });
    expect(createdPod().containers[0]!.workingDir).toBe(HOME);
  });

  it("reads instructions named by their path in the pod", async () => {
    await run(
      { instructionsFilePath: INSTRUCTIONS.replace("/paperclip/", "/workspace/") },
      { executionTarget: { kind: "remote", transport: "k8s", config: { workspaceMountPath: "/workspace/" } } },
    );
    expect(vi.mocked(readVisibleFile).mock.calls[0]![0]).toBe(INSTRUCTIONS);
    expect(createNamespacedJob).toHaveBeenCalledOnce();
  });

  it.each([
    ["the project checkout", `/paperclip/instances/default/projects/${COMPANY}/project-1/repo`, true],
    ["a checkout that is not the run's own", "/paperclip/checkouts/repo", false],
  ])("without a data claim, starts in %s", async (_label, cwd, readable) => {
    vi.mocked(getSelfPodInfo).mockResolvedValue({ ...(await getSelfPodInfo()), pvcClaimName: null });
    const context = { paperclipWorkspace: { cwd } };
    await run({ agentDbMode: "ephemeral", instructionsFilePath: INSTRUCTIONS }, { context });
    expect(createNamespacedJob).toHaveBeenCalledOnce();
    const inCheckout = run({ agentDbMode: "ephemeral", instructionsFilePath: `${cwd}/AGENTS.md`, instructionsRootPath: INSTRUCTIONS.replace("/AGENTS.md", "") }, { context });
    if (readable) await inCheckout;
    else await expect(inCheckout).rejects.toThrow(/refusing instructions/);
    expect(createNamespacedJob).toHaveBeenCalledTimes(readable ? 2 : 1);
  });

  it.each([
    ["another company's instructions", `/paperclip/instances/default/companies/${OTHER_COMPANY}/agents/${AGENT}/instructions/AGENTS.md`],
    ["server state", "/paperclip/instances/default/.env"],
    ["a file outside the volume", "/proc/self/environ"],
  ])("neither reads %s nor starts a Job", async (_label, instructionsFilePath) => {
    await expect(run({ instructionsFilePath })).rejects.toThrow(/refusing instructions/);
    // The root is the agent's own, the file is not.
    await expect(run({ instructionsRootPath: INSTRUCTIONS.replace("/AGENTS.md", ""), instructionsFilePath })).rejects.toThrow(/refusing instructionsFilePath/);
    expect(readVisibleFile).not.toHaveBeenCalled();
    expect(createNamespacedJob).not.toHaveBeenCalled();
  });

  it("warns about a relative instructions path and still runs", async () => {
    const onLog = vi.fn().mockResolvedValue(undefined);
    await run({ instructionsFilePath: "AGENTS.md", cwd: HOME }, { onLog });
    expect(onLog.mock.calls.map(([, line]) => line).join("")).toContain("not an absolute path: AGENTS.md");
    expect(createNamespacedJob).toHaveBeenCalledOnce();
  });

  it("names tools on the data volume that the pod will not have", async () => {
    const onLog = vi.fn().mockResolvedValue(undefined);
    const PATH = `/paperclip/bin:${HOME}/bin:/paperclip/work/tools:/usr/local/bin:relative:/paperclip/`;
    await run({ env: { PATH }, ponytailPluginPath: "/paperclip/plugins/p.mjs" }, { onLog });
    const lines = onLog.mock.calls.map(([, line]) => line as string).filter((line) => line.includes("not in the pod"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("data volume: /paperclip/plugins/p.mjs, /paperclip/bin, /paperclip/. Use");
    expect(createNamespacedJob).toHaveBeenCalledOnce();

    onLog.mockClear();
    await run({ env: { PATH: `${HOME}/bin:/usr/bin` } }, { onLog });
    expect(onLog.mock.calls.map(([, line]) => line).join("")).not.toContain("not in the pod");
  });

  it("takes the claim and mount path from the environment, not from agent config", async () => {
    const config = { workspaceVolumeClaim: "agent-choice", workspaceMountPath: "/agent-choice" };
    const onLog = vi.fn().mockResolvedValue(undefined);
    await run(config, { onLog, executionTarget: { kind: "remote", transport: "k8s", config: { workspaceVolumeClaim: null } } });
    expect(onLog.mock.calls.map(([, line]) => line).join("")).toContain("workspaceVolumeClaim and workspaceMountPath in the agent's config has no effect");
    const pod = createdPod();
    expect(pod.volumes!.find((volume) => volume.name === "data")?.persistentVolumeClaim?.claimName).toBe("paperclip-data");
    expect(pod.containers[0]!.volumeMounts!.some((mount) => mount.mountPath.startsWith("/agent-choice"))).toBe(false);
  });
});
