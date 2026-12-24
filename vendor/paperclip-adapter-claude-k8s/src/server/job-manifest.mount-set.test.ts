import { beforeAll, describe, expect, it } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { buildJobManifest } from "./job-manifest.js";

/**
 * The exact mounts of the agent container for each isolation descriptor the
 * server sends. A change here changes what almost every agent can reach.
 */
const company = "11111111-1111-4111-8111-111111111111";
const agentId = "22222222-2222-4222-8222-222222222222";
const workspaceId = "33333333-3333-4333-8333-333333333333";
const project = `/paperclip/instances/default/projects/${company}/p1/repo`;
const agentHome = `/paperclip/instances/default/workspaces/${agentId}`;
const isolated = `/paperclip/instances/default/data/k8s-isolation/workspaces/${workspaceId}`;

const descriptors = {
  shared: {
    isolationMode: "shared",
    isolationKey: `agent-shared:${agentId}`,
    workspaceRoot: agentHome,
    homeRoot: agentHome,
    sessionRoot: agentHome,
    cacheRoot: `${agentHome}/.cache`,
    tmpRoot: "/runtime-cache/t/a",
    storage: { workspace: "persistent", home: "persistent", session: "persistent", cache: "persistent" },
  },
  run: {
    isolationMode: "run",
    isolationKey: "run:run-1",
    workspaceRoot: "/runtime-cache/paperclip-runs/run-1/workspace",
    homeRoot: "/runtime-cache/paperclip-runs/run-1/home",
    sessionRoot: "/runtime-cache/paperclip-runs/run-1/session",
    cacheRoot: "/runtime-cache/paperclip-runs/run-1/cache",
    tmpRoot: "/runtime-cache/t/b",
    storage: { workspace: "ephemeral", home: "ephemeral", session: "ephemeral", cache: "ephemeral" },
  },
  workspace: {
    isolationMode: "workspace",
    isolationKey: `workspace:${workspaceId}`,
    workspaceRoot: project,
    homeRoot: `${isolated}/home`,
    sessionRoot: `${isolated}/session`,
    cacheRoot: `/runtime-cache/paperclip-workspaces/${workspaceId}/cache`,
    tmpRoot: "/runtime-cache/t/c",
    storage: { workspace: "persistent", home: "persistent", session: "persistent", cache: "ephemeral" },
  },
};

function mounts(mode: keyof typeof descriptors): string[] {
  const instructions = `/paperclip/instances/default/companies/${company}/agents/${agentId}/instructions`;
  const ctx = {
    runId: "run-1",
    agent: { id: agentId, companyId: company, name: "A", adapterType: "claude_k8s", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null, isolation: descriptors[mode] },
    config: { instructionsRootPath: instructions, instructionsFilePath: `${instructions}/AGENTS.md` },
    context: { paperclipWorkspace: { cwd: mode === "workspace" ? project : agentHome } },
    onLog: async () => {},
  } as unknown as AdapterExecutionContext;
  const { job } = buildJobManifest({
    ctx,
    selfPod: {
      namespace: "paperclip",
      image: "agent:test",
      imagePullSecrets: [],
      nodeSelector: {},
      tolerations: [],
      pvcClaimName: "paperclip-data",
      secretVolumes: [],
      inheritedEnv: {},
      inheritedEnvValueFrom: [],
      inheritedEnvFrom: [],
    } as unknown as Parameters<typeof buildJobManifest>[0]["selfPod"],
  });
  return (job.spec?.template.spec?.containers[0]?.volumeMounts ?? []).map((mount) =>
    `${mount.name} ${mount.readOnly ? "ro" : "rw"} ${mount.mountPath}${mount.subPath ? ` <- ${mount.subPath}` : ""}`
      .replaceAll(company, "CO").replaceAll(agentId, "AGENT").replaceAll(workspaceId, "WS"));
}

