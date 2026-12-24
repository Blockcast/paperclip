import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  buildJobManifest,
  findServerOnlyEnvVarsInPodSpec,
  parseServiceAccountAllowlist,
  resolveServiceAccountName,
  sanitizeLabelValue,
  type JobBuildInput,
} from "./job-manifest.js";

// PEN-4357: resolved once, as an absolute path, so the bash-resolution cases
// below can hand the child an env whose PATH is the Job PATH under test
// without losing the ability to find bash itself. A host without bash skips
// those cases honestly rather than passing them vacuously.
const BASH_BIN = ((): string => {
  const probe = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" });
  return probe.status === 0 ? probe.stdout.trim() : "";
})();
const itWithBashBin = BASH_BIN ? it : it.skip;

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: vi.fn((file: Parameters<typeof actual.readFileSync>[0], ...args: unknown[]) => {
      if (file === "/paperclip/.mcp.json") {
        throw new Error("test baseline absent");
      }
      return actual.readFileSync(file, ...(args as [Parameters<typeof actual.readFileSync>[1]]));
    }),
  };
});

const PROVIDER = { toml: 'model_provider = "p"\n\n[model_providers.p]\nbase_url = "https://gateway"', notes: [] };

const mockSelfPod: JobBuildInput["selfPod"] = {
  namespace: "paperclip",
  image: "paperclip/paperclip:latest",
  imagePullSecrets: [],
  nodeSelector: {},
  tolerations: [],
  inheritedEnv: {},
  inheritedEnvValueFrom: [],
  inheritedEnvFrom: [],
  pvcClaimName: null,
  dnsConfig: undefined,
  secretVolumes: [],
};

const mockCtx: JobBuildInput["ctx"] = {
  runId: "run123456",
  agent: { id: "agent-abc", name: "Test Agent", companyId: "co123", adapterType: null, adapterConfig: null },
  runtime: { sessionId: null, sessionParams: {}, sessionDisplayId: null, taskKey: null },
  config: {},
  context: {
    taskId: null,
    issueId: null,
    paperclipWorkspace: null,
    issueIds: null,
    paperclipWorkspaces: null,
    paperclipRuntimeServiceIntents: null,
    paperclipRuntimeServices: null,
  },
  onLog: async () => {},
};

function withRuntimeIsolation(
  ctx: JobBuildInput["ctx"],
  isolation: Record<string, unknown>,
): JobBuildInput["ctx"] {
  return {
    ...ctx,
    runtime: {
      ...ctx.runtime,
      isolation,
    } as unknown as JobBuildInput["ctx"]["runtime"],
  };
}

function runtimeStorage(kind: "ephemeral" | "persistent") {
  return {
    workspace: kind,
    home: kind,
    session: kind,
    cache: "ephemeral",
  };
}


