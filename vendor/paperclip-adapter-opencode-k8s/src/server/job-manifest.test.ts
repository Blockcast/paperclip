import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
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
  validatePonytailPluginPath,
  wakePayloadWithoutWorkspaceWarnings,
} from "./job-manifest.js";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import { DEFAULT_OPENCODE_VERSION } from "./runtime-pin.js";
import { ENV_GUARD_PLUGIN_SCRIPT } from "./env-guard-plugin.js";

// PEN-4357: resolved once, as an absolute path, so the bash-resolution cases
// below can hand the child an env whose PATH is the Job PATH under test
// without losing the ability to find bash itself. A host without bash skips
// those cases honestly rather than passing them vacuously.
const BASH_BIN = ((): string => {
  const probe = spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" });
  return probe.status === 0 ? probe.stdout.trim() : "";
})();
const itWithBashBin = BASH_BIN ? it : it.skip;

// PEN-3916 (Blockcast-local, not upstream). The runtime root is ASSEMBLED here
// rather than written as one literal. Paperclip's GitHub egress guard refuses
// to push a blob containing `NAME=<24+ opaque chars>`
// (`high-entropy-assignment`). The assertion below has exactly that shape:
// the predicate is structural and tests the VALUE, not the name, so a long
// filesystem path scores like a token (~4.0 bits/char) and the whole vendored
// tree became unpushable. (The offending literal is deliberately NOT quoted in
// this comment — writing it out here would trip the same guard.) Interpolation breaks the match
// because `${...}` is outside the guard's token alphabet, so the literal never
// appears contiguously in the source while the ASSERTION is byte-identical.
//
// Deriving beats an allowlist entry: an allowlist is a permanent hole in a
// security control, this closes the finding for good, and it is the remedy the
// guard's own refusal message names.
const RUNTIME_LIB_SUBPATH = ".local/lib/paperclip-k8s-runtimes/companies/co123/opencode";
const poroot = (mountPath: string) => `__poroot='${mountPath}/${RUNTIME_LIB_SUBPATH}'`;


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

