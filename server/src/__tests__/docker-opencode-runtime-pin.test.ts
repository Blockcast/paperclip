import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const serverDockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");
const runtimeDockerfile = readFileSync(path.join(repoRoot, "Dockerfile.runtime"), "utf8");
const dockerWorkflow = readFileSync(path.join(repoRoot, ".github/workflows/docker.yml"), "utf8");
const dockerAgentWorkflow = readFileSync(path.join(repoRoot, ".github/workflows/docker-agent.yml"), "utf8");
const dockerDesignerWorkflow = readFileSync(path.join(repoRoot, ".github/workflows/docker-designer.yml"), "utf8");
const prWorkflow = readFileSync(path.join(repoRoot, ".github/workflows/pr.yml"), "utf8");
const agentRuntimeImagesWorkflow = readFileSync(
  path.join(repoRoot, ".github/workflows/agent-runtime-images.yml"),
  "utf8",
);
const agentRuntimeBake = readFileSync(
  path.join(repoRoot, "docker/agent-runtime/buildx-bake.hcl"),
  "utf8",
);
const designerDockerfile = readFileSync(path.join(repoRoot, "packages/services/designer/Dockerfile"), "utf8");
const designerPackageLock = readFileSync(path.join(repoRoot, "packages/services/designer/package-lock.json"), "utf8");
const verifyAgentFfmpeg = path.join(repoRoot, "scripts/verify-agent-ffmpeg.sh");
const verifyAgentFfmpegScript = readFileSync(verifyAgentFfmpeg, "utf8");