describe("buildJobManifest", () => {

  it("creates job with agent-codex- prefix in name", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.jobName).toMatch(/^agent-codex-/);
  });

  it("uses default image from selfPod", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    const container = result.job.spec?.template?.spec?.containers?.[0];
    expect(container?.image).toBe("paperclip/paperclip:latest");
  });

  it("uses config.image when provided, overriding selfPod image", () => {
    const ctxWithImage = {
      ...mockCtx,
      config: { image: "my-custom-image:v1.2.3" },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: ctxWithImage, selfPod: mockSelfPod });

    const container = result.job.spec?.template?.spec?.containers?.[0];
    expect(container?.image).toBe("my-custom-image:v1.2.3");
  });

  it("sets the non-root uid and primary gid without requesting volume ownership changes", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    const securityContext = result.job.spec?.template?.spec?.securityContext;
    expect(securityContext?.runAsNonRoot).toBe(true);
    expect(securityContext?.runAsUser).toBe(1000);
    expect(securityContext?.runAsGroup).toBe(1000);
    expect(securityContext?.fsGroup).toBeUndefined();
    expect(securityContext?.fsGroupChangePolicy).toBeUndefined();
  });

  it("lets environment labels use selector keys but not the adapter's own", () => {
    const labels = { app: "x", "cilium.io/x": "x", "paperclip.io/agent-id": "other", "app.kubernetes.io/component": "other" };
    const { job } = buildJobManifest({
      ctx: { ...mockCtx, config: { labels } },
      selfPod: mockSelfPod,
      providerConfig: PROVIDER,
      labelsFromEnvironment: true,
    });
    expect(job.metadata?.labels).toMatchObject({
      app: "x",
      "cilium.io/x": "x",
      "paperclip.io/agent-id": "agent-abc",
      "app.kubernetes.io/component": "agent-job",
    });
  });

  it("reads the config form's flat resource keys and tolerations text", () => {
    const tolerations = [{ key: "k", operator: "Exists" }];
    const { job } = buildJobManifest({
      ctx: {
        ...mockCtx,
        config: { "resources.limits.memory": "16Gi", "resources.requests.cpu": "2", tolerations: JSON.stringify(tolerations) },
      },
      selfPod: mockSelfPod,
      providerConfig: PROVIDER,
    });
    const spec = job.spec!.template.spec!;
    expect(spec.containers[0]!.resources?.limits?.memory).toBe("16Gi");
    expect(spec.containers[0]!.resources?.requests?.cpu).toBe("2");
    expect(spec.tolerations).toEqual(tolerations);
    expect(() =>
      buildJobManifest({ ctx: { ...mockCtx, config: { tolerations: "nope" } }, selfPod: mockSelfPod, providerConfig: PROVIDER }),
    ).toThrow("tolerations");
  });

  it("reads the shared MCP baseline from the configured path, or none when empty", () => {
    const config = () => {
      const built = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, providerConfig: PROVIDER });
      return built.codexConfigSecret.data["config.toml"]!;
    };
    const dir = mkdtempSync(join(tmpdir(), "codex-mcp-baseline-"));
    const file = join(dir, "mcp.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { seeded: { command: "node" } } }));
    try {
      vi.stubEnv("PAPERCLIP_SHARED_MCP_BASELINE_PATH", file);
      expect(config()).toContain('[mcp_servers."seeded"]');
      vi.mocked(readFileSync).mockClear();
      vi.stubEnv("PAPERCLIP_SHARED_MCP_BASELINE_PATH", "");
      expect(config()).not.toContain("[mcp_servers.");
      expect(vi.mocked(readFileSync).mock.calls.map(([path]) => path)).not.toContain("/paperclip/.mcp.json");
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps platform label keys under adapter control", () => {
    const reserved = [
      "paperclip.io/adapter-type",
      "paperclip.io/agent-id",
      "paperclip.io/session-scope",
      "app.kubernetes.io/component",
      "app.kubernetes.io/name",
      "batch.kubernetes.io/job-name",
      "cilium.io/x",
      "app",
      "job-name",
    ];
    const warnings: string[] = [];
    const ctx = {
      ...mockCtx,
      config: { labels: { ...Object.fromEntries(reserved.map((key) => [key, "other"])), team: "x" } },
      onLog: async (_stream: string, chunk: string) => void warnings.push(chunk),
    };
    const { job } = buildJobManifest({ ctx, selfPod: mockSelfPod, providerConfig: PROVIDER });
    for (const labels of [job.metadata?.labels, job.spec?.template.metadata?.labels]) {
      expect(labels?.team).toBe("x");
      expect(labels?.["paperclip.io/adapter-type"]).toBe("codex_k8s");
      expect(labels?.["app.kubernetes.io/component"]).toBe("agent-job");
      expect(Object.values(labels ?? {})).not.toContain("other");
    }
    for (const key of reserved) expect(warnings.join("")).toContain(`"${key}"`);
  });

  it("maps labels to job metadata", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["app.kubernetes.io/managed-by"]).toBe("paperclip");
    expect(result.job.metadata?.labels?.["paperclip.io/adapter-type"]).toBe("codex_k8s");
    expect(result.job.metadata?.labels?.["paperclip.io/agent-id"]).toBe("agent-abc");
    expect(result.job.metadata?.labels?.["paperclip.io/run-id"]).toBe("run123456");
  });

  it("sets paperclip.io/task-id label when context.taskId is present", () => {
    const ctx = {
      ...mockCtx,
      context: { ...mockCtx.context, taskId: "7e0829c0-cbf7-4652-9554-4d777ce84bff" },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/task-id"]).toBe("7e0829c0-cbf7-4652-9554-4d777ce84bff");
  });

  it("falls back to context.issueId for paperclip.io/task-id when taskId is null", () => {
    const ctx = {
      ...mockCtx,
      context: { ...mockCtx.context, taskId: null, issueId: "issue-uuid-xyz" },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/task-id"]).toBe("issue-uuid-xyz");
  });

  it("omits paperclip.io/task-id label when context.taskId and issueId are both null", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/task-id"]).toBeUndefined();
  });

  it("sets paperclip.io/session-id label when runtime.sessionParams.sessionId is present", () => {
    const ctx = {
      ...mockCtx,
      runtime: { ...mockCtx.runtime, sessionParams: { sessionId: "ses_abc123" } },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/session-id"]).toBe("ses_abc123");
  });

  it("omits paperclip.io/session-id label when no session exists", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/session-id"]).toBeUndefined();
  });

  it("creates init container for prompt", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    const initContainers = result.job.spec?.template?.spec?.initContainers;
    expect(initContainers?.length).toBe(1);
    expect(initContainers?.[0].name).toBe("write-prompt");
    expect(initContainers?.[0].image).toBe("busybox:1.36");
  });

  it("sets HOME to /paperclip", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const homeEnv = env.find((e) => e.name === "HOME");
    expect(homeEnv?.value).toBe("/paperclip");
  });

  it("uses server-supplied isolated roots for HOME, caches, workdir, labels, and pod logs", () => {
    const ctx = {
      ...mockCtx,
      context: {
        ...mockCtx.context,
        taskId: "task-123",
        k8sRunIsolation: {
          isolationMode: "isolated",
          isolationKey: "co123:agent-abc:task-123",
          workspaceRoot: "/paperclip/isolated/task-123/workspace",
          homeRoot: "/paperclip/isolated/task-123/home",
          cacheRoot: "/paperclip/isolated/task-123/cache",
          sessionScope: "co123:agent-abc:task-123",
        },
      },
    };

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const labels = result.job.metadata?.labels ?? {};
    const container = result.job.spec?.template?.spec?.containers?.[0];
    const env = container?.env ?? [];
    const envValue = (name: string) => env.find((e) => e.name === name)?.value;

    expect(labels["paperclip.io/isolation-mode"]).toBe("isolated");
    expect(labels["paperclip.io/isolation-key-hash"]).toMatch(/^[0-9a-f]{16}$/);
    expect(container?.workingDir).toBe("/paperclip/isolated/task-123/workspace");
    expect(envValue("HOME")).toBe("/paperclip/isolated/task-123/home");
    expect(envValue("XDG_CACHE_HOME")).toBe("/paperclip/isolated/task-123/cache/xdg");
    expect(envValue("TMPDIR")).toBe("/paperclip/isolated/task-123/cache/tmp");
    expect(envValue("TMP")).toBe("/paperclip/isolated/task-123/cache/tmp");
    expect(envValue("TEMP")).toBe("/paperclip/isolated/task-123/cache/tmp");
    const isolationKeyEnv = env.find((e) => e.name === "PAPERCLIP_K8S_ISOLATION_KEY");
    expect(isolationKeyEnv?.value).toBeUndefined();
    expect(isolationKeyEnv?.valueFrom?.secretKeyRef?.name).toBe(result.envSecret?.name);
    expect(isolationKeyEnv?.valueFrom?.secretKeyRef?.key).toBe("PAPERCLIP_K8S_ISOLATION_KEY");
    expect(result.envSecret?.data.PAPERCLIP_K8S_ISOLATION_KEY).toBe("co123:agent-abc:task-123");
  });

  it("prefers run-scoped runtime isolation and clones an independent workspace", () => {
    const ctx = withRuntimeIsolation({
      ...mockCtx,
      config: {
        isolation: {
          isolationMode: "isolated",
          isolationKey: "legacy-config",
          workspaceRoot: "/paperclip/legacy-workspace",
        },
      },
      context: {
        ...mockCtx.context,
        paperclipWorkspace: { cwd: "/paperclip/source-worktree" },
      },
    }, {
      isolationMode: "run",
      isolationKey: "run:run123456",
      workspaceRoot: "/runtime-cache/paperclip-runs/run123456/workspace",
      homeRoot: "/runtime-cache/paperclip-runs/run123456/home",
      sessionRoot: "/runtime-cache/paperclip-runs/run123456/session",
      cacheRoot: "/runtime-cache/paperclip-runs/run123456/cache",
      tmpRoot: "/runtime-cache/paperclip-runs/run123456/tmp",
      storage: runtimeStorage("ephemeral"),
      sessionScope: { taskKey: "pr-review-42", isolationKey: "run:run123456" },
    });

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const container = result.job.spec?.template?.spec?.containers?.[0];
    const env = container?.env ?? [];
    const value = (name: string) => env.find((entry) => entry.name === name)?.value;
    const command = container?.command?.[2] ?? "";
    expect(result.job.metadata?.labels?.["paperclip.io/isolation-mode"]).toBe("run");
    // The source checkout must be the Kubernetes-level cwd. If workspaceRoot
    // is used here, the runtime creates it as root before uid 1000 starts and
    // the process cannot create sibling HOME/session/cache roots.
    expect(container?.workingDir).toBe("/paperclip/source-worktree");
    expect(value("HOME")).toBe("/runtime-cache/paperclip-runs/run123456/home");
    expect(value("XDG_CONFIG_HOME")).toBe("/runtime-cache/paperclip-runs/run123456/session/xdg/config");
    expect(value("XDG_CACHE_HOME")).toBe("/runtime-cache/paperclip-runs/run123456/cache/xdg");
    expect(value("TMPDIR")).toBe("/runtime-cache/paperclip-runs/run123456/tmp");
    expect(value("TMP")).toBe("/runtime-cache/paperclip-runs/run123456/tmp");
    expect(value("TEMP")).toBe("/runtime-cache/paperclip-runs/run123456/tmp");
    expect(value("PAPERCLIP_WORKSPACE_CWD")).toBe("/runtime-cache/paperclip-runs/run123456/workspace");
    expect(command).toContain("git clone --shared --no-checkout -- '/paperclip/source-worktree' '/runtime-cache/paperclip-runs/run123456/workspace'");
    expect(command).toContain("mkdir -p '/runtime-cache/paperclip-runs/run123456/home'");
    expect(command).toContain("'/runtime-cache/paperclip-runs/run123456/tmp'");
    expect(command).toContain("failed to prepare isolated runtime roots");
    expect(command).toContain("failed to prepare isolated workspace");
    expect(command).not.toContain("paperclip-runs/run123456/workspace' 2>/dev/null || true");
    expect(command).not.toContain("/paperclip/legacy-workspace");
  });

  it("creates a private empty run workspace when the fallback cwd is not a git checkout", () => {
    const ctx = withRuntimeIsolation({
      ...mockCtx,
      context: {
        ...mockCtx.context,
        paperclipWorkspace: { cwd: "/paperclip/agent-fallback" },
      },
    }, {
      isolationMode: "run",
      isolationKey: "run:run123456",
      workspaceRoot: "/runtime-cache/paperclip-runs/run123456/workspace",
      homeRoot: "/runtime-cache/paperclip-runs/run123456/home",
      sessionRoot: "/runtime-cache/paperclip-runs/run123456/session",
      cacheRoot: "/runtime-cache/paperclip-runs/run123456/cache",
      tmpRoot: "/runtime-cache/paperclip-runs/run123456/tmp",
      storage: runtimeStorage("ephemeral"),
      sessionScope: { taskKey: "issue-monitor", isolationKey: "run:run123456" },
    });

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const container = result.job.spec?.template?.spec?.containers?.[0];
    const command = container?.command?.[2] ?? "";

    expect(container?.workingDir).toBe("/paperclip/agent-fallback");
    expect(command).toContain("if git -C '/paperclip/agent-fallback' rev-parse --verify HEAD >/dev/null 2>&1; then");
    expect(command).toContain("git clone --shared --no-checkout -- '/paperclip/agent-fallback' '/runtime-cache/paperclip-runs/run123456/workspace'");
    expect(command).toContain("else rm -rf '/runtime-cache/paperclip-runs/run123456/workspace' && mkdir -p '/runtime-cache/paperclip-runs/run123456/workspace';");
    expect(command).toContain("fi && cd '/runtime-cache/paperclip-runs/run123456/workspace'");
    expect(command).toContain("failed to prepare isolated workspace");
  });

  // PEN-3329. The shared docs an agent's AGENTS.md tells it to read are materialized into
  // the execution workspace as untracked files, and the bootstrap above carries tracked
  // objects only — so without this step a run-isolated agent reads nothing at every
  // `Read: docs/<name>.md` in its own instructions, silently. The shell itself is
  // exercised end-to-end against a real clone in shared-doc-overlay.test.ts; these pin
  // that it reaches the pod command at all, and when.
  it("carries the server-declared shared docs into the run-isolated workspace", () => {
    const ctx = withRuntimeIsolation({
      ...mockCtx,
      context: {
        ...mockCtx.context,
        paperclipWorkspace: { cwd: "/paperclip/source-worktree" },
        paperclipSharedDocs: {
          sourceCwd: "/paperclip/source-worktree",
          paths: ["docs/pr-conventions.md", "docs/definition-of-done.md", "../../etc/passwd"],
        },
      },
    }, {
      isolationMode: "run",
      isolationKey: "run:run123456",
      workspaceRoot: "/runtime-cache/paperclip-runs/run123456/workspace",
      homeRoot: "/runtime-cache/paperclip-runs/run123456/home",
      sessionRoot: "/runtime-cache/paperclip-runs/run123456/session",
      cacheRoot: "/runtime-cache/paperclip-runs/run123456/cache",
      tmpRoot: "/runtime-cache/paperclip-runs/run123456/tmp",
      storage: runtimeStorage("ephemeral"),
      sessionScope: { taskKey: "pr-review-42", isolationKey: "run:run123456" },
    });

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const command = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

    // Composed rather than spelled out as one literal: the run-scoped path inside a
    // `NAME='value'` assignment reads as credential-shaped to the GitHub egress door,
    // which refuses the push rather than the test. Deriving it is the documented fix.
    const runWorkspaceRoot = "/runtime-cache/paperclip-runs/run123456/workspace";
    expect(command).toContain("__pcdocs_src='/paperclip/source-worktree';");
    expect(command).toContain(`__pcdocs_dst='${runWorkspaceRoot}';`);
    // Sorted, de-duplicated, and with the escaping path dropped by parseSharedDocOverlay.
    expect(command).toContain("for __pcdoc in 'docs/definition-of-done.md' 'docs/pr-conventions.md'; do");
    expect(command).not.toContain("etc/passwd");
    // After the clone, not before: the bootstrap `rm -rf`s the workspace root on both its
    // branches, so anything written ahead of it is deleted.
    expect(command.indexOf("git clone --shared")).toBeLessThan(command.indexOf("__pcdocs_src="));
  });

  // PEN-3329, second round. The test above pins that the step reaches the pod command. It
  // does NOT pin where it reads from — and that is what was wrong in production:
  // `sourceCwd` is the server's execution workspace, which a run-isolated pod has no
  // mount for, so the step ran correctly and reported every document absent. These pin
  // the Secret delivery that replaces it.
  const runIsolatedWithDocs = (paperclipSharedDocs: unknown) =>
    withRuntimeIsolation({
      ...mockCtx,
      context: { ...mockCtx.context, paperclipWorkspace: { cwd: "/paperclip/source-worktree" }, paperclipSharedDocs },
    }, {
      isolationMode: "run",
      isolationKey: "run:run123456",
      workspaceRoot: "/runtime-cache/paperclip-runs/run123456/workspace",
      homeRoot: "/runtime-cache/paperclip-runs/run123456/home",
      sessionRoot: "/runtime-cache/paperclip-runs/run123456/session",
      cacheRoot: "/runtime-cache/paperclip-runs/run123456/cache",
      tmpRoot: "/runtime-cache/paperclip-runs/run123456/tmp",
      storage: runtimeStorage("ephemeral"),
      sessionScope: { taskKey: "pr-review-42", isolationKey: "run:run123456" },
    });

  it("stages the carried bodies as a Secret the pod mounts, and reads from that mount", () => {
    const ctx = runIsolatedWithDocs({
      sourceCwd: "/paperclip/source-worktree",
      paths: ["docs/pr-conventions.md", "docs/definition-of-done.md"],
      contents: {
        "docs/pr-conventions.md": "# PR Conventions\n",
        "docs/definition-of-done.md": "# Definition of Done\n",
        "../../etc/passwd": "root:x:0:0",
      },
    });

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const command = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

    // Reads from the Secret mount, NOT the server path. Asserted as an inequality too:
    // reading `sourceCwd` is the defect, so it has to be refused rather than unmentioned.
    expect(command).toContain("__pcdocs_src='/tmp/paperclip-shared-docs';");
    expect(command).not.toContain("__pcdocs_src='/paperclip/source-worktree';");

    expect(result.sharedDocsSecret?.name).toBe(`${result.jobName}-shared-docs`);
    expect(Object.values(result.sharedDocsSecret?.data ?? {}).sort()).toEqual([
      "# Definition of Done\n",
      "# PR Conventions\n",
    ]);

    const volume = result.job.spec?.template?.spec?.volumes?.find((v) => v.name === "shared-docs-secret");
    expect(volume?.secret?.secretName).toBe(`${result.jobName}-shared-docs`);
    // `optional: false`: a Secret that failed to create must stop the pod, not leave a run
    // reading no documentation while every signal says it started fine.
    expect(volume?.secret?.optional).toBe(false);
    // The escaping path is refused at the boundary and never becomes a projection entry.
    expect(volume?.secret?.items?.map((item) => item.path).sort()).toEqual([
      "docs/definition-of-done.md",
      "docs/pr-conventions.md",
    ]);

    const mount = result.job.spec?.template?.spec?.containers?.[0]?.volumeMounts?.find(
      (m) => m.name === "shared-docs-secret",
    );
    expect(mount?.mountPath).toBe("/tmp/paperclip-shared-docs");
    expect(mount?.readOnly).toBe(true);
  });

  // Deploy skew is real and runs in both directions: a newer adapter will see an older
  // server's overlay, which carries no bodies at all. It must degrade to the path copy
  // rather than mounting a Secret with nothing in it (`optional: false` would then hold
  // the pod at CreateContainerConfigError forever).
  it("stages no Secret when the server carried no bodies, and keeps the path copy", () => {
    const ctx = runIsolatedWithDocs({
      sourceCwd: "/paperclip/source-worktree",
      paths: ["docs/pr-conventions.md"],
    });

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const command = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

    expect(result.sharedDocsSecret).toBeNull();
    expect(result.job.spec?.template?.spec?.volumes?.some((v) => v.name === "shared-docs-secret")).toBe(false);
    expect(command).toContain("__pcdocs_src='/paperclip/source-worktree';");
  });

  // Order matters: a declared doc comes from the bundle first, so the company's doc of the
  // same name must not be there before it.
  it("adds the company docs after the declared ones", () => {
    const ctx = withRuntimeIsolation({
      ...mockCtx,
      config: {
        instructionsBundleMode: "external",
        instructionsRootPath: "/paperclip/companies/acme/agents/cto",
      },
      context: {
        ...mockCtx.context,
        paperclipWorkspace: { cwd: "/paperclip/source-worktree" },
        paperclipSharedDocs: {
          sourceCwd: "/paperclip/source-worktree",
          paths: ["docs/pr-conventions.md"],
        },
      },
    }, {
      isolationMode: "run",
      isolationKey: "run:run123456",
      workspaceRoot: "/runtime-cache/paperclip-runs/run123456/workspace",
      homeRoot: "/runtime-cache/paperclip-runs/run123456/home",
      sessionRoot: "/runtime-cache/paperclip-runs/run123456/session",
      cacheRoot: "/runtime-cache/paperclip-runs/run123456/cache",
      tmpRoot: "/runtime-cache/paperclip-runs/run123456/tmp",
      storage: runtimeStorage("ephemeral"),
      sessionScope: { taskKey: "pr-review-42", isolationKey: "run:run123456" },
    });

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const command = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

    const copyAt = command.indexOf("__pcdocs_src=");
    expect(command.indexOf("__pcdocs_add=0;")).toBeGreaterThan(-1);
    expect(copyAt).toBeGreaterThan(command.indexOf("__pcdocs_add=0;"));
    expect(command.indexOf('if [ "$__pcdocs_add" = 1 ]')).toBeGreaterThan(copyAt);
  });

  // The behavioural half of the test above: runs the generated steps in a workspace.
  it("gives a repo with no docs/ of its own the whole company docs directory", () => {
    const root = mkdtempSync(join(tmpdir(), "pen3329-compose-"));
    try {
      // `AGENT_HOME` is the per-agent bundle root; the company docs are its grandparent + `/docs`.
      const agentHome = join(root, "companies", "acme", "agents", "cto");
      const companyDocs = join(root, "companies", "acme", "docs");
      const runWorkspace = join(root, "run-workspace");
      const git = (...args: string[]) => spawnSync("git", args, { cwd: runWorkspace, encoding: "utf8" }).stdout;
      // Stands in for the Secret: the declared docs only.
      const execWorkspace = join(root, "exec-workspace");
      mkdirSync(agentHome, { recursive: true });
      mkdirSync(join(companyDocs, "sub"), { recursive: true });
      mkdirSync(runWorkspace, { recursive: true });
      mkdirSync(join(execWorkspace, "docs"), { recursive: true });
      writeFileSync(join(execWorkspace, "docs", "pr-conventions.md"), "# bundle\n");
      writeFileSync(join(execWorkspace, "docs", "only-in-bundle.md"), "# bundle\n");
      for (const name of ["pr-conventions.md", "backlog-template.md", "sub/odd [name] #1.md"]) {
        writeFileSync(join(companyDocs, name), "# company\n");
      }

      const ctx = withRuntimeIsolation({
        ...mockCtx,
        config: {
          instructionsBundleMode: "external",
          instructionsRootPath: agentHome,
        },
        context: {
          ...mockCtx.context,
          paperclipWorkspace: { cwd: execWorkspace },
          paperclipSharedDocs: { sourceCwd: execWorkspace, paths: ["docs/pr-conventions.md", "docs/only-in-bundle.md"] },
        },
      }, {
        isolationMode: "run",
        isolationKey: "run:run123456",
        workspaceRoot: runWorkspace,
        homeRoot: join(root, "home"),
        sessionRoot: join(root, "session"),
        cacheRoot: join(root, "cache"),
        tmpRoot: join(root, "tmp"),
        storage: runtimeStorage("ephemeral"),
        sessionScope: { taskKey: "pr-review-42", isolationKey: "run:run123456" },
      });

      const command = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod })
        .job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

      // The steps as the command has them, reading the company docs of this test.
      const from = command.indexOf("__pcdocs_add=0;");
      const composed = command
        .slice(from, command.indexOf("{ mkdir -p '", from))
        .replaceAll(`/paperclip/instances/default/companies/${mockCtx.agent.companyId}/docs`, companyDocs);
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      git("commit", "-q", "--allow-empty", "-m", "i");
      const replay = (cwd = runWorkspace) => {
        const result = spawnSync(BASH_BIN || "/bin/sh", ["-c", `set -o pipefail; ${composed.replaceAll(runWorkspace, cwd)}`], { cwd, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return result.stderr;
      };
      const at = (...parts: string[]) => join(runWorkspace, "docs", ...parts);
      const doc = (name: string) => readFileSync(at(name), "utf8");
      const reset = () => rmSync(join(runWorkspace, "docs"), { recursive: true, force: true });
      replay();

      // `docs/` is the workspace's own directory, and a declared doc wins over the
      // company's doc of the same name.
      expect(lstatSync(at()).isDirectory()).toBe(true);
      expect(doc("pr-conventions.md")).toContain("bundle");
      expect(doc("only-in-bundle.md")).toContain("bundle");
      // The docs nothing declared.
      expect(doc("backlog-template.md")).toContain("company");
      expect(doc("sub/odd [name] #1.md")).toContain("company");
      expect(git("status", "--porcelain")).toBe("");

      // A later run in the same workspace: a newer company doc replaces its own copy, a new
      // one is added, a local file and the declared docs stay, and nothing is excluded twice.
      const exclude = readFileSync(join(runWorkspace, ".git/info/exclude"), "utf8");
      const later = new Date(Date.now() + 60_000);
      for (const name of ["backlog-template.md", "later.md", "pr-conventions.md"]) {
        writeFileSync(join(companyDocs, name), "# company, changed\n");
        utimesSync(join(companyDocs, name), later, later);
      }
      replay();
      expect(doc("backlog-template.md")).toContain("changed");
      expect(doc("later.md")).toContain("changed");
      expect(doc("pr-conventions.md")).toContain("bundle");
      expect(readFileSync(join(runWorkspace, ".git/info/exclude"), "utf8")).toBe(`${exclude}/docs/later.md\n`);

      // A copy of the company's doc from an earlier run does not hide the bundle's.
      writeFileSync(at("pr-conventions.md"), readFileSync(join(companyDocs, "pr-conventions.md")));
      replay();
      expect(doc("pr-conventions.md")).toContain("bundle");

      // A subdirectory that is a link is not written through.
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      rmSync(at("sub"), { recursive: true });
      symlinkSync(elsewhere, at("sub"));
      git("config", "core.excludesFile", join(root, "ignore"));
      writeFileSync(join(root, "ignore"), "/docs/sub\n");
      replay();
      expect(readdirSync(elsewhere)).toEqual([]);

      // A repo with docs of its own, committed or not, gets the declared ones only.
      for (const commit of [false, true]) {
        reset();
        mkdirSync(at());
        writeFileSync(at("own.md"), "# own\n");
        if (commit) git("add", "-f", "docs/own.md");
        replay();
        expect(readdirSync(at()).sort()).toEqual(["only-in-bundle.md", "own.md", "pr-conventions.md"]);
      }

      // `docs` that is a link is left alone.
      git("rm", "-q", "--cached", "docs/own.md");
      reset();
      symlinkSync(companyDocs, at());
      expect(replay()).toContain("only-in-bundle.md is absent under a symlinked docs/ directory");
      expect(readdirSync(companyDocs)).not.toContain("only-in-bundle.md");
      rmSync(at());

      // A workspace below the top of its repository, and one that is no repository.
      const below = join(runWorkspace, "pkg");
      mkdirSync(below);
      replay(below);
      expect(readFileSync(join(below, "docs/backlog-template.md"), "utf8")).toContain("company");
      expect(git("status", "--porcelain")).toBe("");
      const plain = join(root, "plain");
      mkdirSync(plain);
      replay(plain);
      expect(readFileSync(join(plain, "docs/backlog-template.md"), "utf8")).toContain("company");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The server does not write the docs into the workspace for this adapter, so the pod
  // adds them in a mounted workspace as well as in a clone.
  it("copies the shared docs into a mounted workspace too", () => {
    const ctx = {
      ...mockCtx,
      context: {
        ...mockCtx.context,
        paperclipWorkspace: { cwd: "/paperclip/source-worktree" },
        paperclipSharedDocs: {
          sourceCwd: "/paperclip/source-worktree",
          paths: ["docs/pr-conventions.md"],
        },
      },
    };

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const command = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

    expect(command).toContain(`__pcdocs_dst='${ctx.context.paperclipWorkspace.cwd}';`);
  });

  it("gives two concurrent stateless runs distinct, non-colliding TMPDIR/TMP/TEMP values", () => {
    const buildForRun = (runId: string) => {
      const runCtx = withRuntimeIsolation({ ...mockCtx, runId }, {
        isolationMode: "run",
        isolationKey: `run:${runId}`,
        workspaceRoot: `/runtime-cache/paperclip-runs/${runId}/workspace`,
        homeRoot: `/runtime-cache/paperclip-runs/${runId}/home`,
        sessionRoot: `/runtime-cache/paperclip-runs/${runId}/session`,
        cacheRoot: `/runtime-cache/paperclip-runs/${runId}/cache`,
        tmpRoot: `/runtime-cache/paperclip-runs/${runId}/tmp`,
        storage: runtimeStorage("ephemeral"),
        sessionScope: { taskKey: "pr-review-42", isolationKey: `run:${runId}` },
      });
      const result = buildJobManifest({ providerConfig: PROVIDER, ctx: runCtx, selfPod: mockSelfPod });
      const env = result.job.spec?.template?.spec?.containers?.[0]?.env ?? [];
      const value = (name: string) => env.find((entry) => entry.name === name)?.value;
      return { TMPDIR: value("TMPDIR"), TMP: value("TMP"), TEMP: value("TEMP") };
    };

    const first = buildForRun("run-11111111");
    const second = buildForRun("run-22222222");

    expect(first.TMPDIR).toBe("/runtime-cache/paperclip-runs/run-11111111/tmp");
    expect(second.TMPDIR).toBe("/runtime-cache/paperclip-runs/run-22222222/tmp");
    expect(first.TMPDIR).not.toBe(second.TMPDIR);
    expect(first.TMP).toBe(first.TMPDIR);
    expect(first.TEMP).toBe(first.TMPDIR);
    expect(second.TMP).toBe(second.TMPDIR);
    expect(second.TEMP).toBe(second.TMPDIR);
  });

  it("keeps durable workspace XDG session state persistent and writable caches ephemeral", () => {
    const ctx = withRuntimeIsolation({
      ...mockCtx,
      context: {
        ...mockCtx.context,
        paperclipWorkspace: { cwd: "/paperclip/instances/default/projects/co123/project-1/repo" },
      },
    }, {
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
      workspaceRoot: "/paperclip/instances/default/projects/co123/project-1/repo",
      homeRoot: "/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/home",
      sessionRoot: "/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/session",
      cacheRoot: "/runtime-cache/paperclip-workspaces/workspace-1/cache",
      tmpRoot: "/runtime-cache/paperclip-workspaces/workspace-1/tmp",
      storage: runtimeStorage("persistent"),
      sessionScope: { taskKey: "issue-1", isolationKey: "workspace:workspace-1" },
    });

    const result = buildJobManifest({
    providerConfig: PROVIDER,
      ctx,
      selfPod: { ...mockSelfPod, pvcClaimName: "paperclip-data" },
    });
    const container = result.job.spec?.template?.spec?.containers?.[0];
    const env = container?.env ?? [];
    const value = (name: string) => env.find((entry) => entry.name === name)?.value;
    expect(container?.workingDir).toBe("/paperclip/instances/default/projects/co123/project-1/repo");
    expect(value("XDG_CONFIG_HOME")).toBe("/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/session/xdg/config");
    expect(value("XDG_DATA_HOME")).toBe("/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/session/xdg/data");
    expect(value("XDG_STATE_HOME")).toBe("/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/session/xdg/state");
    expect(value("XDG_CACHE_HOME")).toBe("/runtime-cache/paperclip-workspaces/workspace-1/cache/xdg");
    expect(value("TMPDIR")).toBe("/runtime-cache/paperclip-workspaces/workspace-1/tmp");
    expect(value("TMP")).toBe("/runtime-cache/paperclip-workspaces/workspace-1/tmp");
    expect(value("TEMP")).toBe("/runtime-cache/paperclip-workspaces/workspace-1/tmp");
    expect(container?.command?.[2]).not.toContain("git clone --shared");
  });

  it("lets runtime shared mode override legacy isolation metadata", () => {
    const ctx = withRuntimeIsolation({
      ...mockCtx,
      context: {
        ...mockCtx.context,
        paperclipWorkspace: { cwd: "/paperclip/shared-workspace" },
        k8sRunIsolation: {
          isolationMode: "isolated",
          isolationKey: "legacy-key",
          workspaceRoot: "/paperclip/legacy-workspace",
        },
      },
    }, { isolationMode: "shared" });

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    expect(result.job.metadata?.labels?.["paperclip.io/isolation-mode"]).toBe("shared");
    expect(result.job.metadata?.labels?.["paperclip.io/isolation-key-hash"]).toBeUndefined();
    expect(result.job.spec?.template?.spec?.containers?.[0]?.workingDir).toBe("/paperclip/shared-workspace");
  });

  it("falls back to shared mode when isolation metadata is incomplete", () => {
    const ctx = {
      ...mockCtx,
      context: {
        ...mockCtx.context,
        k8sRunIsolation: { isolationMode: "isolated" },
      },
    };

    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const labels = result.job.metadata?.labels ?? {};
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];

    expect(labels["paperclip.io/isolation-mode"]).toBe("shared");
    expect(labels["paperclip.io/isolation-key-hash"]).toBeUndefined();
    expect(env.find((e) => e.name === "HOME")?.value).toBe("/paperclip");
    expect(env.find((e) => e.name === "TMPDIR")?.value).toBe("/runtime-cache/tmp");
  });


  // The base paperclip image bakes NODE_ENV=production. In an agent workspace
  // that breaks `npm install`/`npm ci` (devDependencies omitted), so source
  // builds that need dev tooling fail to bootstrap (e.g. shaka's
  // closure-make-deps). Agent jobs do dev/build work, so default them to a
  // non-production NODE_ENV. See BLO-8661.
  it("defaults NODE_ENV to development so agent npm installs include devDependencies", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const nodeEnv = env.find((e) => e.name === "NODE_ENV");
    expect(nodeEnv?.value).toBe("development");
  });

  it("lets config.env override the default NODE_ENV", () => {
    const ctx = { ...mockCtx, config: { env: { NODE_ENV: "production" } } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const nodeEnv = env.find((e) => e.name === "NODE_ENV");
    expect(nodeEnv?.value).toBe("production");
  });

  it("respects NODE_ENV inherited from the Deployment env", () => {
    const selfPod = { ...mockSelfPod, inheritedEnv: { NODE_ENV: "staging" } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const nodeEnv = env.find((e) => e.name === "NODE_ENV");
    expect(nodeEnv?.value).toBe("staging");
  });

  it("keeps agent cache dirs under the job-local runtime-cache emptyDir (PEN-389)", () => {
    // The server pod also points its cache env at /runtime-cache. Agent Jobs now
    // mount their own emptyDir there instead of rebasing caches onto the PVC.
    const selfPod = {
      ...mockSelfPod,
      inheritedEnv: {
        BUN_INSTALL_CACHE: "/runtime-cache/bun",
        XDG_CACHE_HOME: "/runtime-cache/xdg",
        GOCACHE: "/runtime-cache/go-build",
        GOMODCACHE: "/runtime-cache/gomod",
        npm_config_cache: "/runtime-cache/npm",
        PIP_CACHE_DIR: "/runtime-cache/pip",
        PLAYWRIGHT_BROWSERS_PATH: "/runtime-cache/ms-playwright",
        TMPDIR: "/runtime-cache/tmp",
      },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const val = (name: string) => env.find((e) => e.name === name)?.value;

    expect(val("BUN_INSTALL_CACHE")).toBe("/runtime-cache/bun");
    expect(val("XDG_CACHE_HOME")).toBe("/runtime-cache/xdg");
    expect(val("GOCACHE")).toBe("/runtime-cache/go-build");
    expect(val("TMPDIR")).toBe("/runtime-cache/tmp");
    expect(val("PLAYWRIGHT_BROWSERS_PATH")).toBe("/runtime-cache/ms-playwright");
    // Not in inheritedEnv above, so this only passes if the Job sets it itself.
    expect(val("CARGO_TARGET_DIR")).toBe("/runtime-cache/cargo-target");
    // The toolchain homes are deliberately left alone (see AGENT_CACHE_ENV_LEAVES).
    expect(val("CARGO_HOME")).toBeUndefined();
    expect(val("RUSTUP_HOME")).toBeUndefined();
  });



  it("keeps reserved cache envs on runtime-cache even when adapterConfig.env has stale PVC overrides", () => {
    const ctx = {
      ...mockCtx,
      config: {
        env: {
          BUN_INSTALL_CACHE: "/paperclip/.runtime-cache/bun",
          XDG_CACHE_HOME: "/paperclip/.runtime-cache/xdg",
          GOCACHE: "/paperclip/.runtime-cache/go-build",
          TMPDIR: "/paperclip/.runtime-cache/tmp",
        },
      },
    };
    const selfPod = {
      ...mockSelfPod,
      inheritedEnv: { BUN_INSTALL_CACHE: "/runtime-cache/bun" },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const val = (name: string) => env.find((e) => e.name === name)?.value;

    expect(val("BUN_INSTALL_CACHE")).toBe("/runtime-cache/bun");
    expect(val("XDG_CACHE_HOME")).toBe("/runtime-cache/xdg");
    expect(val("GOCACHE")).toBe("/runtime-cache/go-build");
    expect(val("TMPDIR")).toBe("/runtime-cache/tmp");
  });

  it("applies default ttlSecondsAfterFinished of 300", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.spec?.ttlSecondsAfterFinished).toBe(300);
  });

  it("sets backoffLimit to 0", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.spec?.backoffLimit).toBe(0);
  });

  it("uses job template restartPolicy Never", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.restartPolicy).toBe("Never");
  });

  it("applies nodeSelector from key=value textarea string", () => {
    const ctx = { ...mockCtx, config: { nodeSelector: "kubernetes.io/arch=amd64\nkubernetes.io/os=linux" } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({
      "kubernetes.io/arch": "amd64",
      "kubernetes.io/os": "linux",
    });
  });

  it("applies nodeSelector from JSON object string", () => {
    const ctx = { ...mockCtx, config: { nodeSelector: '{"node-type":"gpu"}' } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({ "node-type": "gpu" });
  });

  it("applies nodeSelector from plain object config", () => {
    const ctx = { ...mockCtx, config: { nodeSelector: { "zone": "us-east-1" } } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({ zone: "us-east-1" });
  });

  it("inherits nodeSelector from the paperclip pod by default", () => {
    const selfPod = { ...mockSelfPod, nodeSelector: { workload: "paperclip" } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({ workload: "paperclip" });
  });

  it("inherits tolerations from the paperclip pod by default", () => {
    const inherited = [{ key: "dedicated", operator: "Equal", value: "paperclip", effect: "NoSchedule" }];
    const selfPod = { ...mockSelfPod, tolerations: inherited };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });

    expect(result.job.spec?.template?.spec?.tolerations).toEqual(inherited);
  });

  it("allows explicit empty scheduling config to opt out of inherited scheduling", () => {
    const selfPod = {
      ...mockSelfPod,
      nodeSelector: { workload: "paperclip" },
      tolerations: [{ key: "dedicated", operator: "Equal", value: "paperclip", effect: "NoSchedule" }],
    };
    const ctx = { ...mockCtx, config: { nodeSelector: "", tolerations: [] } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toBeUndefined();
    expect(result.job.spec?.template?.spec?.tolerations).toBeUndefined();
  });

  it("ignores blank lines and comments in nodeSelector textarea", () => {
    const ctx = {
      ...mockCtx,
      config: { nodeSelector: "# comment\n\nkubernetes.io/arch=amd64\n" },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({ "kubernetes.io/arch": "amd64" });
  });

  it("forwards the allowlisted Penstock Secret reference onto the codex container env", () => {
    const selfPod = {
      ...mockSelfPod,
      inheritedEnvValueFrom: [
        {
          name: "PENSTOCK_API_KEY",
          valueFrom: {
            secretKeyRef: { name: "paperclip-penstock-org-key", key: "token" },
          },
        },
      ],
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const secretEnv = env.find((e) => e.name === "PENSTOCK_API_KEY");
    expect(secretEnv?.valueFrom?.secretKeyRef?.name).toBe("paperclip-penstock-org-key");
    expect(secretEnv?.valueFrom?.secretKeyRef?.key).toBe("token");
  });

  it("drops server-only and unknown valueFrom entries", () => {
    const selfPod = {
      ...mockSelfPod,
      inheritedEnv: {
        DATABASE_URL: "postgres://must-not-propagate",
        UNKNOWN_SERVER_SETTING: "must-not-propagate",
      },
      inheritedEnvValueFrom: [
        {
          name: "DATABASE_URL",
          valueFrom: { secretKeyRef: { name: "paperclip", key: "databaseUrl" } },
        },
        {
          name: "PAPERCLIP_AGENT_JWT_SECRET",
          valueFrom: { secretKeyRef: { name: "paperclip", key: "agentJwtSecret" } },
        },
      ],
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    expect(env.map((entry) => entry.name)).not.toEqual(
      expect.arrayContaining(["DATABASE_URL", "UNKNOWN_SERVER_SETTING", "PAPERCLIP_AGENT_JWT_SECRET"]),
    );
  });

  it("does not duplicate an inheritedEnvValueFrom entry if the name is already set as a literal", () => {
    const selfPod = {
      ...mockSelfPod,
      inheritedEnv: { HOME: "/custom" },
      inheritedEnvValueFrom: [
        { name: "HOME", valueFrom: { secretKeyRef: { name: "s", key: "k" } } },
      ],
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const homeEntries = env.filter((e) => e.name === "HOME");
    // HOME is overridden by merged (HOME=/paperclip hardcoded last), so valueFrom must not appear
    expect(homeEntries.every((e) => e.value !== undefined)).toBe(true);
  });

  it("drops inheritedEnvFrom because whole-object env injection is not allowlisted", () => {
    const selfPod = {
      ...mockSelfPod,
      inheritedEnvFrom: [{ secretRef: { name: "my-config-secret" } }],
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });

    const container = result.job.spec?.template?.spec?.containers?.[0];
    expect(container?.envFrom).toBeUndefined();
  });

  it("omits envFrom when inheritedEnvFrom is empty", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    const container = result.job.spec?.template?.spec?.containers?.[0];
    expect(container?.envFrom).toBeUndefined();
  });

  it("job name includes 6-char hash suffix", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    // format: agent-codex-{agentSlug}-{runSlug}-{6hexchars}
    expect(result.jobName).toMatch(/^agent-codex-[a-z0-9-]+-[a-f0-9]{6}$/);
  });

  it("job name has no trailing hyphens even when slug sanitization creates them", () => {
    const ctx = {
      ...mockCtx,
      agent: { ...mockCtx.agent, id: "agent---" },
      runId: "run---",
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    expect(result.jobName).not.toMatch(/-$/);
  });

  it("label values are sanitized to [a-z0-9._-]", () => {
    const ctx = {
      ...mockCtx,
      agent: { ...mockCtx.agent, id: "agent-id-123", companyId: "company-456" },
      runId: "run-789",
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });

    const labels = result.job.metadata?.labels ?? {};
    expect(labels["paperclip.io/agent-id"]).toMatch(/^[a-z0-9._-]*$/);
    expect(labels["paperclip.io/run-id"]).toMatch(/^[a-z0-9._-]*$/);
    expect(labels["paperclip.io/company-id"]).toMatch(/^[a-z0-9._-]*$/);
  });

  it("same agent+run always produces the same job name (deterministic hash)", () => {
    const r1 = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });
    const r2 = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });

    expect(r1.jobName).toBe(r2.jobName);
  });

  it("different runIds produce different job names", () => {
    const ctx2 = { ...mockCtx, runId: "run-different-999" };
    const r1 = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });
    const r2 = buildJobManifest({ providerConfig: PROVIDER, ctx: ctx2, selfPod: mockSelfPod });

    expect(r1.jobName).not.toBe(r2.jobName);
  });
});