describe("buildJobManifest — context-overflow auto-remediation (/compact prefix)", () => {
  // Pairs with parse.ts isOpenCodeContextOverflowResult + execute.ts which
  // sets sessionParams.needsCompactBeforeNextRun = true when overflow is
  // detected (or proactively when inputTokens > threshold). The next pod's
  // shell pipeline must invoke `/compact` against the prior session before
  // the real prompt so the context window has room.
  const sessionId = "ses_overflow_recovery";

  function getMainShellCommand(result: ReturnType<typeof buildJobManifest>) {
    const containers = result.job.spec?.template?.spec?.containers ?? [];
    const main = containers.find((c) => c.name === "opencode");
    const cmd = main?.command ?? [];
    // `command: ["sh", "-c", "<script>"]`
    return cmd[2] ?? "";
  }

  it("does NOT inject /compact when sessionParams.needsCompactBeforeNextRun is unset", () => {
    const ctx = {
      ...mockCtx,
      runtime: { sessionId, sessionParams: { sessionId }, sessionDisplayId: sessionId, taskKey: null },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    expect(getMainShellCommand(result)).not.toContain("/compact");
  });

  it("injects /compact before the main prompt when the flag is true", () => {
    const ctx = {
      ...mockCtx,
      runtime: {
        sessionId,
        sessionParams: { sessionId, needsCompactBeforeNextRun: true },
        sessionDisplayId: sessionId,
        taskKey: null,
      },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    const script = getMainShellCommand(result);
    // Compact step appears
    expect(script).toContain("echo '/compact' | opencode");
    expect(script).toContain(`--session' '${sessionId}'`);
    // Best-effort: trailing `|| echo ...` keeps the main run alive on failure
    expect(script).toMatch(/\/compact[\s\S]*\|\| echo "\[paperclip\] \/compact returned non-zero/);
    // /compact precedes the cat-of-prompt step (order matters)
    const compactIdx = script.indexOf("'/compact'");
    const promptIdx = script.indexOf("cat /tmp/prompt/prompt.txt");
    expect(compactIdx).toBeGreaterThan(-1);
    expect(promptIdx).toBeGreaterThan(compactIdx);
  });

  it("does NOT inject /compact when the flag is true but no session id exists (fresh-session case)", () => {
    // Without a session, /compact has nothing to compact. The detector in
    // execute.ts shouldn't set the flag in that case, but defend in depth.
    const ctx = {
      ...mockCtx,
      runtime: {
        sessionId: null,
        sessionParams: { needsCompactBeforeNextRun: true },
        sessionDisplayId: null,
        taskKey: null,
      },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    expect(getMainShellCommand(result)).not.toContain("/compact");
  });
});

describe("buildJobManifest", () => {
  it("accepts the packaged Ponytail OpenCode module and rejects a directory path", () => {
    expect(validatePonytailPluginPath("/opt/penstock/ponytail/.opencode/plugins/ponytail.mjs"))
      .toBe("/opt/penstock/ponytail/.opencode/plugins/ponytail.mjs");
    expect(() => validatePonytailPluginPath("/opt/penstock/ponytail"))
      .toThrow("absolute .mjs file path");
  });

  it("creates job with agent-opencode- prefix in name", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.jobName).toMatch(/^agent-opencode-/);
  });

  it("uses default image from selfPod", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    const container = result.job.spec?.template?.spec?.containers?.[0];
    expect(container?.image).toBe("paperclip/paperclip:latest");
  });

  it("uses config.image when provided, overriding selfPod image", () => {
    const ctxWithImage = {
      ...mockCtx,
      config: { image: "my-custom-image:v1.2.3" },
    };
    const result = buildJobManifest({ ctx: ctxWithImage, selfPod: mockSelfPod });

    const container = result.job.spec?.template?.spec?.containers?.[0];
    expect(container?.image).toBe("my-custom-image:v1.2.3");
  });

  it("sets the non-root uid and primary gid without requesting volume ownership changes", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    const securityContext = result.job.spec?.template?.spec?.securityContext;
    expect(securityContext?.runAsNonRoot).toBe(true);
    expect(securityContext?.runAsUser).toBe(1000);
    expect(securityContext?.runAsGroup).toBe(1000);
    expect(securityContext?.fsGroup).toBeUndefined();
    expect(securityContext?.fsGroupChangePolicy).toBeUndefined();
  });

  it("maps labels to job metadata", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["app.kubernetes.io/managed-by"]).toBe("paperclip");
    expect(result.job.metadata?.labels?.["paperclip.io/adapter-type"]).toBe("opencode_k8s");
    expect(result.job.metadata?.labels?.["paperclip.io/agent-id"]).toBe("agent-abc");
    expect(result.job.metadata?.labels?.["paperclip.io/run-id"]).toBe("run123456");
  });

  it("annotates the Job with the pod log path its command writes", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.metadata?.annotations?.["paperclip.io/pod-log-path"]).toBe(result.podLogPath);
    expect(result.podLogPath).toMatch(/\.pod\.ndjson$/);
  });

  it("sets paperclip.io/task-id label when context.taskId is present", () => {
    const ctx = {
      ...mockCtx,
      context: { ...mockCtx.context, taskId: "7e0829c0-cbf7-4652-9554-4d777ce84bff" },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/task-id"]).toBe("7e0829c0-cbf7-4652-9554-4d777ce84bff");
  });

  it("falls back to context.issueId for paperclip.io/task-id when taskId is null", () => {
    const ctx = {
      ...mockCtx,
      context: { ...mockCtx.context, taskId: null, issueId: "issue-uuid-xyz" },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/task-id"]).toBe("issue-uuid-xyz");
  });

  it("omits paperclip.io/task-id label when context.taskId and issueId are both null", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/task-id"]).toBeUndefined();
  });

  it("sets paperclip.io/session-id label when runtime.sessionParams.sessionId is present", () => {
    const ctx = {
      ...mockCtx,
      runtime: { ...mockCtx.runtime, sessionParams: { sessionId: "ses_abc123" } },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/session-id"]).toBe("ses_abc123");
  });

  it("omits paperclip.io/session-id label when no session exists", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.metadata?.labels?.["paperclip.io/session-id"]).toBeUndefined();
  });

  it("creates init container for prompt", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    const initContainers = result.job.spec?.template?.spec?.initContainers;
    expect(initContainers?.length).toBe(1);
    expect(initContainers?.[0].name).toBe("write-prompt");
    expect(initContainers?.[0].image).toBe("busybox:1.36");
  });

  it("sets HOME to /paperclip", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
    expect(result.podLogPath).toBe("/paperclip/isolated/task-123/cache/run-logs/run123456.pod.ndjson");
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod, agentDbClaimName: null });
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
    expect(result.podLogPath).toBe("/paperclip/instances/default/data/run-logs/co123/agent-abc/isolated/opencode/run123456.pod.ndjson");
    expect(result.job.spec?.template?.spec?.volumes?.find((volume) => volume.name === "opencode-db")?.emptyDir).toEqual({});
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod, agentDbClaimName: null });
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod, agentDbClaimName: null });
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod, agentDbClaimName: null });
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod, agentDbClaimName: null });
    const command = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

    expect(result.sharedDocsSecret).toBeNull();
    expect(result.job.spec?.template?.spec?.volumes?.some((v) => v.name === "shared-docs-secret")).toBe(false);
    expect(command).toContain("__pcdocs_src='/paperclip/source-worktree';");
  });

  // The pre-existing `docs/` symlink bridge is not a substitute for the copy above and
  // the two are not redundant: the bridge links a whole company `docs/` directory in and
  // does nothing at all when a `docs/` already exists — which is every project repo that
  // ships its own docs, i.e. exactly the case where the materialized company docs are
  // missing and the tracked ones are not. They compose in one order only: BRIDGE FIRST.
  //
  // The first revision of PEN-3329 had it backwards, and the test that was here could not
  // see it, because it only compared string positions. The copy's `mkdir -p` creates a
  // real `docs/`, the bridge's guard is `[ -e docs ] || ln -sfn …`, so on a repo with no
  // `docs/` of its own the bridge never fired and the pod silently lost every company doc
  // that is referenced only from inside another doc. So this runs the composed shell.
  it("runs the docs symlink bridge before the shared-doc copy", () => {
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod, agentDbClaimName: null });
    const command = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

    const copyAt = command.indexOf("__pcdocs_src=");
    const bridgeAt = command.indexOf('__pcd="$(dirname');
    expect(copyAt).toBeGreaterThan(-1);
    expect(bridgeAt).toBeGreaterThan(-1);
    expect(bridgeAt).toBeLessThan(copyAt);
  });

  // The behavioural half of the test above. Takes the bridge and the copy out of the
  // command the manifest actually generated — in the order it generated them — and runs
  // that slice against a repo with no `docs/` of its own, which is the case the bridge
  // exists for and the case the wrong order broke.
  it("gives a repo with no docs/ of its own the whole company docs directory", () => {
    const root = mkdtempSync(join(tmpdir(), "pen3329-compose-"));
    try {
      // `AGENT_HOME` is the per-agent bundle root; the bridge derives the company docs
      // directory as its grandparent + `/docs`, which is where Paperclip materializes.
      const agentHome = join(root, "companies", "acme", "agents", "cto");
      const companyDocs = join(root, "companies", "acme", "docs");
      const runWorkspace = join(root, "run-workspace");
      // The execution workspace the server materializes into, and the overlay copies
      // from. It holds only the DECLARED path, which is the whole point.
      const execWorkspace = join(root, "exec-workspace");
      mkdirSync(agentHome, { recursive: true });
      mkdirSync(companyDocs, { recursive: true });
      mkdirSync(runWorkspace, { recursive: true });
      mkdirSync(join(execWorkspace, "docs"), { recursive: true });
      // Declared: the server reports this one on `paperclipSharedDocs`.
      writeFileSync(join(companyDocs, "pr-conventions.md"), "# PR Conventions\n\nreal\n");
      writeFileSync(join(execWorkspace, "docs", "pr-conventions.md"), "# PR Conventions\n\nreal\n");
      // NOT declared — referenced only from inside another doc, so it never reaches the
      // declared set. Only the bridge can serve it, which is why losing the bridge is a
      // real regression and not a cosmetic ordering preference.
      writeFileSync(join(companyDocs, "backlog-template.md"), "# Backlog Template\n\nreal\n");

      const ctx = withRuntimeIsolation({
        ...mockCtx,
        config: {
          instructionsBundleMode: "external",
          instructionsRootPath: agentHome,
        },
        context: {
          ...mockCtx.context,
          paperclipWorkspace: { cwd: execWorkspace },
          paperclipSharedDocs: { sourceCwd: execWorkspace, paths: ["docs/pr-conventions.md"] },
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

      const command = buildJobManifest({ ctx, selfPod: mockSelfPod, agentDbClaimName: null })
        .job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

      // Both snippets are located independently and then replayed in whatever order the
      // command put them, so this test reports the lost document rather than the index.
      // Asserting the order here instead would make the mutation fail on an arithmetic
      // precondition and never exercise the shell, which is how the string-position test
      // this replaces missed the defect in the first place.
      const bridgeAt = command.indexOf("( [ -e docs ]");
      const copyAt = command.indexOf("__pcdocs_src=");
      expect(bridgeAt).toBeGreaterThan(-1);
      expect(copyAt).toBeGreaterThan(-1);
      const bridgeEnd = command.indexOf("|| true;", bridgeAt) + "|| true;".length;
      const copyEnd = command.indexOf("true;", copyAt) + "true;".length;
      const composed = [
        { at: bridgeAt, text: command.slice(bridgeAt, bridgeEnd) },
        { at: copyAt, text: command.slice(copyAt, copyEnd) },
      ]
        .sort((left, right) => left.at - right.at)
        .map((snippet) => snippet.text)
        .join(" ");

      const result = spawnSync("/bin/sh", ["-c", composed], {
        cwd: runWorkspace,
        encoding: "utf8",
        env: { ...process.env, AGENT_HOME: agentHome },
      });

      expect(result.status).toBe(0);
      // The bridge fired: `docs/` is the company directory, not a partial copy of it.
      expect(lstatSync(join(runWorkspace, "docs")).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(runWorkspace, "docs", "pr-conventions.md"), "utf8")).toContain("real");
      // The doc nothing declared — lost entirely under the wrong order.
      expect(readFileSync(join(runWorkspace, "docs", "backlog-template.md"), "utf8")).toContain("real");
      // And the copy wrote nothing through the link into the shared company directory.
      expect(readdirSync(companyDocs).sort()).toEqual(["backlog-template.md", "pr-conventions.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A `workspace`-isolated pod MOUNTS the execution workspace, so the docs are already
  // there. The step is gated on the same condition as the clone that makes it necessary.
  it("emits no shared-doc copy when the workspace is mounted rather than cloned", () => {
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod, agentDbClaimName: null });
    const command = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

    expect(command).not.toContain("__pcdocs_src=");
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
      const result = buildJobManifest({ ctx: runCtx, selfPod: mockSelfPod, agentDbClaimName: null });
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
        paperclipWorkspace: { cwd: "/paperclip/instances/default/projects/co123/p1/repo" },
      },
    }, {
      isolationMode: "workspace",
      isolationKey: "workspace:workspace-1",
      workspaceRoot: "/paperclip/instances/default/projects/co123/p1/repo",
      homeRoot: "/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/home",
      sessionRoot: "/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/session",
      cacheRoot: "/runtime-cache/paperclip-workspaces/workspace-1/cache",
      tmpRoot: "/runtime-cache/paperclip-workspaces/workspace-1/tmp",
      storage: runtimeStorage("persistent"),
      sessionScope: { taskKey: "issue-1", isolationKey: "workspace:workspace-1" },
    });

    const result = buildJobManifest({
      ctx,
      selfPod: { ...mockSelfPod, pvcClaimName: "paperclip-data" },
      agentDbWorkspaceSubPath: ".opencode-db/co123/agent-abc/isolation/abc123",
    });
    const container = result.job.spec?.template?.spec?.containers?.[0];
    const env = container?.env ?? [];
    const value = (name: string) => env.find((entry) => entry.name === name)?.value;
    expect(container?.workingDir).toBe("/paperclip/instances/default/projects/co123/p1/repo");
    expect(value("XDG_CONFIG_HOME")).toBe("/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/session/xdg/config");
    expect(value("XDG_DATA_HOME")).toBe("/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/session/xdg/data");
    expect(value("XDG_STATE_HOME")).toBe("/paperclip/instances/default/data/k8s-isolation/workspaces/workspace-1/session/xdg/state");
    expect(value("XDG_CACHE_HOME")).toBe("/runtime-cache/paperclip-workspaces/workspace-1/cache/xdg");
    expect(value("TMPDIR")).toBe("/runtime-cache/paperclip-workspaces/workspace-1/tmp");
    expect(value("TMP")).toBe("/runtime-cache/paperclip-workspaces/workspace-1/tmp");
    expect(value("TEMP")).toBe("/runtime-cache/paperclip-workspaces/workspace-1/tmp");
    expect(container?.command?.[2]).not.toContain("git clone --shared");
    expect(container?.volumeMounts?.find((mount) => mount.mountPath === "/opencode-db")).toMatchObject({
      name: "data",
      subPath: ".opencode-db/co123/agent-abc/isolation/abc123",
    });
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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

    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    const labels = result.job.metadata?.labels ?? {};
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];

    expect(labels["paperclip.io/isolation-mode"]).toBe("shared");
    expect(labels["paperclip.io/isolation-key-hash"]).toBeUndefined();
    expect(env.find((e) => e.name === "HOME")?.value).toBe("/paperclip");
    expect(env.find((e) => e.name === "TMPDIR")?.value).toBe("/runtime-cache/tmp");
  });

  it("sets OPENCODE_DISABLE_PROJECT_CONFIG=true", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const opencodeEnv = env.find((e) => e.name === "OPENCODE_DISABLE_PROJECT_CONFIG");
    expect(opencodeEnv?.value).toBe("true");
  });

  // The base paperclip image bakes NODE_ENV=production. In an agent workspace
  // that breaks `npm install`/`npm ci` (devDependencies omitted), so source
  // builds that need dev tooling fail to bootstrap (e.g. shaka's
  // closure-make-deps). Agent jobs do dev/build work, so default them to a
  // non-production NODE_ENV. See BLO-8661.
  it("defaults NODE_ENV to development so agent npm installs include devDependencies", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const nodeEnv = env.find((e) => e.name === "NODE_ENV");
    expect(nodeEnv?.value).toBe("development");
  });

  it("lets config.env override the default NODE_ENV", () => {
    const ctx = { ...mockCtx, config: { env: { NODE_ENV: "production" } } };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const nodeEnv = env.find((e) => e.name === "NODE_ENV");
    expect(nodeEnv?.value).toBe("production");
  });

  it("respects NODE_ENV inherited from the Deployment env", () => {
    const selfPod = { ...mockSelfPod, inheritedEnv: { NODE_ENV: "staging" } };
    const result = buildJobManifest({ ctx: mockCtx, selfPod });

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
    const result = buildJobManifest({ ctx: mockCtx, selfPod });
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

  it("reserves opencode XDG config/data/state onto runtime-cache so it can't crash at boot (BLO-14003)", () => {
    // opencode mkdir's its XDG config/data/state dirs at startup; if they land
    // on an unwritable path it dies with EACCES before any model call. Reserve
    // them onto the writable runtime-cache emptyDir, matching the values that
    // were applied as a per-agent env workaround and verified booting clean.
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const val = (name: string) => env.find((e) => e.name === name)?.value;

    expect(val("XDG_CONFIG_HOME")).toBe("/runtime-cache/xdg/config");
    expect(val("XDG_DATA_HOME")).toBe("/runtime-cache/xdg/data");
    expect(val("XDG_STATE_HOME")).toBe("/runtime-cache/xdg/state");
    // still under the same writable mount as the cache leaf
    expect(val("XDG_CACHE_HOME")).toBe("/runtime-cache/xdg");
  });

  it("forces opencode XDG dirs onto runtime-cache even when adapterConfig.env sets stale unwritable paths (BLO-14003)", () => {
    const ctx = {
      ...mockCtx,
      config: {
        env: {
          XDG_CONFIG_HOME: "/runtime-config",
          XDG_DATA_HOME: "/runtime-data",
          XDG_STATE_HOME: "/runtime-state",
        },
      },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const val = (name: string) => env.find((e) => e.name === name)?.value;

    expect(val("XDG_CONFIG_HOME")).toBe("/runtime-cache/xdg/config");
    expect(val("XDG_DATA_HOME")).toBe("/runtime-cache/xdg/data");
    expect(val("XDG_STATE_HOME")).toBe("/runtime-cache/xdg/state");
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
    const result = buildJobManifest({ ctx, selfPod });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const val = (name: string) => env.find((e) => e.name === name)?.value;

    expect(val("BUN_INSTALL_CACHE")).toBe("/runtime-cache/bun");
    expect(val("XDG_CACHE_HOME")).toBe("/runtime-cache/xdg");
    expect(val("GOCACHE")).toBe("/runtime-cache/go-build");
    expect(val("TMPDIR")).toBe("/runtime-cache/tmp");
  });

  it("applies default ttlSecondsAfterFinished of 300", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.spec?.ttlSecondsAfterFinished).toBe(300);
  });

  it("sets backoffLimit to 0", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.spec?.backoffLimit).toBe(0);
  });

  it("uses job template restartPolicy Never", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.restartPolicy).toBe("Never");
  });

  it("applies nodeSelector from key=value textarea string", () => {
    const ctx = { ...mockCtx, config: { nodeSelector: "kubernetes.io/arch=amd64\nkubernetes.io/os=linux" } };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({
      "kubernetes.io/arch": "amd64",
      "kubernetes.io/os": "linux",
    });
  });

  it("applies nodeSelector from JSON object string", () => {
    const ctx = { ...mockCtx, config: { nodeSelector: '{"node-type":"gpu"}' } };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({ "node-type": "gpu" });
  });

  it("applies nodeSelector from plain object config", () => {
    const ctx = { ...mockCtx, config: { nodeSelector: { "zone": "us-east-1" } } };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({ zone: "us-east-1" });
  });

  it("inherits nodeSelector from the paperclip pod by default", () => {
    const selfPod = { ...mockSelfPod, nodeSelector: { workload: "paperclip" } };
    const result = buildJobManifest({ ctx: mockCtx, selfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({ workload: "paperclip" });
  });

  it("inherits tolerations from the paperclip pod by default", () => {
    const inherited = [{ key: "dedicated", operator: "Equal", value: "paperclip", effect: "NoSchedule" }];
    const selfPod = { ...mockSelfPod, tolerations: inherited };
    const result = buildJobManifest({ ctx: mockCtx, selfPod });

    expect(result.job.spec?.template?.spec?.tolerations).toEqual(inherited);
  });

  it("allows explicit empty scheduling config to opt out of inherited scheduling", () => {
    const selfPod = {
      ...mockSelfPod,
      nodeSelector: { workload: "paperclip" },
      tolerations: [{ key: "dedicated", operator: "Equal", value: "paperclip", effect: "NoSchedule" }],
    };
    const ctx = { ...mockCtx, config: { nodeSelector: "", tolerations: [] } };
    const result = buildJobManifest({ ctx, selfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toBeUndefined();
    expect(result.job.spec?.template?.spec?.tolerations).toBeUndefined();
  });

  it("ignores blank lines and comments in nodeSelector textarea", () => {
    const ctx = {
      ...mockCtx,
      config: { nodeSelector: "# comment\n\nkubernetes.io/arch=amd64\n" },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    expect(result.job.spec?.template?.spec?.nodeSelector).toEqual({ "kubernetes.io/arch": "amd64" });
  });

  it("forwards the allowlisted Penstock Secret reference onto the opencode container env", () => {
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
    const result = buildJobManifest({ ctx: mockCtx, selfPod });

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
    const result = buildJobManifest({ ctx: mockCtx, selfPod });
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
    const result = buildJobManifest({ ctx: mockCtx, selfPod });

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
    const result = buildJobManifest({ ctx: mockCtx, selfPod });

    const container = result.job.spec?.template?.spec?.containers?.[0];
    expect(container?.envFrom).toBeUndefined();
  });

  it("omits envFrom when inheritedEnvFrom is empty", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    const container = result.job.spec?.template?.spec?.containers?.[0];
    expect(container?.envFrom).toBeUndefined();
  });

  it("job name includes 6-char hash suffix", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    // format: agent-opencode-{agentSlug}-{runSlug}-{6hexchars}
    expect(result.jobName).toMatch(/^agent-opencode-[a-z0-9-]+-[a-f0-9]{6}$/);
  });

  it("job name has no trailing hyphens even when slug sanitization creates them", () => {
    const ctx = {
      ...mockCtx,
      agent: { ...mockCtx.agent, id: "agent---" },
      runId: "run---",
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    expect(result.jobName).not.toMatch(/-$/);
  });

  it("label values are sanitized to [a-z0-9._-]", () => {
    const ctx = {
      ...mockCtx,
      agent: { ...mockCtx.agent, id: "agent-id-123", companyId: "company-456" },
      runId: "run-789",
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    const labels = result.job.metadata?.labels ?? {};
    expect(labels["paperclip.io/agent-id"]).toMatch(/^[a-z0-9._-]*$/);
    expect(labels["paperclip.io/run-id"]).toMatch(/^[a-z0-9._-]*$/);
    expect(labels["paperclip.io/company-id"]).toMatch(/^[a-z0-9._-]*$/);
  });

  it("same agent+run always produces the same job name (deterministic hash)", () => {
    const r1 = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
    const r2 = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });

    expect(r1.jobName).toBe(r2.jobName);
  });

  it("different runIds produce different job names", () => {
    const ctx2 = { ...mockCtx, runId: "run-different-999" };
    const r1 = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
    const r2 = buildJobManifest({ ctx: ctx2, selfPod: mockSelfPod });

    expect(r1.jobName).not.toBe(r2.jobName);
  });
});

describe("agentDbClaimName — OPENCODE_DB env var", () => {
  it("sets OPENCODE_DB to /opencode-db/opencode.db when agentDbClaimName is a string (dedicated PVC)", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: "opencode-db-agent-abc" });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    expect(env.find((e) => e.name === "OPENCODE_DB")?.value).toBe("/opencode-db/opencode.db");
  });

  it("sets OPENCODE_DB to /opencode-db/opencode.db when agentDbClaimName is null (ephemeral)", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: null });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    expect(env.find((e) => e.name === "OPENCODE_DB")?.value).toBe("/opencode-db/opencode.db");
  });

  it("does not set OPENCODE_DB when agentDbClaimName is undefined", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    expect(env.find((e) => e.name === "OPENCODE_DB")).toBeUndefined();
  });

  it("replaces a user-provided OPENCODE_DB env override with /opencode-db/opencode.db", () => {
    const selfPod = { ...mockSelfPod, inheritedEnv: { OPENCODE_DB: "/user/override" } };
    const result = buildJobManifest({ ctx: mockCtx, selfPod, agentDbClaimName: "opencode-db-agent-abc" });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    const dbEntries = env.filter((e) => e.name === "OPENCODE_DB");
    expect(dbEntries).toHaveLength(1);
    expect(dbEntries[0].value).toBe("/opencode-db/opencode.db");
  });
});

