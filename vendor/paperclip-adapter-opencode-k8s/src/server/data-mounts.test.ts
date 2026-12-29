import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assertVisiblePath,
  locateExternalBundle,
  prepareDataDirs,
  readVisibleFile,
  resolveExternalBundle,
  type DataMount,
} from "./data-mounts.js";
import { buildJobManifest, type JobBuildInput } from "./job-manifest.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY = "22222222-2222-4222-8222-222222222222";
const AGENT = "aaaaaaaa-1111-4111-8111-111111111111";
const OTHER_AGENT = "bbbbbbbb-1111-4111-8111-111111111111";
const WORKSPACE = "cccccccc-1111-4111-8111-111111111111";
const OTHER_WORKSPACE = "dddddddd-1111-4111-8111-111111111111";
const INSTANCE = "instances/default";
const PROJECT = `${INSTANCE}/projects/${COMPANY}/project-1`;
const REPO = `/paperclip/${PROJECT}/repo`;
const AGENT_DIR = `${INSTANCE}/companies/${COMPANY}/agents/${AGENT}`;
const AGENT_WORKSPACE = `${INSTANCE}/workspaces/${AGENT}`;

const selfPod: JobBuildInput["selfPod"] = {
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
};

const runIsolation = {
  isolationMode: "run",
  isolationKey: "run:run-1",
  workspaceRoot: "/runtime-cache/paperclip-runs/run-1/workspace",
  homeRoot: "/runtime-cache/paperclip-runs/run-1/home",
  sessionRoot: "/runtime-cache/paperclip-runs/run-1/session",
  cacheRoot: "/runtime-cache/paperclip-runs/run-1/cache",
  tmpRoot: "/runtime-cache/t/run-1",
  storage: { workspace: "ephemeral", home: "ephemeral", session: "ephemeral", cache: "ephemeral" },
};
const isolationDir = (id: string) => `${INSTANCE}/data/k8s-isolation/workspaces/${id}`;
const workspaceIsolation = (workspaceRoot: string, id = WORKSPACE) => ({
  isolationMode: "workspace",
  isolationKey: `workspace:${WORKSPACE}`,
  workspaceRoot,
  homeRoot: `/paperclip/${isolationDir(id)}/home`,
  sessionRoot: `/paperclip/${isolationDir(id)}/session`,
  cacheRoot: `/runtime-cache/paperclip-workspaces/${WORKSPACE}/cache`,
  tmpRoot: "/runtime-cache/t/ws-1",
  storage: { workspace: "persistent", home: "persistent", session: "persistent", cache: "ephemeral" },
});

function build(
  input: { cwd?: string | null; isolation?: unknown; config?: Record<string, unknown>; agentConfig?: Record<string, unknown>; session?: Record<string, unknown> } = {},
  extra: Partial<JobBuildInput> = {},
) {
  return buildJobManifest({
    selfPod,
    ctx: {
      runId: "run-1",
      agent: { id: AGENT, companyId: COMPANY, name: "A", adapterType: "opencode_k8s", adapterConfig: input.agentConfig ?? input.config ?? {} },
      runtime: {
        sessionId: null,
        sessionParams: input.session ?? null,
        sessionDisplayId: null,
        taskKey: null,
        isolation: input.isolation ?? { isolationMode: "shared" },
      },
      config: input.config ?? {},
      context: { paperclipWorkspace: { cwd: input.cwd === undefined ? REPO : input.cwd, agentHome: `/paperclip/${AGENT_WORKSPACE}` } },
      onLog: async () => {},
    } as unknown as JobBuildInput["ctx"],
    ...extra,
  });
}

beforeAll(() => {
  process.env.PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME = "test-default-sa";
});

const pod = (result: ReturnType<typeof build>) => result.job.spec!.template.spec!;
const main = (result: ReturnType<typeof build>) => pod(result).containers[0]!;
const env = (result: ReturnType<typeof build>, name: string) => main(result).env!.find((entry) => entry.name === name)?.value;
/** `path mode subPath` for the main container, as the kubelet would see it. */
const dataMounts = (result: ReturnType<typeof build>) =>
  main(result).volumeMounts!
    .filter((mount) => mount.name === "data")
    .map((mount) => `${mount.readOnly ? "ro" : "rw"} ${mount.mountPath} <- ${mount.subPath}`);

