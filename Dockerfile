# syntax=harbor.blockcast.net/dockerfile/dockerfile:1.20
# Build stages use the same stable runtime as production, but explicitly reset
# NODE_ENV so dependency installers include development/build dependencies.
ARG RUNTIME_IMAGE=harbor.blockcast.net/paperclip/paperclip-runtime:latest
FROM ${RUNTIME_IMAGE} AS base
ENV NODE_ENV=development

FROM base AS deps
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY cli/package.json cli/
COPY server/package.json server/
COPY ui/package.json ui/
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY packages/adapter-utils/package.json packages/adapter-utils/
COPY packages/google-sheets-mcp-server/package.json packages/google-sheets-mcp-server/
COPY packages/kv-demo-mcp-server/package.json packages/kv-demo-mcp-server/
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/mcp-external/package.json packages/mcp-external/
COPY packages/mcp-gateway/package.json packages/mcp-gateway/
COPY packages/skills-catalog/package.json packages/skills-catalog/
COPY packages/teams-catalog/package.json packages/teams-catalog/
COPY packages/adapters/acpx-local/package.json packages/adapters/acpx-local/
COPY packages/adapters/claude-local/package.json packages/adapters/claude-local/
COPY packages/adapters/codex-local/package.json packages/adapters/codex-local/
COPY packages/adapters/cursor-cloud/package.json packages/adapters/cursor-cloud/
COPY packages/adapters/cursor-local/package.json packages/adapters/cursor-local/
COPY packages/adapters/gemini-local/package.json packages/adapters/gemini-local/
COPY packages/adapters/grok-local/package.json packages/adapters/grok-local/
COPY packages/adapters/openclaw-gateway/package.json packages/adapters/openclaw-gateway/
COPY packages/adapters/opencode-local/package.json packages/adapters/opencode-local/
COPY packages/adapters/pi-local/package.json packages/adapters/pi-local/
COPY packages/plugins/sdk/package.json packages/plugins/sdk/
COPY --parents packages/plugins/sandbox-providers/./*/package.json packages/plugins/sandbox-providers/
COPY packages/plugins/paperclip-plugin-fake-sandbox/package.json packages/plugins/paperclip-plugin-fake-sandbox/
COPY packages/plugins/paperclip-plugin-gbrain/package.json packages/plugins/paperclip-plugin-gbrain/
COPY packages/plugins/paperclip-plugin-linear/package.json packages/plugins/paperclip-plugin-linear/
COPY packages/plugins/paperclip-plugin-alertmanager/package.json packages/plugins/paperclip-plugin-alertmanager/
COPY packages/plugins/paperclip-plugin-slack/package.json packages/plugins/paperclip-plugin-slack/
COPY packages/plugins/plugin-llm-wiki/package.json packages/plugins/plugin-llm-wiki/
COPY packages/plugins/plugin-workspace-diff/package.json packages/plugins/plugin-workspace-diff/
COPY patches/ patches/
COPY scripts/link-plugin-dev-sdk.mjs scripts/

# pnpm store mount: re-uses the content-addressable cache of downloaded
# tarballs between builds so we only fetch packages whose hashes
# actually changed since the last build. With --frozen-lockfile, hashes
# are pinned, so most builds get near-100% cache hits.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile

FROM base AS vendor
WORKDIR /vendor
# Both k8s-Job adapters are VENDORED IN-TREE as of 2026-10-10:
#
#   claude_k8s   — vendor/paperclip-adapter-claude-k8s/   (BLO-17980, 2026-08-06)
#   opencode_k8s — vendor/paperclip-adapter-opencode-k8s/ (PEN-3916, 2026-10-10)
#
# No clone, no pin, no ARG, and no GitHub credential in this stage. Edit the
# source and open an ordinary PR; each tree is compiled and tested by its own
# required CI job (`vendor_claude_k8s` / `vendor_opencode_k8s` in pr.yml) and
# gated by a PROVENANCE-CHANGES.d/ entry.
#
# The bump-by-bump fork-pin changelogs below are retained as history of what
# each adapter carried while it WAS a pin. They are not live instructions.
#
# Each adapter's build → `pnpm pack` (or `npm pack`) produces the .tgz the
# production stage installs. We never commit the tgz; it's reproduced on
# every image build.
# Re-pinned 2026-06-03 (BLO-8909) to kkroo/paperclip-adapter-opencode-k8s
# master 3bbc0b3 (was 7415df5): default agentDbMode to workspace_subpath so
# the agent DB lives on a per-(agent, task) subPath of the shared RWX
# workspace data PVC instead of a per-agent RWO ceph-rbd PVC. Makes durable
# the BLO-8906 mitigation for the recurring opencode_k8s Multi-Attach on
# cross-node retry; dedicated_pvc remains explicit opt-in. Verified in
# cluster via BLO-8908.
# Re-pinned 2026-06-06 to kkroo/paperclip-adapter-opencode-k8s master 380aea4
# (was 2dba034): when OPENAI_API_KEY is configured, skip the OpenCode OAuth
# bootstrap and clear stale OpenCode auth/account files so API-key backed
# agents do not attempt a stale OAuth token refresh.
# Re-pinned 2026-06-06 to kkroo/paperclip-adapter-opencode-k8s master 2d8c7b4
# (was 380aea4): bound the ccrotate Codex preflight with `timeout 30s` so a
# stuck account probe cannot block opencode_k8s Jobs before OpenCode starts.
# (was 2d8c7b4): point AGENT_HOME at the external instructions-bundle root
# (PR kkroo/paperclip-adapter-opencode-k8s#21, BLO-10267) so opencode_k8s
# agents with an external bundle can read $AGENT_HOME/{HEARTBEAT,SOUL,TOOLS}.md
# + skills/*.md instead of 100%-failing with File-not-found.
# Bumped 2026-06-16 to 6a7b9d5: always materialize the shared MCP baseline
# into claude_k8s Job pods, even when an agent has no adapterConfig.mcpServers.
# Fixes BackendEngineerGo/Ally missing paperclip/hindsight/gbrain/linear/etc.
# Bumped 2026-06-17 to af5df84: only pass --resume to Claude when the
# corresponding local Claude JSONL session exists. Paperclip runtime UUIDs
# without a Claude session file now start fresh instead of failing with
# "No conversation found with session ID".
# Bumped 2026-06-17 to f79ab9a (master tip): BLO-10699 — redirect Chrome's
# BrowserMetrics spool off the shared CephFS HOME to the per-pod /runtime-cache
# emptyDir (PR #8), so the agent-browser designer tool's headless Chrome can no
# longer leak *.pma buffers onto /paperclip and wall the fleet with EDQUOT.
# af5df84's "only --resume when the JSONL session exists" guard was pinned
# directly off an unmerged branch and was NOT on master; PR #9 ported it onto
# master (cherry-pick), so f79ab9a carries BOTH the --resume guard and the
# BrowserMetrics fix (verified present + 371 tests green). No --resume regress.
# Bumped 2026-06-28 to 3587afc: classify Claude's malformed/empty HTTP 200
# upstream failures as transient_upstream instead of adapter_failed, so the
# Paperclip scheduler can retry affected continuations instead of freezing
# blocked chains behind a generic adapter failure.
# Bumped 2026-06-28 to ddbaa94: split pod scheduling and startup waits so
# first pulls of large agent images after a bump are not killed as false
# k8s_pod_schedule_failed errors after Kubernetes has already assigned a node.
# Bumped 2026-06-30 to 56811ea: add 1M model IDs and record the configured
# model in session params so Claude jobs do not resume stale non-1M sessions.
# Bumped 2026-06-30 to 4e3cc38: add Claude Sonnet 5 model IDs and stop
# tracking generated dist artifacts; CI now builds and pack-verifies them.
# Bumped 2026-07-02 to ff8c978: per-agent Penstock session identity — merge
# `x-penstock-session: agent:<name>` into ANTHROPIC_CUSTOM_HEADERS (Claude Code
# forwards it per request; Penstock client-session extraction gives it top
# precedence), so each claude_k8s agent shows as its own live entry in
# org_penstock #accounts instead of the shared-key UNTAGGED bucket. Appends to
# existing custom headers; a manual x-penstock-session override wins. Twin of
# the opencode_k8s stamp (kkroo/paperclip-adapter-opencode-k8s#37). PR
# kkroo/paperclip-adapter-claude-k8s#15; local adapter verification: typecheck
# clean, 384/384 tests (2 new), rebased over the isolation-mode HOME/cache work.
# Bumped 2026-07-03 to c04ae02: unbreak this image's vendor build — #581
# (BLO-10889) made SessionCompactionPolicy.maxConsecutiveFailedResumes required
# in the vendored adapter-utils, and the adapter's declared policy lacked it
# (tsc TS2741, Docker red since 4dfb7fd). Adapter declares 3, mirroring the
# operative K8S_AGENT_SESSION_POLICY, and hoists the literal so it also
# compiles against published adapter-utils that don't declare the field. PR
# kkroo/paperclip-adapter-claude-k8s#16; verified: 384/384 tests + tsc clean on
# published deps, and tsc clean against an adapter-utils tgz built exactly per
# this file's vendor stage.
# Bumped 2026-07-13 to 63d00ecf (BLO-15896): omit pod-level fsGroup from
# claude_k8s Jobs. The container's primary runAsGroup=1000 and DinD's explicit
# socket group preserve access without asking kubelet to recursively chown the
# shared paperclip-data CephFS PVC. Manifest suite 141/141, typecheck, and build
# passed; live concurrent shared-PVC pods reached Ready without
# VolumePermissionChangeInProgress. PR Blockcast/paperclip#653.
# Bumped 2026-07-14 to 5f1d027 (BLO-15956): acknowledge the created Job name
# and UID before polling or cleanup. A missing/rejected acknowledgment deletes
# the Job and fails closed with k8s_job_identity_unacknowledged. PR
# kkroo/paperclip-adapter-claude-k8s#17; focused suite 86/86 and typecheck pass.
# Bumped 2026-07-14 for PEN-1305 PreToolUse env-guard (PR kkroo/paperclip-adapter-claude-k8s#18)
# Bumped 2026-07-14 to c10a12b (BLO-15957): prefer the server-owned runtime
# isolation descriptor, clone stateless review worktrees with an independent
# Git index, persist durable workspace sessions, and keep writable caches on
# the per-Job runtime-cache emptyDir. PR kkroo/paperclip-adapter-claude-k8s#19;
# typecheck, 422/422 tests, and build pass after rebasing onto the env guard.
# Bumped 2026-07-14 to 288f92a: bootstrap run-isolated jobs safely when a
# stateless review starts from the generic non-Git fallback workspace, and
# create the isolated pod-log parent before the pipefail/tee pipeline. PR
# kkroo/paperclip-adapter-claude-k8s#20; typecheck, 422/422 tests, and build pass.
# Bumped 2026-07-14 to 6b96224: terminate both run-isolation shell branches
# before their `else`/`fi` control keywords. PR
# kkroo/paperclip-adapter-claude-k8s#21; generated command parse-check,
# typecheck, 422/422 tests, and build pass.
# Bumped 2026-07-15 to d44eb4e: preserve Penstock's structured `resume_at`
# capacity hint as adapter `retryNotBefore`, avoiding blind 90-second retries.
# PR kkroo/paperclip-adapter-claude-k8s#22; typecheck and 425/425 tests pass.
# Bumped 2026-07-15 to ec788a7 (BLO-16219): set TMPDIR/TMP/TEMP to a
# tmpRoot sibling of homeRoot/sessionRoot/cacheRoot/workspaceRoot for run and
# workspace isolation modes — previously unset, so concurrent stateless Jobs
# shared the image's /tmp. Shared mode is unchanged. Pushed directly to
# kkroo/paperclip-adapter-claude-k8s master (PR creation unavailable to the
# GitHub App integration on this personal repo); typecheck and 426/426 tests
# pass.
# Bumped 2026-07-16 to e2bc983 (BLO-12558): emit isolated-start and
# concurrent-block decisions with isolation mode/key, task key, and session ID;
# fail closed on live Jobs with unknown isolation metadata; label server-owned
# shared descriptors for later guard decisions; keep telemetry non-fatal even
# if the metrics or log transport is unavailable; map legacy `isolated` labels
# to the bounded `workspace` mode. PR kkroo/paperclip-adapter-claude-k8s#23;
# typecheck, build, and 432/432 tests pass.
# Bumped 2026-07-20 to cd52a58: bound the pre-Job live-Job list to 15 seconds
# and fail closed when Kubernetes does not answer. PR kkroo/paperclip-adapter-claude-k8s#24.
# Bumped 2026-07-24 to c4f92ff: model-only commit based on the previous
# production pin cd52a58. Adds Claude Opus 5, Claude Opus 5 1M, and Bedrock
# Opus 5 model catalog entries without bundling later retry-semantics changes.
# Focused models suite and typecheck pass.
# Bumped 2026-07-29 to c9b3b2c: start run-isolated claude_k8s Jobs from the
# stable run root before deleting/recloning the per-run workspace. Starting in
# that workspace invalidated the shell cwd and made Git fail with getcwd() /
# index-pack errors. Also appends a redacted failed-pod container log tail to
# partial-run errors. PR kkroo/paperclip-adapter-claude-k8s#28; focused
# execute/job-manifest suite 230/230 and typecheck pass.
# Bumped 2026-08-04 to 3ad3370: exclude the exact current lifecycle Job from
# live-Job concurrency conflicts while preserving distinct-Job exclusion.
#
# ---------------------------------------------------------------------------
# 2026-08-06 — CLAUDE_K8S_REF is RETIRED. The adapter is no longer cloned from
# an external fork at a pinned SHA; its source now lives in this repository at
# vendor/paperclip-adapter-claude-k8s/ and is built from there (see the
# `COPY vendor/paperclip-adapter-claude-k8s` below).
#
# The changelog above is kept as the history of how that vendored source got
# to its current state — every entry describes a commit that is now in-tree.
#
# Vendored under board approval bf83f96d (BLO-17980 / BLO-22506 / BLO-22514):
# the fix site for a critical credential-exposure finding sat in a repository
# outside our GitHub App installation, so we could neither PR it nor run it
# through our own CI. To change adapter behaviour now, edit the vendored source
# and open an ordinary PR. Provenance, upstream SHAs, license and an integrity
# manifest: vendor/paperclip-adapter-claude-k8s/PROVENANCE.md
# ---------------------------------------------------------------------------
# Re-pinned 2026-06-14 to kkroo/paperclip-adapter-opencode-k8s master a533d11
# (was 168688e): BLO-10448 — a transient k8s status-read error during the
# completion poll was mislabeled as a deadline, surfacing as the bogus
# "Timed out after 0s" and discarding finished (exit 0) runs (dropped PR
# reviews on the Ally path). PR kkroo/paperclip-adapter-opencode-k8s#23;
# also picks up #22 (BLO-10315 shared-docs symlink, already merged upstream).
# Re-pinned 2026-06-16 (BLO-10651) to 82c3cb2: reconciled type-crash
# classification + 5-strike adapter crashloop circuit-breaker, so a gpt-5.5
# response item missing `type` no longer crashlooped every OpenCode agent.
# Bumped 2026-06-16 (BLO-10651) to e38117b: pin agent runtime caches under the
# writable home (/paperclip/.runtime-cache) instead of inheriting the server's
# /runtime-cache mount, which agent pods don't mount — opencode agents whose
# adapterConfig.env lacked cache overrides were crashing at startup with
# EACCES mkdir '/runtime-cache' (adapter_failed). Makes per-agent cache env
# overrides redundant belt-and-suspenders.
# Bumped 2026-06-16 (PEN-906) to f1ec78b: a clean opencode run (final answer +
# step_finish reason=stop) is no longer marked adapter_failed just because an
# in-session tool call errored (e.g. a `read` on a missing /docs/*-template.md).
# Stops discarding completed work and re-billing redundant retries.
# Bumped 2026-06-16 to 5d43c07: preserve headers when translating Claude-style
# remote MCP entries into OpenCode config, so Bearer-protected gbrain connects.
# Bumped 2026-06-17 to 4b19530 (master tip): BLO-10448 — recover the failed
# pod's container stderr (one-shot non-follow log read, retries the previous
# instance) and fold it into the run error, so the opaque "Pod exited: Error
# (exit 1)" self-explains instead of needing a kubectl trip. PR
# kkroo/paperclip-adapter-opencode-k8s#27; the pin was 2 behind tip so this
# also picks up #26 (5d43c07 was the pre-merge sha; #26 merged at 09083e1).
# Bumped 2026-06-19 to 861227d (master tip): PEN-389 — mount a per-agent
# /runtime-cache emptyDir in opencode_k8s Jobs and keep regenerable XDG/Go/npm/
# Bun/pip/Playwright/TMPDIR caches there instead of on the shared /paperclip
# PVC. Also redirects Chrome BrowserMetrics to that emptyDir. PR
# kkroo/paperclip-adapter-opencode-k8s#29; local adapter verification passed
# job-manifest tests, typecheck, and build.
# Bumped 2026-06-19 to 42d2d99: reserve the runtime-cache env keys after
# adapterConfig.env merging, so stale /paperclip/.runtime-cache overrides cannot
# move regenerable caches back onto the shared PVC. PR
# kkroo/paperclip-adapter-opencode-k8s#30; local adapter verification passed
# job-manifest tests, typecheck, and build.
# Bumped 2026-06-21 to ce9b7b8: split the opencode pod schedule wait from the
# post-schedule container startup wait. Slow init containers no longer consume
# the 120s scheduler timeout and report as bogus "pod scheduling failed";
# scheduled pods get a bounded 10m startup window instead. Local adapter
# verification: execute.test.ts (101 tests) and typecheck passed.
# Bumped 2026-06-21 to 33794ca: reset the per-agent opencode.db when the
# vendored opencode binary is upgraded. A DB built by an older opencode can
# carry a schema the current binary's insert path violates — observed live on
# the Blockcast MulticastEngineer agent as `NOT NULL constraint failed:
# session_message.seq` at SessionPrompt.createUserMessage, which bricked EVERY
# run with a generic "Unexpected server error / UnknownError" thrown before any
# model call (model/ccrotate/shim all probed healthy). Best-effort,
# version-stamped, idempotent reset; never wipes a DB matching the current
# binary, never fails the run. PR kkroo/paperclip-adapter-opencode-k8s#31;
# 33794ca's parent is ce9b7b8 (no regress). Local adapter verification:
# job-manifest.test.ts (102 tests) and typecheck passed.
# Bumped 2026-06-22 to b5b99fd (v0.2.5): no-task workspace_subpath runs now
# use ephemeral emptyDir DB storage instead of a shared _no_task_ DB, while
# issue-scoped runs keep durable DBs. Also resets DB/WAL/SHM when combined
# size exceeds 500 MiB. PR kkroo/paperclip-adapter-opencode-k8s#32; local
# adapter verification passed focused tests, typecheck, build, and full tests.
# Bumped 2026-06-23 to 54426c9: set provider.openai.options.chunkTimeout=240s on
# both opencode config paths so slow gpt-5.5 reasoning streams aren't aborted
# mid-chunk. The default inter-chunk idle guard fired on long reasoning gaps as
# `API Error: Stream idle timeout - partial response`, persisting TRUNCATED
# assistant turns (issue descriptions cut mid-sentence) that then mirrored to
# Linear and read as a "sync clipped my body" bug. 240s sits just under the
# /responses shim's 255s Bun socket idle. PR
# kkroo/paperclip-adapter-opencode-k8s#33; 54426c9's parent is b5b99fd (no
# regress). Local adapter verification: job-manifest.test.ts (new chunkTimeout
# tests, red->green), full suite 494/494, and typecheck passed.
# Bumped 2026-06-23 to b405f5b: enforce the BLO-3494 monthly budget cap before
# creating opencode_k8s Kubernetes Jobs. Over-cap agents now fail fast with
# errorCode=budget_exceeded, best-effort pause metadata, and an escalation
# comment instead of continuing to spend past the cap. PR
# kkroo/paperclip-adapter-opencode-k8s#34; local adapter verification passed
# focused budget test, execute.test.ts (104/104), full suite 495/495,
# typecheck, and git diff --check.
# Bumped 2026-07-01 to 50d2af9: use model-aware proactive compact thresholds
# instead of a fixed 90k token gate, expose adapterConfig.compactThreshold for
# operator override, and request opencode_k8s session management instead of the
# opencode_local policy. PR kkroo/paperclip-adapter-opencode-k8s#36; local
# adapter verification passed focused tests, typecheck, and build.
# Bumped 2026-07-02 to 5dae60d: stamp per-agent `x-penstock-session: agent:<name>`
# on both opencode provider configs (anthropic + openai options.headers) so each
# Paperclip agent shows as its own live session entry on the org_penstock
# consumption dashboard instead of the whole fleet melting into one UNTAGGED
# bucket (Penstock's client-session extraction gives the header top precedence).
# Also repairs pre-existing breakage: master didn't typecheck (skills.ts read
# undeclared required/requiredReason fields) and 2 skill-bundle tests never
# passed — required-by-Paperclip skills now bundle unconditionally via
# forward-compat reads. PR kkroo/paperclip-adapter-opencode-k8s#37; local
# adapter verification: typecheck clean, full suite 503/503, build clean.
#
# Bumped 2026-07-08 to e7288de5: reserve opencode XDG config/data/state onto the
# writable /runtime-cache emptyDir (BLO-14003). The reserved-cache env map only
# pinned XDG_CACHE_HOME; the other three fell through to an unwritable
# /runtime-config, so opencode crashed at boot with EACCES mkdir '/runtime-config'
# and every opencode_k8s agent flipped to error (claude_k8s unaffected — shares
# the image but never hits the opencode codepath). Values are byte-identical to
# the per-agent adapterConfig.env stopgap that booted clean. PR
# kkroo/paperclip-adapter-opencode-k8s#38; local adapter verification: typecheck
# clean, job-manifest suite 112/112.
#
# Bumped 2026-07-08 to 30466007: opencode config/auth writers respect XDG_* —
# configSetup + authBootstrap now write to ${XDG_CONFIG_HOME:-$HOME/.config} and
# ${XDG_DATA_HOME:-$HOME/.local/share} instead of hardcoded HOME dirs, so a future
# no-MCP or chatgpt-oauth opencode agent's config/auth writer agrees with
# opencode's XDG reader (follow-up to #38; inert for current MCP+api-key agents).
# PR kkroo/paperclip-adapter-opencode-k8s#39; local adapter verification: typecheck
# clean, job-manifest suite 112/112, bash syntax + resolution checked.
#
# Bumped 2026-07-11 to 64c327d0: disable opencode's turn-zero workspace
# snapshot (BLO-14758). opencode's `git add --all --sparse` of the whole work
# tree into a shadow snapshot store was pegging a core in uninterruptible
# disk I/O for 20-30+ min against large/cold agent workspace dirs before the
# first LLM turn ran — observed live via `ps` (STAT=Ds) on a run that produced
# zero opencode output for 33 minutes. Sets `snapshot: false` in both opencode
# config paths (buildRuntimeConfigJson's default opencode.json and the
# MCP-path OPENCODE_CONFIG_JSON literal; opencode doesn't merge config
# sources). PR kkroo/paperclip-adapter-opencode-k8s#42; typecheck clean, full
# suite 515/515 pass (2 new tests), build clean.
# Bumped 2026-07-13 to 010f0e7e (BLO-15896): omit pod-level fsGroup from
# opencode_k8s Jobs. The container's primary runAsGroup=1000 and DinD's explicit
# socket group preserve access without asking kubelet to recursively chown the
# shared paperclip-data CephFS PVC. Manifest suite 113/113, typecheck, and build
# passed; live concurrent shared-PVC pods reached Ready without
# VolumePermissionChangeInProgress. PR Blockcast/paperclip#653.
# Bumped 2026-07-14 to 0a84868 (BLO-15956): acknowledge the created Job name
# and UID before polling or cleanup. A missing/rejected acknowledgment deletes
# the Job and fails closed with k8s_job_identity_unacknowledged. PR
# kkroo/paperclip-adapter-opencode-k8s#43; focused suite 114/114 and typecheck pass.
# Bumped 2026-07-14 for PEN-1305 permission.bash env-dump deny (PR kkroo/paperclip-adapter-opencode-k8s#44)
# Bumped 2026-07-14 to dfd13f2 (BLO-15957): consume typed run/workspace
# isolation, separate persistent XDG/session state from ephemeral build caches,
# force stateless OpenCode DBs onto emptyDir, and key durable DBs by workspace.
# PR kkroo/paperclip-adapter-opencode-k8s#45; typecheck, 523/523 tests, and
# build pass after rebasing onto the env-dump deny.
# Bumped 2026-07-15 to 4aca4ad (BLO-16219): fold in the previously
# build-time-patched run-isolation working-dir fix (now pushed directly to
# kkroo/paperclip-adapter-opencode-k8s master — the separate build-time patch
# file + git-apply step formerly below are retired) and set TMPDIR/TMP/TEMP
# to a new tmpRoot sibling of homeRoot/sessionRoot/cacheRoot/workspaceRoot
# for run and workspace isolation modes. Shared mode is unchanged. typecheck
# and 524/524 tests pass, build clean.
# Bumped 2026-07-16 to f4ca4a6 (#46): default reattachOrphanedJobs=true so a
# same-task opencode Job orphaned by a paperclip-0 restart is reattached
# (stream + await) instead of failing new runs with k8s_concurrent_run_blocked
# (observed: Players-Engineer run 8d35d883 blocked after a paperclip-0 restart).
# PR kkroo/paperclip-adapter-opencode-k8s#46; adapter suite 118/118, typecheck clean.
# Bumped 2026-07-20 to ad549a0 (#47): run isolation now detects the generic
# non-Git fallback workspace and creates a private empty run workspace instead
# of exiting before OpenCode starts. Real Git checkouts still use independent
# shared-object clones. Full adapter suite 526/526, focused manifest suite
# 119/119, typecheck, and build pass.
# Bumped 2026-07-20 to 239f2e1 (#48):
# bound the pre-Job live-Job list to 15 seconds and fail closed when Kubernetes
# does not answer. Focused suite 13/13, full adapter suite 527/527, typecheck,
# and build pass.
# Bumped 2026-07-24 to 3ab75fb (#50): add anthropic/claude-opus-5 to the
# static model picker and list-price fallback table. Focused pricing/static
# adapter tests and typecheck pass.
# Bumped 2026-08-04 to 42384fd: merge #50 onto the exact-current-Job fix, so
# both lifecycle-Job exclusion and anthropic/claude-opus-5 support are present.
# Bumped 2026-08-04 to ff92362 (#52): PEN-1305 plugin arm — canary-gated
# tool.execute.before env-guard plugin (adapter config envGuardPlugin,
# default off; fleet behavior unchanged until the canary flips it on).
# Adapter suite 592 green + typecheck clean; plugin API validated against
# the live opencode 1.15.12 runtime.
# Bumped 2026-08-04 to 9ff4c4c: address Ally review on #52 -- disabled
# canaries clean stale persistent guard artifacts, safe-helper allowlist no
# longer masks helper+dump command chains, and unquoted sh/bash -c dumps are
# blocked. Adapter suite 603 green + typecheck clean.
# Bumped 2026-08-05 to 83197d4: parse the shell -c command-string before
# positional arguments, closing sh -c env ignored / bash -c "env" ignored
# wrapper bypasses. Focused env-guard suite 90/90, typecheck, and build pass.
# Bumped 2026-08-08 to 8f42726 (#54/#55): treat deleting nonterminal Jobs as
# live concurrency blockers; for BLO-22922, start completion grace only after
# the log stream exits and preserve successful finite-timeout runs.
# Bumped 2026-08-08 to 6dca020 (#56/#58): retain those fixes and restore the
# PEN-1305 shell-command parser on the current adapter line. The vendor build
# runs the upstream env-guard and execute suites against this exact tree.
# Bumped 2026-09-09 to 87a865d: add optional Caveman/Penstock and Ponytail
# launcher wiring plus server-side credential-inheritance hardening while
# retaining the persisted lifecycle recovery above.
# Re-pinned 2026-09-10 to 2075ae1 (BLO-33204): CONTENT-IDENTICAL to 87a865d,
# which was that PR's branch head and was orphaned when #62 squash-merged.
# `git diff 87a865d 2075ae1` is empty and both carry tree
# cd60d8476f3de8a9a8a1bafd741e468de32fae3c, so the Caveman/Penstock and
# Ponytail wiring and the credential-inheritance hardening above are preserved
# exactly — this moves the pin onto a reachable ref, it does not move the code.
# `git clone` fetches only ref-reachable objects, so the orphaned SHA broke
# every build that missed the vendor-stage cache with
# `fatal: unable to read tree (87a865de...)`. Builds reusing a pre-force-push
# vendor layer kept passing, which is why the break looked commit-timed rather
# than cache-timed. scripts/check-opencode-k8s-pin-reachable.mjs was added to
# fail a PR for an unreachable pin instead of waiting for a cache miss to find
# it; both that script and this whole failure class were retired by PEN-3916,
# which removed the clone.
# Re-pinned 2026-10-07 to kkroo/paperclip-adapter-opencode-k8s master 133f4c1
# (was 2075ae1): #64 pins the opencode-ai binary (`opencodeVersion`, default
# 1.18.35) and bootstraps it onto the data PVC instead of running whatever the
# cached image layer froze (1.18.11), mirroring the claude_k8s runtime pin in
# this same change; #65 adds the GPT-6 lineup (6.1 Sol, 6 Astra, 6 Sol, 6 Luna)
# to the model catalog, pricing fallback and context-window table; #63 moves
# Rust build output off the shared PVC (BLO-15567). Local adapter verification:
# typecheck clean, 664/664 (#64) and the pricing/models/execute suites (#65).
# ARG OPENCODE_K8S_REF is RETIRED (PEN-3916, 2026-10-10). The bump-by-bump
# changelog above is kept as the history of what this adapter carried while it
# was a fork pin; it ends at 133f4c1, which is the exact snapshot vendored into
# vendor/paperclip-adapter-opencode-k8s/. Do not reintroduce the ARG: there is
# no pin to bump and no fork to push to. Edit the vendored source and open a PR.

# Pack paperclip's in-tree adapter-utils so the bundled adapters consume
# the workspace version (may include exports newer than the latest
# npm-published canary). Source is pulled from the `deps` stage rather
# than the build context — local pnpm leaves a node_modules symlink in
# packages/adapter-utils that targets the workspace's .pnpm store outside
# the build context, and BuildKit's cache-key walker follows it and
# fails with `short read: unexpected EOF` even when .dockerignore
# excludes node_modules. The deps stage already has properly-resolved
# node_modules baked into its image layer.
# Source from the build context (the deps stage only has package.json,
# not src/ — pnpm install doesn't materialize source). The CI workflow
# nukes stale node_modules pre-build (.github/workflows/docker.yml) and
# .dockerignore excludes **/node_modules; local builds use a git-archive
# context that has no node_modules at all. Either way, BuildKit doesn't
# trip on the pnpm symlinks during context walk.
#
# `npm install --no-save` gets a freestanding copy of typescript, and
# the printf rewrites tsconfig.json to a self-contained version (the
# original extends `../../tsconfig.base.json`, which doesn't resolve
# here since we only copied the package, not the monorepo).
COPY packages/adapter-utils /vendor/adapter-utils-src
RUN cd /vendor/adapter-utils-src \
  && rm -rf node_modules \
  && printf '%s\n' '{' \
       '  "compilerOptions": {' \
       '    "target": "ES2023",' \
       '    "module": "NodeNext",' \
       '    "moduleResolution": "NodeNext",' \
       '    "esModuleInterop": true,' \
       '    "strict": true,' \
       '    "skipLibCheck": true,' \
       '    "declaration": true,' \
       '    "declarationMap": true,' \
       '    "sourceMap": true,' \
       '    "outDir": "dist",' \
       '    "rootDir": "src",' \
       '    "forceConsistentCasingInFileNames": true,' \
       '    "resolveJsonModule": true,' \
       '    "isolatedModules": true' \
       '  },' \
       '  "include": ["src"],' \
       '  "exclude": ["**/*.test.ts"]' \
       '}' > tsconfig.json \
  && npm install --no-save --cache /root/.npm typescript@^5.7.3 @types/node@^24.6.0 \
  && npx tsc \
  && node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));if(!p.publishConfig||!p.publishConfig.exports){console.error('FATAL: package.json missing publishConfig.exports — cannot rewrite for npm pack');process.exit(1);}Object.assign(p,p.publishConfig);delete p.publishConfig.exports;delete p.publishConfig.main;delete p.publishConfig.types;if(typeof p.exports!=='object'||!p.exports['.']||!p.exports['./*']){console.error('FATAL: rewritten exports missing required entries (./* and .)',p.exports);process.exit(1);}fs.writeFileSync('package.json',JSON.stringify(p,null,2));" \
  && npm pack \
  && mv paperclipai-adapter-utils-*.tgz /vendor/adapter-utils.tgz \
  && rm -rf /vendor/adapter-utils-src