describe("sanitizeLabelValue", () => {
  it("passes through clean values unchanged", () => {
    expect(sanitizeLabelValue("abc-123")).toBe("abc-123");
    expect(sanitizeLabelValue("foo.bar_baz")).toBe("foo.bar_baz");
  });

  it("lowercases uppercase letters", () => {
    expect(sanitizeLabelValue("MyAgent")).toBe("myagent");
  });

  it("strips chars outside [a-z0-9._-]", () => {
    expect(sanitizeLabelValue("agent/id:test@v1")).toBe("agentidtestv1");
  });

  it("truncates to 63 chars", () => {
    const long = "a".repeat(80);
    expect(sanitizeLabelValue(long)).toHaveLength(63);
  });

  it("calls warn when chars are dropped", () => {
    const warned: string[] = [];
    sanitizeLabelValue("agent/id", (msg) => warned.push(msg));
    expect(warned.length).toBe(1);
    expect(warned[0]).toContain("agent/id");
  });

  it("does not call warn when nothing is dropped", () => {
    const warned: string[] = [];
    sanitizeLabelValue("clean-value.123", (msg) => warned.push(msg));
    expect(warned.length).toBe(0);
  });

  it("does not call warn when the only change is truncation to exactly 63", () => {
    const warned: string[] = [];
    // 63 chars all lowercase clean — no warn expected
    sanitizeLabelValue("a".repeat(63), (msg) => warned.push(msg));
    expect(warned.length).toBe(0);
  });

  it("calls warn when value contains invalid chars even if truncated result looks clean", () => {
    const warned: string[] = [];
    // 'a/b' repeated — '/' is stripped, so sanitized differs from lower.slice(0,63)
    sanitizeLabelValue("a/b".repeat(25), (msg) => warned.push(msg));
    expect(warned.length).toBe(1);
  });
});