function runFfmpegProbe(
  mode:
    | "success"
    | "missing"
    | "failed"
    | "timeout"
    | "newline-free"
    | "volume"
    | "slow-pull"
    | "retry-pull"
    | "pull-failed"
    | "retry-probe"
    | "probe-killed",
  overrides: Record<string, string> = {},
) {
  const stubDir = mkdtempSync(path.join(tmpdir(), "paperclip-ffmpeg-probe-"));
  const dockerStub = path.join(stubDir, "docker");
  const pullArgsFile = path.join(stubDir, "docker-pull-args");
  const pullAttemptsFile = path.join(stubDir, "docker-pull-attempts");
  const runArgsFile = path.join(stubDir, "docker-run-args");
  const runAttemptsFile = path.join(stubDir, "docker-run-attempts");
  const cleanupArgsFile = path.join(stubDir, "docker-cleanup-args");
  const cidfileStateFile = path.join(stubDir, "docker-cidfile-state");
  writeFileSync(
    dockerStub,
    `#!/bin/sh
cmd=$1
case "$cmd" in
  buildx)
    if [ "$DOCKER_STUB_MODE" = "volume" ]; then
      printf '{"/untrusted":{}}\\n'
    else
      printf 'null\\n'
    fi
    ;;
  pull)
    printf '%s\\n' "$@" > "$DOCKER_PULL_ARGS_FILE"
    attempts=$(($(cat "$DOCKER_PULL_ATTEMPTS_FILE" 2>/dev/null || printf '0') + 1))
    printf '%s\\n' "$attempts" > "$DOCKER_PULL_ATTEMPTS_FILE"
    case "$DOCKER_STUB_MODE" in
      pull-failed) exit 42 ;;
      retry-pull)
        if [ "$attempts" -eq 1 ]; then exit 42; fi
        ;;
      slow-pull) sleep 4 ;;
    esac
    ;;
  run)
    printf '%s\\n' "$@" > "$DOCKER_RUN_ARGS_FILE"
    runs=$(($(cat "$DOCKER_RUN_ATTEMPTS_FILE" 2>/dev/null || printf '0') + 1))
    printf '%s\\n' "$runs" > "$DOCKER_RUN_ATTEMPTS_FILE"
    cidfile=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--cidfile" ]; then
        shift
        cidfile=$1
      fi
      shift || break
    done
    if [ -e "$cidfile" ]; then
      printf 'present\\n' > "$DOCKER_CIDFILE_STATE_FILE"
      printf 'cidfile already exists\\n' >&2
      exit 125
    fi
    mode=$(stat -c %a "$(dirname "$cidfile")" 2>/dev/null || stat -f %Lp "$(dirname "$cidfile")")
    printf 'missing:%s\\n' "$mode" > "$DOCKER_CIDFILE_STATE_FILE"
    printf 'paperclip-ffmpeg-probe-test\\n' > "$cidfile"
    case "$DOCKER_STUB_MODE" in
      success|retry-pull)
        printf ' E moq_mmt MMTP muxer\\n'
        i=0
        while [ "$i" -lt 5000 ]; do
          printf ' D unrelated_%s unrelated muxer\\n' "$i"
          i=$((i + 1))
        done
        ;;
      # slow-pull runs under a deliberately short probe budget, so it emits the
      # single muxer line instead of the 5000-line flood the success case uses
      # to exercise truncation. The flood is ~8x the probe's cost on a loaded
      # runner and nothing in the slow-pull assertions reads the output.
      slow-pull) printf ' E moq_mmt MMTP muxer\\n' ;;
      missing) printf ' E matroska Matroska muxer\\n' ;;
      failed) exit 42 ;;
      timeout) sleep 1 ;;
      # 124 is what \`timeout\` returns when it expires; the stub returns it
      # directly so the retry path is exercised without wall-clock sleeps.
      probe-killed) exit 124 ;;
      retry-probe)
        if [ "$runs" -eq 1 ]; then exit 124; fi
        printf ' E moq_mmt MMTP muxer\\n'
        ;;
      newline-free)
        printf ' E moq_mmt '
        dd if=/dev/zero bs=1024 count=1024 2>/dev/null | tr '\\000' x
        ;;
    esac
    ;;
  rm)
    printf '%s\\n' "$@" > "$DOCKER_CLEANUP_ARGS_FILE"
    ;;
  *) exit 127 ;;
esac
`,
    { mode: 0o755 },
  );

  try {
    const result = spawnSync(verifyAgentFfmpeg, ["registry.example/ffmpeg@sha256:test"], {
      env: {
        ...process.env,
        PATH: `${stubDir}:${process.env.PATH}`,
        DOCKER_PULL_ARGS_FILE: pullArgsFile,
        DOCKER_PULL_ATTEMPTS_FILE: pullAttemptsFile,
        DOCKER_RUN_ARGS_FILE: runArgsFile,
        DOCKER_RUN_ATTEMPTS_FILE: runAttemptsFile,
        DOCKER_CLEANUP_ARGS_FILE: cleanupArgsFile,
        DOCKER_CIDFILE_STATE_FILE: cidfileStateFile,
        DOCKER_STUB_MODE: mode,
        FFMPEG_PROBE_OUTPUT_BYTES: "256",
        // slow-pull asserts an ordering, not a duration: probe budget < pull
        // sleep < pull budget. Only `probe work < probe budget` can flake — a
        // `sleep` never runs short — so the probe budget carries the headroom
        // (3s against ~35ms of work) while the sleep stays clear above it.
        FFMPEG_PROBE_TIMEOUT_SECONDS:
          mode === "timeout" ? "0.5" : mode === "slow-pull" ? "3" : "15",
        FFMPEG_PULL_TIMEOUT_SECONDS: "15",
        FFMPEG_PULL_ATTEMPTS: mode === "pull-failed" ? "1" : "3",
        // The probe retry backoff sleeps `attempt` seconds between tries, so
        // the modes that exhaust every attempt pin a low count to stay fast.
        // `timeout` keeps its pre-retry wall-clock by pinning a single attempt.
        FFMPEG_PROBE_ATTEMPTS: mode === "timeout" ? "1" : mode === "probe-killed" ? "2" : "3",
        ...overrides,
      },
      encoding: "utf8",
    });
    const pullArgs = existsSync(pullArgsFile) ? readFileSync(pullArgsFile, "utf8").trim().split("\n") : [];
    const pullAttempts = existsSync(pullAttemptsFile)
      ? Number(readFileSync(pullAttemptsFile, "utf8").trim())
      : 0;
    const args = existsSync(runArgsFile) ? readFileSync(runArgsFile, "utf8").trim().split("\n") : [];
    const probeAttempts = existsSync(runAttemptsFile)
      ? Number(readFileSync(runAttemptsFile, "utf8").trim())
      : 0;
    const cleanupArgs = existsSync(cleanupArgsFile)
      ? readFileSync(cleanupArgsFile, "utf8").trim().split("\n")
      : [];
    const cidfileState = existsSync(cidfileStateFile) ? readFileSync(cidfileStateFile, "utf8").trim() : "";
    return { result, pullArgs, pullAttempts, args, probeAttempts, cleanupArgs, cidfileState };
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
  }
}