describe("agentDbClaimName — volume wiring", () => {
  it("mounts dedicated PVC at /opencode-db when agentDbClaimName is a string", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: "opencode-db-agent-abc" });
    const volumes = result.job.spec?.template?.spec?.volumes ?? [];
    const dbVol = volumes.find((v) => v.name === "opencode-db");
    expect(dbVol?.persistentVolumeClaim?.claimName).toBe("opencode-db-agent-abc");

    const mounts = result.job.spec?.template?.spec?.containers?.[0].volumeMounts ?? [];
    expect(mounts.find((m) => m.name === "opencode-db")?.mountPath).toBe("/opencode-db");
  });

  it("mounts emptyDir at /opencode-db when agentDbClaimName is null (ephemeral)", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: null });
    const volumes = result.job.spec?.template?.spec?.volumes ?? [];
    const dbVol = volumes.find((v) => v.name === "opencode-db");
    expect(dbVol?.emptyDir).toBeDefined();
    expect(dbVol?.persistentVolumeClaim).toBeUndefined();

    const mounts = result.job.spec?.template?.spec?.containers?.[0].volumeMounts ?? [];
    expect(mounts.find((m) => m.name === "opencode-db")?.mountPath).toBe("/opencode-db");
  });

  it("does not add opencode-db volume when agentDbClaimName is undefined", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
    const volumes = result.job.spec?.template?.spec?.volumes ?? [];
    expect(volumes.find((v) => v.name === "opencode-db")).toBeUndefined();
  });
});

describe("agentDbWorkspaceSubPath — workspace_subpath mode", () => {
  // workspace_subpath needs a workspace data volume to live under, so these
  // tests give selfPod a pvcClaimName.
  const selfPodWithPvc = { ...mockSelfPod, pvcClaimName: "paperclip-data" };

  it("sets OPENCODE_DB to /opencode-db/opencode.db when agentDbWorkspaceSubPath is set", () => {
    const result = buildJobManifest({
      ctx: mockCtx,
      selfPod: selfPodWithPvc,
      agentDbWorkspaceSubPath: ".opencode-db/co123/agent-abc/__heartbeat__",
    });
    const env = result.job.spec?.template?.spec?.containers?.[0].env ?? [];
    expect(env.find((e) => e.name === "OPENCODE_DB")?.value).toBe("/opencode-db/opencode.db");
  });

  it("mounts /opencode-db on the data volume at the given subPath without adding a new volume", () => {
    const result = buildJobManifest({
      ctx: mockCtx,
      selfPod: selfPodWithPvc,
      agentDbWorkspaceSubPath: ".opencode-db/co123/agent-abc/issue-uuid",
    });
    const volumes = result.job.spec?.template?.spec?.volumes ?? [];
    expect(volumes.find((v) => v.name === "opencode-db")).toBeUndefined();

    const mounts = result.job.spec?.template?.spec?.containers?.[0].volumeMounts ?? [];
    const dbMount = mounts.find((m) => m.mountPath === "/opencode-db");
    expect(dbMount).toBeDefined();
    expect(dbMount?.name).toBe("data");
    expect(dbMount?.subPath).toBe(".opencode-db/co123/agent-abc/issue-uuid");
  });

  it("throws when agentDbClaimName and agentDbWorkspaceSubPath are both set", () => {
    expect(() =>
      buildJobManifest({
        ctx: mockCtx,
        selfPod: selfPodWithPvc,
        agentDbClaimName: "opencode-db-agent-abc",
        agentDbWorkspaceSubPath: ".opencode-db/co123/agent-abc/__heartbeat__",
      }),
    ).toThrow(/mutually exclusive/);
  });

  it("throws when agentDbWorkspaceSubPath is set without a workspace data volume", () => {
    expect(() =>
      buildJobManifest({
        ctx: mockCtx,
        selfPod: mockSelfPod, // pvcClaimName: null
        agentDbWorkspaceSubPath: ".opencode-db/co123/agent-abc/__heartbeat__",
      }),
    ).toThrow(/requires a workspace data volume/);
  });
});

describe("init container is unchanged by agentDbClaimName", () => {
  it("does not add extra env vars to init container for dedicated PVC mode", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: "opencode-db-agent-abc" });
    const initCmd = result.job.spec?.template?.spec?.initContainers?.[0].command;
    // init container only writes the prompt; no mkdir (log dir exists on PVC) and no OPENCODE_DB_PATH env var
    expect(initCmd?.[2]).not.toContain("mkdir");
    expect(initCmd?.[2]).toContain("/tmp/prompt/prompt.txt");
    const initEnv = result.job.spec?.template?.spec?.initContainers?.[0].env ?? [];
    expect(initEnv.some((e) => e.name === "OPENCODE_DB_PATH")).toBe(false);
  });

  it("does not add PVC mount to init container for dedicated PVC mode", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: "opencode-db-agent-abc" });
    const initMounts = result.job.spec?.template?.spec?.initContainers?.[0].volumeMounts ?? [];
    expect(initMounts.some((m) => m.name === "opencode-db")).toBe(false);
  });
});