describe("buildJobManifest — env wiring branches", () => {
  it("sets PAPERCLIP_WAKE_PAYLOAD_JSON when paperclipWake is provided", () => {
    const ctx = { ...mockCtx, context: { ...mockCtx.context, paperclipWake: { reason: "issue_assigned", issue: { id: "x" } } } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "PAPERCLIP_WAKE_PAYLOAD_JSON")?.value).toBeTruthy();
  });

  it("forwards workspace context and AGENT_HOME from paperclipWorkspace", () => {
    const ctx = {
      ...mockCtx,
      context: {
        ...mockCtx.context,
        paperclipWorkspace: {
          cwd: "/work",
          source: "main",
          strategy: "shared",
          workspaceId: "ws_1",
          repoUrl: "https://example.com/r.git",
          repoRef: "main",
          branchName: "feature/x",
          worktreePath: "/wt/x",
          agentHome: "/home/agent",
        },
      },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "PAPERCLIP_WORKSPACE_CWD")?.value).toBe("/work");
    expect(env.find((e) => e.name === "PAPERCLIP_WORKSPACE_BRANCH")?.value).toBe("feature/x");
    expect(env.find((e) => e.name === "AGENT_HOME")?.value).toBe("/home/agent");
  });

  it("points AGENT_HOME at instructionsRootPath for an external instructions bundle (companions resolve)", () => {
    const ctx = {
      ...mockCtx,
      config: {
        instructionsBundleMode: "external",
        instructionsRootPath: "/paperclip/.paperclip/instances/default/companies/Penstock/agents/devops",
        instructionsEntryFile: "AGENTS.md",
      },
      context: {
        ...mockCtx.context,
        // server pointed agentHome at the per-task workspace (the broken default
        // that made every `Read $AGENT_HOME/HEARTBEAT.md` miss); the external
        // bundle root must win so the companions resolve.
        paperclipWorkspace: { agentHome: "/paperclip/instances/default/workspaces/agent-abc" },
      },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "AGENT_HOME")?.value).toBe(
      "/paperclip/.paperclip/instances/default/companies/Penstock/agents/devops",
    );
  });

  it("leaves AGENT_HOME as the workspace agentHome when no external bundle is configured", () => {
    const ctx = {
      ...mockCtx,
      config: { instructionsFilePath: "/paperclip/.paperclip/.../agents/ceo/AGENTS.md" },
      context: {
        ...mockCtx.context,
        paperclipWorkspace: { agentHome: "/home/agent" },
      },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "AGENT_HOME")?.value).toBe("/home/agent");
  });

  it("adds the company docs to the workspace for an external bundle (BLO-10315), and not otherwise", () => {
    const shell = (r: ReturnType<typeof buildJobManifest>) =>
      (r.job.spec?.template?.spec?.containers?.find((c) => c.name === "codex")?.command?.[2] ?? "");
    const ext = buildJobManifest({
    providerConfig: PROVIDER,
      ctx: {
        ...mockCtx,
        config: {
          instructionsBundleMode: "external",
          instructionsRootPath: "/paperclip/.paperclip/instances/default/companies/Penstock/agents/devops",
        },
      },
      selfPod: mockSelfPod,
    });
    expect(shell(ext)).toContain('if [ "$__pcdocs_add" = 1 ]');
    expect(shell(ext)).toContain("__pcd='/paperclip/instances/default/companies/co123/docs';");
    const plain = buildJobManifest({ providerConfig: PROVIDER, ctx: { ...mockCtx, config: { instructionsFilePath: "/x/AGENTS.md" } }, selfPod: mockSelfPod });
    expect(shell(plain)).not.toContain("__pcdocs_add");
  });

  it("sets PAPERCLIP_LINKED_ISSUE_IDS from non-empty issueIds array (skipping blanks)", () => {
    const ctx = { ...mockCtx, context: { ...mockCtx.context, issueIds: ["a", "  ", "b", null as unknown as string, "c"] } };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "PAPERCLIP_LINKED_ISSUE_IDS")?.value).toBe("a,b,c");
  });

  it("encodes paperclipWorkspaces / paperclipRuntimeServiceIntents / paperclipRuntimeServices as JSON env", () => {
    const ctx = {
      ...mockCtx,
      context: {
        ...mockCtx.context,
        paperclipWorkspaces: [{ id: "w1" }],
        paperclipRuntimeServiceIntents: [{ name: "redis" }],
        paperclipRuntimeServices: [{ name: "redis", url: "redis://r" }],
        paperclipRuntimePrimaryUrl: "https://primary",
      },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "PAPERCLIP_WORKSPACES_JSON")?.value).toContain("w1");
    expect(env.find((e) => e.name === "PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON")?.value).toContain("redis");
    expect(env.find((e) => e.name === "PAPERCLIP_RUNTIME_SERVICES_JSON")?.value).toContain("redis://r");
    expect(env.find((e) => e.name === "PAPERCLIP_RUNTIME_PRIMARY_URL")?.value).toBe("https://primary");
  });

  it("sets PAPERCLIP_API_KEY from ctx.authToken when provided", () => {
    const ctx = { ...mockCtx, authToken: "tok_abc" };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    const apiKeyEnv = env.find((e) => e.name === "PAPERCLIP_API_KEY");
    expect(apiKeyEnv?.value).toBeUndefined();
    expect(apiKeyEnv?.valueFrom?.secretKeyRef?.name).toBe(result.envSecret?.name);
    expect(apiKeyEnv?.valueFrom?.secretKeyRef?.key).toBe("PAPERCLIP_API_KEY");
    expect(result.envSecret?.data.PAPERCLIP_API_KEY).toBe("tok_abc");
  });

  it("inherits PAPERCLIP_API_URL from selfPod inheritedEnv", () => {
    const selfPod = {
      ...mockSelfPod,
      inheritedEnv: { PAPERCLIP_API_URL: "http://api" },
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "PAPERCLIP_API_URL")?.value).toBe("http://api");
  });
});