# Vendor-stage installs benefit from cache mounts too: pinned REFs mean
# the layer invalidates only on bumps, but inside each invalidated
# rebuild we still re-resolve every transitive dep. The pnpm and npm
# caches let those resolutions reuse tarballs from prior builds.

# BOTH k8s-Job adapters are built from in-tree vendored source: no clone, no
# pin, and as of PEN-3916 no `gh_token` anywhere in this stage.
COPY vendor/paperclip-adapter-claude-k8s /vendor/claude-k8s-src
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    cd /vendor/claude-k8s-src \
  && rm -rf node_modules dist \
  && npm ci \
  && npm install --no-save /vendor/adapter-utils.tgz \
  && npm run build \
  && npm pack \
  && mv paperclip-adapter-claude-k8s-*.tgz /vendor/paperclip-adapter-claude-k8s.tgz

# PEN-3916: the opencode_k8s adapter is built from in-tree vendored source too,
# as of 2026-10-10. No clone, no pin, no gh_token — the `vendor` stage now needs
# no GitHub credential at all. See vendor/paperclip-adapter-opencode-k8s/PROVENANCE.md.
COPY vendor/paperclip-adapter-opencode-k8s /vendor/opencode-k8s-src
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    cd /vendor/opencode-k8s-src \
  && rm -rf node_modules dist \
  && npm ci \
  && npm install --no-save /vendor/adapter-utils.tgz \
  && npm test -- src/server/env-guard-plugin.test.ts src/server/execute.test.ts \
  && npm run build \
  && npm pack \
  && mv paperclip-adapter-opencode-k8s-*.tgz /vendor/paperclip-adapter-opencode-k8s.tgz