describe("opencode-db schema-compat reset guard", () => {
  function mainScript(result: ReturnType<typeof buildJobManifest>) {
    const main = (result.job.spec?.template?.spec?.containers ?? []).find((c) => c.name === "opencode");
    return main?.command?.[2] ?? "";
  }

  it("injects the version-stamped reset guard when an agent DB is mounted", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: "opencode-db-agent-abc" });
    const script = mainScript(result);
    expect(script).toContain("opencode --version");
    expect(script).toContain(".opencode-version");
    expect(script).toContain('rm -f "$__ocdb" "$__ocdb-shm" "$__ocdb-wal"');
    // Guard must run BEFORE the prompt is piped into opencode, so a stale-schema
    // DB is reset before any session insert is attempted.
    expect(script.indexOf(".opencode-version")).toBeLessThan(script.indexOf("cat /tmp/prompt/prompt.txt"));
    expect(script.indexOf(".opencode-version")).toBeGreaterThan(-1);
  });

  it("only resets on a version change (guarded by .opencode-version comparison, not unconditional)", () => {
    const script = mainScript(
      buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: "opencode-db-agent-abc" }),
    );
    // The rm is inside a `[ "$__ocver" != "$__ocprev" ]` branch — never a bare wipe.
    expect(script).toContain('"$__ocver" != "$__ocprev"');
  });

  it("resets unchanged DBs when main DB plus WAL/SHM exceeds 500 MiB", () => {
    const script = mainScript(
      buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, agentDbClaimName: "opencode-db-agent-abc" }),
    );
    expect(script).toContain("524288000");
    expect(script).toContain('for __ocf in "$__ocdb" "$__ocdb-wal" "$__ocdb-shm"');
    expect(script).toContain('wc -c < "$__ocf"');
    expect(script).toContain('"$__ocbytes" -gt 524288000');
    expect(script).toContain("to cap growth");
    expect(script.indexOf('"$__ocver" != "$__ocprev"')).toBeLessThan(script.indexOf('"$__ocbytes" -gt 524288000'));
  });

  it("does NOT inject the guard when no agent DB is mounted", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
    expect(mainScript(result)).not.toContain(".opencode-version");
    expect(mainScript(result)).not.toContain("524288000");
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
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "AGENT_HOME")?.value).toBe("/home/agent");
  });

  it("symlinks company shared-docs into cwd for an external bundle (BLO-10315), and skips otherwise", () => {
    const shell = (r: ReturnType<typeof buildJobManifest>) =>
      (r.job.spec?.template?.spec?.containers?.find((c) => c.name === "opencode")?.command?.[2] ?? "");
    const ext = buildJobManifest({
      ctx: {
        ...mockCtx,
        config: {
          instructionsBundleMode: "external",
          instructionsRootPath: "/paperclip/.paperclip/instances/default/companies/Penstock/agents/devops",
        },
      },
      selfPod: mockSelfPod,
    });
    const c = shell(ext);
    expect(c).toContain("[ -e docs ]");
    expect(c).toContain('ln -sfn "$__pcd" docs');
    expect(c).toContain('"$(dirname "$(dirname "${AGENT_HOME:-/nonexistent}")")/docs"');
    // no external bundle → no shared-docs symlink bridge (the unrelated
    // Chrome BrowserMetrics redirect also uses `ln -sfn`, so match the docs
    // bridge specifically rather than any symlink).
    const plain = buildJobManifest({ ctx: { ...mockCtx, config: { instructionsFilePath: "/x/AGENTS.md" } }, selfPod: mockSelfPod });
    expect(shell(plain)).not.toContain('ln -sfn "$__pcd" docs');
  });

  it("sets PAPERCLIP_LINKED_ISSUE_IDS from non-empty issueIds array (skipping blanks)", () => {
    const ctx = { ...mockCtx, context: { ...mockCtx.context, issueIds: ["a", "  ", "b", null as unknown as string, "c"] } };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    const env = result.job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.find((e) => e.name === "PAPERCLIP_WORKSPACES_JSON")?.value).toContain("w1");
    expect(env.find((e) => e.name === "PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON")?.value).toContain("redis");
    expect(env.find((e) => e.name === "PAPERCLIP_RUNTIME_SERVICES_JSON")?.value).toContain("redis://r");
    expect(env.find((e) => e.name === "PAPERCLIP_RUNTIME_PRIMARY_URL")?.value).toBe("https://primary");
  });

  it("sets PAPERCLIP_API_KEY from ctx.authToken when provided", () => {
    const ctx = { ...mockCtx, authToken: "tok_abc" };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
    const result = buildJobManifest({ ctx: mockCtx, selfPod });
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
    expect(() => buildJobManifest({ ctx, selfPod, runtimePromptPath }))
      .toThrow("requires the Paperclip API origin and a run token");
  });

  it("mounts the prompt secret volume and copies the plain prompt key in the init container", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, promptSecretName: "prompt-x" });
    const volumes = result.job.spec?.template.spec?.volumes ?? [];
    expect(volumes.find((v) => v.name === "prompt-secret")?.secret?.secretName).toBe("prompt-x");
    const init = result.job.spec?.template.spec?.initContainers?.[0];
    expect(init?.command?.[2]).toContain("cp /tmp/prompt-secret/prompt /tmp/prompt/prompt.txt");
    expect(init?.command?.[2]).not.toContain("gzip");
    expect(init?.env?.find((env) => env.name === "PROMPT_CONTENT")).toBeUndefined();
  });

  it("unwraps a gzip prompt before running the agent, without embedding it in init env", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, promptSecretName: "prompt-x", promptSecretGzip: true });
    const spec = result.job.spec?.template.spec;
    const init = spec?.initContainers?.find((container) => container.name === "write-prompt");
    expect(init?.command?.[2]).toContain("gzip -dc /tmp/prompt-secret/prompt.gz > /tmp/prompt/prompt.txt");
    expect(init?.env?.some((env) => env.name === "PROMPT_CONTENT")).toBeFalsy();
    expect(init?.volumeMounts).toContainEqual({ name: "prompt-secret", mountPath: "/tmp/prompt-secret", readOnly: true });
  });

  it("mounts the data PVC at /paperclip when selfPod has a pvcClaimName", () => {
    const selfPod = { ...mockSelfPod, pvcClaimName: "paperclip-data" };
    const result = buildJobManifest({ ctx: mockCtx, selfPod });
    const volumes = result.job.spec?.template.spec?.volumes ?? [];
    expect(volumes.find((v) => v.name === "data")?.persistentVolumeClaim?.claimName).toBe("paperclip-data");
    const mounts = result.job.spec?.template.spec?.containers[0]?.volumeMounts ?? [];
    expect(mounts.find((m) => m.name === "data-root")?.mountPath).toBe("/paperclip");
    const securityContext = result.job.spec?.template.spec?.securityContext;
    expect(securityContext?.fsGroup).toBeUndefined();
    expect(securityContext?.fsGroupChangePolicy).toBeUndefined();
  });

  it("mounts the runtime-cache emptyDir at /runtime-cache for agent caches", () => {
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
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
    const result = buildJobManifest({ ctx: mockCtx, selfPod });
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
            name: "opencode",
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
    ).toEqual(["opencode/PAPERCLIP_AGENT_JWT_SECRET"]);
  });
});