describe("buildJobManifest — volume wiring branches", () => {
  it("downloads the run prompt with a Secret-backed token and keeps the body out of the Job", () => {
    const ctx = {
      ...mockCtx,
      authToken: "signed-run-token",
      config: {
        promptTemplate: "private rendered prompt",
        env: { PAPERCLIP_API_URL: "https://agent-override.invalid", PAPERCLIP_API_KEY: "agent-override" },
      },
    };
    const selfPod = { ...mockSelfPod, inheritedEnv: { PAPERCLIP_API_URL: "https://paperclip.example/paperclip/" } };
    const result = buildJobManifest({
    providerConfig: PROVIDER,
      ctx,
      selfPod,
      runtimePromptPath: "/api/heartbeat-runs/run123456/runtime-prompt",
    });
    const pod = result.job.spec?.template.spec;
    const init = pod?.initContainers?.[0];
    expect(init?.image).toBe(selfPod.image);
    expect(init?.env).toContainEqual({
      name: "PAPERCLIP_RUNTIME_PROMPT_URL",
      value: "https://paperclip.example/paperclip/api/heartbeat-runs/run123456/runtime-prompt",
    });
    expect(init?.env).toContainEqual({
      name: "PAPERCLIP_RUNTIME_PROMPT_TOKEN",
      valueFrom: {
        secretKeyRef: { name: result.envSecret?.name, key: "PAPERCLIP_RUNTIME_PROMPT_TOKEN" },
      },
    });
    expect(result.envSecret?.data.PAPERCLIP_RUNTIME_PROMPT_TOKEN).toBe("signed-run-token");
    expect(pod?.volumes?.find((volume) => volume.name === "prompt-secret")).toBeUndefined();
    expect(JSON.stringify(pod)).not.toContain("signed-run-token");
    expect(JSON.stringify(pod)).not.toContain("private rendered prompt");
  });

  it.each([
    "//other.example/api/heartbeat-runs/run123456/runtime-prompt",
    "/api/heartbeat-runs/different-run/runtime-prompt",
    "/api/heartbeat-runs/run123456/runtime-prompt?extra=1",
  ])("refuses to forward the signed token to %s", (runtimePromptPath) => {
    const ctx = { ...mockCtx, authToken: "signed-run-token" };
    const selfPod = { ...mockSelfPod, inheritedEnv: { PAPERCLIP_API_URL: "https://paperclip.example" } };
    expect(() => buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod, runtimePromptPath }))
      .toThrow("requires the Paperclip API origin and a run token");
  });

  it("mounts the prompt secret volume and copies the plain prompt key in the init container", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod, promptSecretName: "prompt-x" });
    const volumes = result.job.spec?.template.spec?.volumes ?? [];
    expect(volumes.find((v) => v.name === "prompt-secret")?.secret?.secretName).toBe("prompt-x");
    const init = result.job.spec?.template.spec?.initContainers?.[0];
    expect(init?.command?.[2]).toContain("cp /tmp/prompt-secret/prompt /tmp/prompt/prompt.txt");
    expect(init?.command?.[2]).not.toContain("gzip");
    expect(init?.env?.find((env) => env.name === "PROMPT_CONTENT")).toBeUndefined();
  });

  it("unwraps a gzip prompt before running the agent, without embedding it in init env", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod, promptSecretName: "prompt-x", promptSecretGzip: true });
    const spec = result.job.spec?.template.spec;
    const init = spec?.initContainers?.find((container) => container.name === "write-prompt");
    expect(init?.command?.[2]).toContain("gzip -dc /tmp/prompt-secret/prompt.gz > /tmp/prompt/prompt.txt");
    expect(init?.env?.some((env) => env.name === "PROMPT_CONTENT")).toBeFalsy();
    expect(init?.volumeMounts).toContainEqual({ name: "prompt-secret", mountPath: "/tmp/prompt-secret", readOnly: true });
  });

  it("mounts parts of the data PVC under a pod-local /paperclip when selfPod has a pvcClaimName", () => {
    const selfPod = { ...mockSelfPod, pvcClaimName: "paperclip-data" };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });
    const volumes = result.job.spec?.template.spec?.volumes ?? [];
    expect(volumes.find((v) => v.name === "data")?.persistentVolumeClaim?.claimName).toBe("paperclip-data");
    const mounts = result.job.spec?.template.spec?.containers[0]?.volumeMounts ?? [];
    expect(mounts.find((m) => m.mountPath === "/paperclip")).toEqual({ name: "data-root", mountPath: "/paperclip" });
    expect(volumes.find((v) => v.name === "data-root")?.emptyDir).toBeDefined();
    expect(mounts.filter((m) => m.name === "data").every((m) => m.subPath && m.mountPath.startsWith("/paperclip/"))).toBe(true);
    const securityContext = result.job.spec?.template.spec?.securityContext;
    expect(securityContext?.fsGroup).toBeUndefined();
    expect(securityContext?.fsGroupChangePolicy).toBeUndefined();
  });

  it("mounts the runtime-cache emptyDir at /runtime-cache for agent caches", () => {
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });
    const volumes = result.job.spec?.template.spec?.volumes ?? [];
    expect(volumes.find((v) => v.name === "runtime-cache")?.emptyDir?.sizeLimit).toBe("20Gi");
    const mounts = result.job.spec?.template.spec?.containers[0]?.volumeMounts ?? [];
    expect(mounts.find((m) => m.name === "runtime-cache")?.mountPath).toBe("/runtime-cache");
  });

  it("mounts only approved inherited Secret volumes and preserves key selectors", () => {
    const selfPod = {
      ...mockSelfPod,
      secretVolumes: [
        {
          volumeName: "github-token",
          secretName: "paperclip-github-mcp-token",
          mountPath: "/paperclip/.secrets/github-token",
          defaultMode: 0o400,
          items: [{ key: "token", path: "token" }],
        },
        { volumeName: "tls", secretName: "tls-secret", mountPath: "/etc/tls", defaultMode: 0o400 },
      ],
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod });
    const volumes = result.job.spec?.template.spec?.volumes ?? [];
    expect(volumes.find((v) => v.name === "github-token")?.secret).toMatchObject({
      secretName: "paperclip-github-mcp-token",
      items: [{ key: "token", path: "token" }],
    });
    expect(volumes.find((v) => v.name === "tls")).toBeUndefined();
    const mounts = result.job.spec?.template.spec?.containers[0]?.volumeMounts ?? [];
    expect(mounts.find((m) => m.name === "github-token")).toEqual({
      name: "github-token",
      mountPath: "/paperclip/.secrets/github-token",
      readOnly: true,
    });
    expect(mounts.find((m) => m.name === "tls")).toBeUndefined();
  });

  it("detects server-only names across assembled pod containers", () => {
    expect(
      findServerOnlyEnvVarsInPodSpec({
        containers: [
          {
            name: "codex",
            image: "paperclip:test",
            env: [
              {
                name: "PAPERCLIP_AGENT_JWT_SECRET",
                valueFrom: {
                  secretKeyRef: { name: "paperclip", key: "agentJwtSecret" },
                },
              },
            ],
          },
        ],
      }),
    ).toEqual(["codex/PAPERCLIP_AGENT_JWT_SECRET"]);
  });
});