const identity = [
  `rw /paperclip/${AGENT_DIR} <- ${AGENT_DIR}`,
  `ro /paperclip/${INSTANCE}/companies/${COMPANY}/docs <- ${INSTANCE}/companies/${COMPANY}/docs`,
];
const RUNTIME = `.local/lib/paperclip-k8s-runtimes/companies/${COMPANY}/opencode`;
const POD_LOGS = `${INSTANCE}/data/run-logs/${COMPANY}/${AGENT}/isolated/opencode`;
const runtime = `rw /paperclip/${RUNTIME} <- ${RUNTIME}`;
const podLogs = `rw /paperclip/${POD_LOGS} <- ${POD_LOGS}`;
const BUNDLE = `.paperclip/${INSTANCE}/companies/${COMPANY}/agents/devops`;
const DB = `.opencode-db/${COMPANY}/${AGENT}/task`;
const bundleConfig = {
  instructionsBundleMode: "external",
  instructionsRootPath: `/paperclip/${BUNDLE}`,
  instructionsFilePath: `/paperclip/${BUNDLE}/AGENTS.md`,
};
const afterProjects = [
  `ro /paperclip/${INSTANCE}/skills/${COMPANY} <- ${INSTANCE}/skills/${COMPANY}`,
  `rw /paperclip/${AGENT_WORKSPACE} <- ${AGENT_WORKSPACE}`,
  `rw /paperclip/work <- work/${COMPANY}`,
  `rw /paperclip/wt <- wt/${COMPANY}`,
];

/** Everything on the volume the run must not see, for reading or writing. */
const PRIVATE_PATHS = [
  ".env",
  ".mcp.json",
  "config.json",
  ".ssh/id_ed25519",
  `${INSTANCE}/.env`,
  `${INSTANCE}/config.json`,
  `${INSTANCE}/db/base`,
  `${INSTANCE}/secrets/master.key`,
  `${INSTANCE}/data/backups/dump.sql`,
  `${INSTANCE}/data/run-logs/${COMPANY}/${AGENT}/run-1.ndjson`,
  `${INSTANCE}/data/run-logs/${OTHER_COMPANY}/${OTHER_AGENT}/run-1.ndjson`,
  `${INSTANCE}/data/k8s-isolation/workspaces/${OTHER_WORKSPACE}/session/xdg/data/opencode/auth.json`,
  `${INSTANCE}/companies/${COMPANY}/agents/${OTHER_AGENT}/instructions/AGENTS.md`,
  `${INSTANCE}/data/run-logs/${COMPANY}/${OTHER_AGENT}/isolated/opencode/run-1.pod.ndjson`,
  `.opencode-db/${COMPANY}/${OTHER_AGENT}/task/opencode.db`,
  `.opencode-db/${COMPANY}/${AGENT}/other-task/opencode.db`,
  `.opencode-db/${OTHER_COMPANY}/${OTHER_AGENT}/task/opencode.db`,
  ".codex/auth.json",
  ".kube/config",
  ".local/lib/paperclip-k8s-runtimes/opencode/1.19.6/node_modules/.bin/opencode",
  `.local/lib/paperclip-k8s-runtimes/companies/${OTHER_COMPANY}/opencode/1.19.6/node_modules/.bin/opencode`,
  `.paperclip/instances/default/companies/${COMPANY}/agents/ceo/AGENTS.md`,
  ".paperclip/instances/default/companies/Other/agents/devops/AGENTS.md",
  `${INSTANCE}/companies/${OTHER_COMPANY}/agents/${OTHER_AGENT}/instructions/AGENTS.md`,
  `${INSTANCE}/companies/${OTHER_COMPANY}/docs/secret.md`,
  `${INSTANCE}/projects/${OTHER_COMPANY}/project-1/repo/README.md`,
  `${INSTANCE}/skills/${OTHER_COMPANY}/s/SKILL.md`,
  `${INSTANCE}/workspaces/${OTHER_AGENT}/notes.md`,
  `work/${OTHER_COMPANY}/x`,
  `wt/${OTHER_COMPANY}/x`,
  "work/unscoped",
];