# github-mcp-server: GitHub's official MCP server. We bundle
# it in the image so claude can spawn it as a stdio MCP, which sidesteps
# the per-request Authorization header dance the http transport requires
# (the binary reads GITHUB_PERSONAL_ACCESS_TOKEN from env at startup).
# Pin to a release tag — bump deliberately, not via :latest. BLO-57664: v1.0.3
# was go1.25.9 + x/net v0.38 (Harbor Highs). v2.x refuses plain-http GHES
# hosts other than localhost/127.0.0.1/::1 and keeps the GITHUB_HOST port;
# github-mcp-token-proxy.ts binds 127.0.0.1:80 with a port-less host, so both
# changes are compatible. Its tools/list is a strict superset of v1.0.3's.
#
# Built from the release tag, not pulled from ghcr.io: no release is built with
# Go 1.27.5, which fixes CVE-2026-97050 (BLO-68614). Stages mirror upstream's
# Dockerfile. Go back to the published image once a release ships go >= 1.27.5.
FROM harbor.blockcast.net/docker-hub/library/node:26-alpine@sha256:e88a35be04478413b7c71c455cd9865de9b9360e1f43456be5951032d7ac1a66 AS github-mcp-ui
ARG GITHUB_MCP_VERSION=2.4.1
# `commit` is the release tag's commit. The bare name is what the egress guard
# recognises as a git object id rather than a secret.
ARG commit=f93e28a5369e3519df8a5edbad0cb7e1df10a76b
RUN apk add --no-cache git \
  && git clone --no-tags --depth 1 --branch "v${GITHUB_MCP_VERSION}" https://github.com/github/github-mcp-server.git /src \
  && test "$(git -C /src rev-parse HEAD)" = "${commit}" \
  && echo "${commit}" > /src/.build-commit \
  && cd /src/ui \
  && npm ci \
  && npm run build