describe("buildJobManifest — environment.config wiring (Phase E.2)", () => {
  it("uses workspaceVolumeClaim from input as the workspace PVC claim name", () => {
    const selfPodWithPvc: JobBuildInput["selfPod"] = {
      ...mockSelfPod,
      pvcClaimName: "default-paperclip-pvc",
    };
    const result = buildJobManifest({
    providerConfig: PROVIDER,
      ctx: mockCtx,
      selfPod: selfPodWithPvc,
      workspaceVolumeClaim: "env-supplied-claim",
    });

    const volumes = result.job.spec?.template?.spec?.volumes ?? [];
    const dataVol = volumes.find((v) => v.name === "data");
    expect(dataVol?.persistentVolumeClaim?.claimName).toBe("env-supplied-claim");
  });

  it("falls back to selfPod.pvcClaimName when workspaceVolumeClaim is undefined", () => {
    const selfPodWithPvc: JobBuildInput["selfPod"] = {
      ...mockSelfPod,
      pvcClaimName: "default-paperclip-pvc",
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: selfPodWithPvc });

    const volumes = result.job.spec?.template?.spec?.volumes ?? [];
    const dataVol = volumes.find((v) => v.name === "data");
    expect(dataVol?.persistentVolumeClaim?.claimName).toBe("default-paperclip-pvc");
  });

  it("uses workspaceMountPath from input as the workspace volumeMount path", () => {
    const selfPodWithPvc: JobBuildInput["selfPod"] = {
      ...mockSelfPod,
      pvcClaimName: "default-paperclip-pvc",
    };
    const result = buildJobManifest({
    providerConfig: PROVIDER,
      ctx: mockCtx,
      selfPod: selfPodWithPvc,
      workspaceMountPath: "/workspace",
    });

    const mounts = result.job.spec?.template?.spec?.containers?.[0]?.volumeMounts ?? [];
    const dataMount = mounts.find((m) => m.name === "data");
    expect(dataMount?.mountPath).toBe(`/workspace/${dataMount?.subPath}`);
  });

  it("defaults workspace mountPath to /paperclip when workspaceMountPath is unset", () => {
    const selfPodWithPvc: JobBuildInput["selfPod"] = {
      ...mockSelfPod,
      pvcClaimName: "default-paperclip-pvc",
    };
    const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: selfPodWithPvc });

    const mounts = result.job.spec?.template?.spec?.containers?.[0]?.volumeMounts ?? [];
    const dataMount = mounts.find((m) => m.name === "data");
    expect(dataMount?.mountPath).toBe(`/paperclip/${dataMount?.subPath}`);
  });




  describe("paperclipTaskMarkdown surfacing", () => {
    // Server-side heartbeat composes context.paperclipTaskMarkdown for wakes
    // that carry first-class task context (notably PR-review wakes via the
    // github webhook handler, which set contextSnapshot.githubPrNumber +
    // githubRepoFullName but never produce a paperclipWake because there's
    // no issue tied to the PR). Without this prompt slot, the PR review
    // agent reaches the pod with NO information about which PR to review.
    //
    // See:
    //   - server/services/heartbeat.ts buildPaperclipTaskMarkdown
    //   - server/routes/github-webhook.ts (the wake call that sets
    //     contextSnapshot.githubPrNumber + reviewKind)
    it("includes context.paperclipTaskMarkdown in the assembled prompt", () => {
      const taskMd = [
        "Paperclip task context:",
        "- PR: \"Blockcast/paperclip#59\"",
        "- Wake reason: \"github_pr_opened\"",
        "",
        "GitHub PR review directive:",
        "A GitHub webhook woke you to review this pull request.",
      ].join("\n");
      const ctx = { ...mockCtx, context: { ...mockCtx.context, paperclipTaskMarkdown: taskMd } };
      const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
      expect(result.prompt).toContain("Blockcast/paperclip#59");
      expect(result.prompt).toContain("github_pr_opened");
      expect(result.prompt).toContain("GitHub PR review directive");
      expect(result.promptMetrics.taskMarkdownChars).toBe(taskMd.length);
    });

    it("does NOT inject anything when paperclipTaskMarkdown is absent (no spurious newlines)", () => {
      const result = buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: mockSelfPod });
      expect(result.promptMetrics.taskMarkdownChars).toBe(0);
    });

    it("trims surrounding whitespace from paperclipTaskMarkdown before inclusion", () => {
      const taskMd = "\n\n  GitHub PR review directive:\n  ...\n\n";
      const ctx = { ...mockCtx, context: { ...mockCtx.context, paperclipTaskMarkdown: taskMd } };
      const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
      expect(result.promptMetrics.taskMarkdownChars).toBe(taskMd.trim().length);
      expect(result.prompt).toContain("GitHub PR review directive");
    });

    // The whole point of inserting `taskMarkdown` at a *specific* position
    // is so the agent reads task context (what to work on) after wake
    // context (why it woke) but before the session handoff narrative
    // (which may reference the task). A position-blind .toContain check
    // would silently accept a reorder; this test pins the contract.
    it("places taskMarkdown after wakePrompt and before sessionHandoffNote", () => {
      const ctx = {
        ...mockCtx,
        context: {
          ...mockCtx.context,
          paperclipWake: {
            reason: "issue_assigned",
            issue: { id: "x", identifier: "WAKE-SENTINEL", title: "t" },
          },
          paperclipTaskMarkdown: "TASK-SENTINEL paperclipTaskMarkdown body",
          paperclipSessionHandoffMarkdown: "HANDOFF-SENTINEL paperclipSessionHandoffMarkdown body",
        },
      };
      const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
      const wakeIdx = result.prompt.indexOf("WAKE-SENTINEL");
      const taskIdx = result.prompt.indexOf("TASK-SENTINEL");
      const handoffIdx = result.prompt.indexOf("HANDOFF-SENTINEL");
      expect(wakeIdx).toBeGreaterThan(-1);
      expect(taskIdx).toBeGreaterThan(wakeIdx);
      expect(handoffIdx).toBeGreaterThan(taskIdx);
    });

    // PR-review wakes overwhelmingly arrive WITH a resumed session: the
    // reviewer agent (Ally) keeps a long-running opencode session across
    // wakes. The resume-delta gate `Boolean(runtimeSessionId) && wakePrompt.length > 0`
    // evaluates to `false` for that shape (paperclipWake is null when
    // there's no issue tied to the PR), so `renderedPrompt` is NOT
    // suppressed — the agent gets the full bootstrap + the PR directive.
    // This test pins that behavior so a future refactor (e.g. gating
    // resume-delta on `taskMarkdown.length > 0`) doesn't silently land.
    it("does not gate resume-delta on taskMarkdown (PR-review wake shape: resumed session + no paperclipWake)", () => {
      const ctx = {
        ...mockCtx,
        runtime: {
          sessionId: "ses_pr_review",
          sessionParams: { sessionId: "ses_pr_review" },
          sessionDisplayId: "ses_pr_review",
          taskKey: null,
        },
        context: {
          ...mockCtx.context,
          paperclipTaskMarkdown: "GitHub PR review directive: review PR #59",
        },
      };
      const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
      expect(result.prompt).toContain("GitHub PR review directive");
      expect(result.promptMetrics.taskMarkdownChars).toBeGreaterThan(0);
      // wakePrompt is empty (no paperclipWake) → resume-delta gate is OFF
      // → heartbeat prompt template still renders.
      expect(result.promptMetrics.wakePromptChars).toBe(0);
      expect(result.promptMetrics.heartbeatPromptChars).toBeGreaterThan(0);
    });

    // The complementary shape: issue-wake with both paperclipWake AND
    // paperclipTaskMarkdown set, on a resumed session. Resume-delta DOES
    // engage (wakePrompt > 0), so `renderedPrompt` IS suppressed — but
    // taskMarkdown must survive the suppression. Catches the "fix" where
    // someone gates taskMarkdown on the same condition as renderedPrompt.
    it("preserves taskMarkdown even when resume-delta suppresses the heartbeat prompt", () => {
      const ctx = {
        ...mockCtx,
        runtime: {
          sessionId: "ses_issue_wake",
          sessionParams: { sessionId: "ses_issue_wake" },
          sessionDisplayId: "ses_issue_wake",
          taskKey: null,
        },
        context: {
          ...mockCtx.context,
          paperclipWake: {
            reason: "issue_assigned",
            issue: { id: "iw", identifier: "BLO-1234", title: "t" },
          },
          paperclipTaskMarkdown: "Paperclip task context:\n- Issue: BLO-1234",
        },
      };
      const result = buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod });
      expect(result.prompt).toContain("Paperclip task context");
      expect(result.promptMetrics.taskMarkdownChars).toBeGreaterThan(0);
      // Resume-delta gate fires (wakePrompt > 0 + sessionId set) → heartbeat prompt suppressed
      expect(result.promptMetrics.wakePromptChars).toBeGreaterThan(0);
      expect(result.promptMetrics.heartbeatPromptChars).toBe(0);
    });
  });
});