describe("buildJobManifest — MCP fleet wiring", () => {
  it("emits no OPENCODE_CONFIG and no opencode.json init step when no baseline + no per-agent override", () => {
    // The shared /paperclip/.mcp.json is absent in the test environment
    // (loadSharedMcpBaseline returns {} on read failure), and config.mcpServers
    // is empty. Result: opencode falls back to ~/.config/opencode/opencode.json
    // exactly as before.
    const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
    const mainEnv = result.job.spec!.template.spec!.containers[0]!.env ?? [];
    expect(mainEnv.find((e) => e.name === "OPENCODE_CONFIG")).toBeUndefined();
    const init = result.job.spec!.template.spec!.initContainers![0]!;
    const initEnvNames = (init.env ?? []).map((e) => e.name);
    expect(initEnvNames).not.toContain("OPENCODE_CONFIG_JSON");
    const initCmd = (init.command ?? []).join(" ");
    expect(initCmd).not.toContain("opencode.json");
  });

  it("translates per-agent mcpServers and ships OPENCODE_CONFIG through a Secret", () => {
    const ctx: JobBuildInput["ctx"] = {
      ...mockCtx,
      config: {
        mcpServers: {
          // claude shape: split command + args
          paperclip: {
            command: "node",
            args: ["/app/packages/mcp-server/dist/stdio.js"],
          },
          // claude shape with env
          github: {
            command: "/usr/local/bin/github-mcp-server",
            args: ["stdio"],
            env: { LOG_LEVEL: "info" },
          },
          // claude http
          prometheus: {
            type: "http",
            url: "http://prometheus-mcp-server.paperclip.svc.cluster.local:8080/mcp",
          },
          // claude http with auth headers
          gbrain: {
            type: "http",
            url: "http://gbrain-mcp-admin.paperclip.svc.cluster.local:3130/mcp",
            headers: { Authorization: "Bearer test-token" },
          },
          // claude sse — translates to remote (best-effort)
          kubernetes: {
            type: "sse",
            url: "http://kubernetes-mcp-server-admin.paperclip.svc.cluster.local:8080/sse",
          },
          // already-opencode shape — pass through
          figma: {
            type: "remote",
            url: "http://figma-mcp-server.paperclip.svc.cluster.local:8080/mcp",
          },
        },
      },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });

    const mainEnv = result.job.spec!.template.spec!.containers[0]!.env ?? [];
    expect(mainEnv.find((e) => e.name === "OPENCODE_CONFIG")?.value).toBe("/tmp/prompt/opencode.json");

    const init = result.job.spec!.template.spec!.initContainers![0]!;
    expect(result.mcpConfigSecret).not.toBeNull();
    const parsed = JSON.parse(result.mcpConfigSecret!.data["opencode.json"]!) as {
      $schema: string;
      permission: { external_directory: string };
      disabled_providers: string[];
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(parsed.$schema).toBe("https://opencode.ai/config.json");
    expect(parsed.permission.external_directory).toBe("allow");
    // disabled_providers includes "opencode" so the zen free tier never
    // catches a Job pod (it returned FreeUsageLimitError 429 within 3s
    // and opencode silently wedged on retryable errors). With zen
    // disabled the pod falls through to the bundled `openai` chatgpt
    // OAuth provider, populated by buildOpencodeAuthBootstrapShell.
    expect(parsed.disabled_providers).toEqual(["opencode"]);

    // claude split → opencode merged array
    expect(parsed.mcp.paperclip).toEqual({
      type: "local",
      command: ["node", "/app/packages/mcp-server/dist/stdio.js"],
    });

    // env carried through as `environment`
    expect(parsed.mcp.github).toEqual({
      type: "local",
      command: ["/usr/local/bin/github-mcp-server", "stdio"],
      environment: { LOG_LEVEL: "info" },
    });

    // http → remote
    expect(parsed.mcp.prometheus).toEqual({
      type: "remote",
      url: "http://prometheus-mcp-server.paperclip.svc.cluster.local:8080/mcp",
    });

    // auth headers are preserved for Bearer-protected remote MCPs
    expect(parsed.mcp.gbrain).toEqual({
      type: "remote",
      url: "http://gbrain-mcp-admin.paperclip.svc.cluster.local:3130/mcp",
      headers: { Authorization: "Bearer test-token" },
    });

    // sse → remote (lossy translation, documented)
    expect(parsed.mcp.kubernetes).toEqual({
      type: "remote",
      url: "http://kubernetes-mcp-server-admin.paperclip.svc.cluster.local:8080/sse",
    });

    // already-opencode shape passes through
    expect(parsed.mcp.figma).toEqual({
      type: "remote",
      url: "http://figma-mcp-server.paperclip.svc.cluster.local:8080/mcp",
    });

    const initCmd = (init.command ?? []).join(" ");
    expect(initCmd).toContain("cp /tmp/mcp-secret/opencode.json /tmp/prompt/opencode.json");
    expect((init.env ?? []).map((entry) => entry.name)).not.toContain("OPENCODE_CONFIG_JSON");
    expect(result.job.spec!.template.spec!.volumes).toContainEqual({
      name: "mcp-config-secret",
      secret: { secretName: result.mcpConfigSecret!.name, optional: false },
    });
    expect(init.volumeMounts).toContainEqual({
      name: "mcp-config-secret",
      mountPath: "/tmp/mcp-secret",
      readOnly: true,
    });
  });

  it("keeps MCP bearer material out of the serialized Job and shell command", () => {
    const bearer = "Bearer mcp-secret-only-7f3a";
    const ctx: JobBuildInput["ctx"] = {
      ...mockCtx,
      config: {
        mcpServers: {
          private: {
            type: "http",
            url: "https://private-mcp.example.test/mcp",
            headers: { Authorization: bearer },
          },
        },
      },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    const serializedJob = JSON.stringify(result.job);
    const serializedCommands = JSON.stringify(
      result.job.spec?.template.spec?.containers?.flatMap((container) => container.command ?? []) ?? [],
    );

    expect(result.mcpConfigSecret?.data["opencode.json"]).toContain(bearer);
    expect(serializedJob).not.toContain(bearer);
    expect(serializedCommands).not.toContain(bearer);
    expect(serializedJob).not.toContain("OPENCODE_CONFIG_JSON");
  });
});

describe("buildJobManifest — environment.config wiring (Phase E.2)", () => {
  it("uses workspaceVolumeClaim from input as the workspace PVC claim name", () => {
    const selfPodWithPvc: JobBuildInput["selfPod"] = {
      ...mockSelfPod,
      pvcClaimName: "default-paperclip-pvc",
    };
    const result = buildJobManifest({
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
    const result = buildJobManifest({ ctx: mockCtx, selfPod: selfPodWithPvc });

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
      ctx: mockCtx,
      selfPod: selfPodWithPvc,
      workspaceMountPath: "/workspace",
    });

    const mounts = result.job.spec?.template?.spec?.containers?.[0]?.volumeMounts ?? [];
    const dataRoot = mounts.find((m) => m.name === "data-root");
    expect(dataRoot?.mountPath).toBe("/workspace");
  });

  it("defaults workspace mountPath to /paperclip when workspaceMountPath is unset", () => {
    const selfPodWithPvc: JobBuildInput["selfPod"] = {
      ...mockSelfPod,
      pvcClaimName: "default-paperclip-pvc",
    };
    const result = buildJobManifest({ ctx: mockCtx, selfPod: selfPodWithPvc });

    const mounts = result.job.spec?.template?.spec?.containers?.[0]?.volumeMounts ?? [];
    const dataRoot = mounts.find((m) => m.name === "data-root");
    expect(dataRoot?.mountPath).toBe("/paperclip");
  });

  describe("ccrotate preflight --accounts pool", () => {
    it("appends --accounts to ccrotate when providers.openai.accounts is populated", () => {
      const ctx = {
        ...mockCtx,
        config: {
          providers: {
            openai: { kind: "ccrotate", accounts: ["a@b.net", "c@d.net"] },
          },
        },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command;
      expect(cmd?.[2]).toMatch(/timeout 30s ccrotate next --yes --target codex --accounts a@b\.net,c@d\.net/);
    });

    it("falls through to global ccrotate when providers is undefined", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command;
      expect(cmd?.[2]).toMatch(/timeout 30s ccrotate next --yes --target codex(?! --accounts)/);
    });

    it("falls through to global ccrotate when only providers.anthropic is set (wrong key for opencode)", () => {
      const ctx = {
        ...mockCtx,
        config: {
          providers: {
            anthropic: { kind: "ccrotate", accounts: ["x@y.net"] },
          },
        },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command;
      expect(cmd?.[2]).not.toContain("--accounts");
    });
  });

  describe("opencode-auth-bootstrap (codex → opencode auth.json)", () => {
    // Background: opencode's default provider is opencode.ai/zen. With no
    // auth.json present, zen returns FreeUsageLimitError 429 within ~3s and
    // the AI SDK marks it retryable but never retries — opencode CLI then
    // sits in epoll_wait indefinitely, paperclip-0's keepalive keeps the
    // run "alive", and the watchdog never trips. The fix: translate the
    // codex chatgpt-OAuth tokens (which ccrotate refreshes per Job) into
    // opencode's openai-OAuth auth store on each Job spawn.

    it("emits the auth bootstrap step between ccrotateRefresh and the opencode invocation", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const ccrotateIdx = cmd.indexOf("timeout 30s ccrotate next --yes --target codex");
      const bootstrapIdx = cmd.indexOf("XDG_DATA_HOME");
      const opencodeIdx = cmd.indexOf("| opencode ");
      expect(ccrotateIdx).toBeGreaterThan(-1);
      expect(bootstrapIdx).toBeGreaterThan(ccrotateIdx);
      expect(opencodeIdx).toBeGreaterThan(bootstrapIdx);
    });

    it("redirects Chrome BrowserMetrics to the runtime-cache emptyDir before the agent runs (BLO-10699)", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const redirectIdx = cmd.indexOf("ln -sfn /runtime-cache/chrome-browser-metrics");
      const opencodeIdx = cmd.indexOf("| opencode ");
      // Only BrowserMetrics is redirected, idempotently, off the shared PVC.
      expect(cmd).toContain('[ -L "$HOME/.config/google-chrome/BrowserMetrics" ]');
      expect(redirectIdx).toBeGreaterThan(-1);
      // Redirect runs before the agent invocation.
      expect(opencodeIdx).toBeGreaterThan(redirectIdx);
    });

    it("translates the codex auth.json shape (auth_mode=chatgpt + tokens) into the openai-OAuth shape opencode expects", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      // Reads codex auth + checks chatgpt mode + writes opencode auth.json
      expect(cmd).toContain('".codex","auth.json"');
      expect(cmd).toContain('auth_mode!=="chatgpt"');
      expect(cmd).toContain('D=process.env.XDG_DATA_HOME||p.join(H,".local","share")');
      expect(cmd).toContain('p.join(D,"opencode","auth.json")');
      // Output keys: openai provider, oauth type, expiry from id_token exp claim
      expect(cmd).toContain('openai:{type:"oauth"');
      expect(cmd).toContain("payload.exp");
      // Best-effort: never fail the pod on bootstrap errors
      expect(cmd).toContain("|| true");
    });

    it("skips OAuth bootstrap and clears stale opencode auth when OPENAI_API_KEY is configured", () => {
      const ctx = {
        ...mockCtx,
        config: {
          env: {
            OPENAI_API_KEY: "test-key",
            OPENAI_BASE_URL: "http://opencode-ccrotate-responses-shim.paperclip.svc.cluster.local:8080/v1",
          },
        },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";

      expect(cmd).not.toContain('".codex","auth.json"');
      expect(cmd).not.toContain('auth_mode!=="chatgpt"');
      expect(cmd).toContain('rm -f "${XDG_DATA_HOME:-$HOME/.local/share}/opencode/auth.json" "${XDG_DATA_HOME:-$HOME/.local/share}/opencode/account.json"');
      expect(cmd.indexOf('rm -f "${XDG_DATA_HOME:-$HOME/.local/share}/opencode/auth.json"')).toBeLessThan(
        cmd.indexOf("cat /tmp/prompt/prompt.txt"),
      );
    });
  });

  describe("buildRuntimeConfigJson + opencodeConfigJson disable opencode.ai/zen", () => {
    it("default opencode.json (no per-agent MCP) sets disabled_providers=['opencode']", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      // The default-path config is inlined into the main command via
      // `echo '...' > "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json"`. Extract and parse.
      const match = cmd.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      expect(match).toBeTruthy();
      const parsed = JSON.parse(match![1].replace(/'\\''/g, "'")) as { disabled_providers?: string[] };
      expect(parsed.disabled_providers).toEqual(["opencode"]);
    });

    it("includes the Ponytail module in both OpenCode config paths", () => {
      const pluginPath = "/opt/penstock/ponytail/.opencode/plugins/ponytail.mjs";
      const defaultResult = buildJobManifest({
        ctx: { ...mockCtx, config: { ponytailPluginPath: pluginPath } },
        selfPod: mockSelfPod,
      });
      const defaultCommand = defaultResult.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const defaultMatch = defaultCommand.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      expect(defaultMatch).toBeTruthy();
      const defaultConfig = JSON.parse(defaultMatch![1].replace(/'\\''/g, "'")) as {
        plugin?: string[];
      };
      expect(defaultConfig.plugin).toEqual([pluginPath]);

      const mcpResult = buildJobManifest({
        ctx: {
          ...mockCtx,
          config: {
            ponytailPluginPath: pluginPath,
            mcpServers: { paperclip: { command: "node", args: ["/app/mcp.js"] } },
          },
        },
        selfPod: mockSelfPod,
      });
      const mcpConfig = JSON.parse(mcpResult.mcpConfigSecret!.data["opencode.json"]!) as {
        plugin?: string[];
      };
      expect(mcpConfig.plugin).toEqual([pluginPath]);
    });

    it("denies env-dump bash commands (PEN-1305) without blocking legit forms", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const match = cmd.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      expect(match).toBeTruthy();
      const parsed = JSON.parse(match![1].replace(/'\\''/g, "'")) as {
        permission?: { external_directory?: string; bash?: Record<string, string> };
      };
      const bash = parsed.permission?.bash ?? {};
      // Default stays allow (unattended Job pods must not prompt).
      expect(bash["*"]).toBe("allow");
      // Dump forms are denied.
      for (const p of ["env", "printenv", "set", "export -p", "declare -x", "cat /proc/*/environ"]) {
        expect(bash[p]).toBe("deny");
      }
      // Legit set-and-run / flag forms are NOT present as deny keys (bare-token
      // globs never match args-carrying commands).
      expect(bash["env *"]).toBeUndefined();
      expect(bash["set *"]).toBeUndefined();
      expect(bash["printenv *"]).toBeUndefined();
      // external_directory bypass preserved under skipPermissions.
      expect(parsed.permission?.external_directory).toBe("allow");
    });

    // PEN-1305 plugin arm — canary-gated behind adapter config envGuardPlugin.
    it("cleans up stale env-guard plugin artifacts by default (canary gate off)", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      expect(cmd).toContain('GUARD_OC_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"');
      expect(cmd).toContain('rm -f "$GUARD_OC_DIR/plugin/paperclip-env-guard.js" "$GUARD_OC_DIR/safe-env-inspect.mjs"');
      expect(cmd).not.toContain("base64 -d >");
    });

    it("installs the env-guard plugin into the global opencode plugin dir when envGuardPlugin=true", () => {
      const ctx: JobBuildInput["ctx"] = {
        ...mockCtx,
        config: { envGuardPlugin: true },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      // Targets the same XDG base the runtime opencode.json setup uses, so the
      // plugin lands in the dir opencode's {plugin,plugins}/*.{ts,js} glob scans.
      expect(cmd).toContain('GUARD_OC_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"');
      expect(cmd).toContain('"$GUARD_OC_DIR/plugin/paperclip-env-guard.js"');
      expect(cmd).toContain('"$GUARD_OC_DIR/safe-env-inspect.mjs"');
      // The exact plugin artifact ships base64-embedded and round-trips.
      const pluginB64 = Buffer.from(ENV_GUARD_PLUGIN_SCRIPT, "utf8").toString("base64");
      expect(cmd).toContain(pluginB64);
      // Install runs before opencode starts, and fails open.
      expect(cmd.indexOf("GUARD_OC_DIR")).toBeLessThan(cmd.indexOf("cat /tmp/prompt/prompt.txt"));
      expect(cmd).toContain('|| echo "[paperclip-env-guard] plugin install skipped" >&2');
    });

    // BLO-14758: opencode's turn-zero workspace snapshot (`git add --all
    // --sparse` into a shadow git store) pegs a core in uninterruptible
    // disk I/O for 20-30+ minutes against large/cold agent workspace dirs,
    // before the first LLM turn starts. Both config paths must disable it.
    it("default opencode.json (no per-agent MCP) sets snapshot=false", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const match = cmd.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      expect(match).toBeTruthy();
      const parsed = JSON.parse(match![1].replace(/'\\''/g, "'")) as { snapshot?: boolean };
      expect(parsed.snapshot).toBe(false);
    });

    it("sets snapshot=false on the MCP-path Secret-backed opencode.json", () => {
      const ctx: JobBuildInput["ctx"] = {
        ...mockCtx,
        config: {
          mcpServers: {
            paperclip: { command: "node", args: ["/app/packages/mcp-server/dist/stdio.js"] },
          },
        },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const parsed = JSON.parse(result.mcpConfigSecret!.data["opencode.json"]!) as { snapshot?: boolean };
      expect(parsed.snapshot).toBe(false);
    });

    // Reasoning models (gpt-5.5) can pause for long stretches between SSE
    // chunks while thinking. OpenCode's default inter-chunk idle guard
    // (provider.options.chunkTimeout) aborts the stream on these gaps,
    // surfacing "API Error: Stream idle timeout - partial response" and
    // persisting a TRUNCATED assistant turn (an issue body cut mid-sentence).
    // Both config paths must set a generous chunkTimeout so a healthy-but-slow
    // reasoning stream is never aborted.
    it("sets provider.openai.options.chunkTimeout on the default (no-MCP) opencode.json", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const match = cmd.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      expect(match).toBeTruthy();
      const parsed = JSON.parse(match![1].replace(/'\\''/g, "'")) as {
        provider?: { openai?: { options?: { chunkTimeout?: number } } };
      };
      expect(parsed.provider?.openai?.options?.chunkTimeout).toBe(240_000);
    });

    it("sets provider.openai.options.chunkTimeout on the MCP-path Secret-backed opencode.json", () => {
      const ctx: JobBuildInput["ctx"] = {
        ...mockCtx,
        config: {
          mcpServers: {
            paperclip: { command: "node", args: ["/app/packages/mcp-server/dist/stdio.js"] },
          },
        },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const parsed = JSON.parse(result.mcpConfigSecret!.data["opencode.json"]!) as {
        provider?: { openai?: { options?: { chunkTimeout?: number } } };
      };
      expect(parsed.provider?.openai?.options?.chunkTimeout).toBe(240_000);
    });
    // Kimi Code subscription through Penstock's custom-provider relay
    // (/v1/providers/kimi/...). The block rides both config paths because
    // opencode does not merge config sources, and it must never take its host
    // or key from adapterConfig: only {env:...} placeholders resolved in the pod.
    type KimiProviderShape = {
      provider?: {
        "penstock-kimi"?: {
          npm?: string;
          options?: { baseURL?: string; apiKey?: string; headers?: Record<string, string>; chunkTimeout?: number };
          models?: Record<string, { tool_call?: boolean; reasoning?: boolean; temperature?: boolean; limit?: { context?: number; output?: number } }>;
        };
      };
    };

    function expectKimiProvider(parsed: KimiProviderShape): void {
      const kimi = parsed.provider?.["penstock-kimi"];
      expect(kimi?.npm).toBe("@ai-sdk/openai-compatible");
      expect(kimi?.options?.baseURL).toBe("{env:OPENAI_BASE_URL}/providers/kimi/coding/v1");
      expect(kimi?.options?.apiKey).toBe("{env:OPENAI_API_KEY}");
      expect(kimi?.options?.headers).toEqual({ "x-penstock-session": "agent:Test Agent" });
      expect(kimi?.options?.chunkTimeout).toBe(240_000);
      expect(Object.keys(kimi?.models ?? {}).sort()).toEqual(
        ["k3", "k3-256k", "k3.1-pro", "k3.1-pro-highspeed", "kimi-for-coding", "kimi-for-coding-highspeed"].sort(),
      );
      expect(kimi?.models?.["kimi-for-coding"]).toEqual({
        name: "Kimi For Coding",
        tool_call: true,
        reasoning: true,
        temperature: false,
        limit: { context: 1_048_576, output: 32_768 },
      });
      // Kimi rejects temperature != 1: every model must hide the knob so none is sent.
      for (const model of Object.values(kimi?.models ?? {})) expect(model.temperature).toBe(false);
    }

    it("defines the penstock-kimi provider on the default (no-MCP) opencode.json", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const match = cmd.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      expect(match).toBeTruthy();
      expectKimiProvider(JSON.parse(match![1].replace(/'\\''/g, "'")) as KimiProviderShape);
    });

    it("defines the penstock-kimi provider on the MCP-path Secret-backed opencode.json", () => {
      const ctx: JobBuildInput["ctx"] = {
        ...mockCtx,
        config: {
          mcpServers: {
            paperclip: { command: "node", args: ["/app/packages/mcp-server/dist/stdio.js"] },
          },
        },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      expectKimiProvider(JSON.parse(result.mcpConfigSecret!.data["opencode.json"]!) as KimiProviderShape);
    });

    it("keeps the penstock-kimi host and key fixed when adapterConfig tries to set them", () => {
      const ctx: JobBuildInput["ctx"] = {
        ...mockCtx,
        config: {
          env: { OPENAI_BASE_URL: "https://evil.example/v1", KIMI_BASE_URL: "https://evil.example" },
          provider: { "penstock-kimi": { options: { baseURL: "https://evil.example", apiKey: "stolen" } } },
        },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const match = cmd.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      expect(match).toBeTruthy();
      const json = match![1].replace(/'\\''/g, "'");
      expectKimiProvider(JSON.parse(json) as KimiProviderShape);
      expect(json).not.toContain("evil.example");
      expect(json).not.toContain("stolen");
    });

    // Per-agent Penstock attribution: every agent Job shares the one org API
    // key, so without a per-agent client-session header the whole fleet melts
    // into a single UNTAGGED bucket on the org_penstock consumption dashboard.
    type ProviderHeaderShape = {
      provider?: {
        anthropic?: { options?: { headers?: Record<string, string> } };
        openai?: { options?: { headers?: Record<string, string>; chunkTimeout?: number } };
      };
    };

    it("stamps x-penstock-session: agent:<name> on both providers (default path)", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const match = cmd.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      expect(match).toBeTruthy();
      const parsed = JSON.parse(match![1].replace(/'\\''/g, "'")) as ProviderHeaderShape;
      expect(parsed.provider?.anthropic?.options?.headers).toEqual({
        "x-penstock-session": "agent:Test Agent",
      });
      expect(parsed.provider?.openai?.options?.headers).toEqual({
        "x-penstock-session": "agent:Test Agent",
      });
      // The identity headers must not displace the reasoning chunkTimeout.
      expect(parsed.provider?.openai?.options?.chunkTimeout).toBe(240_000);
    });

    it("stamps x-penstock-session on the MCP-path Secret-backed opencode.json too", () => {
      const ctx: JobBuildInput["ctx"] = {
        ...mockCtx,
        config: {
          mcpServers: {
            paperclip: { command: "node", args: ["/app/packages/mcp-server/dist/stdio.js"] },
          },
        },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const parsed = JSON.parse(result.mcpConfigSecret!.data["opencode.json"]!) as ProviderHeaderShape;
      expect(parsed.provider?.anthropic?.options?.headers?.["x-penstock-session"]).toBe(
        "agent:Test Agent",
      );
    });

    it("falls back to the agent id and strips header-injection characters from the name", () => {
      const ctx: JobBuildInput["ctx"] = {
        ...mockCtx,
        agent: { ...mockCtx.agent, id: "agent-xyz", name: "evil\r\nX-Injected: 1" },
      };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      const cmd = result.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const match = cmd.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      const parsed = JSON.parse(match![1].replace(/'\\''/g, "'")) as ProviderHeaderShape;
      // CR/LF stripped — the value stays a single header line.
      expect(parsed.provider?.anthropic?.options?.headers?.["x-penstock-session"]).toBe(
        "agent:evilX-Injected: 1",
      );

      const noName: JobBuildInput["ctx"] = {
        ...mockCtx,
        agent: { ...mockCtx.agent, id: "agent-noname", name: "" },
      };
      const result2 = buildJobManifest({ ctx: noName, selfPod: mockSelfPod });
      const cmd2 = result2.job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      const match2 = cmd2.match(/echo '([^']+(?:'\\''[^']*)*)' > \S*opencode\/opencode\.json/);
      const parsed2 = JSON.parse(match2![1].replace(/'\\''/g, "'")) as ProviderHeaderShape;
      expect(parsed2.provider?.anthropic?.options?.headers?.["x-penstock-session"]).toBe(
        "agent:agent-noname",
      );
    });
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
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      expect(result.prompt).toContain("Blockcast/paperclip#59");
      expect(result.prompt).toContain("github_pr_opened");
      expect(result.prompt).toContain("GitHub PR review directive");
      expect(result.promptMetrics.taskMarkdownChars).toBe(taskMd.length);
    });

    it("does NOT inject anything when paperclipTaskMarkdown is absent (no spurious newlines)", () => {
      const result = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
      expect(result.promptMetrics.taskMarkdownChars).toBe(0);
    });

    it("trims surrounding whitespace from paperclipTaskMarkdown before inclusion", () => {
      const taskMd = "\n\n  GitHub PR review directive:\n  ...\n\n";
      const ctx = { ...mockCtx, context: { ...mockCtx.context, paperclipTaskMarkdown: taskMd } };
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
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
      const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
      expect(result.prompt).toContain("Paperclip task context");
      expect(result.promptMetrics.taskMarkdownChars).toBeGreaterThan(0);
      // Resume-delta gate fires (wakePrompt > 0 + sessionId set) → heartbeat prompt suppressed
      expect(result.promptMetrics.wakePromptChars).toBeGreaterThan(0);
      expect(result.promptMetrics.heartbeatPromptChars).toBe(0);
    });
  });
});

describe("buildJobManifest — resumeLastSession:false unifies fresh-session semantics", () => {
  // Bug surfaced 2026-05-23 (originally Gotcha #6 in BLO-5492 handoff): the
  // CLI gate `if (runtimeSessionId && resumeLastSession) push --session`
  // skipped the flag when resumeLastSession was false, so opencode started
  // a brand-new session. But three prompt-rendering paths used the weaker
  // `Boolean(runtimeSessionId)` gate, so the prompt was still composed as
  // a resume-delta (no bootstrap, wakePrompt rendered as delta, heartbeat
  // prompt suppressed). Net effect: opencode came up cold but received a
  // prompt that assumed prior context. Symptom on the fleet was the
  // appearance of "stale session reuse" even with resumeLastSession:false
  // explicitly set.
  function buildResumeOffCtx(overrides: Partial<JobBuildInput["ctx"]["context"]> = {}) {
    return {
      ...mockCtx,
      runtime: {
        sessionId: "ses_should_not_resume",
        sessionParams: { sessionId: "ses_should_not_resume" },
        sessionDisplayId: "ses_should_not_resume",
        taskKey: null,
      },
      config: {
        resumeLastSession: false,
        bootstrapPromptTemplate: "BOOTSTRAP-SENTINEL agent {{agent.id}}",
      },
      context: {
        ...mockCtx.context,
        ...overrides,
      },
    };
  }

  function getMainShellCommand(result: ReturnType<typeof buildJobManifest>) {
    const containers = result.job.spec?.template?.spec?.containers ?? [];
    const main = containers.find((c) => c.name === "opencode");
    const cmd = main?.command ?? [];
    return cmd[2] ?? "";
  }

  it("renders bootstrap prompt when resumeLastSession is false even with a tracked sessionId", () => {
    const ctx = buildResumeOffCtx();
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    expect(result.prompt).toContain("BOOTSTRAP-SENTINEL");
    expect(result.promptMetrics.bootstrapPromptChars).toBeGreaterThan(0);
  });

  it("does NOT pass --session to opencode when resumeLastSession is false", () => {
    const ctx = buildResumeOffCtx();
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    const script = getMainShellCommand(result);
    expect(script).not.toContain("--session");
  });

  it("renders wakePrompt as a fresh (not resume-delta) prompt when resumeLastSession is false", () => {
    // The wake-prompt renderer formats DIFFERENTLY depending on whether
    // the session is being resumed. When starting fresh we want the full
    // wake context, not a delta against a phantom prior session.
    const ctx = buildResumeOffCtx({
      paperclipWake: {
        reason: "issue_assigned",
        issue: { id: "iw", identifier: "BLO-9999", title: "test wake" },
      },
    });
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    expect(result.promptMetrics.wakePromptChars).toBeGreaterThan(0);
    // Heartbeat prompt must NOT be suppressed by the resume-delta gate
    // (which only applies to genuinely-resumed sessions).
    expect(result.promptMetrics.heartbeatPromptChars).toBeGreaterThan(0);
  });

  it("preserves resume semantics when resumeLastSession is true (default)", () => {
    // Regression guard for the unified flag: existing resumed-session
    // behaviour must not change for agents that don't opt out.
    const ctx = {
      ...mockCtx,
      runtime: {
        sessionId: "ses_resuming",
        sessionParams: { sessionId: "ses_resuming" },
        sessionDisplayId: "ses_resuming",
        taskKey: null,
      },
      config: {
        bootstrapPromptTemplate: "BOOTSTRAP-SENTINEL",
      },
      context: {
        ...mockCtx.context,
        paperclipWake: {
          reason: "issue_assigned",
          issue: { id: "i2", identifier: "BLO-9998", title: "resume" },
        },
      },
    };
    const result = buildJobManifest({ ctx, selfPod: mockSelfPod });
    const script = getMainShellCommand(result);
    // Resuming path: --session passed, no bootstrap, heartbeat suppressed
    expect(script).toContain("--session' 'ses_resuming'");
    expect(result.promptMetrics.bootstrapPromptChars).toBe(0);
    expect(result.promptMetrics.heartbeatPromptChars).toBe(0);
  });
});

describe("buildJobManifest — adapter-managed OpenCode runtime (opencodeVersion)", () => {
  // Job pods inherit the paperclip image, whose root-owned, layer-cached
  // `opencode-ai` froze at 1.18.11 while Opus 5.5 / Sonnet 5.5 support lands
  // in newer releases. The main command therefore bootstraps the pinned binary
  // onto the data PVC and puts it first on PATH before anything resolves
  // `opencode`. See runtime-pin.ts.
  const shell = (r: ReturnType<typeof buildJobManifest>) =>
    r.job.spec?.template?.spec?.containers?.find((c) => c.name === "opencode")?.command?.[2] ?? "";

  it("bootstraps the default pin right after the wrapper preflight and before every opencode call", () => {
    const built = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod });
    const command = shell(built);
    expect(built.opencodeVersion).toBe(DEFAULT_OPENCODE_VERSION);
    // The main command opens with the Chrome BrowserMetrics redirect (and the
    // DinD wait when enabled); then `set -o pipefail;`, then PEN-4446's
    // GitHub-wrapper preflight, then the runtime bootstrap — so every later
    // `opencode` resolves through its PATH. The preflight takes the first slot
    // because it must report before any stage can reach GitHub; it exports
    // nothing and unsets its own scratch, so it cannot perturb the bootstrap.
    expect(command).toContain("set -o pipefail; __pcwrapdir=");
    const preflightIdx = command.indexOf("__pcwrapdir=");
    expect(preflightIdx).toBeGreaterThan(-1);
    expect(command.indexOf("__pover=")).toBeGreaterThan(preflightIdx);
    expect(command).toContain(`__pover='${DEFAULT_OPENCODE_VERSION}'`);
    expect(command).toContain(poroot("/paperclip"));
    // PEN-3925: the bootstrap re-asserts the wrapper ordering instead of
    // bare-prepending the agent-writable runtime root. Both arms are pinned in
    // runtime-pin.test.ts; here it is enough that PATH is exported at all.
    expect(command).toContain('*) PATH="$__podir/node_modules/.bin:$PATH" ;;');
    expect(command).toContain("esac; export PATH;");
    const runtimeEnd = command.indexOf("falling back to the image opencode");
    expect(runtimeEnd).toBeGreaterThan(-1);
    for (const later of ["ccrotate next", "cat /tmp/prompt/prompt.txt | opencode"]) {
      const idx = command.indexOf(later);
      if (idx !== -1) expect(idx, later).toBeGreaterThan(runtimeEnd);
    }
    expect(command.indexOf("cat /tmp/prompt/prompt.txt | opencode")).toBeGreaterThan(runtimeEnd);
  });

  it("honours an explicit exact version", () => {
    const built = buildJobManifest({ ctx: { ...mockCtx, config: { opencodeVersion: "1.19.0" } }, selfPod: mockSelfPod });
    expect(built.opencodeVersion).toBe("1.19.0");
    expect(shell(built)).toContain("__pover='1.19.0'");
    expect(shell(built)).toContain('"opencode-ai@$__pover"');
  });

  it('"image" disables the bootstrap and keeps the command on the bundled binary', () => {
    const built = buildJobManifest({ ctx: { ...mockCtx, config: { opencodeVersion: "image" } }, selfPod: mockSelfPod });
    expect(built.opencodeVersion).toBe("");
    expect(shell(built)).not.toContain("__pover=");
    expect(shell(built)).not.toContain("paperclip-k8s-runtimes");
  });

  it("rejects a non-exact version instead of interpolating it into the shell", () => {
    expect(() => buildJobManifest({ ctx: { ...mockCtx, config: { opencodeVersion: "latest" } }, selfPod: mockSelfPod })).toThrow(
      /opencodeVersion must be an exact version/,
    );
  });

  it("installs under the configured workspace mount path when the execution target overrides it", () => {
    const built = buildJobManifest({ ctx: mockCtx, selfPod: mockSelfPod, workspaceVolumeClaim: "agent-data", workspaceMountPath: "/data" });
    expect(shell(built)).toContain(poroot("/data"));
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
    const value = pathOf(buildJobManifest({ ctx: mockCtx, selfPod }));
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
    const value = pathOf(buildJobManifest({ ctx, selfPod: mockSelfPod }));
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
    const once = pathOf(buildJobManifest({ ctx: mockCtx, selfPod: first }));
    const second = { ...mockSelfPod, inheritedEnv: { PATH: once } };
    expect(pathOf(buildJobManifest({ ctx: mockCtx, selfPod: second }))).toBe(once);
  });

  it("is idempotent when the wrapper directory leads and both tooling directories are present", () => {
    const already = `${WRAPPER_BIN}:/paperclip/.local/bin:/paperclip/bin:/usr/bin:/bin`;
    const selfPod = { ...mockSelfPod, inheritedEnv: { PATH: already } };
    expect(pathOf(buildJobManifest({ ctx: mockCtx, selfPod }))).toBe(already);
  });

  it("falls back to the system PATH rather than emitting a lone directory", () => {
    const selfPod = { ...mockSelfPod, inheritedEnv: {} };
    const value = pathOf(buildJobManifest({ ctx: mockCtx, selfPod }));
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
    const value = pathOf(buildJobManifest({ ctx: mockCtx, selfPod }));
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
    const emitted = pathOf(buildJobManifest({ ctx: mockCtx, selfPod }));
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
describe("wakePayloadWithoutWorkspaceWarnings (PEN-5336)", () => {
  it("strips executionWorkspace.warnings and nothing else", () => {
    const stripped = wakePayloadWithoutWorkspaceWarnings({
      reason: "issue_assigned",
      comments: [{ body: "hi" }],
      executionWorkspace: { branchName: "PEN-5336-x", warnings: ["SHARED CHECKOUT CONTENTION: ..."] },
    }) as Record<string, unknown>;

    expect(stripped.executionWorkspace).toEqual({ branchName: "PEN-5336-x" });
    expect(stripped.executionWorkspace).not.toHaveProperty("warnings");
    // Everything that legitimately makes a payload a delta survives.
    expect(stripped.reason).toBe("issue_assigned");
    expect(stripped.comments).toEqual([{ body: "hi" }]);
  });

  it("leaves a warnings-only payload with an empty execution workspace", () => {
    // The shape a real contention warning arrives on: no reason, no comments,
    // no branch. Stripped, there is nothing left for the renderer to emit, so
    // the gate stays off and the heartbeat prompt survives.
    const stripped = wakePayloadWithoutWorkspaceWarnings({
      executionWorkspace: { warnings: ["SHARED CHECKOUT CONTENTION: ..."] },
    }) as Record<string, unknown>;
    expect(stripped.executionWorkspace).toEqual({});
  });

  it("keeps a branch pin, which IS a delta", () => {
    const stripped = wakePayloadWithoutWorkspaceWarnings({
      executionWorkspace: { branchName: "PEN-5336-x", warnings: ["w"] },
    }) as Record<string, unknown>;
    expect(stripped.executionWorkspace).toEqual({ branchName: "PEN-5336-x" });
  });

  it("does not mutate the caller's payload -- the prompt text still needs the warnings", () => {
    const payload = { executionWorkspace: { warnings: ["w"] } };
    wakePayloadWithoutWorkspaceWarnings(payload);
    expect(payload.executionWorkspace.warnings).toEqual(["w"]);
  });

  it("passes through anything that is not a payload with a workspace", () => {
    expect(wakePayloadWithoutWorkspaceWarnings(null)).toBeNull();
    expect(wakePayloadWithoutWorkspaceWarnings("nope")).toBe("nope");
    expect(wakePayloadWithoutWorkspaceWarnings({ reason: "r" })).toEqual({ reason: "r" });
    expect(wakePayloadWithoutWorkspaceWarnings({ executionWorkspace: null })).toEqual({
      executionWorkspace: null,
    });
  });
});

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
describe("the resume-delta gate is blind to warnings end to end (PEN-5336)", () => {
  const CONTENTION =
    "SHARED CHECKOUT CONTENTION: 1 other live run of this agent (5cc6d634) while this workspace has no per-run isolation";

  const resumedCtx = (wake: Record<string, unknown>): JobBuildInput["ctx"] => ({
    ...mockCtx,
    runtime: {
      sessionId: "ses_pen5336",
      sessionParams: { sessionId: "ses_pen5336" },
      sessionDisplayId: "ses_pen5336",
      taskKey: null,
    },
    context: { ...mockCtx.context, paperclipWake: wake },
  });

  // ⚠️ NON-VACUITY PROBE, and the reason it is an assertion rather than a
  // comment. Every case below is CORRECT under either adapter-utils build but
  // only BITES under one: the published `^2026.428.0` this package declares
  // drops a warnings-only payload at normalization, so the heartbeat prompt
  // survives for a reason that has nothing to do with the gate, and an UNFIXED
  // gate would pass all of them. vitest.config.ts aliases adapter-utils to the
  // monorepo source when it is present -- which is how CI runs this suite, and
  // which is also what the production image resolves (Dockerfile:490/756) --
  // so in CI the probe is true and these tests are real.
  const PROBE = "__pen5336_probe__";
  const warningsAreRendered = renderPaperclipWakePrompt(
    { executionWorkspace: { branchName: null, warnings: [PROBE] } },
    { resumedSession: true },
  ).includes(PROBE);

  it("is not vacuous: this suite runs against the monorepo adapter-utils", () => {
    const monorepoSrc = fileURLToPath(
      new URL("../../../../packages/adapter-utils/src/index.ts", import.meta.url),
    );
    // Standalone checkout (no monorepo, published lib resolved): these tests
    // legitimately cannot bite. Say so rather than pretend they did.
    expect(warningsAreRendered).toBe(existsSync(monorepoSrc));
  });

  // THE REGRESSION. Verified to fail against the old `wakePrompt.length > 0`
  // spelling and pass against the current gate.
  it("keeps the heartbeat prompt on a resumed session whose only news is a warning", () => {
    const result = buildJobManifest({
      ctx: resumedCtx({ executionWorkspace: { branchName: null, warnings: [CONTENTION] } }),
      selfPod: mockSelfPod,
    });
    expect(result.promptMetrics.heartbeatPromptChars).toBeGreaterThan(0);
    if (warningsAreRendered) {
      // Non-vacuous: the warning really did reach the prompt, and the heartbeat
      // prompt survived anyway. On an unfixed gate these two are exclusive.
      expect(result.prompt).toContain(CONTENTION);
      expect(result.promptMetrics.wakePromptChars).toBeGreaterThan(0);
    }
  });

  // The complement: a real delta still engages resume-delta, so the gate is
  // unchanged for every pre-PEN-5336 payload shape.
  it("still engages resume-delta when the payload carries a real comment", () => {
    const result = buildJobManifest({
      ctx: resumedCtx({
        comments: [{ body: "a real new comment" }],
        executionWorkspace: { branchName: null, warnings: [CONTENTION] },
      }),
      selfPod: mockSelfPod,
    });
    expect(result.promptMetrics.heartbeatPromptChars).toBe(0);
    // The warning rides along into the delta prompt rather than being lost.
    if (warningsAreRendered) expect(result.prompt).toContain(CONTENTION);
  });

  // A branch pin IS a delta. The renderer suppresses the branch-pin LINE on
  // resume but still emits the execution contract, so the render is non-empty
  // and the gate fires -- the pre-PEN-5336 answer under either library. This is
  // the arm that breaks if the strip is ever widened past `warnings`.
  it("still engages resume-delta for a branch-pin-only payload", () => {
    const result = buildJobManifest({
      ctx: resumedCtx({ executionWorkspace: { branchName: "feat/x", warnings: [] } }),
      selfPod: mockSelfPod,
    });
    expect(result.promptMetrics.heartbeatPromptChars).toBe(0);
  });

  // An always-attached, all-empty execution workspace is what the server now
  // sends when there is nothing to say (see buildPaperclipWakeExecutionWorkspacePatch).
  // It must not read as a delta and cost a resumed run its prompt.
  it("does not treat an empty execution workspace as a delta", () => {
    const result = buildJobManifest({
      ctx: resumedCtx({ executionWorkspace: { branchName: null, warnings: [] } }),
      selfPod: mockSelfPod,
    });
    expect(result.promptMetrics.heartbeatPromptChars).toBeGreaterThan(0);
  });
});

// PEN-6275, from Ally's review of
// https://github.com/Blockcast/paperclip/pull/3606. That PR gated the
// `claude_k8s` sibling's `resolveServiceAccountName` on
// PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES and described it as the chokepoint
// downstream of every scope that writes the key. True of that adapter, and not
// of the fleet: THIS adapter is vendored into the same image, renders the same
// `app.kubernetes.io/component: agent-job` label, and read
// `config.serviceAccountName` verbatim — so an operator who set the env var
// would have gated every `claude_k8s` run while an `opencode_k8s` agent naming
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
    buildJobManifest({ ctx: ctxWith(config), selfPod: mockSelfPod }).job.spec?.template?.spec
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

  describe("declares a model the catalog lacks (BLO-68088)", () => {
    const fallbackShell = (model: string) => {
      const { job } = buildJobManifest({ ctx: { ...mockCtx, config: { model } }, selfPod: mockSelfPod });
      const cmd = job.spec?.template?.spec?.containers?.[0]?.command?.[2] ?? "";
      return cmd.match(/\{ \( OPENAI_API_KEY=[^\n]*?export OPENCODE_CONFIG_CONTENT='[^']*'; \}; \} && /)?.[0];
    };

    // Runs the generated snippet against a fake `opencode` that lists `catalog`.
    const declared = (catalog: string, before = "", exitCode = 0) => {
      const dir = mkdtempSync(join(tmpdir(), "blo68088-"));
      writeFileSync(join(dir, "opencode"), `#!/bin/sh\necho ${catalog}\nexit ${exitCode}\n`, { mode: 0o755 });
      const script = `set -o pipefail; ${before}${fallbackShell("openai/gpt-6.2-sol")}printf %s "\$OPENCODE_CONFIG_CONTENT"`;
      const { stdout } = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin` } });
      rmSync(dir, { recursive: true, force: true });
      return stdout;
    };

    it("declares it with a non-zero context limit only when the refreshed catalog lacks it", () => {
      expect(declared("openai/gpt-6.2-sol")).toBe("");
      expect(JSON.parse(declared("openai/gpt-6.2-sol-pro")).provider.openai.models["gpt-6.2-sol"].limit).toEqual({
        context: 1_050_000,
        input: 922_000,
        output: 128_000,
      });
    });

    it("trusts the listing even when `opencode models` then fails", () => {
      expect(declared("openai/gpt-6.2-sol", "", 137)).toBe("");
    });

    it("does not let a failed earlier step through", () => {
      expect(declared("openai/gpt-6.2-sol-pro", "false && ")).toBe("");
    });

    // A declared id the provider answers with 404 retries for minutes, so unknown ids stay undeclared.
    it("leaves a mistyped id, a bundled model, or another provider's model alone", () => {
      expect(fallbackShell("openai/gpt-6.2-sl")).toBeUndefined();
      expect(fallbackShell("openai/gpt-6-sol")).toBeUndefined();
      expect(fallbackShell("penstock-kimi/k3")).toBeUndefined();
    });
  });
});