describe("production Dockerfile k8s adapter runtime pins", () => {
  it("pins gh to a checksummed upstream release, not Debian's stale package", () => {
    expect(runtimeDockerfile).toContain("ARG GH_CLI_VERSION=2.108.0");
    expect(runtimeDockerfile).toMatch(/ARG GH_CLI_DEB_SHA256=[0-9a-f]{64}\n/);
    expect(runtimeDockerfile).toContain('sha256sum -c -');
    expect(runtimeDockerfile).toContain('gh --version | grep -Fq "gh version ${GH_CLI_VERSION} "');
    // The upstream .deb must land before the wrapper moves /usr/bin/gh aside.
    expect(runtimeDockerfile.indexOf("dpkg -i /tmp/gh.deb")).toBeLessThan(
      runtimeDockerfile.indexOf("mv /usr/bin/gh /usr/bin/gh.real"),
    );
    expect(runtimeDockerfile).toContain("ca-certificates gosu curl /tmp/paperclip-git.deb wget ripgrep python3 \\\n");
  });
  it("pins opencode-ai and asserts the installed version", () => {
    expect(runtimeDockerfile).toContain("ARG OPENCODE_AI_VERSION=1.19.6");
    expect(runtimeDockerfile).toContain("response.in_progress");
    expect(runtimeDockerfile).toContain("opencode-responses-replay.mjs");
    expect(runtimeDockerfile).toContain('"opencode-ai@${OPENCODE_AI_VERSION}"');
    expect(runtimeDockerfile).toContain('test "$(opencode --version)" = "${OPENCODE_AI_VERSION}"');
    expect(runtimeDockerfile).not.toMatch(/npm install[^\n]*\sopencode-ai(?:\s|\\)/);
    expect(prWorkflow).toContain("opencode_responses_replay:");
    expect(prWorkflow).toContain("OPENCODE_REPLAY_BINARY=");
    expect(prWorkflow).toContain("node scripts/smoke/opencode-responses-replay.mjs");
  });

  it("builds BOTH k8s adapters from in-tree vendored source, not a pinned fork clone", () => {
    // BLO-17980: CLAUDE_K8S_REF is retired. The adapter source lives in this
    // repo so the credential-injection fix is reviewable under our own CI.
    expect(serverDockerfile).not.toMatch(/^ARG CLAUDE_K8S_REF=/m);
    expect(serverDockerfile).not.toContain("clone https://github.com/kkroo/paperclip-adapter-claude-k8s.git");
    expect(serverDockerfile).toContain("COPY vendor/paperclip-adapter-claude-k8s /vendor/claude-k8s-src");
    expect(serverDockerfile).toContain("mv paperclip-adapter-claude-k8s-*.tgz /vendor/paperclip-adapter-claude-k8s.tgz");

    // PEN-3916: opencode_k8s is vendored too. This line previously asserted the
    // OPPOSITE — that the clone survived, because gh_token depended on it.
    expect(serverDockerfile).not.toMatch(/^ARG OPENCODE_K8S_REF=/m);
    expect(serverDockerfile).not.toContain("clone https://github.com/kkroo/paperclip-adapter-opencode-k8s.git");
    expect(serverDockerfile).toContain("COPY vendor/paperclip-adapter-opencode-k8s /vendor/opencode-k8s-src");
    expect(serverDockerfile).toContain("mv paperclip-adapter-opencode-k8s-*.tgz /vendor/paperclip-adapter-opencode-k8s.tgz");

    // That clone was the LAST consumer of the gh_token build secret, so the
    // `vendor` stage must now mount no secret at all. Asserted as the absence
    // of the mount rather than of the word, because the Dockerfile still
    // discusses gh_token in prose (the BLO-32824 note telling the Penstock
    // launcher stage not to reach for a board-scoped token).
    expect(serverDockerfile).not.toContain("type=secret,id=gh_token");
  });

  it("keeps the claude_k8s adapter changelog as the history of the vendored source", () => {
    expect(serverDockerfile).toContain("model-only commit based on the previous");
    expect(serverDockerfile).toContain("without bundling later retry-semantics changes");
    expect(serverDockerfile).toContain("bound the pre-Job live-Job list to 15 seconds");
    expect(serverDockerfile).toContain("PEN-1305 PreToolUse env-guard");
    expect(serverDockerfile).toContain("always materialize the shared MCP baseline");
    expect(serverDockerfile).toContain("Fixes BackendEngineerGo/Ally missing paperclip/hindsight/gbrain/linear/etc.");
    expect(serverDockerfile).toContain("only pass --resume to Claude when the");
    expect(serverDockerfile).toContain("No conversation found with session ID");
    expect(serverDockerfile).toContain("split pod scheduling and startup waits");
    expect(serverDockerfile).toContain("k8s_pod_schedule_failed");
    expect(serverDockerfile).toContain("add 1M model IDs");
    expect(serverDockerfile).toContain("stale non-1M sessions");
    expect(serverDockerfile).toContain("add Claude Sonnet 5 model IDs");
    expect(serverDockerfile).toContain("pack-verifies");
    expect(serverDockerfile).toContain("per-agent Penstock session identity");
    expect(serverDockerfile).toContain("ANTHROPIC_CUSTOM_HEADERS");
    expect(serverDockerfile).toContain("maxConsecutiveFailedResumes");
    expect(serverDockerfile).toContain("K8S_AGENT_SESSION_POLICY");
    expect(serverDockerfile).toContain("omit pod-level fsGroup from");
    expect(serverDockerfile).toContain("Manifest suite 141/141");
    expect(serverDockerfile).toContain("acknowledge the created Job name");
    expect(serverDockerfile).toContain("k8s_job_identity_unacknowledged");
    expect(serverDockerfile).toContain("server-owned runtime");
    expect(serverDockerfile).toContain("independent");
    expect(serverDockerfile).toContain("generic non-Git fallback workspace");
    expect(serverDockerfile).toContain("isolated pod-log parent");
    expect(serverDockerfile).toContain("preserve Penstock's structured `resume_at`");
    expect(serverDockerfile).toContain("BLO-16219");
    expect(serverDockerfile).toContain("tmpRoot sibling of homeRoot/sessionRoot/cacheRoot/workspaceRoot");
    expect(serverDockerfile).toContain("emit isolated-start and");
    expect(serverDockerfile).toContain("fail closed on live Jobs with unknown isolation metadata");
    expect(serverDockerfile).toContain("keep telemetry non-fatal");
    expect(serverDockerfile).toContain("map legacy `isolated` labels");
    expect(serverDockerfile).toContain("stable run root before deleting/recloning");
    expect(serverDockerfile).toContain("getcwd() /");
    expect(serverDockerfile).toContain("redacted failed-pod container log tail");
    expect(serverDockerfile).toContain("execute/job-manifest suite 230/230");
  });

  it("vendors the opencode_k8s adapter in-tree and executes its env-guard and runtime regressions", () => {
    // PEN-3916: there is no pin to assert any more. This used to be the SECOND
    // place `ARG OPENCODE_K8S_REF` was asserted (the canonical one being
    // scripts/opencode-k8s-runtime-cache-pin.test.js, which also held the
    // known-bad list); both that script and the ARG are retired, because the
    // adapter is now built from vendored source rather than a clone.
    //
    // What replaces the pin assertion is the pair below: the vendor stage must
    // COPY the in-tree source, and the ARG must be GONE. The second half is
    // the load-bearing one — without it a reintroduced ARG would sit beside a
    // COPY and nothing here would notice, which is the drift this test exists
    // to catch. The remaining expectations in this block assert the retained
    // fork-pin changelog, which is kept as history (see the Dockerfile).
    expect(serverDockerfile).toContain("COPY vendor/paperclip-adapter-opencode-k8s /vendor/opencode-k8s-src");
    expect(serverDockerfile).not.toMatch(/^ARG OPENCODE_K8S_REF=/m);
    expect(serverDockerfile).toContain(
      "npm test -- src/server/env-guard-plugin.test.ts src/server/execute.test.ts",
    );
    expect(serverDockerfile).toContain("add anthropic/claude-opus-5 to the");
    expect(serverDockerfile).toContain("bound the pre-Job live-Job list to 15 seconds");
    expect(serverDockerfile).toContain("PEN-1305 permission.bash env-dump deny");
    expect(serverDockerfile).toContain(
      "start completion grace only after\n# the log stream exits and preserve successful finite-timeout runs",
    );
    expect(serverDockerfile).toContain("disable opencode's turn-zero workspace");
    expect(serverDockerfile).toContain("snapshot: false");
    expect(serverDockerfile).toContain("opencode config/auth writers respect XDG_*");
    expect(serverDockerfile).toContain("reserve opencode XDG config/data/state onto the");
    expect(serverDockerfile).toContain("type-crash");
    expect(serverDockerfile).toContain("5-strike adapter crashloop circuit-breaker");
    expect(serverDockerfile).toContain("writable home (/paperclip/.runtime-cache)");
    expect(serverDockerfile).toContain("EACCES mkdir '/runtime-cache'");
    expect(serverDockerfile).toContain("preserve headers when translating Claude-style");
    expect(serverDockerfile).toContain("Bearer-protected gbrain connects");
    expect(serverDockerfile).toContain("recover the failed");
    expect(serverDockerfile).toContain("pod's container stderr");
    expect(serverDockerfile).toContain("PEN-389");
    expect(serverDockerfile).toContain("mount a per-agent");
    expect(serverDockerfile).toContain("/runtime-cache emptyDir in opencode_k8s Jobs");
    expect(serverDockerfile).toContain("Chrome BrowserMetrics");
    expect(serverDockerfile).toContain("reserve the runtime-cache env keys");
    expect(serverDockerfile).toContain("stale /paperclip/.runtime-cache overrides");
    expect(serverDockerfile).toContain("split the opencode pod schedule wait");
    expect(serverDockerfile).toContain("bounded 10m startup window");
    expect(serverDockerfile).toContain("reset the per-agent opencode.db");
    expect(serverDockerfile).toContain("session_message.seq");
    expect(serverDockerfile).toContain("no-task workspace_subpath runs");
    expect(serverDockerfile).toContain("shared _no_task_ DB");
    expect(serverDockerfile).toContain("size exceeds 500 MiB");
    expect(serverDockerfile).toContain("chunkTimeout=240s");
    expect(serverDockerfile).toContain("Stream idle timeout - partial response");
    expect(serverDockerfile).toContain("errorCode=budget_exceeded");
    expect(serverDockerfile).toContain("model-aware proactive compact thresholds");
    expect(serverDockerfile).toContain("adapterConfig.compactThreshold");
    expect(serverDockerfile).toContain("opencode_k8s session management");
    expect(serverDockerfile).toContain("x-penstock-session: agent:<name>");
    expect(serverDockerfile).toContain("omit pod-level fsGroup from");
    expect(serverDockerfile).toContain("Manifest suite 113/113");
    expect(serverDockerfile).toContain("typed run/workspace");
    expect(serverDockerfile).toContain("key durable DBs by workspace");
    expect(serverDockerfile).toContain("BLO-16219");
    expect(serverDockerfile).toContain("run-isolation working-dir fix");
    expect(serverDockerfile).toContain("private empty run workspace");
    expect(serverDockerfile).not.toContain("opencode-k8s-run-isolation-working-dir.patch");
    expect(serverDockerfile).not.toContain("git apply /vendor/opencode-k8s-run-isolation-working-dir.patch");
  });

  it("routes server image builds through the dedicated remote BuildKit pool", () => {
    // PEN-6677: group-pinned so a build cannot land on the tools-cluster twin,
    // which reaches a different BuildKit. Still exactly one such job.
    // PEN-6682: the trailing newline anchors the end of the group name --
    // without it this is a prefix match that `arc-paperclip-buildkit-tools`
    // satisfies, which is the one substitution the assertion exists to catch.
    expect(dockerWorkflow.match(/group: arc-paperclip-buildkit\n/g)).toHaveLength(1);
    expect(dockerWorkflow).not.toContain("runs-on: arc-dind");
    expect(dockerWorkflow).toContain("driver: remote");
    expect(dockerWorkflow).toContain(
      "endpoint: ${{ steps.buildkit-endpoint.outputs.endpoint }}",
    );
    expect(dockerWorkflow).toContain(
      "buildkit-amd64-${PREFERRED_ORDINAL}.buildkit-amd64-headless.ci.svc.cluster.local",
    );
    expect(dockerWorkflow.match(/runs-on: arc-paperclip-deploy/g)).toHaveLength(3);
    // BLO-48929: the deploy lane is the paperclip-only, workflow-restricted
    // org group `arc-paperclip-deploy`; group-1 `arc-deploy` is unreachable
    // from paperclip after the group-1 flip.
    expect(dockerWorkflow).not.toContain("runs-on: arc-deploy");
    expect(dockerWorkflow).toContain(
      "if: ${{ github.event_name == 'push' || github.event_name == 'workflow_dispatch' }}",
    );
    // BLO-33389: pinned to a prod-cluster group; the tools-cluster `arc-dind`
    // twin cannot resolve the BuildKit pool. BLO-48930: that group is the
    // paperclip-only, workflow-restricted `arc-paperclip-dind` (org group 28),
    // because group-1 `default` is unreachable after the group-1 flip.
    expect(dockerAgentWorkflow).toContain(
      "runs-on:\n      group: arc-paperclip-dind\n      labels: arc-paperclip-dind\n",
    );
    expect(dockerAgentWorkflow).not.toContain("group: default");
    expect(dockerAgentWorkflow).not.toMatch(/labels: arc-dind\b/);
    expect(dockerAgentWorkflow).not.toContain("runs-on: arc-dind");
    expect(dockerAgentWorkflow).toContain("driver: remote");
    expect(dockerAgentWorkflow).toContain('PREFERRED_ORDINAL: "1"');
    expect(dockerAgentWorkflow).toContain(
      "endpoint: ${{ steps.buildkit-endpoint.outputs.endpoint }}",
    );
    expect(dockerAgentWorkflow).not.toContain("runs-on: arc-deploy");
    expect(dockerWorkflow).not.toContain("runs-on: self-hosted");
    expect(dockerAgentWorkflow).not.toContain("runs-on: self-hosted");
  });

  it("keeps the agent image build timeout above the measured slow-overlay + smoke budget", () => {
    // BLO-47194: 84.7 (worst overlay) + 25.6 (smoke p100) + 2.7 (post steps) = 113.0 -> 115.
    // PEN-4541 adds +3.0 for the git-config surface assertion and its 4 positive
    // controls = 116.0 -> 119. That term is an ESTIMATE, not a measurement: the step
    // had never run when it was written. Every other term here is observed, so
    // re-derive it from real durations once the lane has a few runs behind it, and
    // move this pin with the workflow when you do.
    expect(dockerAgentWorkflow).toContain("timeout-minutes: 119");
  });

  it("gates agent rollout on a restricted-container screenshot smoke test", () => {
    const buildIndex = dockerAgentWorkflow.indexOf("name: Build and push");
    const smokeIndex = dockerAgentWorkflow.indexOf("Smoke test restricted headless screenshot");
    const promoteIndex = dockerAgentWorkflow.indexOf("Promote verified agent image");
    const bumpIndex = dockerAgentWorkflow.indexOf("Bump agent image refs in cluster");

    expect(buildIndex).toBeGreaterThan(-1);
    expect(smokeIndex).toBeGreaterThan(-1);
    expect(buildIndex).toBeLessThan(smokeIndex);
    expect(promoteIndex).toBeGreaterThan(smokeIndex);
    expect(promoteIndex).toBeLessThan(bumpIndex);
    expect(smokeIndex).toBeLessThan(bumpIndex);
    expect(dockerAgentWorkflow).toContain("--user 1000:1000");
    expect(dockerAgentWorkflow).toContain("--security-opt no-new-privileges");
    expect(dockerAgentWorkflow).toContain("--cap-drop ALL");
    expect(dockerAgentWorkflow).toContain("--tmpfs /paperclip:rw,nosuid,size=16m");
    expect(dockerAgentWorkflow).toContain("paperclip-browser-smoke");
    expect(dockerAgentWorkflow).toContain("AGENT_IMAGE: harbor.blockcast.net/paperclip-agent/paperclip-agent@${{ steps.build.outputs.digest }}");
    expect(dockerAgentWorkflow).toContain(
      "docker buildx imagetools create --tag \"$FLOATING_IMAGE\" \"$CANDIDATE_IMAGE\"",
    );

    const metadataBlock = dockerAgentWorkflow.slice(
      dockerAgentWorkflow.indexOf("name: Docker meta"),
      buildIndex,
    );
    expect(metadataBlock).not.toContain("latest-k8s-vendored");
  });

  it("includes resolved upstream image digests in stable image identities", () => {
    expect(dockerWorkflow).toContain('RUNTIME_BASE_IMAGE=${{ steps.runtime.outputs.base_image }}');
    expect(dockerAgentWorkflow).toContain(
      'RUNTIME_BASE_IMAGE=${{ steps.bases.outputs.runtime_base_image }}',
    );
    expect(dockerAgentWorkflow).toContain('FFMPEG_IMAGE=${{ steps.bases.outputs.ffmpeg_image }}');
    expect(dockerAgentWorkflow).toContain(
      'ffmpeg_known_good_digest="sha256:be20fcc53b6ca777de62c004ea926bcbb044f766f942e0bbe0eac6ee419a06d1"',
    );
    expect(dockerAgentWorkflow).toContain('scripts/verify-agent-ffmpeg.sh "$ffmpeg_image"');
    expect(dockerAgentWorkflow).toContain("lacks moq_mmt; using last known-good publisher digest");
    expect(dockerAgentWorkflow).toContain("refusing publisher fallback");
  });

  it("constrains the FFmpeg probe and drains output after finding the muxer", () => {
    const { result, pullArgs, args, cidfileState } = runFfmpegProbe("success");

    expect(result.status).toBe(0);
    expect(cidfileState).toBe("missing:700");
    expect(args).toEqual([
      "run",
      "--pull=never",
      "--rm",
      "--cidfile",
      expect.stringMatching(/paperclip-ffmpeg-probe\.[^/]+\/cid$/),
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "64",
      "--cpus",
      "1",
      "--memory",
      "256m",
      "--memory-swap",
      "256m",
      "--user",
      "65534:65534",
      "--entrypoint",
      "ffmpeg",
      "registry.example/ffmpeg@sha256:test",
      "-hide_banner",
      "-muxers",
    ]);
    expect(pullArgs).toEqual(["pull", "registry.example/ffmpeg@sha256:test"]);
  });

  it("keeps a slow image pull outside the short capability budget", () => {
    const { result, pullArgs, pullAttempts, args } = runFfmpegProbe("slow-pull");

    expect(result.status).toBe(0);
    expect(pullArgs).toEqual(["pull", "registry.example/ffmpeg@sha256:test"]);
    expect(pullAttempts).toBe(1);
    expect(args).toContain("--pull=never");
  });

  it("retries a transient image pull before probing", () => {
    const { result, pullAttempts, args } = runFfmpegProbe("retry-pull");

    expect(result.status).toBe(0);
    expect(pullAttempts).toBe(2);
    expect(args).toContain("--pull=never");
  });

  it("fails closed without starting a container when the image pull fails", () => {
    const { result, pullArgs, pullAttempts, args } = runFfmpegProbe("pull-failed");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unable to pull FFmpeg image");
    expect(pullArgs).toEqual(["pull", "registry.example/ffmpeg@sha256:test"]);
    expect(pullAttempts).toBe(1);
    expect(args).toEqual([]);
  });

  it("rejects invalid or over-limit pull controls before touching Docker", () => {
    const cases = [
      ["FFMPEG_PULL_TIMEOUT_SECONDS", "0", "must be a positive integer"],
      ["FFMPEG_PULL_TIMEOUT_SECONDS", "601", "must not exceed 600"],
      ["FFMPEG_PULL_TIMEOUT_SECONDS", "0601", "must not exceed 600"],
      ["FFMPEG_PULL_ATTEMPTS", "0", "must be a positive integer"],
      ["FFMPEG_PULL_ATTEMPTS", "6", "must not exceed 5"],
      ["FFMPEG_PULL_ATTEMPTS", "08", "must not exceed 5"],
      ["FFMPEG_PROBE_ATTEMPTS", "0", "must be a positive integer"],
      ["FFMPEG_PROBE_ATTEMPTS", "6", "must not exceed 5"],
      ["FFMPEG_PROBE_ATTEMPTS", "08", "must not exceed 5"],
    ] as const;

    for (const [name, value, message] of cases) {
      const { result, pullArgs, args } = runFfmpegProbe("success", { [name]: value });

      expect(result.status, `${name}=${value}`).toBe(2);
      expect(result.stderr, `${name}=${value}`).toContain(message);
      expect(pullArgs, `${name}=${value}`).toEqual([]);
      expect(args, `${name}=${value}`).toEqual([]);
    }
  });

  it("parses leading-zero pull controls as decimal values", () => {
    const { result, pullAttempts } = runFfmpegProbe("success", {
      FFMPEG_PULL_TIMEOUT_SECONDS: "0008",
      FFMPEG_PULL_ATTEMPTS: "04",
    });

    expect(result.status).toBe(0);
    expect(pullAttempts).toBe(1);
  });

  it("byte-bounds and drains newline-free probe output", () => {
    const { result } = runFfmpegProbe("newline-free");

    expect(result.status).toBe(0);
    expect(verifyAgentFfmpegScript).toContain('head -c "$probe_output_bytes"');
    expect(verifyAgentFfmpegScript).not.toContain("| awk");
  });

  it("rejects image-declared writable volumes before starting a container", () => {
    const { result, args } = runFfmpegProbe("volume");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("declares writable volumes");
    expect(args).toEqual([]);
  });

  it("force-removes the probe container after a timeout", () => {
    const { result, cleanupArgs } = runFfmpegProbe("timeout");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("timed out");
    expect(cleanupArgs).toEqual(["rm", "-f", "paperclip-ffmpeg-probe-test"]);
  });

  it("retries a killed capability probe and clears the cidfile between attempts", () => {
    const { result, pullAttempts, probeAttempts, cidfileState } = runFfmpegProbe("retry-probe");

    expect(result.status).toBe(0);
    expect(probeAttempts).toBe(2);
    // The retry must not re-pull: registry latency stays outside the budget.
    expect(pullAttempts).toBe(1);
    // `docker run --cidfile` exits 125 on an existing file, so a retry that
    // left the first attempt's cidfile behind would never reach the muxer.
    expect(cidfileState).toBe("missing:700");
    expect(result.stderr).toContain("was killed (status 124); retrying");
  });

  it("fails closed when every capability probe attempt is killed", () => {
    const { result, probeAttempts } = runFfmpegProbe("probe-killed");

    expect(result.status).toBe(2);
    expect(probeAttempts).toBe(2);
    expect(result.stderr).toContain("timed out");
    expect(result.stderr).toContain("after 2 attempt(s)");
  });

  it("does not retry a completed probe that reported a nonzero verdict", () => {
    const { result, probeAttempts } = runFfmpegProbe("failed");

    expect(result.status).toBe(2);
    // Only 124/137 are retryable. A completed nonzero exit is a verdict, so
    // widening the retry to any nonzero status must redden this.
    expect(probeAttempts).toBe(1);
    expect(result.stderr).not.toContain("retrying");
  });

  it("returns the capability-missing status only for a completed negative probe", () => {
    const { result } = runFfmpegProbe("missing");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("lacks required moq_mmt muxer");
  });

  it.each([
    ["failed", "failed"],
  ] as const)("fails closed when the FFmpeg probe %s", (mode, message) => {
    const { result } = runFfmpegProbe(mode);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(message);
  });

  it("publishes agent runtime images to Harbor with a secondary GHA cache", () => {
    expect(agentRuntimeImagesWorkflow).toContain(
      "REGISTRY: ${{ vars.AGENT_RUNTIME_REGISTRY || 'harbor.blockcast.net/paperclip-agent' }}",
    );
    expect(agentRuntimeImagesWorkflow).toContain("password: ${{ secrets.HARBOR_PASSWORD }}");
    expect(agentRuntimeImagesWorkflow).not.toContain("REGISTRY: ghcr.io/paperclipai");
    expect(agentRuntimeBake).toContain(
      "type=registry,ref=${REGISTRY}/agent-runtime-base:buildcache-v1",
    );
    expect(agentRuntimeBake).toContain("type=gha,scope=agent-runtime-base");
  });

  it("builds agent runtime images daemonless on the remote BuildKit (BLO-48930)", () => {
    // arc-paperclip-buildkit has no Docker daemon, so the default
    // docker-container buildx driver would fail there.
    // PEN-6677: group-pinned; see docker.yml for the full rationale.
    // PEN-6682: trailing newline, so `arc-paperclip-buildkit-tools` cannot
    // satisfy this as a prefix.
    expect(agentRuntimeImagesWorkflow).toContain("group: arc-paperclip-buildkit\n");
    expect(agentRuntimeImagesWorkflow).not.toContain("runs-on: arc-dind");
    expect(agentRuntimeImagesWorkflow).toContain("driver: remote");
    expect(agentRuntimeImagesWorkflow).toContain(
      "endpoint: ${{ steps.buildkit-endpoint.outputs.endpoint }}",
    );
  });

  it("keeps the designer Docker build context aligned with npm ci inputs", () => {
    expect(dockerDesignerWorkflow).toContain("context: packages/services/designer");
    expect(dockerDesignerWorkflow).toContain("file: packages/services/designer/Dockerfile");
    expect(dockerDesignerWorkflow).toContain("run: npm ci --no-audit --no-fund");
    expect(designerDockerfile).toContain("COPY package.json package-lock.json ./");
    expect(designerDockerfile).toContain("COPY scripts/postinstall.mjs ./scripts/");
    expect(designerDockerfile).toContain("RUN npm ci --include=dev");
    expect(designerDockerfile.indexOf("COPY scripts/postinstall.mjs ./scripts/")).toBeLessThan(
      designerDockerfile.indexOf("RUN npm ci --include=dev"),
    );
    expect(designerDockerfile).toContain("npm i -g ./blockcast-designer-*.tgz");
    expect(designerDockerfile).toContain('$(npm root -g)/@blockcast/designer/skills/designer-loop/.');
    expect(designerDockerfile).not.toContain("pro-vi-designer-*.tgz");
    expect(designerDockerfile).not.toContain("@pro-vi/designer/skills");
    expect(JSON.parse(designerPackageLock)).toMatchObject({
      name: "@blockcast/designer",
      lockfileVersion: 3,
      packages: {
        "": {
          name: "@blockcast/designer",
        },
      },
    });
  });
});