FROM harbor.blockcast.net/docker-hub/library/golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS github-mcp
ARG GITHUB_MCP_VERSION=2.4.1
COPY --from=github-mcp-ui /src /src
WORKDIR /src
RUN CGO_ENABLED=0 go build -trimpath -buildvcs=false \
      -ldflags "-s -w -X main.version=${GITHUB_MCP_VERSION} -X main.commit=$(cat .build-commit)" \
      -o /server/github-mcp-server ./cmd/github-mcp-server

# BLO-32824: this stage previously reused `gh_token` (`PAPERCLIP_BOARD_TOKEN`,
# then mounted for the `kkroo/*` vendor clone), which cannot read the Blockcast
# Penstock repository. Keep the launcher credential separate: an absent or
# unreadable `penstock_runtime_token` must fail the build rather than silently
# producing an agent image without the runtime.
#
# PEN-3916 removed `gh_token` from the build entirely — the clone it existed
# for is gone — so `penstock_runtime_token` is now the ONLY build secret. That
# makes the rule below moot rather than wrong; it is kept because the failure
# it prevents (reaching for a convenient existing credential) recurs whenever a
# second one is reintroduced.

# The Penstock launcher is deliberately kept as a standalone Node script. It is
# fetched at an immutable core commit with a credential dedicated to that
# private repository. Do not reuse a board-scoped token here (`gh_token` /
# `PAPERCLIP_BOARD_TOKEN` was the one to avoid; PEN-3916 retired it). The
# launcher credential is mounted only for this build step, and the content
# digest prevents a refetch from silently changing the executable.
FROM base AS penstock-agent-runtime
USER root
ARG PENSTOCK_RUNTIME_REF=9878ca2499ea8a8e24ec7d8bcf3222db65ac014a
ARG PENSTOCK_RUNTIME_SHA256=961f38a5901fe5f775188d99ca542781f8dddec42f1e2ad0100a62b6bf409324
RUN --mount=type=secret,id=penstock_runtime_token \
    set -eu; \
    test -s /run/secrets/penstock_runtime_token || { \
      echo "penstock_runtime_token is required to package the pinned launcher" >&2; \
      exit 1; \
    }; \
    verify_sha256() { \
      expected="$1"; \
      file="$2"; \
      actual="$(sha256sum "${file}" | awk '{print $1}')"; \
      if [ "${actual}" != "${expected}" ]; then \
        echo "SHA256 mismatch for ${file}: expected ${expected}, received ${actual}" >&2; \
        return 1; \
      fi; \
    }; \
    install -d -m 0755 /opt/penstock/bin; \
    { printf 'Authorization: Bearer '; cat /run/secrets/penstock_runtime_token; printf '\n'; } | \
      curl --fail --location --retry 5 --header @- \
      "https://raw.githubusercontent.com/Blockcast/penstock-llm-proxy-core/${PENSTOCK_RUNTIME_REF}/scripts/penstock-agent-runtime.mjs" \
      -o /opt/penstock/bin/penstock-agent-runtime.mjs; \
    verify_sha256 "${PENSTOCK_RUNTIME_SHA256}" /opt/penstock/bin/penstock-agent-runtime.mjs; \
    chmod 0555 /opt/penstock/bin/penstock-agent-runtime.mjs