const scenarios: Record<string, () => ReturnType<typeof build>> = {
  shared: () => build(),
  "shared, no project": () => build({ cwd: `/paperclip/${AGENT_WORKSPACE}` }),
  "run, cloning": () => build({ isolation: runIsolation }),
  "run, no project": () => build({ cwd: `/paperclip/${INSTANCE}/empty-workspaces/${AGENT}`, isolation: runIsolation }),
  "run, in a provisioned worktree": () =>
    build({ cwd: `${REPO}/.paperclip/worktrees/b`, isolation: { ...runIsolation, workspaceRoot: `${REPO}/.paperclip/worktrees/b` } }),
  workspace: () => build({ cwd: `${REPO}/.paperclip/worktrees/b`, isolation: workspaceIsolation(`${REPO}/.paperclip/worktrees/b`) }),
  "custom mount path": () => build({}, { workspaceMountPath: "/workspace" }),
  "external bundle": () => build({ isolation: runIsolation, config: bundleConfig }),
  "database on the volume": () => build({}, { agentDbWorkspaceSubPath: DB }),
  "another claim": () => build({}, { workspaceVolumeClaim: "other-claim" }),
};

describe("opencode_k8s data volume mounts", () => {
  it.each(Object.keys(scenarios))("exposes only the run's own trees: %s", (name) => {
    const spec = pod(scenarios[name]!());
    const claims = new Set(spec.volumes!.filter((volume) => volume.persistentVolumeClaim).map((volume) => volume.name));
    expect(claims.size).toBe(1);
    const mounts = [...spec.initContainers!, ...spec.containers]
      .flatMap((container) => container.volumeMounts ?? [])
      .filter((mount) => claims.has(mount.name));
    expect(mounts.length).toBeGreaterThan(0);
    for (const { subPath } of mounts) {
      // No subPath is the volume root, for init containers too.
      expect(subPath).toBeTruthy();
      expect(path.posix.normalize(subPath!)).toBe(subPath);
      for (const hidden of PRIVATE_PATHS) {
        expect(hidden === subPath || hidden.startsWith(`${subPath}/`), `${subPath} exposes ${hidden}`).toBe(false);
      }
    }
  });

  it("shared: the project and the agent's own directories, with a persistent HOME", () => {
    const result = scenarios.shared!();
    expect(dataMounts(result)).toEqual([runtime, ...identity, podLogs, `rw /paperclip/${PROJECT} <- ${PROJECT}`, ...afterProjects]);
    expect(main(result).workingDir).toBe(REPO);
    expect(env(result, "HOME")).toBe(`/paperclip/${AGENT_WORKSPACE}`);
  });

  it("run: reads the source checkout and works in its own clone", () => {
    const result = scenarios["run, cloning"]!();
    expect(dataMounts(result)).toEqual([runtime, ...identity, podLogs, `ro /paperclip/${PROJECT} <- ${PROJECT}`, ...afterProjects]);
    // Not the checkout: the runtime cannot create a missing workingDir on a read-only mount.
    expect(main(result).workingDir).toBe(`/paperclip/${PROJECT}`);
    expect(main(result).command![2]).toContain(`git clone --shared --no-checkout -- '${REPO}'`);
  });

  it("run: a provisioned worktree is writable, together with the .git it shares", () => {
    const result = scenarios["run, in a provisioned worktree"]!();
    expect(dataMounts(result)).toContain(`rw /paperclip/${PROJECT} <- ${PROJECT}`);
    expect(main(result).workingDir).toBe(`${REPO}/.paperclip/worktrees/b`);
  });

  it("workspace: adds this execution workspace's HOME and session, where a session resumes", () => {
    const cwd = `${REPO}/.paperclip/worktrees/b`;
    const result = build({ cwd, isolation: workspaceIsolation(cwd), session: { sessionId: "thread-1", cwd } });
    expect(dataMounts(result)).toEqual([
      runtime,
      ...identity,
      `rw /paperclip/${isolationDir(WORKSPACE)}/home <- ${isolationDir(WORKSPACE)}/home`,
      `rw /paperclip/${isolationDir(WORKSPACE)}/session <- ${isolationDir(WORKSPACE)}/session`,
      podLogs,
      `rw /paperclip/${PROJECT} <- ${PROJECT}`,
      ...afterProjects,
    ]);
    expect(env(result, "XDG_DATA_HOME")).toBe(`/paperclip/${isolationDir(WORKSPACE)}/session/xdg/data`);
    expect(result.opencodeArgs.join(" ")).toContain("--session thread-1");
  });

  it("custom mount path: the same trees there and at the paths the server uses", () => {
    const result = scenarios["custom mount path"]!();
    const all = dataMounts(result);
    expect(all.filter((line) => line.includes(" /workspace/")).map((line) => line.replace("/workspace/", "/paperclip/"))).toEqual(
      all.filter((line) => line.includes(" /paperclip/")),
    );
    expect(env(result, "HOME")).toBe(`/workspace/${AGENT_WORKSPACE}`);
    expect(main(result).workingDir).toBe(REPO);
  });

  it("another claim: starts in the mount and creates the checkout path itself", () => {
    const result = scenarios["another claim"]!();
    expect(main(result).workingDir).toBe(`/paperclip/${PROJECT}`);
    expect(main(result).command![2]).toContain(`{ mkdir -p '${REPO}' && cd '${REPO}'; }`);
  });

  it("mounts parents before children, so nothing hides a data mount", () => {
    for (const scenario of Object.values(scenarios)) {
      const seen: string[] = [];
      for (const { mountPath } of main(scenario()).volumeMounts!) {
        expect(seen.filter((earlier) => earlier === mountPath || earlier.startsWith(`${mountPath}/`))).toEqual([]);
        seen.push(mountPath);
      }
    }
  });

  it("hands kubelet-created directories to uid 1000 before anything else runs", () => {
    const init = pod(scenarios["database on the volume"]!()).initContainers![0]!;
    expect(init).toMatchObject({
      name: "own-data-dirs",
      image: "busybox:1.36",
      securityContext: { runAsUser: 0, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], add: ["CHOWN"] } },
    });
    expect(init.env).toBeUndefined();
    expect(init.volumeMounts!.map((mount) => mount.subPath).sort()).toEqual(
      main(scenarios["database on the volume"]!()).volumeMounts!.filter((mount) => mount.name === "data").map((mount) => mount.subPath).sort(),
    );
    const root = mkdtempSync(path.join(tmpdir(), "own-data-dirs-"));
    try {
      // `chown` is stubbed: the test does not run as root.
      writeFileSync(path.join(root, "chown"), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
      writeFileSync(path.join(root, "stat"), '#!/bin/sh\ncase "$3" in /data/1) echo 0 ;; *) echo 1000 ;; esac\n', { mode: 0o755 });
      const run = spawnSync(init.command![0]!, init.command!.slice(1), { env: { PATH: `${root}:${process.env.PATH}` }, encoding: "utf8" });
      expect([run.status, run.stdout]).toEqual([0, "1000:1000 /data/1\n"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["the volume root", "/paperclip"],
    ["the volume root with a slash", "/paperclip/"],
    ["the instance root", `/paperclip/${INSTANCE}`],
    ["another company's project", `/paperclip/${INSTANCE}/projects/${OTHER_COMPANY}/project-1/repo`],
    ["the company's projects as a whole", `/paperclip/${INSTANCE}/projects/${COMPANY}`],
    ["traversal out of the project", `${REPO}/../../../${OTHER_COMPANY}/project-1`],
    ["another agent's home", `/paperclip/${INSTANCE}/workspaces/${OTHER_AGENT}`],
    ["another agent's directory", `/paperclip/${INSTANCE}/companies/${COMPANY}/agents/${OTHER_AGENT}`],
    ["the company directory", `/paperclip/${INSTANCE}/companies/${COMPANY}`],
    ["another instance", `/paperclip/instances/staging/projects/${COMPANY}/project-1`],
    ["an unknown directory on the volume", "/paperclip/repos/thing"],
    ["a company id used as a prefix", `/paperclip/${INSTANCE}/projects/${COMPANY}-x/project-1`],
    ["server state", `/paperclip/${INSTANCE}/secrets`],
  ])("refuses a workspace at %s", (_label, cwd) => {
    expect(() => build({ cwd })).toThrow(/refusing workspace path/);
    expect(() => build({ cwd: null, config: { cwd } })).toThrow(/refusing workspace path/);
    expect(() => build({ cwd, isolation: runIsolation })).toThrow(/refusing workspace path/);
    expect(() => build({ isolation: { ...runIsolation, workspaceRoot: cwd } })).toThrow(/refusing/);
    expect(() => build({ isolation: workspaceIsolation(cwd) })).toThrow(/refusing/);
    expect(() => build({ isolation: { ...workspaceIsolation(REPO), sessionRoot: cwd } })).toThrow(/refusing isolation sessionRoot/);
  });

  it("refuses the same workspaces under a custom mount path", () => {
    for (const cwd of ["/workspace", `/workspace/${INSTANCE}/projects/${OTHER_COMPANY}/p`, "/paperclip"]) {
      expect(() => build({ cwd }, { workspaceMountPath: "/workspace" })).toThrow(/refusing workspace path/);
    }
    for (const workspaceMountPath of ["/", "relative", "/a/../b", "/a/"]) {
      expect(() => build({}, { workspaceMountPath })).toThrow(/refusing workspaceMountPath/);
    }
  });

  it("refuses isolation roots of another execution workspace", () => {
    expect(() => build({ isolation: workspaceIsolation(REPO, OTHER_WORKSPACE) })).toThrow(/refusing isolation homeRoot/);
  });

  it("refuses isolation roots taken from agent config", () => {
    const isolation = { isolationMode: "isolated", isolationKey: `workspace:${WORKSPACE}`, homeRoot: `/paperclip/${isolationDir(WORKSPACE)}/home` };
    const ctx = { ...({ config: { isolation } } as const) };
    expect(() => buildJobManifest({
      selfPod,
      ctx: {
        runId: "run-1",
        agent: { id: AGENT, companyId: COMPANY, name: "A" },
        runtime: {},
        context: {},
        onLog: async () => {},
        ...ctx,
      } as unknown as JobBuildInput["ctx"],
    })).toThrow(/refusing isolation homeRoot/);
  });

  it("installs OpenCode in the company's own directory, and mounts none for the image's binary", () => {
    expect(main(scenarios.shared!()).command![2]).toContain(`__poroot='/paperclip/${RUNTIME}'`);
    expect(dataMounts(build({ config: { opencodeVersion: "image" } })).join()).not.toContain(".local/lib");
  });

  it("writes the pod log where the server looks for it, not in the server's own run-log directory", () => {
    const result = scenarios.shared!();
    expect(result.podLogPath).toBe(`/paperclip/${POD_LOGS}/run-1.pod.ndjson`);
    expect(main(result).command![2]).toContain(`tee -a '/paperclip/${POD_LOGS}/run-1.pod.ndjson'`);
  });

  it.each([
    ["on the volume", { agentDbWorkspaceSubPath: DB }, { name: "data", mountPath: "/opencode-db", subPath: DB }],
    ["on its own claim", { agentDbClaimName: "opencode-db-a" }, { name: "opencode-db", mountPath: "/opencode-db" }],
    ["in the pod", { agentDbClaimName: null }, { name: "opencode-db", mountPath: "/opencode-db" }],
  ] as const)("keeps the database %s", (_label, extra, mount) => {
    const result = build({}, extra);
    expect(main(result).volumeMounts!.filter((entry) => entry.mountPath === "/opencode-db")).toEqual([mount]);
    expect(env(result, "OPENCODE_DB")).toBe("/opencode-db/opencode.db");
    const owned = pod(result).initContainers![0]!.volumeMounts!.map((entry) => entry.subPath);
    expect(owned.includes(DB)).toBe("agentDbWorkspaceSubPath" in extra);
  });

  it("external bundle: only that directory, and its company docs read-only", () => {
    const result = scenarios["external bundle"]!();
    const docs = `.paperclip/instances/default/companies/${COMPANY}/docs`;
    expect(dataMounts(result).filter((line) => line.includes(".paperclip/"))).toEqual([
      `rw /paperclip/${BUNDLE} <- ${BUNDLE}`,
      `ro /paperclip/${docs} <- ${docs}`,
    ]);
    expect(env(result, "AGENT_HOME")).toBe(`/paperclip/${BUNDLE}`);
  });

  it.each([
    ["is not set on the agent", bundleConfig, {}],
    ["differs from the agent's own", bundleConfig, { ...bundleConfig, instructionsRootPath: `/paperclip/.paperclip/instances/default/companies/${COMPANY}/agents/ceo` }],
    ["is the volume root", { instructionsRootPath: "/paperclip" }, null],
    ["traverses", { instructionsRootPath: `/paperclip/${BUNDLE}/../../../Other/agents/x` }, null],
    ["is a company's directory", { instructionsRootPath: `/paperclip/.paperclip/instances/default/companies/${COMPANY}` }, null],
    ["is another company's managed directory", { instructionsRootPath: `/paperclip/${INSTANCE}/companies/${OTHER_COMPANY}/agents/${OTHER_AGENT}` }, null],
    ["is another company's, under the legacy root", { instructionsRootPath: `/paperclip/.paperclip/${INSTANCE}/companies/${OTHER_COMPANY}/agents/${OTHER_AGENT}` }, null],
    ["is server state", { instructionsFilePath: `/paperclip/${INSTANCE}/.env` }, null],
    ["is off the volume", { instructionsRootPath: "/etc" }, null],
  ])("refuses an instructions root that %s", (_label, config, agentConfig) => {
    expect(() => build({ config, agentConfig: agentConfig ?? config })).toThrow(/refusing instructionsRootPath/);
  });

  it.each([
    ["the company's docs", `${INSTANCE}/companies/${COMPANY}/docs`],
    ["the company's skills", `${INSTANCE}/skills/${COMPANY}/shared`],
  ])("reads instructions from %s without another mount", (_label, dir) => {
    const result = build({ config: { instructionsFilePath: `/paperclip/${dir}/AGENTS.md` } });
    expect(dataMounts(result)).toEqual(dataMounts(scenarios.shared!()));
    expect(() => assertVisiblePath("p", `/paperclip/${dir}/AGENTS.md`, result.dataMounts, "/paperclip")).not.toThrow();
  });

  it("mounts another project of the company read-only when the instructions are in it", () => {
    const tree = `${INSTANCE}/projects/${COMPANY}/project-2`;
    const config = { instructionsFilePath: `/paperclip/${tree}/repo/AGENTS.md` };
    const added = dataMounts(build({ config })).filter((line) => !dataMounts(scenarios.shared!()).includes(line));
    expect(added).toEqual([`ro /paperclip/${tree} <- ${tree}`]);
    expect(() => build({ config: { instructionsFilePath: `/paperclip/${INSTANCE}/projects/${OTHER_COMPANY}/p/AGENTS.md` } })).toThrow(/refusing instructionsRootPath/);
  });

  it("says what to change when a worktree is not in its project's checkout", () => {
    expect(() => build({ cwd: `/paperclip/${INSTANCE}/worktrees/b` })).toThrow(/refusing workspace path .*Remove workspaceStrategy.worktreeParentDir/);
    expect(() => build({ cwd: `/paperclip/${INSTANCE}/projects/${OTHER_COMPANY}/p/repo` })).toThrow(/refusing workspace path .*not in this agent's own workspace/);
  });

  it("does not let agent config start the privileged Docker sidecar", () => {
    expect(() => build({ config: { enableDocker: true } })).toThrow(/refusing enableDocker/);
    process.env.PAPERCLIP_OPENCODE_K8S_ALLOW_DOCKER = "true";
    try {
      expect(pod(build({ config: { enableDocker: true } })).initContainers!.map((container) => container.name)).toContain("dind");
    } finally {
      delete process.env.PAPERCLIP_OPENCODE_K8S_ALLOW_DOCKER;
    }
  });
});

describe("reading and preparing the volume in the server process", () => {
  let root = "";
  const mounts: DataMount[] = [
    { subPath: "own", podPath: "own", readOnly: false },
    { subPath: `work/${COMPANY}`, podPath: "work", readOnly: false },
  ];
  const targets = mounts.map((mount) => mount.subPath);
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-data-")));
    mkdirSync(path.join(root, "own"));
    mkdirSync(path.join(root, "foreign"));
    writeFileSync(path.join(root, "foreign", "secret.md"), "secret");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reads a file inside a mount", async () => {
    writeFileSync(path.join(root, "own", "AGENTS.md"), "hello");
    expect(await readVisibleFile(path.join(root, "own", "AGENTS.md"), mounts, root)).toBe("hello");
  });

  it("does not follow a planted link out of the run's own trees", async () => {
    symlinkSync(path.join(root, "foreign", "secret.md"), path.join(root, "own", "file.md"));
    symlinkSync(path.join(root, "foreign"), path.join(root, "own", "docs"));
    symlinkSync("/proc/self/environ", path.join(root, "own", "environ"));
    for (const file of ["file.md", "docs/secret.md", "environ"]) {
      await expect(readVisibleFile(path.join(root, "own", file), mounts, root)).rejects.toThrow(/resolves outside/);
    }
    await expect(readVisibleFile(path.join(root, "foreign", "secret.md"), mounts, root)).rejects.toThrow(/resolves outside/);
  });

  const locate = (name: string = COMPANY) => {
    const subPath = `.paperclip/instances/default/companies/${name}/agents/devops`;
    const config = { instructionsRootPath: `/paperclip/${subPath}` };
    const bundle = resolveExternalBundle({
      config, agentConfig: config, companyId: COMPANY, agentId: AGENT, instanceId: "default", mountRoot: "/paperclip",
    })!;
    return locateExternalBundle(bundle, COMPANY, root);
  };

  it("mounts the real directory of a bundle reached through a link, at the configured path", async () => {
    mkdirSync(path.join(root, `instances/default/companies/${COMPANY}/agents/devops`), { recursive: true });
    mkdirSync(path.join(root, `instances/default/companies/${COMPANY}/docs`));
    symlinkSync(".", path.join(root, ".paperclip"));
    expect(await locate()).toEqual({
      subPath: `instances/default/companies/${COMPANY}/agents/devops`,
      podPath: `.paperclip/instances/default/companies/${COMPANY}/agents/devops`,
      docsSubPath: `instances/default/companies/${COMPANY}/docs`,
      docsPodPath: `.paperclip/instances/default/companies/${COMPANY}/docs`,
    });
  });

  it("refuses a bundle that links to another tree, and skips docs that are missing or do", async () => {
    const companies = path.join(root, ".paperclip/instances/default/companies");
    mkdirSync(path.join(companies, `${COMPANY}/agents/devops`), { recursive: true });
    expect((await locate()).docsSubPath).toBeNull();
    symlinkSync(path.join(root, "foreign"), path.join(companies, `${COMPANY}/docs`));
    expect((await locate()).docsSubPath).toBeNull();
    rmSync(path.join(companies, COMPANY, "agents/devops"), { recursive: true });
    symlinkSync(path.join(root, "foreign"), path.join(companies, COMPANY, "agents/devops"));
    await expect(locate()).rejects.toThrow(/refusing instructionsRootPath/);
    expect(() => locate("Acme")).toThrow(/refusing instructionsRootPath/);
  });

  it("does not hang on a planted FIFO", async () => {
    expect(spawnSync("mkfifo", [path.join(root, "own", "pipe")]).status).toBe(0);
    await expect(readVisibleFile(path.join(root, "own", "pipe"), mounts, root)).rejects.toThrow(/not a regular file/);
  });

  it("checks a configured path without touching the disk", () => {
    expect(() => assertVisiblePath("p", "/paperclip/own/AGENTS.md", mounts, "/paperclip")).not.toThrow();
    for (const file of ["/paperclip/foreign/x.md", "/paperclip/own-x/x.md", "/paperclip/own/../foreign/x.md", "/etc/passwd", "AGENTS.md"]) {
      expect(() => assertVisiblePath("p", file, mounts, "/paperclip")).toThrow(/refusing p/);
    }
  });

  it("creates missing targets and refuses a link on the way to one", async () => {
    await prepareDataDirs(targets, root);
    expect(statSync(path.join(root, "work", COMPANY)).isDirectory()).toBe(true);
    rmSync(path.join(root, "work"), { recursive: true });
    symlinkSync(path.join(root, "foreign"), path.join(root, "work"));
    await expect(prepareDataDirs(targets, root)).rejects.toThrow(/link or a file/);
    expect(readdirSync(path.join(root, "foreign"))).toEqual(["secret.md"]);
  });
});