describe("agent container mounts per isolation mode", () => {
  beforeAll(() => {
    process.env.PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME = "test-default-sa";
  });

  it("shared", () => expect(mounts("shared")).toMatchInlineSnapshot(`
    [
      "prompt rw /tmp/prompt",
      "runtime-cache rw /runtime-cache",
      "root-overlay rw /paperclip",
      "instance-overlay rw /paperclip/instances/default",
      "data rw /paperclip/.local/lib/paperclip-k8s-runtimes/companies/CO/claude-code <- .local/lib/paperclip-k8s-runtimes/companies/CO/claude-code",
      "data rw /paperclip/instances/default/companies/CO/agents/AGENT <- instances/default/companies/CO/agents/AGENT",
      "data rw /paperclip/instances/default/data/k8s-isolation/CO/AGENT/agent-sharedAGENT/home <- instances/default/data/k8s-isolation/CO/AGENT/agent-sharedAGENT/home",
      "data rw /paperclip/instances/default/data/k8s-isolation/CO/AGENT/agent-sharedAGENT/prompt-cache <- instances/default/data/k8s-isolation/CO/AGENT/agent-sharedAGENT/prompt-cache",
      "data rw /paperclip/instances/default/data/k8s-isolation/pnpm/CO <- instances/default/data/k8s-isolation/pnpm/CO",
      "data rw /paperclip/instances/default/data/run-logs/CO/AGENT/isolated/agent-sharedAGENT <- instances/default/data/run-logs/CO/AGENT/isolated/agent-sharedAGENT",
      "data rw /paperclip/instances/default/workspaces/AGENT <- instances/default/workspaces/AGENT",
      "data rw /paperclip/work <- work/CO",
      "data rw /paperclip/wt <- wt/CO",
      "data ro /paperclip/instances/default/skills/CO <- instances/default/skills/CO",
    ]
  `));
  it("run", () => expect(mounts("run")).toMatchInlineSnapshot(`
    [
      "prompt rw /tmp/prompt",
      "runtime-cache rw /runtime-cache",
      "root-overlay rw /paperclip",
      "instance-overlay rw /paperclip/instances/default",
      "data rw /paperclip/.local/lib/paperclip-k8s-runtimes/companies/CO/claude-code <- .local/lib/paperclip-k8s-runtimes/companies/CO/claude-code",
      "data rw /paperclip/instances/default/companies/CO/agents/AGENT <- instances/default/companies/CO/agents/AGENT",
      "data rw /paperclip/instances/default/data/run-logs/CO/AGENT/isolated/runrun-1 <- instances/default/data/run-logs/CO/AGENT/isolated/runrun-1",
      "data rw /paperclip/work <- work/CO",
      "data rw /paperclip/wt <- wt/CO",
      "data ro /paperclip/instances/default/skills/CO <- instances/default/skills/CO",
    ]
  `));
  it("workspace", () => expect(mounts("workspace")).toMatchInlineSnapshot(`
    [
      "prompt rw /tmp/prompt",
      "runtime-cache rw /runtime-cache",
      "root-overlay rw /paperclip",
      "instance-overlay rw /paperclip/instances/default",
      "data rw /paperclip/.local/lib/paperclip-k8s-runtimes/companies/CO/claude-code <- .local/lib/paperclip-k8s-runtimes/companies/CO/claude-code",
      "data rw /paperclip/instances/default/companies/CO/agents/AGENT <- instances/default/companies/CO/agents/AGENT",
      "data rw /paperclip/instances/default/data/k8s-isolation/pnpm/CO <- instances/default/data/k8s-isolation/pnpm/CO",
      "data rw /paperclip/instances/default/data/k8s-isolation/workspaces/WS/home <- instances/default/data/k8s-isolation/workspaces/WS/home",
      "data rw /paperclip/instances/default/data/k8s-isolation/workspaces/WS/session <- instances/default/data/k8s-isolation/workspaces/WS/session",
      "data rw /paperclip/instances/default/data/run-logs/CO/AGENT/isolated/workspaceWS <- instances/default/data/run-logs/CO/AGENT/isolated/workspaceWS",
      "data rw /paperclip/instances/default/projects/CO/p1/repo <- instances/default/projects/CO/p1/repo",
      "data rw /paperclip/work <- work/CO",
      "data rw /paperclip/wt <- wt/CO",
      "data ro /paperclip/instances/default/skills/CO <- instances/default/skills/CO",
    ]
  `));
});