# Caveman is a short-lived loopback proxy per Paperclip run. No release is built
# with a fixed Go and x/net (CVE-2026-97044/97048/97049/97053), so build the
# reviewed release tag from source with upstream's release flags (BLO-68614).
# Go back to the release binary once upstream ships go >= 1.26.12 and
# x/net >= 0.64.0.
FROM harbor.blockcast.net/docker-hub/library/golang:1.26.12-trixie@sha256:b2c8c53becd3d01a624909c470eb30447fd04bbdd6785b24dfc6ec9842f73045 AS caveman-proxy
ARG CAVEMAN_RELEASE=bin-v4.1.0
ARG commit=c310c9d300df13a1dd9f5c086120ffd857a164a1
RUN set -eu; \
    git clone --no-tags --depth 1 --branch "${CAVEMAN_RELEASE}" https://github.com/JuliusBrussee/caveman.git /src; \
    test "$(git -C /src rev-parse HEAD)" = "${commit}"; \
    cd /src; \
    go get golang.org/x/net@v0.64.0; \
    CGO_ENABLED=1 go build -trimpath -buildvcs=false -tags netgo,osusergo \
      -ldflags "-s -w -X main.version=${CAVEMAN_RELEASE} -linkmode external -extldflags '-static'" \
      -o /usr/local/bin/caveman-proxy ./proxy/cmd/caveman-proxy; \
    chmod 0555 /usr/local/bin/caveman-proxy; \
    test "$(/usr/local/bin/caveman-proxy version)" = "${CAVEMAN_RELEASE}"