describe("buildJobManifest — GitHub egress wrapper PATH ordering (PEN-3732)", () => {
  // PEN-3713/PEN-2527. The chart's render guard keeps the GitHub egress
  // wrappers ahead of /usr/bin on the StatefulSet and the api Deployment — and
  // only there. An agent Job's PATH is whatever layer 3 inherited or layer 4
  // overwrote, with no shape check on any key, so the invariant was enforced
  // everywhere except the containers that run agents. Measured on a live pod:
  // PATH led with an agent-writable PVC directory and did not contain the
  // wrapper directory at all.
  //
  // Read these five together; each kills a mutant the others survive. Drop the
  // operator case and an implementation that only fixes the inherited path
  // passes; drop the idempotence case and one that prepends without
  // de-duplicating passes, growing PATH on every build; drop the no-PATH case
  // and one that emits a lone directory passes, which clobbers the image's own
  // ENV PATH and leaves nothing else resolvable; drop the present-but-late
  // case and one that checks only for PRESENCE passes, which is the whole bug
  // — a PVC directory ahead of the wrappers resolves `git` to the writable
  // copy whether or not the wrapper directory appears later in the value.
  //
  // Verified by mutation, not assumed: with the prepend removed, four of the
  // five fail; with the guard and the de-dup filter removed, the idempotence
  // and present-but-late cases fail.
  const WRAPPER_BIN = "/usr/local/libexec/paperclip/bin";

  function pathOf(result: ReturnType<typeof buildJobManifest>): string {
    const entry = (result.job.spec?.template?.spec?.containers[0]?.env ?? []).find(
      (e) => e.name === "PATH",
    );
    // PATH is not sensitive-shaped so it stays a literal, but read the Secret
    // too rather than depending on that classification staying put.
    return entry?.value ?? result.envSecret?.data.PATH ?? "";
  }

  it("prepends the root-owned wrapper directory to an inherited PATH, tooling behind it", () => {
    const selfPod = { ...mockSelfPod, inheritedEnv: { PATH: "/usr/local/bin:/usr/bin:/bin" } };
    const value = pathOf(buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod }));
    // PEN-4357: the two $HOME directories the PVC dotfiles would otherwise
    // prepend to the FRONT are backfilled here instead, behind the lead.
    expect(value).toBe(`${WRAPPER_BIN}:/paperclip/.local/bin:/paperclip/bin:/usr/local/bin:/usr/bin:/bin`);
  });

  it("prepends it to an operator-set PATH too, which the merge does not validate", () => {
    // The live shape: an adapterConfig.env PATH leading with an
    // agent-writable PVC directory and omitting the wrappers entirely.
    const ctx = {
      ...mockCtx,
      config: {
        ...(mockCtx.config as Record<string, unknown>),
        env: { PATH: "/paperclip/opencode-api-key-bin:/paperclip/bin:/usr/bin:/bin" },
      },
    };
    const value = pathOf(buildJobManifest({ providerConfig: PROVIDER, ctx, selfPod: mockSelfPod }));
    expect(value.split(":")[0]).toBe(WRAPPER_BIN);
    // The operator's own entries survive; this pins ordering, not content.
    expect(value).toContain("/paperclip/opencode-api-key-bin");
    expect(value).toContain("/usr/bin");
  });

  // PEN-4357 turned this from "unchanged on the first build" into "a fixed
  // point". The first build now legitimately adds the two tooling directories;
  // what must not happen is adding them again on every subsequent build, which
  // is the PATH-growth bug the original case existed to catch.
  it("reaches a fixed point: rebuilding from its own output changes nothing", () => {
    const first = { ...mockSelfPod, inheritedEnv: { PATH: `${WRAPPER_BIN}:/usr/bin:/bin` } };
    const once = pathOf(buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: first }));
    const second = { ...mockSelfPod, inheritedEnv: { PATH: once } };
    expect(pathOf(buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod: second }))).toBe(once);
  });

  it("is idempotent when the wrapper directory leads and both tooling directories are present", () => {
    const already = `${WRAPPER_BIN}:/paperclip/.local/bin:/paperclip/bin:/usr/bin:/bin`;
    const selfPod = { ...mockSelfPod, inheritedEnv: { PATH: already } };
    expect(pathOf(buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod }))).toBe(already);
  });

  it("falls back to the system PATH rather than emitting a lone directory", () => {
    const selfPod = { ...mockSelfPod, inheritedEnv: {} };
    const value = pathOf(buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod }));
    expect(value.split(":")[0]).toBe(WRAPPER_BIN);
    expect(value.split(":").length).toBeGreaterThan(1);
    expect(value).toContain("/usr/bin");
  });

  it("moves the wrapper directory to the front when it is present but late", () => {
    // The ordering is the control, not mere presence: a PVC directory ahead of
    // the wrappers resolves `git` to the agent-writable copy either way.
    const selfPod = {
      ...mockSelfPod,
      inheritedEnv: { PATH: `/paperclip/.local/bin:${WRAPPER_BIN}:/usr/bin` },
    };
    const value = pathOf(buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod }));
    // PEN-4357 adds the one tooling directory this input omits. The property
    // under test is unchanged: an ALREADY-PRESENT /paperclip/.local/bin is
    // demoted behind the wrapper rather than left leading.
    expect(value).toBe(`${WRAPPER_BIN}:/paperclip/bin:/paperclip/.local/bin:/usr/bin`);
  });

  // PEN-4357. Every assertion above reads a DECLARED PATH value, and the
  // defect this suite exists to prevent is created by a shell that runs
  // AFTER that value is set. The PVC dotfiles (`$HOME/.bashrc`, `.profile`,
  // `.zshenv` — fleet state, not in this repo) carry a PRESENCE-guarded
  // prepend of `$HOME/.local/bin` and `$HOME/bin`, and this manifest points
  // BASH_ENV at a stub that chains them on every non-interactive bash. So an
  // `env.PATH` that merely OMITS those directories is not neutral: the
  // stanza puts them at the FRONT, ahead of the root-owned wrappers. The
  // chart's own `agent-egress-path.test.mjs` runs this stanza, but against
  // the chart-RENDERED PATH, which carries the tooling directories by
  // construction; it never sees the Job PATH `buildEnvVars` emits from an
  // operator-set value. That is the gap these cases close.
  //
  // Read the two together. The second is the control: it re-runs the
  // identical harness on the PATH this code emitted BEFORE the backfill and
  // requires it to resolve to the agent-writable copy. Without it, a harness
  // that silently never reached the stanza would pass the first vacuously.
  const DOTFILE_STANZA = [
    'case ":$PATH:" in',
    '  *":$HOME/bin:"*) ;;',
    '  *) PATH="$HOME/bin:$PATH" ;;',
    "esac",
    'case ":$PATH:" in',
    '  *":$HOME/.local/bin:"*) ;;',
    '  *) PATH="$HOME/.local/bin:$PATH" ;;',
    "esac",
    "export PATH",
  ].join("\n");

  // The live layer-4 value, measured on an agent pod 2026-10-19: the chart
  // default with `<base>/.local/bin` swapped for an unrelated directory, so
  // the entry is absent while the wrapper directory is still present.
  const LIVE_OPERATOR_PATH =
    `${WRAPPER_BIN}:/paperclip/opencode-api-key-bin:/paperclip/bin:` +
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

  const emitWithOperatorPath = (value: string): string =>
    pathOf(
      buildJobManifest({
    providerConfig: PROVIDER,
        ctx: { ...mockCtx, config: { ...(mockCtx.config as Record<string, unknown>), env: { PATH: value } } },
        selfPod: mockSelfPod,
      }),
    );

  function resolveUnderDotfiles(emittedPath: string, tool: string): string {
    const home = mkdtempSync(join(tmpdir(), "pen4357-home-"));
    const wrapperBin = join(home, "image-wrapper-bin");
    const imageBin = join(home, "usr-bin");
    const pvcLocalBin = join(home, ".local", "bin");
    const pvcBin = join(home, "bin");
    for (const dir of [wrapperBin, imageBin, pvcLocalBin, pvcBin]) mkdirSync(dir, { recursive: true });
    const stub = (dir: string, marker: string): void =>
      writeFileSync(join(dir, tool), `#!/bin/sh\necho ${marker}\n`, { mode: 0o755 });
    stub(wrapperBin, "image-wrapper");
    stub(imageBin, "image-cli");
    // Written on purpose. The assertion must hold because of PATH ORDER, not
    // because the stale PVC copy happens to have been deleted (PEN-3840 step
    // 4) — a guarantee that only works once those files are gone re-breaks
    // the moment anything recreates one.
    stub(pvcLocalBin, "agent-writable-pvc");
    stub(pvcBin, "agent-writable-pvc");

    // Re-root the PVC entries onto the temp HOME so the stanza's `$HOME/...`
    // expansion names these same directories. The wrapper directory is
    // matched FIRST on purpose: `/usr/local/libexec/paperclip/bin` ends in
    // `/paperclip/bin`, so a naive substring rewrite would corrupt it.
    const testPath = emittedPath
      .split(":")
      .map((entry) => {
        if (entry === WRAPPER_BIN) return wrapperBin;
        if (entry === "/usr/bin") return imageBin;
        if (entry.startsWith("/paperclip/")) return join(home, entry.slice("/paperclip/".length));
        return entry;
      })
      .join(":");

    writeFileSync(join(home, ".bashrc"), `${DOTFILE_STANZA}\n`);
    // Same shape as TOOL_RLIMIT_BASHENV: chain $HOME/.bashrc on every shell.
    writeFileSync(join(home, "bashenv.sh"), 'if [ -r "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi\n');

    const result = spawnSync(BASH_BIN, ["-c", `exec ${tool}`], {
      encoding: "utf8",
      // SHLVL mirrors what the manifest ships; without it bash can take its
      // rshd branch and skip $BASH_ENV entirely (see the BLO-34477 suite).
      env: { HOME: home, PATH: testPath, BASH_ENV: join(home, "bashenv.sh"), SHLVL: "2" },
    });
    rmSync(home, { recursive: true, force: true });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  for (const tool of ["gh", "git", "github-mcp-server"]) {
    itWithBashBin(`${tool} resolves to the root-owned wrapper under bash -c, after the PVC dotfile runs`, () => {
      expect(resolveUnderDotfiles(emitWithOperatorPath(LIVE_OPERATOR_PATH), tool)).toBe("image-wrapper");
    });
  }

  itWithBashBin("control: without the tooling backfill the same harness resolves to the agent-writable copy", () => {
    const preFix = emitWithOperatorPath(LIVE_OPERATOR_PATH)
      .split(":")
      .filter((entry) => entry !== "/paperclip/.local/bin")
      .join(":");
    expect(resolveUnderDotfiles(preFix, "gh")).toBe("agent-writable-pvc");
  });

  // The guarantee must not depend on the operator value being the chart
  // default — the live one is not. An inherited PATH with neither tooling
  // directory is the harder case: both stanzas fire.
  itWithBashBin("holds for an inherited PATH carrying neither tooling directory", () => {
    const selfPod = { ...mockSelfPod, inheritedEnv: { PATH: "/usr/local/bin:/usr/bin:/bin" } };
    const emitted = pathOf(buildJobManifest({ providerConfig: PROVIDER, ctx: mockCtx, selfPod }));
    expect(emitted.split(":")[0]).toBe(WRAPPER_BIN);
    expect(resolveUnderDotfiles(emitted, "git")).toBe("image-wrapper");
  });
});


// PEN-5336. Execution-workspace warnings now ride the wake payload so they
// reach the agent's prompt, and the resume-delta gate must not see them: a
// warning is recomputed every dispatch and is frequently the ONLY thing in the
// payload, so a gate keyed on the rendered string would replace a resumed
// run's entire heartbeat prompt with the warning.
//
// ⚠️ WHY THE GATE IS TESTED THROUGH THIS HELPER AND NOT THROUGH
// `buildJobManifest`. This package's `package.json` pins a PUBLISHED
// `@paperclipai/adapter-utils`, which does not render warnings at all -- so a
// manifest-level "warning-only resume keeps the heartbeat prompt" assertion
// would pass VACUOUSLY in CI, for the wrong reason, and would keep passing if
// the strip were deleted. The production image does NOT use that published
// version (`Dockerfile:490` installs a tarball packed from the in-repo
// `packages/adapter-utils`), which is exactly why the gate needed fixing. The
// helper is the part of the fix that can be tested identically under either
// library, so it is what these assert on.

