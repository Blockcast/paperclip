import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertVisiblePath, prepareDataDirs, readVisibleFile, type DataMount } from "./data-mounts.js";
import { buildJobManifest, type JobBuildInput } from "./job-manifest.js";
import { collectSharedDocs } from "./shared-doc-overlay.js";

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
  input: { cwd?: string | null; isolation?: unknown; config?: Record<string, unknown>; session?: Record<string, unknown> } = {},
  extra: Partial<JobBuildInput> = {},
) {
  return buildJobManifest({
    providerConfig: { toml: "", notes: [] },
    selfPod,
    ctx: {
      runId: "run-1",
      agent: { id: AGENT, companyId: COMPANY, name: "A", adapterType: "codex_k8s", adapterConfig: {} },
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
  `${INSTANCE}/data/k8s-isolation/workspaces/${OTHER_WORKSPACE}/session/codex-home/sessions/x.jsonl`,
  `${INSTANCE}/companies/${COMPANY}/agents/${OTHER_AGENT}/instructions/AGENTS.md`,
  `${INSTANCE}/companies/${COMPANY}/agents/${OTHER_AGENT}/codex-k8s-home/sessions/x.jsonl`,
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
  "another claim": () => build({}, { workspaceVolumeClaim: "other-claim" }),
};

describe("codex_k8s data volume mounts", () => {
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

  it("shared: the project and the agent's own directories, with a persistent HOME and CODEX_HOME", () => {
    const result = scenarios.shared!();
    expect(dataMounts(result)).toEqual([...identity, `rw /paperclip/${PROJECT} <- ${PROJECT}`, ...afterProjects]);
    expect(main(result).workingDir).toBe(REPO);
    expect(result.codexHome).toBe(`/paperclip/${AGENT_DIR}/codex-k8s-home`);
    expect(env(result, "HOME")).toBe(`/paperclip/${AGENT_WORKSPACE}`);
  });

  it("run: reads the source checkout and works in its own clone", () => {
    const result = scenarios["run, cloning"]!();
    expect(dataMounts(result)).toEqual([...identity, `ro /paperclip/${PROJECT} <- ${PROJECT}`, ...afterProjects]);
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
      ...identity,
      `rw /paperclip/${isolationDir(WORKSPACE)}/home <- ${isolationDir(WORKSPACE)}/home`,
      `rw /paperclip/${isolationDir(WORKSPACE)}/session <- ${isolationDir(WORKSPACE)}/session`,
      `rw /paperclip/${PROJECT} <- ${PROJECT}`,
      ...afterProjects,
    ]);
    expect(result.codexHome).toBe(`/paperclip/${isolationDir(WORKSPACE)}/session/codex-home`);
    expect(result.resumeSessionId).toBe("thread-1");
  });

  it("custom mount path: the same trees there and at the paths the server uses", () => {
    const result = scenarios["custom mount path"]!();
    const all = dataMounts(result);
    expect(all.filter((line) => line.includes(" /workspace/")).map((line) => line.replace("/workspace/", "/paperclip/"))).toEqual(
      all.filter((line) => line.includes(" /paperclip/")),
    );
    expect(result.codexHome).toBe(`/workspace/${AGENT_DIR}/codex-k8s-home`);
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
    const init = pod(scenarios.shared!()).initContainers![0]!;
    expect(init).toMatchObject({
      name: "own-data-dirs",
      image: "busybox:1.36",
      securityContext: { runAsUser: 0, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], add: ["CHOWN"] } },
    });
    expect(init.env).toBeUndefined();
    expect(init.volumeMounts!.map((mount) => mount.subPath).sort()).toEqual(
      main(scenarios.shared!()).volumeMounts!.filter((mount) => mount.name === "data").map((mount) => mount.subPath).sort(),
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
      providerConfig: { toml: "", notes: [] },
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

  it("keeps skills visible, and drops one that would expose another tree", () => {
    const skill = (runtimeName: string, source: string) => ({ runtimeName, source });
    const result = build({}, {
      skills: [
        skill("image", "/app/skills/paperclip"),
        skill("company", `/paperclip/${INSTANCE}/skills/${COMPANY}/s`),
        skill("project", `/paperclip/${INSTANCE}/projects/${COMPANY}/project-2/skills/s`),
        skill("foreign", `/paperclip/${INSTANCE}/skills/${OTHER_COMPANY}/s`),
      ],
    });
    const command = main(result).command![2]!;
    expect(command).toContain("'/app/skills/paperclip'");
    expect(command).toContain(`/skills/${COMPANY}/s'`);
    expect(command).toContain("/project-2/skills/s'");
    expect(command).not.toContain(OTHER_COMPANY);
    expect(dataMounts(result)).toContain(
      `ro /paperclip/${INSTANCE}/projects/${COMPANY}/project-2 <- ${INSTANCE}/projects/${COMPANY}/project-2`,
    );
    expect(result.commandNotes.join("\n")).toContain("Skill source not linked");
  });

  it("does not let agent config start the privileged Docker sidecar", () => {
    expect(() => build({ config: { enableDocker: true } })).toThrow(/refusing enableDocker/);
    process.env.PAPERCLIP_CODEX_K8S_ALLOW_DOCKER = "true";
    try {
      expect(pod(build({ config: { enableDocker: true } })).initContainers!.map((container) => container.name)).toContain("dind");
    } finally {
      delete process.env.PAPERCLIP_CODEX_K8S_ALLOW_DOCKER;
    }
  });
});

describe("reading and preparing the volume in the server process", () => {
  let root = "";
  const mounts: DataMount[] = [
    { subPath: "own", podPath: "own", readOnly: false },
    { subPath: `work/${COMPANY}`, podPath: "work", readOnly: false },
  ];
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "codex-data-")));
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

  it("does not deliver a doc that is a planted link", async () => {
    mkdirSync(path.join(root, "own", "docs"));
    symlinkSync(path.join(root, "foreign", "secret.md"), path.join(root, "own", "docs", "a.md"));
    writeFileSync(path.join(root, "own", "docs", "b.md"), "mine");
    const overlay = await collectSharedDocs({
      instructions: "docs/a.md docs/b.md",
      instructionsDir: path.join(root, "own"),
      companyDir: path.join(root, "own"),
      sourceCwd: "/w",
      read: (file) => readVisibleFile(file, mounts, root),
    });
    expect(overlay).toEqual({ sourceCwd: "/w", paths: ["docs/a.md", "docs/b.md"], contents: { "docs/b.md": "mine" } });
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
    await prepareDataDirs(mounts, root);
    expect(statSync(path.join(root, "work", COMPANY)).isDirectory()).toBe(true);
    rmSync(path.join(root, "work"), { recursive: true });
    symlinkSync(path.join(root, "foreign"), path.join(root, "work"));
    await expect(prepareDataDirs(mounts, root)).rejects.toThrow(/link or a file/);
    expect(readdirSync(path.join(root, "foreign"))).toEqual(["secret.md"]);
  });
});