# Claude Code accepts a local marketplace directory. Bake Ponytail from the
# reviewed commit rather than registering a moving GitHub branch at pod boot.
FROM base AS ponytail-marketplace
USER root
ARG PONYTAIL_REF=7801d061243d7b753bad0e0b3c057cd250b11755
ARG PONYTAIL_HOOKS_SHA256=3320ac7fae9bdded7fab83b62017db55c01b25af3f5896a518a5cf911072f54a
RUN set -eu; \
    verify_sha256() { \
      expected="$1"; \
      file="$2"; \
      actual="$(sha256sum "${file}" | awk '{print $1}')"; \
      if [ "${actual}" != "${expected}" ]; then \
        echo "SHA256 mismatch for ${file}: expected ${expected}, received ${actual}" >&2; \
        return 1; \
      fi; \
    }; \
    git clone --no-tags --filter=blob:none --no-checkout https://github.com/dietrichgebert/ponytail.git /tmp/ponytail; \
    git -C /tmp/ponytail checkout --detach "${PONYTAIL_REF}"; \
    test "$(git -C /tmp/ponytail rev-parse HEAD)" = "${PONYTAIL_REF}"; \
    install -d -m 0755 /opt/penstock/ponytail; \
    git -C /tmp/ponytail archive --format=tar "${PONYTAIL_REF}" \
      | tar -x -C /opt/penstock/ponytail; \
    verify_sha256 "${PONYTAIL_HOOKS_SHA256}" /opt/penstock/ponytail/hooks/claude-codex-hooks.json; \
    test -f /opt/penstock/ponytail/.claude-plugin/plugin.json; \
    test -f /opt/penstock/ponytail/.opencode/plugins/ponytail.mjs; \
    node -e "const fs=require('node:fs');const p=JSON.parse(fs.readFileSync('/opt/penstock/ponytail/.claude-plugin/plugin.json','utf8'));if(p.name!=='ponytail'||p.version!=='5.3.3'){console.error('unexpected Ponytail plugin identity');process.exit(1)}"; \
    chmod -R a+rX,go-w /opt/penstock/ponytail; \
    rm -rf /tmp/ponytail