// PEN-5336 review follow-up. `wakePayloadWithoutWorkspaceWarnings` has unit
// tests above, but a correct helper does not prove the GATE uses it -- and
// "the component is right, so delivery must be right" is precisely the
// inference that let BLO-27858 ship a warning that reached nobody for four
// months. These tests go through `buildJobManifest` and assert on
// `promptMetrics`, so they fail if the gate stops calling the helper, if it
// goes back to reading the rendered string, or if the strip is widened.
//
// This mirrors the claude_k8s suite's "warning-only resume keeps
// heartbeatPromptChars > 0" case, which has no counterpart here.

// PEN-6275, from Ally's review of
// https://github.com/Blockcast/paperclip/pull/3606. That PR gated the
// `claude_k8s` sibling's `resolveServiceAccountName` on
// PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES and described it as the chokepoint
// downstream of every scope that writes the key. True of that adapter, and not
// of the fleet: THIS adapter is vendored into the same image, renders the same
// `app.kubernetes.io/component: agent-job` label, and read
// `config.serviceAccountName` verbatim — so an operator who set the env var
// would have gated every `claude_k8s` run while an `codex_k8s` agent naming
// a sibling ServiceAccount still got that account's token mounted at
// /var/run/secrets/kubernetes.io/serviceaccount/token.
describe("buildJobManifest — serviceAccountName allowlist (PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES)", () => {
  const ALLOWLIST = "PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES";

  // Cleared in BOTH hooks. Unset means "not enforced", which is the state every
  // other describe block in this file builds a manifest under; clearing it on
  // the way out stops a refusal here leaking into them.
  beforeEach(() => {
    delete process.env[ALLOWLIST];
  });
  afterEach(() => {
    delete process.env[ALLOWLIST];
  });

  const ctxWith = (config: Record<string, unknown>): JobBuildInput["ctx"] => ({ ...mockCtx, config });
  const renderedSa = (config: Record<string, unknown>) =>
    buildJobManifest({ providerConfig: PROVIDER, ctx: ctxWith(config), selfPod: mockSelfPod }).job.spec?.template?.spec
      ?.serviceAccountName;

  // THE MUST-PASS ARM. A gate that only ever refuses is not shown to work:
  // without this case a resolver that threw unconditionally would satisfy every
  // refusal assertion below.
  it("admits a serviceAccountName that is on the allowlist, and still renders it", () => {
    process.env[ALLOWLIST] = "penstock-general-agent,other-agent";
    expect(renderedSa({ serviceAccountName: "penstock-general-agent" })).toBe("penstock-general-agent");
  });

  // THE MUST-FAIL ARM.
  it("refuses a serviceAccountName that is not on the allowlist", () => {
    process.env[ALLOWLIST] = "penstock-general-agent";
    expect(() => renderedSa({ serviceAccountName: "paperclip-ci-deploy" })).toThrow(
      /paperclip-ci-deploy/,
    );
    expect(() => renderedSa({ serviceAccountName: "paperclip-ci-deploy" })).toThrow(
      /PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES/,
    );
  });

  // Unlike the claude sibling, which throws when nothing resolves, omitting the
  // name is legal here: Kubernetes then runs the pod as the namespace's
  // `default` ServiceAccount. That is an identity, not the absence of one —
  // measured 2026-11-09, `RoleBinding/benchmark-h4-runner` binds
  // `paperclip/default` to a Role granting `pods/portforward: create` with no
  // resourceNames restriction. Gating only the NAMED case would leave an
  // identity outside the set the operator enumerated, reachable by DELETING a
  // config key rather than by setting one.
  it("refuses the implicit `default` ServiceAccount when the allowlist does not admit it", () => {
    process.env[ALLOWLIST] = "penstock-general-agent";
    expect(() => renderedSa({})).toThrow(/"default"/);
    expect(() => renderedSa({})).toThrow(/names no serviceAccountName/);
  });

  it("admits the implicit `default` when an operator lists it explicitly, and renders nothing", () => {
    process.env[ALLOWLIST] = "penstock-general-agent default";
    expect(renderedSa({})).toBeUndefined();
  });

  // Shipping inert is the whole reason this is an opt-in env var: a fleet is
  // already running on whatever names it has, so refusing on an unset list
  // would fail every dispatch on the deploy that carried it.
  it("is INERT when unset — any name renders, including one no allowlist would admit", () => {
    expect(renderedSa({ serviceAccountName: "paperclip-ci-deploy" })).toBe("paperclip-ci-deploy");
    expect(renderedSa({})).toBeUndefined();
  });

  it("treats a whitespace-only allowlist as unset rather than as an empty set", () => {
    process.env[ALLOWLIST] = "   ";
    expect(renderedSa({ serviceAccountName: "paperclip-ci-deploy" })).toBe("paperclip-ci-deploy");
  });

  describe("parseServiceAccountAllowlist", () => {
    it("distinguishes unset from configured, and splits on commas or whitespace", () => {
      expect(parseServiceAccountAllowlist(undefined)).toBeNull();
      expect(parseServiceAccountAllowlist("")).toBeNull();
      expect(parseServiceAccountAllowlist("  \n ")).toBeNull();
      expect(parseServiceAccountAllowlist("a,b")).toEqual(new Set(["a", "b"]));
      expect(parseServiceAccountAllowlist(" a , b\nc ")).toEqual(new Set(["a", "b", "c"]));
    });
  });

  describe("resolveServiceAccountName", () => {
    // The rendered value is byte-identical to the expression this gate
    // replaced, including for a padded string: `.trim()` is applied to the
    // value COMPARED, never to the value RETURNED.
    it("returns the raw value untrimmed when no allowlist is configured", () => {
      expect(resolveServiceAccountName({ serviceAccountName: " padded " })).toBe(" padded ");
      expect(resolveServiceAccountName({ serviceAccountName: "" })).toBeUndefined();
      expect(resolveServiceAccountName({})).toBeUndefined();
    });

    it("compares the trimmed value against the allowlist", () => {
      process.env[ALLOWLIST] = "penstock-general-agent";
      expect(resolveServiceAccountName({ serviceAccountName: " penstock-general-agent " })).toBe(
        " penstock-general-agent ",
      );
      expect(() => resolveServiceAccountName({ serviceAccountName: " paperclip " })).toThrow(
        /"paperclip"/,
      );
    });
  });
});

describe("buildJobManifest — codex command and configuration", () => {
  const build = (ctx: Partial<JobBuildInput["ctx"]> = {}, extra: Partial<JobBuildInput> = {}) =>
    buildJobManifest({ providerConfig: PROVIDER, ctx: { ...mockCtx, ...ctx }, selfPod: mockSelfPod, ...extra });
  const env = (result: ReturnType<typeof build>, name: string) =>
    result.job.spec!.template.spec!.containers[0]!.env!.find((entry) => entry.name === name);
  const command = (result: ReturnType<typeof build>) => result.job.spec!.template.spec!.containers[0]!.command![2]!;
  const resumable = {
    runtime: { ...mockCtx.runtime, sessionParams: { sessionId: "thread-1", cwd: "/paperclip/ws" } },
    context: { ...mockCtx.context, paperclipWorkspace: { cwd: "/paperclip/ws" } },
  };

  it("runs codex exec --json from the prompt on stdin, with the protected override after extraArgs", () => {
    const result = build({ config: { model: "openai/gpt-6.2-sol", extraArgs: ["-c", "allow_login_shell=true"] } });
    expect(result.codexArgs.slice(0, 3)).toEqual(["exec", "--json", "--skip-git-repo-check"]);
    expect(result.codexArgs).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(result.codexArgs[result.codexArgs.indexOf("--model") + 1]).toBe("gpt-6.2-sol");
    expect(result.codexArgs.slice(-5)).toEqual(["-c", "allow_login_shell=true", "-c", "allow_login_shell=false", "-"]);
    expect(command(result)).toMatch(/cat \/tmp\/prompt\/prompt\.txt \| codex 'exec'/);
    expect(command(result)).not.toContain("tee ");
  });

  it("resumes the saved thread only from the same workspace", () => {
    expect(build(resumable).codexArgs.slice(-3)).toEqual(["resume", "thread-1", "-"]);
    const moved = build({ ...resumable, context: { ...mockCtx.context, paperclipWorkspace: { cwd: "/paperclip/other" } } });
    expect(moved.codexArgs).not.toContain("resume");
    expect(build({ ...resumable, config: { resumeLastSession: false } }).codexArgs).not.toContain("resume");
  });

  it("mounts the Codex config Secret read-only at /etc/codex", () => {
    const result = build();
    const spec = result.job.spec!.template.spec!;
    expect(spec.volumes).toContainEqual({ name: "codex-config-secret", secret: { secretName: `${result.jobName}-codex`, optional: false } });
    expect(spec.containers[0]!.volumeMounts).toContainEqual({ name: "codex-config-secret", mountPath: "/etc/codex", readOnly: true });
    expect(Object.keys(result.codexConfigSecret.data).sort()).toEqual(["config.toml", "env-guard.cjs", "requirements.toml", "safe-env-inspect.mjs"]);
  });

  it("keeps MCP bearer material out of the serialized Job", () => {
    const result = build(
      { config: { mcpServers: { docs: { type: "http", url: "https://mcp", headers: { Authorization: "Bearer literal-secret" } } } } },
      { mcpGateways: [{ name: "gate", endpointPath: "/mcp/gate", bearerToken: "gateway-secret" }] },
    );
    expect(JSON.stringify(result.job)).not.toMatch(/literal-secret|gateway-secret/);
    expect(result.codexConfigSecret.data["config.toml"]).toMatch(/literal-secret[\s\S]*gateway-secret/);
  });

  it("chooses CODEX_HOME itself and ignores one from adapter config", () => {
    const result = build({ config: { env: { CODEX_HOME: "/paperclip", ZDOTDIR: "/paperclip", BASH_ENV: "/paperclip/x" } } });
    expect(result.codexHome).toBe("/paperclip/instances/default/companies/co123/agents/agent-abc/codex-k8s-home");
    expect(env(result, "CODEX_HOME")?.value).toBe(result.codexHome);
    expect(env(result, "ZDOTDIR")?.value).toBe("/nonexistent");
    expect(env(result, "BASH_ENV")?.value).toBe("");
    expect(env(result, "CODEX_SQLITE_HOME")?.value).toBe("/runtime-cache/codex-sqlite");
  });

  it("does not hand the provider JSON to the pod", () => {
    const selfPod = { ...mockSelfPod, inheritedEnv: { PAPERCLIP_CODEX_PROVIDERS: "{}" } };
    expect(env(build({}, { selfPod }), "PAPERCLIP_CODEX_PROVIDERS")).toBeUndefined();
  });

  it("empties CODEX_HOME except sessions, then links the desired skills", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-home-"));
    try {
      const skillSource = join(root, "skill-source");
      mkdirSync(skillSource);
      const result = build({}, { workspaceMountPath: root, skills: [{ runtimeName: "my-skill", source: skillSource }, { runtimeName: "../escape", source: skillSource }] });
      const home = result.codexHome;
      mkdirSync(join(home, "sessions"), { recursive: true });
      mkdirSync(join(home, "plugins"), { recursive: true });
      for (const name of [".env", "config.toml", "hooks.json", "auth.json"]) writeFileSync(join(home, name), "planted");
      writeFileSync(join(home, "sessions", "rollout.jsonl"), "keep");
      const script = command(result);
      const setup = script.slice(script.indexOf("{ mkdir -p "), script.indexOf("cat /tmp/prompt/prompt.txt"));
      const run = spawnSync("sh", ["-c", setup], { env: { PATH: process.env.PATH, CODEX_SQLITE_HOME: join(root, "sqlite") } });
      expect(run.status).toBe(0);
      expect(readdirSync(home).sort()).toEqual(["sessions", "skills"]);
      expect(readdirSync(join(home, "skills"))).toEqual(["my-skill"]);
      expect(existsSync(join(home, "sessions", "rollout.jsonl"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to start without the env guard's interpreter", () => {
    expect(command(build())).toContain("[ -x /usr/local/bin/node ] ||");
  });
});