FROM base AS build
WORKDIR /app
COPY --from=deps /app /app
COPY . .
RUN pnpm --filter @paperclipai/plugin-sdk build
# The UI is the longest independent build. Run it beside the server/plugin
# chain while keeping that chain serial to avoid a large memory spike on ARC.
RUN set -eu; \
  pnpm --filter @paperclipai/ui build & ui_pid=$!; \
  pnpm --filter @kkroo/paperclip-plugin-gbrain build; \
  pnpm --filter @kkroo/paperclip-plugin-linear build; \
  pnpm --filter paperclip-plugin-alertmanager build; \
  pnpm --filter paperclip-plugin-slack build; \
  pnpm --filter @paperclipai/mcp-server build; \
  pnpm --filter @paperclipai/server build; \
  wait "$ui_pid"
RUN test -f server/dist/index.js || (echo "ERROR: server build output missing" && exit 1)
# The seed-init in the helm chart looks for this file to decide whether
# to write /paperclip/.mcp.json. Fail the build if it's missing instead
# of silently shipping an image where the seed quietly skips.
RUN test -f packages/mcp-server/dist/stdio.js || (echo "ERROR: mcp-server stdio bridge missing" && exit 1)

# PEN-6237: stamp the image with the commit it was built from, at exactly the
# path `readBuildCommit()` already resolves (`DEFAULT_BUILD_COMMIT_PATH`, i.e.
# /app/.paperclip-build-commit -- see server/src/build-commit.ts).
#
# The image ships no `.git`, so `readGitInfo()`'s `git show` ALWAYS throws in
# production and this file is the only input that can populate `serverInfo.git`
# on `/api/health`. Without it that field is permanently
# `{available: false, unavailableReason: "git_unavailable"}` on every deployed
# pod -- measured in production 2026-11-09, where the read path, the fallback
# and the access-controlled route all existed and nothing ever wrote the file.
#
# Why the IMAGE and not a Helm value or a deploy-time env var: `api.deployedCommit`
# must change exactly one removable pod annotation and NOTHING else, or the
# release job's `approvalPlanSha256` stops matching the approved plan and
# production releases fail at the admission gate (see values.yaml and
# deploy/helm/paperclip/tests/worker-deployed-commit.test.mjs). A file baked
# into the image is also strictly better evidence: it describes the image's OWN
# content, so it cannot disagree with the code sitting beside it the way a
# deploy-set variable can.
#
# Declared here, after the expensive pnpm builds, so the per-commit value busts
# only this one tiny layer. Unset for local builds, which write no file at all:
# `parseBuildCommit` rejects anything that is not 40 lowercase hex, so an absent
# or malformed marker leaves the field honestly unavailable rather than wrong.
# The production stage's `COPY --chown=node:node --from=build` carries it over.
ARG PAPERCLIP_BUILD_COMMIT=""
RUN set -eu; \
  if [ -n "${PAPERCLIP_BUILD_COMMIT}" ]; then \
    printf '%s\n' "${PAPERCLIP_BUILD_COMMIT}" > /app/.paperclip-build-commit; \
  fi

FROM ${RUNTIME_IMAGE} AS production
# Preserve the documented local-build defaults. docker-entrypoint.sh compares
# these values with the inherited passwd entry and remaps node at startup when
# a caller supplies custom USER_UID/USER_GID build args.
ARG USER_UID=1000
ARG USER_GID=1000
WORKDIR /app
# Both k8s-Job adapters are built from source in the `vendor` stage above and
# installed here. Both build from in-tree vendored source; neither is pinned.
#
# Do not install a local ccrotate CLI in this image. Paperclip production uses
# ccrotate-auth-bot / ccrotate-serve as the source of truth; a baked local
# rotator can read stale PVC state and switch agents onto exhausted accounts.
# Refresh procedure (identical for both since PEN-3916):
#   claude_k8s   — edit vendor/paperclip-adapter-claude-k8s/ and open a PR.
#   opencode_k8s — edit vendor/paperclip-adapter-opencode-k8s/ and open a PR.
# Nothing to pin or bump in either case. Picking up an upstream commit is a
# deliberate port; see each tree's PROVENANCE.md.
RUN mkdir -p /tmp/paperclip-bundled-adapters
COPY --from=vendor /vendor/paperclip-adapter-claude-k8s.tgz /tmp/paperclip-bundled-adapters/
COPY --from=vendor /vendor/paperclip-adapter-opencode-k8s.tgz /tmp/paperclip-bundled-adapters/
# Bundle the in-tree adapter-utils alongside the adapter tgzs so the
# `npm install` below resolves `@paperclipai/adapter-utils` from local source
# (matching what the adapter built against in the vendor stage) instead of
# falling back to whatever npm publishes today.
COPY --from=vendor /vendor/adapter-utils.tgz /tmp/paperclip-bundled-adapters/
COPY --from=github-mcp /server/github-mcp-server /usr/local/bin/github-mcp-server
# PEN-3713: the GitHub egress wrappers live in the image, root-owned, not on
# the fleet-shared PVC. They used to be written by the `seed` initContainer
# into <mountPath>/.local/bin — but seed runs `runAsUser: 1000`, which is the
# same uid every agent runs as, so the writer *was* the consumer and no mode
# or chown could fix it: any agent could rewrite the script that holds the
# GitHub App token, and it would then execute in every other agent's run
# across every company sharing the volume.
#
# Baking them in costs nothing the PEN-2527 design relied on. Token freshness
# comes from the wrapper re-reading the token file on every exec — a property
# of the script's content, not of where the script is stored. The PVC was only
# ever a convenient shared channel between two images; `COPY --from=server` in
# Dockerfile.agent is a better one, because it cannot be written at runtime.
#
# /usr/local/libexec rather than /usr/local/bin: these are chain-loaded by
# PATH/config indirection, not meant to be picked up by a human typing a name,
# and keeping them out of the ordinary bin dirs makes the shadowing deliberate.
#
# The exclude is a glob rather than README.md: everything in this directory is
# installed executable at 0755, so a doc file added later would ship as one.
COPY --chmod=0755 --exclude=*.md docker/github-wrappers/ /usr/local/libexec/paperclip/bin/
# PEN-4932 stage 3b-i. The PEN-3156 pre-push publish guard's launcher, which
# until now existed only as a heredoc in the Helm chart that wrote it onto the
# shared PVC at deploy time. Same install rule as the wrappers above and for the
# same two reasons: root-owned (no `--chown`), so uid 1000 cannot rewrite the
# launcher of the guard that constrains it — on the PVC it is agent-writable and
# the chart says so itself, because its seed runs as uid 1000 against an
# fsGroup-1000 volume; and `--exclude=*.md`, because everything installed from
# that directory lands 0755 and a doc file would ship executable.
#
# `hooks/` rather than `bin/`: this is chain-loaded by git through
# `core.hooksPath`, not by name off PATH, and putting a file called `pre-push`
# on PATH would be an accident waiting to be typed.
#
# NOTHING READS THIS YET, deliberately. The runtime still resolves the hook on
# the PVC (`DEFAULT_HOOKS_DIR`), so this layer is inert and an agent on an older
# image is unaffected. Repointing is a separate step because the failure mode is
# asymmetric: `runGitEgressRuntime` REFUSES a publish when it finds no executable
# `pre-push` where it looks, so a repoint landing before images carry this file
# would refuse every push in the fleet rather than publish unscanned. See
# docker/github-hooks/README.md for the ordering.
COPY --chmod=0755 --exclude=*.md docker/github-hooks/ /usr/local/libexec/paperclip/hooks/
# PEN-4932. The COPY above is pinned by text in the chart's test suite, but a
# text assertion about a Dockerfile is not an assertion about the image it
# produced. This is the same gap the `find` over /opt/paperclip-bundled-adapters
# below closes for the adapter tree, and it matters more here because of how the
# consumer fails: `runGitEgressRuntime` REFUSES a publish when it finds no
# EXECUTABLE pre-push where it looks, so an image that ships this directory
# empty — or ships the launcher unreadable to uid 1000 — does not degrade, it
# stops every push in the fleet once stage 3b-ii repoints the runtime here.
#
# `-perm -0005`, not `test -x`: this RUN is root, and for root `test -x` is true
# of a 0700 file that uid 1000 could neither read nor run. The agent executes
# the hook as uid 1000 against a root:root file, so the bits that decide it are
# OTHER's, and the launcher is a `#!/bin/sh` script — the kernel hands it to an
# interpreter that must READ it, so o+r is as load-bearing as o+x. The same
# find covers the directory's own inode, which needs o+x to be traversed at all.
#
# The existence test is separate because an empty directory satisfies every
# arm of the find vacuously, and empty is precisely the shape a mistyped
# `--exclude` glob would produce.
#
# `offender=` before `test`, and `|| { echo; false; }`: both for the reasons
# spelled out at the bundled-adapter guard below — an assignment from a command
# substitution adopts that command's status so a broken `find` fails the build
# rather than yielding "" that `test -z` reads as success, and `echo` alone
# would leave the RUN zero.
RUN set -eu; \
  hooks=/usr/local/libexec/paperclip/hooks; \
  test -f "$hooks/pre-push" || { echo "PEN-4932: $hooks/pre-push is missing from the server image; the publish guard did not bake" >&2; false; }; \
  offender="$(find "$hooks" \( ! -user root -o ! -perm -0005 -o -perm /022 \) -print -quit)"; \
  { test -z "$offender" || { echo "PEN-4932: baked publish guard is not root-owned-and-world-runnable: $offender" >&2; false; }; }
COPY --from=penstock-agent-runtime /opt/penstock/bin/penstock-agent-runtime.mjs /opt/penstock/bin/penstock-agent-runtime.mjs
COPY --from=caveman-proxy /usr/local/bin/caveman-proxy /usr/local/bin/caveman-proxy
COPY --from=ponytail-marketplace /opt/penstock/ponytail /opt/penstock/ponytail
# The tree is installed root-owned and not group/other-writable so the agent
# (uid 1000) cannot rewrite the GitHub egress scrub runtimes the wrappers exec
# out of it (PEN-3715). The trailing `find` proves the tree we actually
# produced rather than only pinning the two commands that were supposed to
# produce it.
#
# Symlinks are exempt from the MODE arm only, and that exemption is load-
# bearing rather than a loosening: a symlink's own mode is always 0777 on
# Linux and is never consulted for access control — the target's mode governs
# — so `chmod -R go-w` deliberately skips them and no `chmod` can ever clear
# those bits. Without `! -type l` this check could not pass over any npm tree:
# `npm install` populates node_modules/.bin with exactly these links. They stay
# subject to the OWNERSHIP arm, which is the axis that can actually be wrong.
#
# `offender=` before `test`, not `test -z "$(find ...)"`: a POSIX assignment
# whose value is a command substitution adopts that command's exit status, so a
# `find` that errors aborts the build instead of yielding an empty string that
# `test -z` reads as success. See Dockerfile.runtime for the full argument.
#
# The offending path is echoed before failing because `-print` writes into the
# command substitution, so without this the build log carries only a non-zero
# exit for the whole RUN and the inode that tripped it is never named. This
# guard aborts the image build when it fires, and the first time it did the
# cause (`-perm /022` matching node_modules/.bin symlinks) took a round trip to
# identify. `|| { ...; false; }` rather than `if`: the failing branch must keep
# the RUN non-zero, and `echo` on its own would succeed and pass the build.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
  npm install --prefix /opt/paperclip-bundled-adapters --omit=dev --no-save --legacy-peer-deps --cache /root/.npm /tmp/paperclip-bundled-adapters/*.tgz \
  && rm -rf /tmp/paperclip-bundled-adapters \
  && chown -R root:root /opt/paperclip-bundled-adapters \
  && chmod -R go-w /opt/paperclip-bundled-adapters \
  && offender="$(find /opt/paperclip-bundled-adapters \( ! -user root -o \( ! -type l -a -perm /022 \) \) -print -quit)" \
  && { test -z "$offender" || { echo "PEN-3715: agent-writable inode in bundled adapter tree: $offender" >&2; false; }; }

# Keep dependency trees in their own stable layer. Ordinary source edits only
# replace the much smaller source/compiled payload and do not re-upload pnpm's
# node_modules tree as part of every per-commit image.
COPY --chown=node:node --from=deps /app /app
COPY --chown=node:node --from=build --exclude=node_modules --exclude=**/node_modules /app /app

ENV USER_UID=${USER_UID} USER_GID=${USER_GID}
