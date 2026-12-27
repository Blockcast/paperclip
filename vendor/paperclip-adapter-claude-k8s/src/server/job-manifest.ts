import type * as k8s from "@kubernetes/client-node";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import {
  asString,
  asNumber,
  asBoolean,
  asStringArray,
  parseObject,
  buildPaperclipEnv,
  renderTemplate,
} from "@paperclipai/adapter-utils/server-utils";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ClaudePromptBundle } from "./prompt-cache.js";
import { buildEnvGuardSetupShell } from "./env-guard.js";
import { buildClaudeCodeRuntimeShell, buildClaudeConfigRepairShell, buildImageWrapperPreflightShell, buildPrePushHookPreflightShell, claudeCodeRuntimeRoot, IMAGE_WRAPPER_BIN_DIR, resolveClaudeCodeVersion } from "./runtime-pin.js";
import { buildPodLogRedactorSetupShell, POD_LOG_FILTER_ARG_VAR, POD_LOG_FILTER_VAR } from "./pod-log-redactor.js";
import { SERVER_ONLY_ENV_DENY } from "./inherit-allowlist.js";
import {
  buildSharedDocOverlayShell,
  buildSharedDocSecretProjection,
  parseSharedDocOverlay,
  SHARED_DOC_SECRET_MOUNT_PATH,
  SHARED_DOC_SECRET_VOLUME_NAME,
} from "./shared-doc-overlay.js";
import { SELF_POD_DATA_MOUNT_PATH } from "./k8s-client.js";
import { agentWorkspaceClaimName } from "./workspace-pvc.js";
import type { PromptBundleSecretProjection } from "./prompt-bundle-projection.js";
import {
  PROMPT_BUNDLE_SECRET_MOUNT_PATH,
  PROMPT_BUNDLE_SECRET_VOLUME_NAME,
} from "./prompt-bundle-projection.js";
import {
  buildPromptBundleMaterializationShell,
  buildPromptBundleSkillLinkShell,
} from "./prompt-bundle-materialization.js";
import type { PromptBundleSkillLink } from "./prompt-bundle-materialization.js";

/**
 * Default path to the project-scope .mcp.json that paperclip's helm-chart seed-init
 * writes on every pod start. The adapter runs inside the paperclip
 * StatefulSet pod, which mounts the same /paperclip PVC the Job pods will
 * mount, so reading this path here gives us the exact baseline the Job
 * pod would otherwise inherit. Read lazily so the adapter does not require
 * the file to exist for normal operation — and so unit tests don't blow up.
 */
const DEFAULT_SHARED_MCP_BASELINE_PATH = "/paperclip/.mcp.json";

function sharedMcpBaselinePath(): string {
  if (process.env.PAPERCLIP_SHARED_MCP_BASELINE_PATH === "") return "";
  return process.env.PAPERCLIP_SHARED_MCP_BASELINE_PATH || DEFAULT_SHARED_MCP_BASELINE_PATH;
}

function loadSharedMcpBaseline(): Record<string, unknown> {
  const baselinePath = sharedMcpBaselinePath();
  if (!baselinePath) return {};
  try {
    const raw = readFileSync(baselinePath, "utf8");
    const parsed = JSON.parse(raw) as { mcpServers?: unknown };
    if (parsed && typeof parsed === "object" && parsed.mcpServers && typeof parsed.mcpServers === "object") {
      return parsed.mcpServers as Record<string, unknown>;
    }
  } catch {
    // Missing / unreadable / malformed baseline → start from empty.
    // Per-agent overrides alone are still a valid mcp.json.
  }
  return {};
}

function assertSafePathComponent(field: string, value: string): void {
  if (!/^[a-zA-Z0-9-]+$/.test(value)) {
    throw new Error(`Invalid ${field} for log path: ${value}`);
  }
}

export function sanitizeForK8sPath(value: string): string {
  return value.replace(/[^a-zA-Z0-9-]/g, "");
}

/**
 * Validates an operator-configured filesystem path that is both used as a
 * Kubernetes `mountPath` and interpolated into a container's `sh -c` command.
 *
 * Quoting at each interpolation site is what *guarantees* the shell treats these
 * as one word; this is the second, independent defence, and it fails the
 * manifest build loudly instead of emitting a Pod whose init command contains
 * operator-supplied shell syntax. Kubernetes independently requires an absolute
 * mountPath, so rejecting a relative one here only moves that error earlier.
 */
function assertSafeAbsolutePath(field: string, value: string): void {
  if (!path.posix.isAbsolute(value)) {
    throw new Error(`${field} must be an absolute path: ${value}`);
  }
  // Anything that could terminate a word, chain a command, expand, redirect, or
  // start a new line. Deliberately a denylist of shell-active characters rather
  // than an allowlist, so ordinary path punctuation (`.`, `-`, `_`, `/`) works.
  if (/[;&|()<>$`'"\\\r\n\t*?\[\]{}!#~ ]/.test(value)) {
    throw new Error(`${field} contains characters that are unsafe in a shell command: ${value}`);
  }
}

/**
 * One nested re-mount of the shared `data` volume, scoped to `subPath`.
 *
 * `readOnly` is the PEN-5191 exception and is set for exactly one candidate —
 * the agent's own instructions root, and only on a claim the server does not
 * hold. The entry stays in this list rather than moving out of it because every
 * other property still holds: it is derived the same way, it is seeded the same
 * way, and it has to be declared in the same parent-first order the BLO-40401
 * backstop checks. Only the bind's direction changes. See
 * `resolveScopedWritableMounts`.
 */
export type ScopedWritableMount = { subPath: string; mountPath: string; readOnly?: true };

/**
 * Agent-ad-hoc scratch trees directly under `dataMountPath`. These are not
 * adapter contract — nothing in this builder reads or writes them — but agents
 * across every company have a long-standing habit of using them, so they are
 * re-mounted at the SAME path with a company-scoped `subPath`. An agent keeps
 * writing `/paperclip/work/foo` verbatim and lands in its own company's subdir:
 * cross-company write closes without any convention changing, which is what
 * makes this safe for writers this builder cannot enumerate.
 *
 * That argument covers WRITES only. Reads of data already there do NOT survive:
 * the live trees are flat and un-scoped (2657 `work` / 161 `wt` entries at the
 * time of writing, none company-prefixed), so a scoped pod sees an empty dir on
 * first run and every pre-existing entry becomes unreachable AT THIS PATH. The
 * bytes are not lost — they stay at `<volume>/work/<name>` and the server, which
 * mounts the volume whole, still reaches them. Accepted deliberately rather than
 * migrated: the entries carry no company attribution, so there is nothing to
 * sort them by. See `PROVENANCE-CHANGES.d/pr-1820.md` §4.
 *
 * The scoping is also INERT for any subtree that is itself a derived candidate:
 * `resolveScopedWritableMounts` emits parents before children, so a deeper
 * derived mount (a runtime descriptor placing a workspace under
 * `/paperclip/wt/...`, say) is applied over the scratch mount and re-exposes
 * that subtree unscoped. That is correct — the data genuinely lives
 * there and the descriptor is the authority — but it means these two names are
 * scoped by default, not unconditionally. A linked worktree's git common dir is
 * NOT such a candidate: its location comes from an agent-writable pointer, not
 * the descriptor, so it is never emitted under an existing writable mount (see
 * `resolveScopedWritableMounts`).
 */
const SCRATCH_DIR_NAMES = ["work", "wt"] as const;

/**
 * Rejects a path that is not already canonical. `path.posix.normalize` collapses
 * `.`/`..`, so a value that differs from its own normalization contained
 * traversal syntax — which, interpolated into a `subPath`, would escape the
 * company scope this whole mechanism exists to establish. Fail the build rather
 * than emit a mount whose effective target is not the path it names.
 *
 * Deliberately NOT "must be under dataMountPath": `tmpRoot` and `cacheRoot`
 * legitimately point at the node-local `/runtime-cache` emptyDir, and rejecting
 * those would fail every isolated run. Containment is enforced by the
 * `startsWith(prefix)` partition in `resolveScopedWritableMounts` instead.
 */
function assertNormalizedPath(field: string, value: string): void {
  if (path.posix.normalize(value) !== value) {
    throw new Error(`${field} must be a normalized absolute path (no "." or ".." segments): ${value}`);
  }
}

/**
 * A linked git worktree (the `git_worktree` execution-workspace strategy) keeps
 * its git state OUTSIDE its own tree: `.git` is a file naming
 * `<common>/worktrees/<id>` (index, HEAD, reflogs), and `<common>` holds the refs
 * and the object store every commit writes into. Covering `workspaceRoot` alone
 * yields a run that can edit files but cannot `git add`/`commit`/`checkout`, all
 * EROFS under the read-only data mount. Returns `<common>`, which covers both, or
 * null when `workspaceRoot` is not a verifiable linked worktree.
 *
 * The pointer lives in the run's OWN writable tree, so it is agent-controlled:
 * taken at face value, one run could aim it at a foreign company's repo and have
 * the next run mount that repo rw. It is accepted only when git's own two-way
 * registration holds, none of which a scoped run can forge outside its own
 * trees: the target has the `<common>/worktrees/<id>` shape (so `<common>` comes
 * from path arithmetic, never from the agent-writable `commondir` file), its
 * `gitdir` file points back at this worktree's `.git`, and `<common>/HEAD`
 * exists. The last rejects a registration forged inside the worktree itself,
 * whose shape would otherwise name the worktree's parent dir as `<common>`.
 *
 * Every pointer is a POD path, so each read is translated through the pod's own
 * mount table, `writableMounts`, before landing on `serverRoot` (where THIS
 * process reaches the volume; see `buildPodLogPath`). A plain prefix swap is
 * wrong under the scratch remap: pod `<mount>/wt/<x>` is volume
 * `wt/<companyId>/<x>`, not `wt/<x>`. Reading what the pod will see is also
 * what lets the registration checks above carry the containment argument; a
 * prefix swap read a different tree from the one the pod would mount.
 */
export function resolveLinkedWorktreeCommonDir(
  workspaceRoot: string,
  dataMountPath: string,
  writableMounts: ScopedWritableMount[],
  serverRoot: string = SELF_POD_DATA_MOUNT_PATH,
): string | null {
  const prefix = dataMountPath.endsWith("/") ? dataMountPath : `${dataMountPath}/`;
  // Off-volume paths are not the server's to read (e.g. the pod-local
  // `/runtime-cache` emptyDir), and not ours to scope either.
  const read = (podPath: string): string | null => {
    if (!podPath.startsWith(prefix)) return null;
    const mount = coveringMount(writableMounts, podPath);
    const volumePath = mount
      ? path.posix.join(mount.subPath, podPath.slice(mount.mountPath.length))
      : podPath.slice(prefix.length);
    try {
      return readFileSync(path.posix.join(serverRoot, volumePath), "utf8").trim();
    } catch {
      return null;
    }
  };
  const dotGit = path.posix.join(workspaceRoot, ".git");
  // A missing `.git`, or a directory (EISDIR), is an ordinary checkout or no
  // repo at all: its git state is already inside `workspaceRoot`.
  const pointer = /^gitdir: (.+)$/.exec(read(dotGit) ?? "")?.[1];
  if (!pointer) return null;
  const gitDir = path.posix.resolve(workspaceRoot, pointer);
  const common = path.posix.dirname(path.posix.dirname(gitDir));
  const backPointer = read(path.posix.join(gitDir, "gitdir"));
  const reason =
    path.posix.basename(path.posix.dirname(gitDir)) !== "worktrees"
      ? "gitdir_not_a_worktree_registration"
      : backPointer === null || path.posix.resolve(gitDir, backPointer) !== dotGit
        ? "gitdir_back_pointer_mismatch"
        : read(path.posix.join(common, "HEAD")) === null
          ? "common_dir_not_a_git_dir"
          : null;
  if (reason === null) return common;
  // Named rather than silent: the run proceeds narrowed, and git then fails
  // EROFS mid-run, which is unreadable without this. Unless a writable mount
  // already covers the git dir — then EROFS is not what happens, and the likely
  // cause is a pre-narrowing repo the scratch remap hides.
  const coveredBy = coveringMount(writableMounts, gitDir);
  console.warn(
    JSON.stringify({
      level: "warn",
      event: "claude_k8s.worktree_gitdir_rejected",
      msg: coveredBy
        ? "linked worktree git dir does not verify through the writable mount covering it; this is not a read-only failure — if git cannot find its repository, a pre-narrowing unscoped work/ or wt/ repo is not visible at this path (PROVENANCE-CHANGES.d/pr-1820.md §4)"
        : "linked worktree git dir not made writable; git writes in this run will fail read-only",
      reason,
      workspaceRoot,
      gitDir,
      ...(coveredBy ? { coveredBy } : {}),
    }),
  );
  return null;
}

/** The mount the pod sees `podPath` through: the deepest one at or above it,
 *  since mounts apply parent-first and a child shadows its parent. */
function coveringMount(mounts: ScopedWritableMount[], podPath: string): ScopedWritableMount | undefined {
  let deepest: ScopedWritableMount | undefined;
  for (const mount of mounts) {
    if (podPath !== mount.mountPath && !podPath.startsWith(`${mount.mountPath}/`)) continue;
    if (!deepest || mount.mountPath.length > deepest.mountPath.length) deepest = mount;
  }
  return deepest;
}

/**
 * Which `storage` flag governs each root that must live on the persistent
 * volume. `cacheRoot`/`tmpRoot` are absent deliberately: a runtime descriptor
 * puts those on the `/runtime-cache` emptyDir by design, so off-volume there is
 * the intended shape, not a defect.
 */
const PERSISTENT_TREE_STORAGE: Record<string, keyof JobIsolation["storage"]> = {
  "isolation.homeRoot": "home",
  "isolation.sessionRoot": "session",
  "isolation.workspaceRoot": "workspace",
};

/** A tree the descriptor declares `persistent` but places off the persistent
 *  volume is not a scoping decision — it is data loss. The path resolves to the
 *  container filesystem and vanishes with the pod, and the `continue` at the
 *  call site means no rw mount is emitted for it either. Named for the same
 *  reason `resolveLinkedWorktreeCommonDir` names its rejection: the run proceeds
 *  narrowed and fails later somewhere unrelated, which is unreadable without
 *  this. Not thrown — a descriptor is server-supplied and an operator may have
 *  a reason; the run still works, it just does not persist. */
function warnIfPersistentTreeIsOffVolume(
  field: string,
  raw: string,
  isolation: JobIsolation,
  dataMountPath: string,
): void {
  const storageKey = PERSISTENT_TREE_STORAGE[field];
  if (!storageKey || isolation.storage[storageKey] !== "persistent") return;
  console.warn(
    JSON.stringify({
      level: "warn",
      event: "claude_k8s.isolation_root_off_volume",
      msg: "isolation root declared persistent but is outside the data mount; it will not be writable or persisted",
      field,
      path: raw,
      dataMountPath,
      isolationSource: isolation.source,
    }),
  );
}

/**
 * Derives the set of trees an agent pod must be able to WRITE, so the rest of
 * the shared `data` PVC can be mounted read-only (BLO-32734).
 *
 * Why a mount and not file modes: every agent pod runs as the same uid (1000),
 * so no `chmod`/`chown`/POSIX-ACL change can separate one company from another —
 * a company dir carrying stricter `2755`/`644` modes was still fully writable
 * from a foreign pod. The boundary has to be something uid-independent, and
 * `subPath` is: the kubelet binds only that subtree into the container, so paths
 * outside it are not merely unreadable but absent from the mount namespace.
 *
 * The set is DERIVED from the values the builder already computes — the
 * isolation descriptor's roots, the pod-log path, the instructions bundle, the
 * prompt bundle — rather than hand-listed. That is the point: a hand-listed set
 * is a floor that can only contain the paths whoever wrote it happened to know,
 * and it silently drifts the first time a root moves. Deriving it means the
 * mount and the path it is meant to cover cannot disagree.
 *
 * Returns a minimal set: any target that is a descendant of another target is
 * dropped, since the ancestor's mount already makes it writable.
 */
/** The agent dir owning a canonical instructions file: the grandparent of a
 *  managed `.../agents/<agentId>/instructions/<file>`, else the file's own dir.
 *  "" for unset, or for a dir that is the data root (never re-open the volume). */
function agentBundleRoot(file: string | null, dataMountPath: string): string {
  if (!file) return "";
  const dir = path.posix.dirname(file);
  const root = path.posix.basename(dir) === "instructions" ? path.posix.dirname(dir) : dir;
  return root === dataMountPath || root === "/" ? "" : root;
}

/**
 * The agent's own bundle root, but ONLY when it is a path this pod mounts — the
 * value `AGENT_HOME` is set to, and `""` when there is no such root.
 *
 * PEN-2585. Two callers need this answer and they must not derive it twice.
 * `buildEnvVars` exports it; `execute.ts` names `<root>/memory/` in the generated
 * path directive, because the harness system prompt tells every run its memory
 * lives under the run-scoped session root and that directory dies at teardown.
 * A directive naming a different root than the variable would be worse than
 * silence: both spellings look durable, and the run cannot tell which one the
 * pod actually backs. Same reason `execute.ts` imports `resolvePromptCacheRoot`
 * and `resolveDataClaimName` from here rather than re-deriving them.
 *
 * The on-volume test is the second half of the join, not a redundancy:
 * `agentBundleRoot` only refuses the volume root, so an operator-set bundle
 * outside the data mount would otherwise yield a durable-LOOKING root that no
 * mount backs. `resolveScopedWritableMounts` creates the mount iff this same
 * test holds, so the root is mounted iff this returns it.
 */
export function resolveMountedAgentBundleHome(config: Record<string, unknown>): string {
  const dataMountPath = resolveDataMountPath(config);
  const prefix = dataMountPath.endsWith("/") ? dataMountPath : `${dataMountPath}/`;
  const root = agentBundleRoot(asString(config.instructionsFilePath, "").trim() || null, dataMountPath);
  return root && path.posix.isAbsolute(root) && root.startsWith(prefix) ? root : "";
}

export function resolveScopedWritableMounts(input: {
  dataMountPath: string;
  isolation: JobIsolation;
  podLogPath: string;
  instructionsFilePath: string | null;
  /** The raw `config.instructionsFilePath` — the agent's canonical bundle on the
   *  PVC. When a prompt bundle is present `instructionsFilePath` is the
   *  prompt-cache copy instead, so the canonical bundle needs its own entry. */
  agentInstructionsFilePath?: string | null;
  addDir: string | null;
  companyId: string;
  /** Pod path of the company-scoped managed Claude Code runtime root, or "" when
   *  the run uses the image's CLI (`claudeCodeVersion: "image"`). */
  claudeCodeRuntimeRoot?: string;
  /** Where this process reaches the same volume; see `resolveLinkedWorktreeCommonDir`. */
  serverDataMountPath?: string;
  /**
   * PEN-5191 (invariant 8), the WRITE direction. Does the server hold the very
   * volume this Job mounts (`serverHoldsJobDataClaim`)? Defaults to `true`,
   * which is today's fleet and preserves every existing caller.
   *
   * When FALSE, the agent's own instructions root is emitted READ-ONLY instead
   * of read-write. It is not dropped: dropping it would leave the path inside
   * the pod-local root overlay `emptyDir`, where a write succeeds and dies with
   * the pod — a silent loss, which is the failure being closed, not a fix for it.
   *
   * Measured 2026-11-01 (PEN-5191): with the flag on, this mount came out
   * BYTE-IDENTICAL to the shared-claim one — same `mountPath`, same `subPath`,
   * no `readOnly`. So the tree was never read-only on an opted-in run, as the
   * issue title supposed; it was WRITABLE, EMPTY and SEVERED. A per-agent claim
   * is a fresh subvolume, so the subtree starts with nothing in it, and the
   * server reads the canonical charter through its OWN mount
   * (`SELF_POD_DATA_MOUNT_PATH`, and `execute.ts` reads `config.instructionsFilePath`
   * from there) — so an edit made on the per-agent claim persists on a volume
   * nothing consults when the next run's instructions are assembled.
   *
   * That is the harness-memory shape one layer down, which the CTO charter
   * records as *"the costlier half is the false record — the run truthfully
   * reports 'I recorded it' and nothing was recorded."* A read-only bind turns
   * it into `EROFS` at the call site, which the run can see and act on. The
   * tree is empty on such a claim, so the refusal costs that run nothing it
   * actually had.
   */
  serverHoldsDataClaim?: boolean;
}): ScopedWritableMount[] {
  const { dataMountPath, isolation, podLogPath, instructionsFilePath, addDir, companyId, serverDataMountPath } = input;
  const prefix = dataMountPath.endsWith("/") ? dataMountPath : `${dataMountPath}/`;

  // Trees written at their own absolute location. A falsy entry means the field
  // is unset for this run (e.g. `promptCacheRoot` is "" on a runtime descriptor,
  // `sessionRoot` defaults to `homeRoot`), not that it resolves to the volume root.
  const candidates: Array<[string, string]> = [
    ["podLogPath", path.posix.dirname(podLogPath)],
    ["isolation.homeRoot", isolation.homeRoot],
    ["isolation.sessionRoot", isolation.sessionRoot],
    ["isolation.workspaceRoot", isolation.workspaceRoot],
    ["isolation.cacheRoot", isolation.cacheRoot],
    ["isolation.tmpRoot", isolation.tmpRoot],
    ["isolation.promptCacheRoot", isolation.promptCacheRoot],
    // The shared pnpm store (BLO-36583) is a SIBLING of the isolation root, not
    // a descendant, so no root above covers it. It is company-scoped, which is
    // exactly the boundary the `work/<companyId>` scratch remap below holds.
    // Only on a persistent workspace — otherwise `PNPM_HOME` is `${cacheRoot}/pnpm`
    // (`:1391-1394`), and `cacheRoot` is already a candidate two entries up, so it
    // is covered wherever it lives. The earlier justification here — "cacheRoot is
    // off-volume" — held for these fixtures and for the config-source default but
    // is not a property of the type: nothing stops a runtime descriptor putting
    // `cacheRoot` on the PVC. Its own entry is what makes that case safe.
    [
      "sharedPnpmStore",
      isolation.storage.workspace === "persistent" ? sharedPnpmStorePath(companyId, dataMountPath) : "",
    ],
    // The agent's OWN instructions bundle stays writable: `instructionsBundleMode:
    // managed` makes that directory the canonical store of the agent's charter,
    // which agents edit. Only FOREIGN bundles become unreachable.
    ["instructionsFilePath", instructionsFilePath ? path.posix.dirname(instructionsFilePath) : ""],
    // ...and the canonical bundle itself. With a prompt bundle the entry above
    // is the prompt-cache copy, so without this the agent's own charter and its
    // `memory/` tree sat under the read-only parent (EROFS on every self-edit).
    // Managed bundles live at `agents/<agentId>/instructions/`; open the whole
    // agent dir so `memory/` is covered too.
    ["agentInstructionsFilePath", agentBundleRoot(input.agentInstructionsFilePath ?? null, dataMountPath)],
    ["promptBundle.addDir", addDir ?? ""],
    // The managed Claude Code runtime installs itself at Job start (runtime-pin.ts).
    // Like the pnpm store it is a sibling of the isolation root, so nothing above
    // covers it, and it is company-scoped for the same reason: the shared
    // unscoped root would let one company write the `claude` every other company
    // runs. Without this entry the install hits EROFS and every run falls back to
    // the image's CLI, which rejects models newer than it.
    ["claudeCodeRuntimeRoot", input.claudeCodeRuntimeRoot ?? ""],
  ];

  const onVolume: string[] = [];
  const accept = (field: string, raw: string) => {
    if (!raw) return;
    assertSafeAbsolutePath(field, raw);
    assertNormalizedPath(field, raw);
    // Off-volume roots (the `/runtime-cache` emptyDir, `/tmp`) are already
    // writable and are not ours to scope.
    if (raw !== dataMountPath && !raw.startsWith(prefix)) {
      warnIfPersistentTreeIsOffVolume(field, raw, isolation, dataMountPath);
      return;
    }
    if (raw === dataMountPath) {
      throw new Error(`${field} must not be the data mount root itself (${dataMountPath}); that would re-open the whole volume for writing`);
    }
    if (!onVolume.includes(raw)) onVolume.push(raw);
  };
  for (const [field, raw] of candidates) accept(field, raw);

  // The ONE path that becomes read-only on a foreign claim. Derived from the
  // same helper the candidate list uses, not re-spelled: two derivations of
  // this path could disagree, and the permissive direction of that
  // disagreement is the rw mount this exists to withdraw.
  const readOnlyInstructionsRoot =
    input.serverHoldsDataClaim === false ? agentBundleRoot(input.agentInstructionsFilePath ?? null, dataMountPath) : "";

  const toMounts = (): ScopedWritableMount[] => {
    // Drop any target an ancestor target already covers.
    const minimal = onVolume.filter(
      (candidate) => !onVolume.some((other) => other !== candidate && candidate.startsWith(`${other}/`)),
    );
    const mounts: ScopedWritableMount[] = minimal.sort().map((absolute) => ({
      subPath: absolute.slice(prefix.length),
      mountPath: absolute,
      // Matched on the resolved path rather than on which candidate produced
      // it. With a prompt bundle the `instructionsFilePath` candidate is the
      // prompt-cache COPY — writable by design, and the thing the run actually
      // reads — while without one it resolves to this same canonical root. The
      // path is what decides, so the copy is never caught and the canonical
      // root is never missed.
      ...(readOnlyInstructionsRoot && absolute === readOnlyInstructionsRoot ? { readOnly: true as const } : {}),
    }));
    for (const name of SCRATCH_DIR_NAMES) {
      mounts.push({ subPath: `${name}/${companyId}`, mountPath: `${prefix}${name}` });
    }
    // Parents before children. Mounts apply in declaration order, and
    // buildJobManifest's BLO-40401 backstop throws on a parent declared after a
    // child it would hide — which a derived candidate under `work/` or `wt/`
    // followed by its scratch mount was. A path sorts before every path it is a
    // proper prefix of, so a plain string sort is enough.
    return mounts.sort((a, b) => (a.mountPath < b.mountPath ? -1 : a.mountPath > b.mountPath ? 1 : 0));
  };
  const mounts = toMounts();

  // A linked worktree's index, refs and objects live outside `workspaceRoot`.
  // Resolved against the mounts above, so its reads see what the pod will see.
  // Emitted only when no writable mount already covers it: its mount would be
  // identity-mapped (`subPath` = its own path), which is right on the read-only
  // base but, under a scratch mount, re-opens the legacy unscoped `wt/<x>` or
  // `work/<x>` tree over the company-scoped one.
  //
  // PEN-5234 (PEN-4932 invariant 9). Skipped outright on a foreign claim. Every
  // read in there is a server-side `readFileSync` of a POD path landed on
  // `serverRoot`, and once the Job's volume is the agent's own there is nothing
  // of the pod's at that address — all three reads ENOENT. The first failure
  // takes the `if (!pointer) return null` early return, which is ABOVE the
  // `worktree_gitdir_rejected` warn, so the answer is not merely wrong but
  // indistinguishable from the legitimate "ordinary checkout, no linked
  // worktree" one, and even the diagnostic is lost. Worse, the server's own
  // volume may hold a VERIFIABLE registration at that exact path — the
  // identically-spelled tree it realized — in which case the function returns a
  // confident `common` for a worktree this pod will never see, and the manifest
  // grows a writable mount covering another volume's git dir. This gate also
  // makes the function's remaining reads sound by construction rather than by
  // accident: it is called only where `serverRoot` and the pod's volume are the
  // same one. Every other crossing found in this sweep got the same guard —
  // `resolveScopedWritableMounts` already takes `serverHoldsDataClaim` and uses
  // it for PEN-5191's read-only instructions root; this call simply did not
  // consult it.
  //
  // Nothing is lost by skipping it: the mount it adds exists to keep git writes
  // off EROFS, and an opted-in run with a server-realized tree is refused at
  // dispatch (see `buildJobManifest`) rather than reaching a worktree at all.
  const common =
    input.serverHoldsDataClaim === false
      ? null
      : resolveLinkedWorktreeCommonDir(isolation.workspaceRoot, dataMountPath, mounts, serverDataMountPath);
  if (!common || coveringMount(mounts, common)) return mounts;
  accept("isolation.workspaceRoot git common dir", common);
  return toMounts();
}

/** The pod log lives on the shared data volume, which the server and the agent
 *  pod reach at DIFFERENT absolute paths: the server always at
 *  `SELF_POD_DATA_MOUNT_PATH`, the pod at whatever `config.workspaceMountPath`
 *  says. `root` selects which address space you want. It defaults to the
 *  server's, because every caller outside this module is server-side
 *  (`tailPodLogFile`, the final read-back, the cleanup `unlink`).
 *
 *  Pass the pod's mount path for anything the CONTAINER executes — the `tee`
 *  target, its `mkdir -p`, and the writable-subPath derivation. Under a custom
 *  mount path the server root is not on the pod's volume at all, so a log
 *  written there lands on the container filesystem and vanishes with the pod. */
export function buildPodLogPath(
  companyId: string,
  agentId: string,
  runId: string,
  isolationKey?: string,
  root: string = SELF_POD_DATA_MOUNT_PATH,
): string {
  const base = `${root}/instances/default/data/run-logs/${companyId}/${agentId}`;
  const dir = isolationKey ? `${base}/isolated/${isolationKey}` : base;
  return `${dir}/${runId}.pod.ndjson`;
}

/** Prefix stamped on every pod-log line the container writes to its own
 *  **stdout**, used only when the server cannot reach the Job's volume.
 *
 *  PEN-5120. `buildPodLogPath` returns two addresses for one file on the
 *  premise that the server and the pod mount the SAME volume. Once the Job's
 *  claim is per-agent that premise is gone, and the file the pod writes is
 *  unreachable from the server — so the run's stdout has to leave the pod on a
 *  channel that does not assume a shared volume. The container log is that
 *  channel.
 *
 *  It needs framing because the Kubernetes log API has **no stream selector**:
 *  `readNamespacedPodLog` serves one interleaved view of fd 1 and fd 2, so the
 *  agent's own stderr, the launcher preflight and the wrapper's diagnostics all
 *  arrive mixed into the NDJSON. `parse.ts` already records that interleaving as
 *  the reason `readPodContainerLogTail` must stay confined to diagnostics. A
 *  per-line prefix is what makes the transcript separable again; redirecting the
 *  other writers to stderr would not, because stderr is in the same view.
 *
 *  Prefix, not a wrapper: the line is emitted by `awk` downstream of `tee`, so
 *  the FILE keeps today's bytes exactly and only the stdout copy is marked.
 *
 *  Short on purpose. The kubelet rotates a container log at 10 Mi by default,
 *  so every byte per line is spent against that bound; 9 bytes on a 50k-line
 *  transcript is ~450 KiB. It is also not JSON-leading, so it cannot be
 *  confused with a stream-json line that lost its prefix. */
export const POD_LOG_STREAM_MARKER = "@@PCLOG@@";

/** Env var carrying the prompt on the small-prompt path. Shared with
 *  LARGE_PROMPT_THRESHOLD_BYTES below, which depends on its length. */
const PROMPT_ENV_NAME = "PROMPT_CONTENT";

/** Linux caps a SINGLE execve argument/environment string at MAX_ARG_STRLEN =
 *  32 * PAGE_SIZE = 131072 bytes (4 KiB pages; larger page sizes only raise
 *  it), counting the `NAME=` prefix and the trailing NUL. Exceed it and the
 *  init container's `sh -c` cannot exec at all — E2BIG — which the kubelet
 *  surfaces as a bare non-zero init-container exit that names neither the
 *  prompt nor its size.
 *
 *  This threshold used to be 256 KiB, chosen against the ~1 MiB PodSpec limit.
 *  That is the wrong constraint: the kernel's exec limit binds first, at half
 *  that. Every prompt in the resulting 128 KiB..256 KiB dead zone took the env
 *  var path and failed 100% of the time (BLO-35720). */
const MAX_ARG_STRLEN_BYTES = 32 * 4096;
const LARGE_PROMPT_THRESHOLD_BYTES = MAX_ARG_STRLEN_BYTES - PROMPT_ENV_NAME.length - "=".length - 1;
/** Linux caps one `NAME=value` string at MAX_ARG_STRLEN, including its NUL. */
const MAX_ENV_STRING_BYTES = MAX_ARG_STRLEN_BYTES - 1;

/** Budget for one variable's VALUE alone. The kernel bounds the whole
 *  `NAME=value` string, so the name and the `=` are spent from the same
 *  131_071 B — a long name buys a smaller value, not a bigger string. */
const literalEnvValueBudget = (name: string) => MAX_ENV_STRING_BYTES - (name.length + 1);

const WAKE_PAYLOAD_ENV_NAME = "PAPERCLIP_WAKE_PAYLOAD_JSON";
const WAKE_PAYLOAD_MAX_VALUE_BYTES = literalEnvValueBudget(WAKE_PAYLOAD_ENV_NAME);

/** Names the variables the choke-point guard below had to reduce, with the
 *  byte length each one had before reduction. Present only when something was
 *  actually shed, so its absence is itself the "nothing was dropped" signal. */
const ENV_SHED_MARKER_NAME = "PAPERCLIP_ENV_SHED_JSON";

const RUNTIME_CACHE_VOLUME_NAME = "runtime-cache";
const RUNTIME_CACHE_MOUNT_PATH = "/runtime-cache";
const RUNTIME_CACHE_SIZE_LIMIT = "20Gi";
// Only used when the merged env carries no PATH at all; see the prepend below.
const GITHUB_WRAPPER_FALLBACK_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * Cargo cache paths pinned onto the ephemeral cache root (BLO-15567). The two
 * keys are here for DIFFERENT reasons — do not collapse them into one premise.
 *
 * `CARGO_TARGET_DIR` is the one that moves bytes. It is genuinely unset in the
 * agent image, so it defaults to `<pkg>/target` INSIDE the checkout — which is
 * on the PVC under `workspace` isolation. Naming it here is the actual fix.
 *
 * `CARGO_HOME` is NOT $HOME-derived on the current image: `ENV
 * CARGO_HOME=/home/node/.cargo` is baked in at `Dockerfile.agent-toolchain`
 * (a7d4db965, 2026-08-30), and `/home/node` is the container overlay, never a
 * mount. So on a pod running that image or newer this redirect moves an
 * already-ephemeral cache, and does not by itself reclaim PVC space. It is
 * still worth setting, for two reasons: an explicit manifest env is
 * independent of image-ROLLOUT state, so it also covers pods still running an
 * image older than a7d4db965; and it bounds the cache under the volume's
 * `sizeLimit` instead of node ephemeral-storage.
 *
 * That second reason is not hypothetical. 1.75 GiB of `.cargo` sits across 8
 * isolation workspace homes on the PVC, and 5 of them carry real registry
 * writes (`registry/src/**`, `.cargo-ok`) dated 2026-09-03 → 09-10 — i.e.
 * AFTER the image ENV landed. Whether that is rollout lag or a non-claude
 * adapter (the `opencode_k8s` path in BLO-15567 AC3, gated on BLO-15643) is
 * NOT established; it is recorded here as an observation, not a diagnosis.
 * Either way those bytes are pre-existing and this change does not reclaim
 * them — that needs a separate pass.
 *
 * ⚠ TRADEOFF: `target/` now lands on the `runtime-cache` emptyDir, which
 * carries `RUNTIME_CACHE_SIZE_LIMIT` (20Gi) and is shared with the eight other
 * caches above, Playwright browsers included. Exceeding an emptyDir sizeLimit
 * EVICTS the pod mid-run — abrupt, where PVC overflow was slow and visible.
 * Low probability at current Rust volume; revisit if that grows.
 *
 * ⚠ RUSTUP_HOME is deliberately ABSENT. The agent image installs the Rust
 * toolchains into `/usr/local/rustup`; pointing RUSTUP_HOME at an empty
 * ephemeral dir removes every installed toolchain and breaks `cargo`/`rustc`
 * outright. CARGO_HOME is safe to move by contrast — verified empty in the
 * image, with the `cargo` binary on PATH at `/usr/local/bin` — so it only ever
 * accumulates a regenerable registry cache.
 *
 * pnpm is NOT handled here, and must not be added: its store is hardlinked
 * into `node_modules`, so pnpm silently ignores any configured store path on a
 * different device and falls back to `<mount>/.pnpm-store`. Pointing it at the
 * ephemeral cache root therefore does nothing. `PNPM_HOME` is set to a shared
 * same-device path instead — see PR #2036 / BLO-36583.
 */
function CARGO_CACHE_ENV(root: string): Record<string, string> {
  return {
    CARGO_HOME: `${root}/cargo`,
    CARGO_TARGET_DIR: `${root}/cargo-target`,
  };
}
const RUNTIME_CACHE_ENV: Record<string, string> = {
  XDG_CACHE_HOME: `${RUNTIME_CACHE_MOUNT_PATH}/xdg`,
  GOCACHE: `${RUNTIME_CACHE_MOUNT_PATH}/go-build`,
  GOMODCACHE: `${RUNTIME_CACHE_MOUNT_PATH}/gomod`,
  npm_config_cache: `${RUNTIME_CACHE_MOUNT_PATH}/npm`,
  BUN_INSTALL_CACHE: `${RUNTIME_CACHE_MOUNT_PATH}/bun`,
  PIP_CACHE_DIR: `${RUNTIME_CACHE_MOUNT_PATH}/pip`,
  PLAYWRIGHT_BROWSERS_PATH: `${RUNTIME_CACHE_MOUNT_PATH}/ms-playwright`,
  ...CARGO_CACHE_ENV(RUNTIME_CACHE_MOUNT_PATH),
};

/**
 * Shared pnpm store for persistent-workspace isolation (BLO-36583).
 *
 * Every var in RUNTIME_CACHE_ENV redirects a *cache* directory. pnpm's
 * content-addressed store is not one: it lives under XDG_DATA_HOME, i.e.
 * `$HOME/.local/share/pnpm`. So it silently followed `HOME` onto the CephFS PVC
 * and minted one full store per workspace — measured 2026-09-25 at 259.87 GiB
 * across 128 stores (96.4% of all per-workspace HOME bytes, against 4.78 GiB of
 * `.rustup` and 1.75 GiB of `.cargo`). Sampling 8 of those stores found 412,557
 * objects collapsing to 59,098 unique — 6.98x duplication, with 7 of the 8
 * holding the same ~58,920 objects — so one shared store serves them all.
 *
 * It must stay on the SAME FILESYSTEM as the checkout. pnpm hardlinks store
 * objects into `node_modules`, and when the configured store is on another
 * device it silently ignores the configuration and falls back to
 * `<mount>/.pnpm-store`. Pointing this at the ephemeral runtime-cache while the
 * workspace lives on the PVC therefore does not work, and would cost the
 * hardlinks if it did; verified against pnpm 12.6.0 through PNPM_HOME,
 * XDG_DATA_HOME, npm_config_store_dir, PNPM_STORE_DIR, `.npmrc store-dir` and a
 * symlink. That fallback is also why a wrong value here degrades safely: the
 * worst case is a shared store at the mount root, never a per-workspace one.
 *
 * Scoped per COMPANY, not fleet-wide. A store is a writable, hardlink-source
 * directory: an object written by one company's agent gets hardlinked into
 * another's `node_modules`, so a shared root would erase the tenancy boundary
 * that `isolationRoot` (`.../k8s-isolation/${companyId}/${agentId}/${key}`)
 * maintains everywhere else in this file. That is not latent — the isolation
 * root already holds two live company UUIDs. The dedup cost is ~nil: the 6.98x
 * duplication measured above is *within* a company, across workspaces
 * converging on the same dependency set.
 *
 * Deliberately NOT derived from the operator-configurable `isolationRoot`. This
 * must stay on the PVC even when an operator repoints that elsewhere, and the
 * cross-device fallback below makes the divergence safe rather than broken.
 *
 * It IS rooted at the data mount, because the mount is the PVC — the two are
 * the same requirement, not competing ones. Hardcoding `/paperclip` here would
 * put the store off-volume under a custom `config.workspaceMountPath`: it would
 * write to the container filesystem and vanish with the pod, and
 * `resolveScopedWritableMounts` would drop it as off-volume and emit no rw
 * mount for it. Same two-address-space defect as `buildPodLogPath`.
 *
 * `PNPM_HOME` is also pnpm's global *bin* directory, so the path is named
 * `pnpm` (not `pnpm-store`) to match pnpm's own layout: bins land in
 * `<root>/<companyId>/`, the store in `<root>/<companyId>/store/v11`.
 *
 * ponytail: one store shared by all of a company's persistent workspaces.
 * `pnpm store prune` run from inside one workspace would evict objects the
 * others still reference (it only sees its own projects); nothing in the fleet
 * runs it today. If that changes, give each *agent* its own store rather than
 * each workspace.
 */
const SHARED_PNPM_STORE_SUBPATH = "instances/default/data/k8s-isolation/pnpm";

/**
 * BLO-32734 Phase 2a. The read-only `data` mount closes cross-tenant WRITE but
 * still grants READ of everything on the volume, because every pod runs as the
 * uid that owns it. An `emptyDir` mounted over the instance root hides the whole
 * tree — every foreign company's `companies/`, `run-logs/`, `projects/` and
 * `k8s-isolation/`, plus `secrets/master.key`, `data/backups/` (DB dumps),
 * `.env`, `config.json` and `db/` — and the run's own subPath binds are
 * re-applied on top of it. The root overlay below now re-exposes NOTHING:
 * PEN-4932 stage 3 dropped the six fleet-wide toolchain dirs, and 3b-iii dropped
 * the git-hooks dir that outlived them. The overlay is rw only so the runtime
 * can create mountpoint dirs inside it for the scoped binds; nothing persists
 * past the pod.
 */
const INSTANCE_ROOT_SUBPATH = "instances/default";
const INSTANCE_OVERLAY_VOLUME_NAME = "instance-overlay";
const INSTANCE_OVERLAY_SIZE_LIMIT = "16Mi";

/**
 * BLO-32734 phase 2b. The PVC ROOT is the server's `node` home: `.ssh`, `.kube`,
 * `.secrets`, `.claude/.credentials.json`, mkcert's CA key under `.local/share`,
 * and every tenant's `wt-*` worktrees. A read-only parent still let every
 * narrowed pod READ all of it, so the root gets an emptyDir as well, and only
 * `ROOT_TOOLCHAIN_SUBPATHS` is re-exposed read-only. Measured 2026-10-21 from a
 * narrowed pod: HOME, XDG_* and CLAUDE_CONFIG_DIR are per-run, and the only root
 * references were PATH (`.local/bin`, `bin`) plus the symlink targets inside
 * those two dirs. PEN-4932 stage 3 dropped all of those and 3b-iii dropped the
 * git-hooks dir, so `ROOT_TOOLCHAIN_SUBPATHS` is now EMPTY and the root overlay
 * hides the PVC root outright. Those PATH entries resolve into the rw overlay,
 * and the binaries behind them are image-resident. Kept as an allowlist rather
 * than collapsed to a bare overlay: the root has ~440 entries and gains new
 * `wt-*` dirs weekly, so a re-add must be an explicit entry, never a denylist
 * exception.
 */
const ROOT_OVERLAY_VOLUME_NAME = "root-overlay";
/** Where `seed-writable-dirs` mounts the `data` volume.
 *
 *  Its own path, and deliberately NOT `dataMountPath`: the seeder's whole job is
 *  to create the `subPath` targets, so it must mount the volume ROOT with no
 *  `subPath` of its own. Mounting a `subPath` is what makes the kubelet create
 *  that directory root:root — the very thing being prevented. Nothing else in
 *  the Pod mounts here, so it cannot collide with `config.workspaceMountPath`
 *  (which `assertSafeAbsolutePath` confines to the operator's own choice) or
 *  shadow an inherited secret mount. */
const SEED_VOLUME_ROOT_MOUNT_PATH = "/mnt/paperclip-data-seed";
/** uid:gid the agent, the `write-prompt` init container and the broker all run
 *  as (`podSecurityContext` below). The seeder runs as 0 precisely so it can
 *  hand the targets to this owner on the server's own claim; on a per-agent
 *  claim only `own-volume-root` is uid 0 and the seeder itself IS this uid. */
const AGENT_UID_GID = "1000:1000";
/** Mode `seed-writable-dirs` creates a target with on a per-agent claim.
 *
 *  `2775`, matching what the server-side pre-creation path inherited from its
 *  parent. `g+w` because the `github-publish-broker` sidecar runs as a
 *  different uid with `runAsGroup: 1000` and reaches these trees by group;
 *  setgid so everything created inside them keeps gid 1000. Passed to `mkdir
 *  -m` rather than applied by `chmod` — see the shape-2 comment, which is where
 *  the CAP_FOWNER constraint that forces this lives. */
const SEED_DIR_MODE = "2775";
// PEN-4932 stage 3. This list used to re-expose the whole fleet-wide toolchain
// off the shared `paperclip-data` volume: `bin`, `tools`, `jre`, `.local/bin`,
// `.bun/bin` and `.cache/puppeteer-browsers`. All six are gone — every binary
// they carried is now image-resident (#3079, #3081), dead, or deliberately
// fetched at use time, each entry triaged by measurement in
// `docs/plans/2026-10-28-pen-4932-per-agent-volumes.md` §3.3-§3.5.
//
// They were removed as the two units §3.7 item 4 measured, never entry by
// entry, because `bin` is a hub of symlinks pointing OUT of itself: `go`,
// `gofmt` and `tinygo` into `tools`, `java` into `jre`, `google-chrome` into
// `.cache/puppeteer-browsers`; and `.local/bin/bunx` into `.bun/bin`. Dropping
// a target without its `bin` entry leaves a dangling symlink; dropping `bin`
// without its targets orphans them. If any of these is ever re-added, re-add
// its whole unit.
//
// What this does NOT do is reduce ceph-csi lock exposure — that is stage 4's
// job, and nothing before it moves the number. Exposure scales with pods ×
// volume, and the ~14 company-, project-, agent- and workspace-scoped subPaths
// still bind `paperclip-data` after this change. Stage 3 is the precondition
// that lets stage 4 swap `dataClaimName` for a per-agent claim, which is where
// blast radius actually falls.
//
// Stage 4a (this change) is not that swap either, and also moves the number by
// zero: it removes the reason the swap could not be made — the narrowing gate's
// requirement that the Job's volume be the server's own — by moving `subPath`
// pre-creation into the `seed-writable-dirs` init container. Stage 4b provisions
// the per-agent claims and sets `dataClaimName` to them.
//
// Stage 3b-iii empties the list: `.local/share/paperclip-git-hooks`, the last
// entry, is gone too, because §3.6's relocation of the PEN-3156 pre-push guard
// INTO the image has landed and been verified in a running pod. Nothing on the
// push path reads the PVC copy any more:
//
//   - `hooksDirectory()` returns `BAKED_HOOKS_DIR` unconditionally (#3126), and
//     the agent `git` is a wrapper that execs the egress runtime, so there is no
//     bare-`git` leg that could still consult the old path;
//   - `PAPERCLIP_GIT_EGRESS_HOOKS_DIR` is a test-only override and is set by
//     nothing in this repo or in the Job manifest.
//
// Measured 2026-10-30 inside a live agent pod on the fleet image (master tip,
// bumped fleet-wide by `docker-agent.yml`): the installed
// `@paperclipai/adapter-utils` returns `BAKED_HOOKS_DIR`, and
// `/usr/local/libexec/paperclip/hooks/pre-push` is present, `root:root 0755`,
// X_OK. That is the property the gate is on — not a tag and not a merge.
//
// The uid-1000 boundary the read-only bind used to provide is NOT dropped, it
// moves to file ownership: the baked dir is `root:root 0755` in the image, so
// the agent uid still cannot rewrite the code the publish broker's credential
// holder executes. Ownership is the stronger form — it holds in the broad-mount
// fallback too, where the read-only bind did not exist at all.
//
// Failure direction, per §3.6 (corrected): an absent or unreachable hook fails
// CLOSED. `buildGitArgv` refuses before injecting `core.hooksPath` when no
// executable `pre-push` is at the resolved dir, so the risk this change carries
// is a fleet-wide push REFUSAL, never a silent unscanned publish. Watch the
// preflight verdict across pods after the server rolls; revert this commit to
// restore the bind. The Helm seed that writes the PVC copy is deliberately left
// in place as that revert path — it is unmounted, not deleted, and removing it
// is a separate change once this has soaked.
//
// Kept as an empty list rather than deleted: `rootMounts` below still needs the
// root overlay, and a future re-add has a home with its own invariants (if any
// entry comes back, re-add its whole symlink unit — see above).
const ROOT_TOOLCHAIN_SUBPATHS: readonly string[] = [];

/**
 * Which shape seeds a Job's `subPath` targets.
 *
 *   `none`       — nothing to seed, so no init container at all.
 *   `self-claim` — one uid-0 container on the SERVER'S OWN claim.
 *   `split`      — uid-0 `own-volume-root` then uid-1000 `seed-writable-dirs`,
 *                  on a claim the server does not hold.
 */
export type SeedShape = "none" | "self-claim" | "split";

/**
 * Picks the seeding shape, and refuses the one combination that would quietly
 * invert a boundary: `split` alongside a read-only `subPath`.
 *
 * `split`'s path-walking container runs as uid 1000 and `mkdir -m 2775`s every
 * target, which is safe only because `readOnlySubPaths` derives to `[]` from an
 * empty `ROOT_TOOLCHAIN_SUBPATHS` above. Re-add an entry there and that
 * container would create a read-only bind as the agent uid and hand it, group
 * writable, to the very writers the bind exists to be protected from. Nothing
 * downstream would notice: the Job starts, the mount is present, and it is
 * simply writable.
 *
 * `self-claim` has no such problem and is deliberately left alone — it creates
 * read-only targets as uid 0 and chowns only the writable ones, so they stay
 * root-owned.
 *
 * Throwing rather than falling back to `self-claim` is the point. The fallback
 * looks safer and is not: seeding a per-agent claim with `self-claim` even once
 * leaves root-owned intermediates that `split` can never create inside
 * afterwards, so a silent downgrade would corrupt the claim for every later
 * run. A build-time failure puts the contradiction in front of whoever
 * re-opened it.
 *
 * Exported and pure because `ROOT_TOOLCHAIN_SUBPATHS` is empty today: no
 * manifest built from real inputs can reach the refusal, and an invariant that
 * only exists in a comment is what this replaces.
 */
export function resolveSeedShape(input: {
  narrowWritableSurface: boolean;
  serverCanPreCreate: boolean;
  seedSubPathCount: number;
  readOnlySubPaths: readonly string[];
}): SeedShape {
  if (!input.narrowWritableSurface || input.seedSubPathCount === 0) return "none";
  if (input.serverCanPreCreate) return "self-claim";
  if (input.readOnlySubPaths.length > 0) {
    throw new Error(
      `seed-writable-dirs: refusing to seed a claim the server does not hold while ` +
        `${input.readOnlySubPaths.length} read-only subPath(s) are declared ` +
        `(${input.readOnlySubPaths.join(", ")}). That shape walks paths as uid 1000 and ` +
        `would create these as the agent uid, making a read-only bind writable by the ` +
        `containers it exists to be read-only for. Re-adding an entry to ` +
        `ROOT_TOOLCHAIN_SUBPATHS has to answer this first — see the comment there.`,
    );
  }
  return "split";
}

/**
 * Is this run opted in to a per-agent workspace volume, and if so, what is its
 * claim called?
 *
 * PEN-4932 stage 4b's gate. Returns `""` when the flag is off, which is what
 * keeps the whole feature a no-op for every agent that has not opted in —
 * `resolveDataClaimName` then falls through to the server's claim exactly as
 * before.
 *
 * ⛔ **DO NOT ENABLE THIS YET — invariant 5 is open and enabling it today
 * breaks every run of the opted-in agent.** The pod log is the pod→server half
 * of the same "one volume, TWO mount points" assumption invariant 1 closed in
 * the server→pod direction, and nothing has closed it. `buildPodLogPath`
 * returns TWO addresses for one file: the container writes `containerLogPath`
 * (rooted at `dataMountPath`), and `execute.ts` TAILS `podLogPath` (rooted at
 * `SELF_POD_DATA_MOUNT_PATH`) to collect the run's entire stdout. On a
 * per-agent claim those are different VOLUMES, so `tailPodLogFile` waits 30 s,
 * throws *"Pod log file never appeared"*, and `stdout` is `""` — the run has no
 * output to parse. The on-disk re-read immediately below it reads the same
 * unreachable path, and `readPodContainerLogTail` is not a fallback: it is a
 * 120-line diagnostic, and the container's own stdout carries no NDJSON anyway
 * (the pipeline ends `| tee <file> | <failFastFilter> > /dev/null`).
 *
 * **Second precondition, formerly a standing CAPACITY price, now a CONFIG READ
 * (PEN-5125 priced it 2026-10-31; PEN-5151 built the reclaimer).** The
 * isolation-workspace reaper walks `k8s-isolation/workspaces/*` through the
 * SERVER's mount, so a tree on this claim is outside it — and the miss is
 * silent by construction: that enumeration is directory-driven, so an
 * unreachable workspace lands in no outcome bucket and the pass still reports
 * `stop_reason="complete"`. What covers a claim the server does not mount is
 * the foreign-claim sweep (`isolation-reclaim-sweep.ts`), which reaches it by
 * launching an executor that DOES mount it, under the same `REAPABLE_LAYOUT`
 * allowlist and the same `classifyIsolationWorkspaceAge` predicate — shared
 * functions, not a second transcription.
 *
 * ⚠️ **So the price is no longer unconditional, but it is not gone: it now
 * tracks a flag.** That sweep is opt-in (`isolationReclaimSweepEnabled`, read
 * at `server/src/index.ts`), because deleting files irreversibly must not be
 * the same act as deploying the code. **In a deployment that does not enable
 * it, nothing reclaims an opted-in agent's tree and the accepted ceiling below
 * applies unchanged: ≈10 GiB/agent/month against a 50 Gi claim already
 * carrying ≈13.2 G, i.e. one opted-in agent fills its own claim in ≈3.7
 * months.** `allowVolumeExpansion` is `true`, so the terminal state is an
 * operator resizing a PVC rather than a run losing data, which is why this was
 * priced rather than refused.
 *
 * **Check the flag, not this comment.** A comment that asserts what is missing
 * goes stale one increment at a time and gives no sign that it has; the flag is
 * readable now and answers the question for the deployment actually in front of
 * you. Grep the deployment's env lists for
 * `PAPERCLIP_ISOLATION_RECLAIM_SWEEP_ENABLED` rather than looking for a values
 * key: unlike `PAPERCLIP_ISOLATION_WORKSPACE_REAPER_ENABLED`
 * (`values.blockcast.yaml:368`), the chart has no first-class key for this one,
 * so an env list is the only place it can be set. As of this writing
 * `values.blockcast.yaml` does not set it.
 *
 * What makes that ceiling checkable instead of remembered is
 * `paperclip_isolation_workspace_reaper_unreachable_agents`, whose agent arm
 * counts exactly this population:
 * `PaperclipIsolationWorkspaceReaperCoverageGap` fires on `!= 0`, so the FIRST
 * opt-in raises it within one sweep and it stays raised — 12-hourly as
 * Blockcast deploys it, 24 h on the code fallback.
 *
 * ⚠️ **That gauge does not go back to `0` when the foreign-claim sweep is
 * enabled, and must not be read as if it did.** It counts agents the MOUNTED
 * sweep cannot reach, which is a property of where the tree lives, not of
 * whether anything reclaimed it — an opted-in agent is unreachable from the
 * server's mount whether or not an executor is sweeping its claim. Whether
 * something reclaimed it is the separate question answered by
 * `paperclip_isolation_reclaim_reclaimed_total` and
 * `paperclip_isolation_reclaim_last_sweep_timestamp_seconds`.
 *
 * ⚠️ **Read the WHOLE `paperclip_isolation_reclaim_*` family at
 * `{dry_run="false"}`, and read the timestamp as liveness, not as coverage.**
 * All five series carry the `dry_run` label and each qualifier fails toward
 * "reclaimed" — the dangerous direction. `reclaimed_total` is the one most
 * likely to be read unqualified and is incremented with
 * `options.dryRun ? result.wouldReclaim : result.reclaimed`
 * (`server/src/services/metrics.ts`), so a dry-run rollout publishes a
 * NON-ZERO reclaimed figure having deleted nothing; `claims_total{outcome="ok"}`
 * counts dry-run drives on the same footing. On the timestamp specifically:
 *
 * - `recordIsolationReclaimSweep` sets that gauge with a `dry_run` label and
 *   sets it UNCONDITIONALLY (`server/src/services/metrics.ts`), so a dry-run
 *   sweep leaves the timestamp fresh having reclaimed zero bytes. That is not
 *   an edge case: `server/src/index.ts` tells the operator to "Enable with
 *   `dryRun` first", so it is the FIRST state a correctly-run rollout is in.
 *   The unlabelled series name matches that sample too.
 * - Even at `{dry_run="false"}`, freshness says the sweep RAN, never that it
 *   drove this claim. `sweepIsolationReclaim` slices to `maxClaimsPerTick` and
 *   rotates, so a fleet larger than one tick is covered across several; and the
 *   timestamp advances on `outcome="failed"` and `"deferred"` sweeps too.
 *
 * NO COUNTER CARRIES CLAIM IDENTITY, so none of them can answer "was THIS
 * claim driven". `paperclip_isolation_reclaim_claims_total` is
 * `Counter<"dry_run" | "outcome">` — a fleet aggregate, where zero increase in
 * `outcome="failed"` and `"deferred"` at `{dry_run="false"}` over the window
 * means every claim the sweep listed was driven. The rotation lives on a
 * DIFFERENT series: `stop_reason` is a label on
 * `paperclip_isolation_reclaim_sweeps_total`, not on `claims_total`, so
 * `claims_total{stop_reason="claims_capped"}` matches nothing — and an empty
 * result there reads as "never capped", i.e. fails toward "every claim was
 * covered", which is the direction this whole block exists to close.
 *
 * The per-claim evidence is therefore a LOG LINE, not a metric:
 * `isolation reclaim drive complete`
 * (`server/src/services/isolation-reclaim-driver.ts`), keyed on `claim`,
 * `agentId`, `dryRun` and `deleted`. (`isolation reclaim execution complete` is
 * the executor-side line and is keyed on `root`, so it identifies the claim no
 * better than the counter does.) With that read: `unreachable_agents != 0`
 * alongside a fresh `{dry_run="false"}` sweep and a `drive complete` line for
 * this claim at `dryRun=false` is *unreachable but reclaimed*; a stale, absent,
 * or dry-run-only timestamp is the standing record that an unreclaimed tree
 * exists, and there opt an agent in only together with an owner for its claim's
 * capacity.
 *
 * ⚠️ A MISSING `drive complete` LINE IS NOT ON ITS OWN THAT STANDING RECORD.
 * A claim with nothing eligible -- every entry still inside `maxAgeDays` by
 * `mtime` (`fresh`) or by `lastUsedAt` (`in_use`), or no named entries at all
 * -- returns at the driver's `nothingEligible` branch, which sits BEFORE that
 * module's only `drive complete` site, while still counting into
 * `claims_total{outcome="ok"}`. So on an ordinary quiet tick a COVERED claim
 * emits no line, and the rule above read backwards would call it skipped.
 *
 * Absence stops being evidence of an unreclaimed tree only where BOTH hold,
 * and neither implies the other:
 *
 * 1. The window holds at least one `isolation reclaim sweep complete` line at
 *    `dryRun=false`, AND every such line in it reads `claimsFailed: 0` and
 *    `claimsDeferred: 0` (`isolation-reclaim-sweep.ts`, one site, on the
 *    completion path). This is a LOG read and deliberately not a counter read:
 *    `recordIsolationReclaimSweep` creates the `claims_total{dry_run, outcome}`
 *    children lazily on a process's first sweep and the scrape adds the pod's
 *    `instance`, so a sweep that failed or deferred on a process's first tick
 *    lands as that series' FIRST SAMPLE, which `increase()` cannot see -- it
 *    reads 0. The control plane turns over ~55 processes a week against a daily
 *    tick, so that is the common case here, not the edge one, and it errs
 *    toward COVERED. The sweep line carries each tick's own `claimsFound`,
 *    `claimsFailed` and `claimsDeferred`, so it is immune to series identity.
 *    Its existence at `dryRun=false` is also the non-vacuity precondition:
 *    under a dry-run-only rollout -- the first state a correct rollout occupies
 *    -- there are no `dryRun=false` sweeps at all and any "nothing failed" read
 *    is zero VACUOUSLY. EVERY line, not their sum: a tick that deferred claims
 *    is a tick this claim may have been the deferred one on, and
 *    `claimsDeferred > 0` is ordinary -- deferral is how the rotation covers a
 *    fleet larger than one tick.
 * 2. The claim is one the sweep LISTS. `listReclaimableClaims` names only
 *    claims belonging to opted-in agents or k8s environments, so a claim left
 *    behind by opting an agent back out -- the remedy immediately below -- is
 *    not listed, produces no line and no `failed`/`deferred` increment, and for
 *    it absence IS the unreclaimed reading.
 *
 * The cheapest remedy there is to opt the agent
 * back out: its FUTURE runs return to the shared claim, where the existing
 * reaper reaches them with its predicate unchanged. ⚠️ It does NOT reclaim
 * anything already written — those bytes stay on the agent's claim, and because
 * the gauge counts opted-in agents rather than bytes, opting out drops the
 * count to zero and leaves them stranded AND uncounted. Opting out is a way to
 * stop the growth, never a way to undo it.
 *
 * ⚠️ That alert is NOT deployed on Blockcast yet: `values.blockcast.yaml` sets
 * `prometheusRule.enabled: false`, and the mirror that deploys it,
 * Blockcast/onprem-k8s#7210, is still open. Until it lands the ceiling is
 * priced against an alarm that cannot sound, so confirm the rule is loaded at
 * `/api/v1/rules` before treating the first opt-in as self-announcing.
 *
 * The gate exists so the swap can land reviewed and inert, exactly as
 * #3153/#3157/#3158 did for the delivery channel. It is deliberately NOT
 * surfaced in `config-schema.ts`: an operator-visible toggle for a path known
 * to fail every run is a trap, and it goes in when invariant 5 closes. See
 * `docs/plans/2026-10-28-pen-4932-per-agent-volumes.md` §4 stage 4b.
 *
 * **Default OFF, and it is a ROLLOUT gate rather than a kill switch**, on the
 * `enableGitHubPublishBroker` precedent above. A per-agent claim is a FRESH,
 * EMPTY volume: the agent's project checkout, worktrees, pnpm store and
 * session state all live on the shared claim and do not travel. The plan
 * accepts that cost (§5 — "a first-run cold `pnpm` install per agent, and
 * worktrees created by one agent no longer visible to another of the same
 * company"), but accepting it one agent at a time is not the same act as
 * accepting it for the whole fleet in one roll, where it would also strand
 * whatever uncommitted work sits in `wt/<companyId>` at that moment. So the
 * flip is per agent, through `adapter_config`, and the fleet-wide default is a
 * later deliberate change rather than a side effect of this one.
 *
 * Read from the MERGED run config, but the key is **pinned to agent
 * provenance** by `AGENT_SCOPE_ONLY_CONFIG_KEYS` in the Paperclip server's
 * heartbeat merge, so an issue-scope `assigneeAdapterOverrides.adapterConfig`
 * carrying it is discarded and logged rather than honoured. Both directions
 * matter and neither is theoretical: turning it ON for an agent that does not
 * run it moves that run onto a fresh, EMPTY volume — a destructive act anyone
 * able to assign an issue could perform once per issue, after which the run
 * completes "successfully" having thrown away its workspace — and turning it
 * OFF for an agent that does puts the broader-privileged single uid-0 seeder
 * shape back into the pod (`selectSeedShape`).
 *
 * That pin is the enforcement point and it does not live here. This function
 * reads whatever the merge produced; do not read the absence of a check here
 * as the absence of the boundary, and do not add a second one — a refusal in
 * the builder would convert a discarded overlay into a per-issue denial of
 * service, which is the trade PEN-5017 explicitly declines.
 */
export function resolveAgentWorkspaceClaimName(input: {
  config: unknown;
  agentId: string | null | undefined;
}): string {
  const config = parseObject(input.config);
  if (!asBoolean(config.enablePerAgentWorkspaceVolume, false)) return "";
  const agentId = (input.agentId ?? "").trim();
  // No id, no per-agent claim. Falling back to the shared claim is the right
  // failure here: the gate asks for "this agent's volume" and there is no
  // agent to key one to, so there is nothing to provision and nothing to name.
  if (!agentId) return "";
  // Throws on an id that cannot be carried as the `paperclip.io/agent-id` label
  // value. Deliberately NOT caught: this is only reachable once an operator has
  // opted the agent in, and silently serving the shared claim instead would
  // make the opt-in look applied while the Job mounted the very volume the
  // opt-in exists to leave.
  return agentWorkspaceClaimName(agentId);
}

/**
 * The claim the Job's `data` volume will mount, by the same precedence
 * `buildJobManifest` applies: an operator/environment-supplied
 * `workspaceVolumeClaim` wins, else this agent's own per-agent claim (PEN-4932
 * stage 4b, absent unless opted in), else the server's own PVC, else none.
 *
 * `workspaceVolumeClaim` stays on top because it is an explicit instruction
 * about *which volume this Job mounts*, and the per-agent claim is a default.
 * An operator who names a claim has already answered the question this gate
 * asks.
 *
 * Exported because `execute.ts` has to answer one question BEFORE it can call
 * `buildJobManifest` — whether the prompt bundle has to travel by Secret — and
 * the answer is a property of this precedence. Re-deriving it there would be a
 * second copy of a rule that is load-bearing for the agent's instructions
 * arriving at all, and the two could drift silently in the permissive
 * direction (execute.ts deciding the server's write is visible when it is not).
 * That now covers the per-agent slot too: `execute.ts` must PROVISION the very
 * claim this resolves, so a third derivation of the name would be a Job
 * mounting a claim nothing created.
 */
export function resolveDataClaimName(input: {
  workspaceVolumeClaim: unknown;
  agentWorkspaceClaimName?: string | null;
  selfPodPvcClaimName: string | null | undefined;
}): string {
  return (
    asString(input.workspaceVolumeClaim, "").trim() ||
    (input.agentWorkspaceClaimName ?? "").trim() ||
    (input.selfPodPvcClaimName ?? "") ||
    ""
  );
}

/**
 * Does the SERVER hold the very volume this Job will mount?
 *
 * This is the identity that `execute.ts`'s *"One volume, TWO mount points"*
 * assumption rests on: the server writes the prompt bundle at
 * `SELF_POD_DATA_MOUNT_PATH` and the pod reads the same relative path at
 * `resolveDataMountPath(config)`. Those are the same BYTES only while they are
 * the same VOLUME, which is exactly this predicate.
 *
 * PEN-4932 names it rather than leaving it inline because it now has two
 * consumers with different jobs: `serverCanPreCreate` (can the server create
 * this Job's `subPath` targets through its own mount) and the prompt-bundle
 * delivery channel (must the bundle travel by Secret instead of by volume).
 * Those are different questions about the same fact, and folding either into
 * the other has already been a defect once — see `serverCanPreCreate`'s own
 * comment on why it is kept apart from `narrowWritableSurface`.
 *
 * The empty case is FALSE by construction: `dataClaimName === ""` means the
 * Job gets an `emptyDir`, which is not the server's volume either, so no
 * server-materialized tree reaches it.
 */
export function serverHoldsJobDataClaim(input: {
  dataClaimName: string;
  selfPodPvcClaimName: string | null | undefined;
}): boolean {
  return input.dataClaimName !== "" && input.dataClaimName === (input.selfPodPvcClaimName ?? "");
}

/**
 * POD address of the prompt-cache root — where `execute.ts` writes the prompt
 * bundle and where the agent container reads it back — or null to let the
 * bundle fall back to its managed server-side default.
 *
 * Every branch returns a path the CONTAINER must be able to resolve, which is
 * why the last one is rooted at `resolveDataMountPath` and not at a literal
 * `/paperclip` — the same correction BLO-32734 applied to the other five
 * isolation roots. That branch is the runtime-descriptor case: config-source
 * isolation always populates `isolation.promptCacheRoot`, but a runtime
 * descriptor may leave it "".
 *
 * PEN-4932 moved this here from `execute.ts`, where it was private. It is not
 * tidying: the `data_claim_foreign` warning below must name the directory that
 * will actually be read, and a second copy of this precedence would be free to
 * drift from the first. The descriptor branch is exactly where a re-derivation
 * goes wrong — `isolation.root` is `dirname(homeRoot)` there, which for a
 * workspace descriptor is `…/k8s-isolation/workspaces/<wsId>`, while the bundle
 * lands under `…/k8s-isolation/<companyId>/<agentId>/<key>`. Those are different
 * trees, and the obvious derivation picks the wrong one.
 */
export function resolvePromptCacheRoot(
  config: Record<string, unknown>,
  ctx: AdapterExecutionContext,
  isolation: JobIsolation,
): string | null {
  const configured = asString(config.promptCacheRoot, "").trim();
  if (configured) return configured;
  if (!isolation.enabled) return null;
  if (isolation.promptCacheRoot) return isolation.promptCacheRoot;
  const safe = (value: string) => sanitizeForK8sPath(value) || "unknown";
  const root = `${resolveDataMountPath(config)}/instances/default/data/k8s-isolation/${safe(ctx.agent.companyId)}/${safe(ctx.agent.id)}/${isolation.key}`;
  return `${root}/prompt-cache`;
}

function sharedPnpmStorePath(rawCompanyId: string, dataMountPath: string): string {
  const companyId = sanitizeForK8sPath(rawCompanyId);
  assertSafePathComponent("companyId", companyId);
  return `${dataMountPath}/${SHARED_PNPM_STORE_SUBPATH}/${companyId}`;
}

/** Where the agent POD reaches the shared data volume. Operator-configurable,
 *  so every path the container addresses on that volume must be built from it
 *  rather than from the `/paperclip` default. Resolved in one place because
 *  several callers need it at different points in the build (`buildEnvVars`,
 *  which runs before the mount is declared; the mount itself; and `execute.ts`,
 *  which needs it to translate the prompt bundle's pod address into the server
 *  address it writes through — BLO-37760). */
export function resolveDataMountPath(config: Record<string, unknown>): string {
  const configured = asString(config.workspaceMountPath, "").trim();
  if (!configured) return "/paperclip";
  assertSafeAbsolutePath("config.workspaceMountPath", configured);
  return configured;
}

type IsolationStorage = "ephemeral" | "persistent";

export type JobIsolation = {
  enabled: boolean;
  mode: "shared" | "run" | "workspace";
  source: "runtime" | "config" | "shared";
  key: string;
  root: string;
  homeRoot: string;
  sessionRoot: string;
  workspaceRoot: string;
  cacheRoot: string;
  tmpRoot: string;
  promptCacheRoot: string;
  storage: {
    workspace: IsolationStorage;
    home: IsolationStorage;
    session: IsolationStorage;
    cache: IsolationStorage;
  };
};

const SHARED_JOB_ISOLATION: JobIsolation = {
  enabled: false,
  mode: "shared",
  source: "shared",
  key: "",
  root: "",
  homeRoot: "",
  sessionRoot: "",
  workspaceRoot: "",
  cacheRoot: "",
  tmpRoot: "",
  promptCacheRoot: "",
  storage: {
    workspace: "persistent",
    home: "persistent",
    session: "persistent",
    cache: "persistent",
  },
};

function readRequiredDescriptorString(raw: Record<string, unknown>, field: string): string {
  const value = asString(raw[field], "").trim();
  if (!value) throw new Error(`runtime isolation descriptor requires ${field}`);
  return value;
}

function readDescriptorStorage(raw: Record<string, unknown>, field: string): IsolationStorage {
  const value = asString(raw[field], "").trim();
  if (value !== "ephemeral" && value !== "persistent") {
    throw new Error(`runtime isolation descriptor has invalid storage.${field}`);
  }
  return value;
}

export function resolveJobIsolation(
  ctx: Pick<AdapterExecutionContext, "runtime" | "agent"> & Partial<Pick<AdapterExecutionContext, "context">>,
  config: Record<string, unknown>,
): JobIsolation {
  const runtimeIsolation = (ctx.runtime as unknown as { isolation?: unknown }).isolation;
  if (runtimeIsolation !== null && runtimeIsolation !== undefined) {
    if (typeof runtimeIsolation !== "object" || Array.isArray(runtimeIsolation)) {
      throw new Error("runtime isolation descriptor must be an object");
    }
    const raw = runtimeIsolation as Record<string, unknown>;
    const mode = asString(raw.isolationMode, "").trim();
    if (mode === "shared") {
      const rawKey = readRequiredDescriptorString(raw, "isolationKey");
      const key = sanitizeForK8sPath(rawKey) || shortHash(rawKey);
      assertSafePathComponent("isolationKey", key);
      // BLO-47526: a shared run used to come back `enabled:false`, which kept
      // HOME at the data mount root and so kept the WHOLE PVC mounted rw — the
      // server-read `/paperclip/.mcp.json` and every company's instruction
      // bundles were writable from it. The server's default exit for any run
      // without an isolated workspace is this branch, so it is the common case,
      // not an edge. Give it agent-scoped persistent roots for HOME, session and
      // prompt-cache so `narrowWritableSurface` holds; unlike the config-isolated
      // path below, caches and TMPDIR stay on /runtime-cache. The key is already
      // agent-scoped (`agent-shared:<agentId>`), so HOME and session state stay
      // per agent. The checkout is NOT moved: a shared run keeps working in the
      // shared workspace it was handed, which becomes one of its rw mounts.
      const dataMountPath = resolveDataMountPath(config);
      const companyId = sanitizeForK8sPath(ctx.agent.companyId);
      const agentId = sanitizeForK8sPath(ctx.agent.id);
      assertSafePathComponent("companyId", companyId);
      assertSafePathComponent("agentId", agentId);
      const root = `${dataMountPath}/instances/default/data/k8s-isolation/${companyId}/${agentId}/${key}`;
      const handedCwd =
        asString(parseObject(ctx.context?.paperclipWorkspace).cwd, "").trim() || asString(config.cwd, "").trim();
      // The data root itself would re-open the whole volume; fall back to a private dir.
      const workspaceRoot =
        handedCwd && path.posix.isAbsolute(handedCwd) && path.posix.normalize(handedCwd) !== dataMountPath
          ? handedCwd
          : `${root}/workspace`;
      return {
        enabled: true,
        mode: "shared",
        source: "runtime",
        key,
        root,
        homeRoot: `${root}/home`,
        sessionRoot: `${root}/home`,
        workspaceRoot,
        // Build caches stay on the per-pod emptyDir as before BLO-47526 and as
        // in run mode; TMPDIR joins them, as in opencode_k8s shared mode. Under
        // `${root}` nothing pruned cache/ and tmp/: about 24 GB/day on CephFS,
        // mostly go-build/gomod/cargo-target, filled cephfs_data on 2026-12-20
        // (prod DNS outage).
        cacheRoot: RUNTIME_CACHE_MOUNT_PATH,
        tmpRoot: `${RUNTIME_CACHE_MOUNT_PATH}/tmp`,
        promptCacheRoot: `${root}/prompt-cache`,
        storage: { ...SHARED_JOB_ISOLATION.storage, cache: "ephemeral" },
      };
    }
    if (mode !== "run" && mode !== "workspace") {
      throw new Error(`runtime isolation descriptor has invalid isolationMode: ${mode || "<missing>"}`);
    }
    const rawKey = readRequiredDescriptorString(raw, "isolationKey");
    const key = sanitizeForK8sPath(rawKey) || shortHash(rawKey);
    assertSafePathComponent("isolationKey", key);
    const storage = parseObject(raw.storage);
    const workspaceRoot = readRequiredDescriptorString(raw, "workspaceRoot");
    const homeRoot = readRequiredDescriptorString(raw, "homeRoot");
    const sessionRoot = readRequiredDescriptorString(raw, "sessionRoot");
    const cacheRoot = readRequiredDescriptorString(raw, "cacheRoot");
    const tmpRoot = readRequiredDescriptorString(raw, "tmpRoot");
    for (const [field, value] of Object.entries({ workspaceRoot, homeRoot, sessionRoot, cacheRoot, tmpRoot })) {
      if (!path.posix.isAbsolute(value)) throw new Error(`runtime isolation descriptor ${field} must be absolute`);
    }
    return {
      enabled: true,
      mode,
      source: "runtime",
      key,
      root: path.posix.dirname(homeRoot),
      homeRoot,
      sessionRoot,
      workspaceRoot,
      cacheRoot,
      tmpRoot,
      promptCacheRoot: "",
      storage: {
        workspace: readDescriptorStorage(storage, "workspace"),
        home: readDescriptorStorage(storage, "home"),
        session: readDescriptorStorage(storage, "session"),
        cache: readDescriptorStorage(storage, "cache"),
      },
    };
  }

  const mode = asString(config.isolationMode, "shared").trim().toLowerCase();
  const enabled = mode === "isolated" || mode === "isolate";
  if (!enabled) return SHARED_JOB_ISOLATION;

  const rawKey = asString(config.isolationKey, "").trim();
  if (!rawKey) throw new Error("isolationMode=isolated requires isolationKey");
  const key = sanitizeForK8sPath(rawKey) || shortHash(rawKey);
  assertSafePathComponent("isolationKey", key);
  const companyId = sanitizeForK8sPath(ctx.agent.companyId);
  const agentId = sanitizeForK8sPath(ctx.agent.id);
  assertSafePathComponent("companyId", companyId);
  assertSafePathComponent("agentId", agentId);
  // Rooted at the data mount, not at a hardcoded `/paperclip`. Every one of the
  // roots below is a POD address: the init container `mkdir -p`s them, `HOME`
  // and `workingDir` point at them, and `resolveLinkedWorktreeCommonDir`
  // translates `workspaceRoot` pod->server to read through it. Under a custom
  // `config.workspaceMountPath`, `/paperclip` is not a mount in that pod at all,
  // so a hardcoded default puts the agent's home and checkout on the container
  // filesystem — they vanish at pod exit, and `resolveScopedWritableMounts`
  // drops them as off-volume. Same two-address-space defect as `buildPodLogPath`
  // and `sharedPnpmStorePath`. An operator who sets `isolationRoot` explicitly
  // owns the result; the off-volume warning below is what surfaces a bad one.
  const dataMountPath = resolveDataMountPath(config);
  const root = asString(config.isolationRoot, "").trim() || `${dataMountPath}/instances/default/data/k8s-isolation/${companyId}/${agentId}/${key}`;
  const homeRoot = asString(config.homeRoot, "").trim() || `${root}/home`;
  const sessionRoot = asString(config.sessionRoot, "").trim() || homeRoot;
  const workspaceRoot = asString(config.workspaceRoot, "").trim() || `${root}/workspace`;
  const cacheRoot = asString(config.cacheRoot, "").trim() || `${root}/cache`;
  const tmpRoot = asString(config.tmpRoot, "").trim() || `${root}/tmp`;
  const promptCacheRoot = asString(config.promptCacheRoot, "").trim() || `${root}/prompt-cache`;
  return {
    enabled,
    mode: "workspace",
    source: "config",
    key,
    root,
    homeRoot,
    sessionRoot,
    workspaceRoot,
    cacheRoot,
    tmpRoot,
    promptCacheRoot,
    storage: {
      workspace: "persistent",
      home: "persistent",
      session: "persistent",
      cache: "persistent",
    },
  };
}

function encodeClaudeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

function resolveClaudeConfigDir(config: Record<string, unknown>, selfPod: SelfPodInfo): string {
  const envConfig = parseObject(config.env);
  const configured = asString(envConfig.CLAUDE_CONFIG_DIR, "").trim();
  if (configured) return configured;
  const inherited = asString(selfPod.inheritedEnv.CLAUDE_CONFIG_DIR, "").trim();
  if (inherited) return inherited;
  return "/paperclip/.claude";
}

function resolveResumableClaudeSessionId(input: {
  requestedSessionId: string;
  requestedModel: string;
  sessionModel: string;
  workingDir: string;
  config: Record<string, unknown>;
  selfPod: SelfPodInfo;
  claudeConfigDir?: string | null;
  serverHoldsDataClaim: boolean;
}): string {
  const sessionId = input.requestedSessionId.trim();
  if (!sessionId) return "";
  // PEN-4932 invariant 7 (PEN-5189). The `existsSync` below runs in the SERVER
  // process, against a path that for an isolated run is a POD address: the call
  // site passes `${isolation.sessionRoot}/.claude`, and `isolation.sessionRoot`
  // is rooted at `resolveDataMountPath(config)` — the pod's mount. The
  // transcript it stats is written by claude-code IN THE POD. Those are the same
  // bytes only while the two mounts are the same VOLUME, which is exactly
  // `serverHoldsJobDataClaim` — the same identity invariant 1's prompt-bundle
  // channel rests on, asked here about a different artifact.
  //
  // THE FAILURE IS A FALSE POSITIVE, which is what makes it dangerous. The
  // opt-in migrates nothing, so an opted-in agent's old transcripts stay at the
  // byte-identical path on the SERVER's volume (measured 2026-11-01: 72 files,
  // 105 MB for one agent), and `encodeClaudeCwd(workingDir)` does not change
  // across the swap — the cwd is derived from the project path, not the claim.
  // So the server keeps answering "resume" for a transcript the pod cannot open.
  //
  // That one boolean then suppresses FOUR separate things, every one of them
  // justified in source by "it is already in the session" — the `--resume`
  // target, the bootstrap prompt, the WHOLE main prompt template
  // (`shouldUseResumeDeltaPrompt` collapses it to the wake delta), and
  // `--append-system-prompt-file`. The premise is false the moment the pod
  // cannot read the transcript, so the pod gets none of them — and the Job still
  // succeeds and still emits complete parseable stdout, so the run looks normal
  // while the agent ran with no prompt, no bootstrap and no instructions.
  //
  // ⛔ Do NOT "fix" this by translating the path to a server address, the way
  // `serverRootDir` does for the prompt bundle. That is sound THERE because one
  // volume is reachable from both processes at two roots. Here the pod's volume
  // is not reachable from the server at ANY path — the problem is a different
  // VOLUME, not a different root — so a translation would turn a wrong answer
  // into a confidently wrong one. Same reason PEN-4932 §2 refused a shared
  // read-only tooling claim and PEN-5120 refused `run-logs` as a server subPath.
  //
  // Refusing to resume costs an opted-in agent its session continuity, which is
  // strictly better than silently withholding all four. Moving the existence
  // check into the pod is the eventual shape, and the four suppressions have to
  // move with it.
  //
  // INERT TODAY: every agent resolves `dataClaimName` to the server's own PVC,
  // so this is true fleet-wide and resume behaviour is unchanged.
  if (!input.serverHoldsDataClaim) return "";
  const requestedModel = input.requestedModel.trim();
  if (requestedModel && input.sessionModel.trim() !== requestedModel) return "";
  const sessionFile = path.join(
    input.claudeConfigDir || resolveClaudeConfigDir(input.config, input.selfPod),
    "projects",
    encodeClaudeCwd(input.workingDir),
    `${sessionId}.jsonl`,
  );
  return existsSync(sessionFile) ? sessionId : "";
}
const RUNTIME_PROMPT_TOKEN = "PAPERCLIP_RUNTIME_PROMPT_TOKEN";
const DOWNLOAD_RUNTIME_PROMPT = `
const { createWriteStream, existsSync, rmSync, writeFileSync, copyFileSync } = require("node:fs");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setTimeout: delay } = require("node:timers/promises");
async function download() {
  const maxBytes = 16 * 1024 * 1024;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(process.env.PAPERCLIP_RUNTIME_PROMPT_URL, {
        headers: { Authorization: "Bearer " + process.env.PAPERCLIP_RUNTIME_PROMPT_TOKEN },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status !== 200 || !response.body || !response.headers.get("content-type")?.startsWith("text/plain")) {
        await response.body?.cancel();
        if (response.status < 500 && response.status !== 429) process.exitCode = 1;
        else throw new Error("Prompt endpoint temporarily unavailable");
        return;
      }
      const contentLength = Number(response.headers.get("content-length") || 0);
      if (contentLength > maxBytes) throw new Error("Prompt response exceeds the runtime limit");
      let bytes = 0;
      const bounded = new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          callback(bytes > maxBytes ? new Error("Prompt response exceeds the runtime limit") : null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), bounded, createWriteStream("/tmp/prompt/prompt.txt", { mode: 0o600 }));
      if (process.env.MCP_CONFIG) writeFileSync("/tmp/prompt/mcp.json", process.env.MCP_CONFIG, { mode: 0o600 });
      if (existsSync("/tmp/mcp-secret/mcp.json")) copyFileSync("/tmp/mcp-secret/mcp.json", "/tmp/prompt/mcp.json");
      return;
    } catch {
      rmSync("/tmp/prompt/prompt.txt", { force: true });
      if (attempt < 2) await delay(1000 * (attempt + 1));
    }
  }
  process.exitCode = 1;
}
void download();
`;


// Inline prompt assembly — these functions are not yet in the published adapter-utils
function joinPromptSections(sections: string[], separator = "\n\n"): string {
  return sections.filter((s) => s.trim().length > 0).join(separator);
}

/** Shed an oversize wake payload down to something `execve` will accept.
 *
 *  The server caps every large term it builds (comment bodies 8 x 4_000 chars,
 *  continuation summary 4_000, child summaries 20) — but passes each comment's
 *  `metadata` and `presentation` through raw, and the comment-metadata schema
 *  permits 20 sections x 50 rows x 4_000 chars (~4 MB, 30x this ceiling). So
 *  the reachable maximum is unbounded by anything upstream even though the
 *  measured maximum is ~10 KB (BLO-37287, AC1).
 *
 *  Sheds rather than truncates: a sliced JSON string is unparseable, which
 *  would lose the whole payload instead of the largest part of it. Both tiers
 *  set the existing `truncated`/`fallbackFetchNeeded` contract, which the agent
 *  skill already documents as "fetch the thread from the API", so no wake
 *  context is silently dropped (AC3). */
function shedOversizeWakePayload(wake: Record<string, unknown>): string {
  const flags = { truncated: true, fallbackFetchNeeded: true, payloadShed: true };
  const comments = Array.isArray(wake.comments) ? wake.comments : [];

  // Tier 1: drop only the two uncapped passthrough fields. Everything the
  // server already bounded — including every comment body — survives.
  const tier1 = JSON.stringify({
    ...wake,
    ...flags,
    comments: comments.map((c) =>
      c && typeof c === "object" ? { ...(c as Record<string, unknown>), metadata: null, presentation: null } : c,
    ),
  });
  if (Buffer.byteLength(tier1, "utf8") <= WAKE_PAYLOAD_MAX_VALUE_BYTES) return tier1;

  // Tier 2: routing identifiers only. Every string is bounded HERE rather than
  // trusted from upstream, so this tier cannot exceed the budget no matter what
  // the server sent — that is what makes the PodSpec invariant total.
  const cap = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : null);
  const issue = wake.issue && typeof wake.issue === "object" ? (wake.issue as Record<string, unknown>) : null;
  return JSON.stringify({
    ...flags,
    reason: cap(wake.reason, 200),
    issue: issue
      ? { id: cap(issue.id, 64), identifier: cap(issue.identifier, 64), title: cap(issue.title, 240) }
      : null,
    commentIds: (Array.isArray(wake.commentIds) ? wake.commentIds : [])
      .filter((v): v is string => typeof v === "string")
      .slice(0, 8)
      .map((v) => v.slice(0, 64)),
    latestCommentId: cap(wake.latestCommentId, 64),
  });
}

/** Reduce one oversize literal env value to something `execve` will accept,
 *  or null when this function cannot do it safely.
 *
 *  Every value here is a `NAME=value` string the kernel caps at
 *  MAX_ARG_STRLEN; over it, `execve` fails E2BIG and the pod dies before any
 *  model turn, so the run cannot report its own breakage and mislabels as
 *  `k8s_pod_schedule_failed` (BLO-33503). BLO-36854 fixed that for the prompt
 *  and BLO-37287 for the wake payload, one variable at a time — BLO-37868 is
 *  the third instance, so this is placed at the shared choke point instead
 *  (`buildEnvVars`), where it covers the unbounded literal nobody has noticed
 *  yet as well as the three that are known.
 *
 *  Byte-truncation is not an option: a sliced JSON string is unparseable, so
 *  it would lose the whole value rather than the largest part of it. But the
 *  oversize literals in practice — PAPERCLIP_WORKSPACES_JSON,
 *  _RUNTIME_SERVICE_INTENTS_JSON, _RUNTIME_SERVICES_JSON — are all
 *  JSON.stringify of an array, and the longest array PREFIX that fits is
 *  valid, same-shaped and parseable by a consumer that never learns it was
 *  reduced. Anything not a JSON array returns null and is handled by the
 *  caller; the caller marks either outcome. */
function shedOversizeLiteralEnvValue(value: string, budget: number): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  // ponytail: re-stringifies per pop — O(n^2) in element count. These arrays
  // are a handful of elements whose SIZE is what overflows, not their count;
  // switch to a binary search over the prefix length if that ever inverts.
  const items = [...parsed];
  while (items.length > 0) {
    const json = JSON.stringify(items);
    if (Buffer.byteLength(json, "utf8") <= budget) return json;
    items.pop();
  }
  // Even one element overflows the budget (a single 200 KiB `cwd` does it).
  // `[]` keeps consumers that iterate from throwing; the marker carries why.
  // Checked like every other value here: at budget 1 (a 131_069-char name)
  // even `[]` overflows, and null hands it to the caller's `""`, which fits.
  return Buffer.byteLength("[]", "utf8") <= budget ? "[]" : null;
}

/** The choke-point guard. Returns a value whose `NAME=value` string is under
 *  the kernel ceiling, recording in `shedBytes` when it had to reduce one.
 *
 *  A no-op for every normally-sized variable, which is all of them today:
 *  the largest observed on a live pod is ~1 KB against a ~131 KB budget
 *  (BLO-37868 AC1). It exists because the UPSTREAM is unbounded, not because
 *  the measurement is close — `project_workspaces.cwd/repo_url/repo_ref` are
 *  unbounded `text` columns and the row count per project has no cap, so the
 *  emitted length is bounded by nothing. Same disposition as BLO-37287.
 *
 *  Note this deliberately does NOT guard the secretKeyRef branch. A
 *  Secret-backed env var is still resolved into the container environment and
 *  still becomes an execve `NAME=value` string, so it is capped identically —
 *  but shedding a credential would break auth silently, which is worse than
 *  the crash. Sensitive values are credentials, which are bounded in practice.
 *  The prompt path dodges the ceiling by being a Secret-backed FILE, not env. */
function boundLiteralEnvValue(name: string, value: string, shedBytes: Record<string, number>): string | null {
  const budget = literalEnvValueBudget(name);
  const bytes = Buffer.byteLength(value ?? "", "utf8");
  if (bytes <= budget) return value;
  shedBytes[name] = bytes;
  // The NAME alone spends the whole budget: no value, not even "", can make
  // this string fit, so the variable cannot be emitted at all. Returning null
  // drops it — the only case where the invariant costs the variable itself,
  // and the marker still records it.
  if (budget <= 0) return null;
  return shedOversizeLiteralEnvValue(value, budget) ?? "";
}

/**
 * Drop an `executionWorkspace` that conveys nothing, so an all-empty patch
 * does not become a wake payload.
 *
 * PEN-5336: the server attaches the execution-workspace patch UNCONDITIONALLY
 * (`heartbeat.ts`, `buildPaperclipWakeExecutionWorkspacePatch`) because
 * `warnings` is a live array that later code still pushes onto -- the object
 * has to exist for those late entries to have anywhere to arrive. On a pure
 * timer heartbeat nothing ever arrives, so the payload stays
 * `{"executionWorkspace":{"branchName":null,"warnings":[]}}`.
 *
 * The SHARED normalizer discards that shape, so adapters using adapter-utils
 * see no payload. This package does NOT use it -- it keeps a local
 * `stringifyPaperclipWakePayload`, whose only emptiness test is `=== "{}"`,
 * which that shape does not match. Without this strip every claude_k8s pod,
 * including every timer heartbeat that previously had no wake key at all,
 * gets a `PAPERCLIP_WAKE_PAYLOAD_JSON` saying nothing -- and `SKILL.md` tells
 * agents to inspect that variable FIRST when it is present and to read it as
 * a comment wake. The prompt is unaffected (the local renderer emits "" for
 * this shape); the cost is a misleading read on every run.
 *
 * Deciding this at SERIALISATION time rather than at attach time is what
 * keeps the live-array reasoning intact: by the time this runs, dispatch has
 * happened and every late warning is already in the array.
 *
 * Deliberately STRICTER than the shared normalizer, which keys only on
 * `branchName`/`warnings` and drops every other key. A future field on this
 * patch would be invisible to that test, and this package passes the payload
 * through RAW -- so an unrecognised key with a value keeps the workspace here
 * rather than being silently eaten.
 */
function wakePayloadWithoutEmptyExecutionWorkspace(wake: Record<string, unknown>): Record<string, unknown> {
  const workspace = wake.executionWorkspace;
  if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) return wake;
  const entries = Object.entries(workspace as Record<string, unknown>);
  const conveysSomething = entries.some(([key, value]) => {
    if (key === "warnings") return readWakeExecutionWorkspaceWarnings(wake).length > 0;
    if (key === "branchName") {
      return (
        typeof value === "string" &&
        value.replace(/[\u0000-\u001f\u007f]/g, "").trim().length > 0
      );
    }
    // Any other key: keep the workspace unless the value is plainly absent.
    return value !== null && value !== undefined;
  });
  if (conveysSomething) return wake;
  const { executionWorkspace: _dropped, ...rest } = wake;
  return rest;
}

function stringifyPaperclipWakePayload(wake: unknown): string | null {
  if (!wake || typeof wake !== "object") return null;
  try {
    const payload = wakePayloadWithoutEmptyExecutionWorkspace(wake as Record<string, unknown>);
    const json = JSON.stringify(payload);
    if (json === "{}") return null;
    if (Buffer.byteLength(json, "utf8") <= WAKE_PAYLOAD_MAX_VALUE_BYTES) return json;
    return shedOversizeWakePayload(payload);
  } catch {
    return null;
  }
}

/** Per-warning character cap, mirroring the shared normalizer's bound. */
const WAKE_WORKSPACE_WARNING_MAX_CHARS = 2000;
/** How many workspace warnings are rendered before truncation. */
const WAKE_WORKSPACE_WARNING_MAX_COUNT = 10;

/**
 * Pull the execution-workspace warnings off a raw wake payload.
 *
 * PEN-5336: this path reads `context.paperclipWake` RAW. This package keeps
 * local copies of both the renderer and `stringifyPaperclipWakePayload`, so
 * nothing here goes through adapter-utils' `normalizePaperclipWakePayload` and
 * its control-character strip never runs. The strip therefore has to be
 * repeated here: a warning lands verbatim in the prompt, and a newline inside
 * one would forge a prompt line.
 */
function readWakeExecutionWorkspaceWarnings(wake: Record<string, unknown>): string[] {
  const workspace = wake.executionWorkspace;
  if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) return [];
  const raw = (workspace as Record<string, unknown>).warnings;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) =>
      typeof entry === "string"
        ? entry.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, WAKE_WORKSPACE_WARNING_MAX_CHARS)
        : "",
    )
    .filter(Boolean)
    .slice(0, WAKE_WORKSPACE_WARNING_MAX_COUNT);
}

/**
 * Does this wake payload carry content that justifies a RESUME DELTA -- i.e.
 * replacing the whole heartbeat prompt with just the new material because the
 * session is being resumed?
 *
 * ⚠️ This used to be spelled `wakePrompt.length > 0`, and PEN-5336 made that
 * spelling wrong: execution-workspace warnings now render into that string and
 * are frequently the ONLY thing in it, so the string test would suppress the
 * entire heartbeat prompt on any resumed run whose only news was "you are
 * sharing a checkout". A warning is extra context to render, not a delta.
 *
 * Returns exactly what `renderPaperclipWakePrompt(...).length > 0` returned
 * before warnings existed: reason, or at least one non-empty comment body.
 */
function wakeHasResumeDeltaContent(wake: unknown): boolean {
  if (!wake || typeof wake !== "object") return false;
  const w = wake as Record<string, unknown>;
  if (typeof w.reason === "string" && w.reason.trim().length > 0) return true;
  const comments = Array.isArray(w.comments) ? w.comments : [];
  return comments.some(
    (c) =>
      typeof c === "object" &&
      c !== null &&
      typeof (c as Record<string, unknown>).body === "string" &&
      ((c as Record<string, unknown>).body as string).trim().length > 0,
  );
}

/**
 * claude-k8s keeps a LOCAL, minimal wake renderer rather than calling
 * `renderPaperclipWakePrompt` from adapter-utils. It covers the wake reason,
 * the comment bodies, and (PEN-5336) execution-workspace warnings.
 *
 * ⚠️ It does NOT cover the rest of the shared renderer's output (issue status,
 * blockers, the branch pin, the planning directive). That divergence predates
 * PEN-5336 and is not fixed here -- closing it changes every claude_k8s prompt
 * in the fleet and wants its own change. What is fixed here is the one field
 * whose absence meant a warning written for the agent reached no prompt at all.
 */
function renderPaperclipWakePrompt(wake: unknown, _opts?: { resumedSession?: boolean }): string {
  if (!wake || typeof wake !== "object") return "";
  const w = wake as Record<string, unknown>;
  const reason = typeof w.reason === "string" ? w.reason.trim() : "";
  const comments = Array.isArray(w.comments) ? w.comments : [];
  // PEN-5336: warnings alone must produce a prompt. An unscoped wake carries no
  // reason and no comments, and that is exactly the shape a shared-checkout
  // contention warning arrives on -- gating the whole render on reason/comments
  // would drop it again.
  const workspaceWarnings = readWakeExecutionWorkspaceWarnings(w);
  if (!reason && comments.length === 0 && workspaceWarnings.length === 0) return "";
  const parts: string[] = [];
  if (reason) parts.push(`Wake reason: ${reason}`);
  for (const c of comments) {
    if (typeof c === "object" && c !== null) {
      const comment = c as Record<string, unknown>;
      const body = typeof comment.body === "string" ? comment.body.trim() : "";
      if (body) parts.push(`Comment: ${body}`);
    }
  }
  for (const warning of workspaceWarnings) {
    parts.push(`Execution workspace warning: ${warning}`);
  }
  return parts.join("\n\n");
}
import type { SelfPodInfo } from "./k8s-client.js";

/**
 * Parse a config value that may be either a JSON object or multiline
 * `key=value` text (one pair per line).  This fixes the config-hint
 * parity issue where textarea hints promise `key=value` per line but
 * `parseObject` only handles JSON.
 */
function parseKeyValueConfig(raw: unknown): Record<string, string> {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    // Already an object (JSON was parsed upstream)
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string") result[k] = v;
    }
    return result;
  }
  if (typeof raw !== "string" || !raw.trim()) return {};
  // Try JSON parse first
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") result[k] = v;
      }
      return result;
    }
  } catch {
    // Not JSON — fall through to key=value parsing
  }
  // Parse key=value lines
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}

const SUPPORTED_PENSTOCK_PROVIDERS = new Set(["anthropic", "openai"]);
const PONYTAIL_MODES = new Set(["off", "lite", "full", "ultra"]);

export function validatePenstockProvider(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("PENSTOCK_PROVIDER must be anthropic or openai");
  }
  const value = raw.trim().toLowerCase();
  if (!SUPPORTED_PENSTOCK_PROVIDERS.has(value)) {
    throw new Error("PENSTOCK_PROVIDER must be anthropic or openai");
  }
  return value;
}

/**
 * Resolve a command that is inserted into the Job shell. The value is an
 * executable path/name, not a shell fragment: accepting whitespace or shell
 * syntax here would turn an agent config field into command injection.
 */
export function validateAgentCommand(raw: unknown, fallback = "claude"): string {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") throw new Error("agentCommand must name one executable");
  const value = raw.trim();
  if (!value) throw new Error("agentCommand must name one executable");
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) {
    throw new Error("agentCommand must name one executable without arguments or shell metacharacters");
  }
  return value;
}

/** Validate a filesystem path used to load a Ponytail plugin. */
export function validatePonytailPluginPath(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw new Error("ponytailPluginPath must be an absolute path");
  const value = raw.trim();
  if (!value || !path.posix.isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("ponytailPluginPath must be an absolute path without control characters");
  }
  return value;
}

/** Validate the non-secret Ponytail intensity preference. */
export function validatePonytailDefaultMode(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw new Error("ponytailDefaultMode must be off, lite, full, or ultra");
  const value = raw.trim().toLowerCase();
  if (!PONYTAIL_MODES.has(value)) {
    throw new Error("ponytailDefaultMode must be off, lite, full, or ultra");
  }
  return value;
}

function hasExplicitEnvName(
  name: string,
  envConfig: Record<string, unknown>,
  inheritedEnv: Record<string, string>,
  inheritedEnvValueFrom: k8s.V1EnvVar[],
): boolean {
  return Object.prototype.hasOwnProperty.call(envConfig, name) ||
    Object.prototype.hasOwnProperty.call(inheritedEnv, name) ||
    inheritedEnvValueFrom.some((entry) => entry.name === name);
}

export interface JobBuildInput {
  ctx: AdapterExecutionContext;
  selfPod: SelfPodInfo;
  /** Prepared prompt bundle (skills + instructions). When provided, --add-dir and --append-system-prompt-file use bundle paths. */
  promptBundle?: ClaudePromptBundle | null;
  /**
   * The bundle projected for Secret delivery, or null/absent to leave the
   * bundle travelling over the data volume.
   *
   * `execute.ts` builds this — it is async I/O over the skill trees and this
   * builder is synchronous — and supplies it exactly when
   * `serverHoldsJobDataClaim` is false. Supplying it when the server DOES hold
   * the claim is harmless but pointless: the pod can already read the bytes.
   */
  promptBundleProjection?: PromptBundleSecretProjection | null;
  /**
   * Skill-farm links the projection deliberately does NOT carry — image-path
   * skills, whose bytes the pod already has from its own image.
   *
   * They still need their `.claude/skills/<runtimeName>` link rebuilt in-pod:
   * `prepareClaudePromptBundle` writes that link into the SERVER'S volume, so on
   * a foreign claim the pod never sees it and the skill is unreachable even
   * though the bytes are present. Supplied by `execute.ts` as the exact
   * complement of the projection, both sides keyed off `skillSourceNeedsProjection`.
   */
  promptBundleSkillLinks?: readonly PromptBundleSkillLink[] | null;
  /** Private run prompt staged by the Paperclip host before this Job is created. */
  runtimePromptPath?: string;
}

/** When the prompt exceeds the env-var size limit, the manifest uses a
 *  Secret-backed volume instead of the init container's PROMPT_CONTENT env.
 *  The caller must create this Secret before the Job and clean it up after. */
export interface PromptSecret {
  name: string;
  namespace: string;
  data: Record<string, string>;
}

/** Non-null when one or more env vars matched the sensitive-name pattern
 *  (see isSensitiveEnvName). Their values are moved out of the Job's
 *  env[].value into this Secret and referenced via secretKeyRef instead, so
 *  a read-only `GET Pod` on the Job never returns them (BLO-17980/BLO-17973).
 *  Same lifecycle as promptSecret: the caller creates it before the Job and
 *  cleans it up after. */
export interface EnvSecret {
  name: string;
  namespace: string;
  data: Record<string, string>;
}

/** Non-null whenever a merged mcp.json is shipped to the pod. mcp.json
 *  commonly embeds MCP server credentials (e.g. an `Authorization: Bearer
 *  ...` header for an HTTP-transport server, or stdio server env) supplied
 *  via adapterConfig.mcpServers — unlike the name-based EnvSecret routing,
 *  there is no single env-var name to key off, so mcp.json is always
 *  staged as a Secret-backed volume instead of the init container's
 *  MCP_CONFIG env, regardless of size (BLO-17980/BLO-17973). Same
 *  lifecycle as promptSecret: the caller creates it before the Job and
 *  cleans it up after. */
export interface McpConfigSecret {
  name: string;
  namespace: string;
  data: Record<string, string>;
}

/** Non-null whenever the server carried shared-doc bodies for this run.
 *  The documents an agent's AGENTS.md tells it to read cannot reach a
 *  run-isolated pod as a path — the execution workspace is deliberately not
 *  in that pod's mount set — so the bodies are staged as a Secret volume and
 *  projected back to their repo-relative layout (PEN-3329). Not credential
 *  material; a Secret is used for the same reason mcp.json is, namely that it
 *  is the one delivery channel here that is bounded, cleaned up with the run,
 *  and independent of which host paths the pod happens to mount. Same
 *  lifecycle as promptSecret: the caller creates it before the Job and cleans
 *  it up after. */
export interface SharedDocsSecret {
  name: string;
  namespace: string;
  data: Record<string, string>;
}

/**
 * The per-run Secret carrying the prompt bundle (PEN-4932 stage 4b, invariant 1).
 *
 * Same lifecycle as `promptSecret` and `sharedDocsSecret`: the caller creates it
 * before the Job and deletes it on every terminal path. Non-null only when the
 * bundle cannot reach the pod through the data volume — see
 * `serverHoldsJobDataClaim`.
 *
 * ⚠️ TWO maps, and BOTH must be written. `stringData` carries the files whose
 * bytes are valid UTF-8; `data` carries base64 for the ones that are not (a
 * skill tree may ship a PNG or a font). `createOrAdoptRunSecret` takes a single
 * record and writes it to `stringData` alone — reaching for that signature here
 * by analogy with `sharedDocsSecret`, which is text-only, would silently drop
 * every binary file while `items[]` still projected its key, giving the pod a
 * Secret volume that cannot mount. The split is deliberate so that omission is
 * a type error rather than a quiet one.
 */
export interface PromptBundleSecret {
  name: string;
  namespace: string;
  /** Valid-UTF-8 files, written to the Secret's `stringData`. */
  stringData: Record<string, string>;
  /** Non-UTF-8 files, already base64-encoded, written to the Secret's `data`. */
  base64Data: Record<string, string>;
}

/**
 * Env var name patterns that must never carry a literal Job-pod value.
 * Matches anywhere in the name, case-insensitive. A false-positive match
 * only costs an extra secretKeyRef indirection; a false negative is the
 * exact defect BLO-17980/BLO-17973 report (credential material readable
 * via a plain `GET Pod` through the read-only Kubernetes MCP), so this is
 * intentionally broad.
 */
const SENSITIVE_ENV_NAME_RE = /(TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL|AUTH)/i;

export type EnvClassification = "SECRET" | "SAFE_LITERAL";

/** One declared env name (or name family) this file can put on a Job pod. */
export interface EnvNameClassification {
  /** Exact env var name, or the family prefix when `prefix` is true. */
  name: string;
  /** True when `name` is a prefix covering a family of generated names. */
  prefix?: boolean;
  classification: EnvClassification;
  /**
   * Why this classification. For SAFE_LITERAL this is the review artifact —
   * the sentence a future reviewer reads instead of re-deriving whether the
   * value can carry a credential.
   */
  reason: string;
}

/**
 * Declarative classification of every env name this adapter's own code can put
 * on an agent Job pod (BLO-29804, recording the decision on BLO-21858 remedy 2).
 *
 * WHY THIS EXISTS. `SENSITIVE_ENV_NAME_RE` is fail-closed against over-matching
 * but fail-*open* against a credential-carrying variable whose name simply
 * doesn't match; BLO-21858 is the proof it happens. Pinning names one at a time
 * only fixes the instances someone notices. This table is the forcing function:
 * `job-manifest.test.ts` builds manifests across the config permutations and
 * fails, naming the variable, when an emitted name is absent here. A new env var
 * therefore reddens CI in the pull request that introduces it, and the author
 * has to state which class it is rather than inheriting a default.
 *
 * The alternative considered and declined was inverting to "everything is
 * Secret-backed unless declared safe-literal". Measured on live `ac-*` pods
 * there are 8 secretKeyRef vars against 37-41 non-sensitive literals, so
 * inversion would move ~40 operationally-load-bearing fields (`HOME`, `TMPDIR`,
 * `PAPERCLIP_RUN_ID`, the isolation roots) into an opaque Secret and stop
 * `GET Pod` being a triage tool — a bounded security gain for an unbounded
 * operability loss. See BLO-29804 for the full reasoning.
 *
 * SCOPE — read this before adding an entry. This table covers names *this code*
 * introduces. Three channels put operator-supplied names on the pod and cannot
 * be pre-declared, because their names are data rather than code:
 *
 *   1. `adapterConfig.env` (layer 4) — arbitrary keys chosen by an operator.
 *   2. `selfPod.inheritedEnv` — the server Deployment's env, already governed by
 *      `AGENT_ENV_ALLOWLIST` in `inherit-allowlist.ts`, which is the same
 *      declare-or-refuse shape applied at that boundary.
 *   3. `selfPod.inheritedEnvValueFrom` — Deployment `valueFrom` entries, which
 *      carry no literal value on the pod spec at all.
 *
 * The test supplies known values through all three and subtracts exactly those
 * names, so what remains is code-originated and must appear below.
 *
 * NOT a behaviour switch. `isSensitiveEnvName()` keeps its semantics — regex ∪
 * pinned SECRET names — so which vars are Secret-backed is unchanged by the
 * table's existence. A `SECRET` entry whose name the regex already matches is a
 * statement about that name, not a new route.
 */
export const ENV_NAME_CLASSIFICATION: readonly EnvNameClassification[] = [
  // --- SECRET -----------------------------------------------------------
  {
    name: "PAPERCLIP_API_KEY",
    classification: "SECRET",
    reason: "Run-scoped JWT authenticating agent callbacks to the Paperclip API.",
  },
  {
    name: "ANTHROPIC_CUSTOM_HEADERS",
    classification: "SECRET",
    reason:
      "Arbitrary 'Name: value' lines Claude Code forwards on every Anthropic API call, so it can hold a real Authorization: header; matches none of the regex patterns, hence pinned (BLO-21858).",
  },
  {
    name: "PAPERCLIP_K8S_ISOLATION_KEY",
    classification: "SECRET",
    reason:
      "Not a credential — an isolation-root path segment — but the name contains KEY, so SENSITIVE_ENV_NAME_RE already routes it to a secretKeyRef. Declared SECRET to record today's behaviour truthfully; reclassifying it is a behaviour change and gets its own row (BLO-29804).",
  },

  // --- SAFE_LITERAL: identity and run context ---------------------------
  {
    name: "PATH",
    classification: "SAFE_LITERAL",
    reason:
      "Binary lookup order. Code-originated since PEN-3713, which prepends the root-owned GitHub egress wrapper directory to whatever PATH layers 3/4 produced. A list of directory names carries no credential, and burying it in a Secret would stop `GET Pod` answering 'which gh does this agent resolve?' — the exact question PEN-3713 was diagnosed by. That holds for an inherited (layer-3) PATH only: layer 4 is default-deny by NAME (BLO-22546), so an operator-set `adapterConfig.env.PATH` is in `userEnvKeys` and becomes a secretKeyRef regardless of this row — which is the configuration the PEN-3713 measurement actually found. This table is a record of classification, not a behaviour switch.",
  },
  {
    name: "PAPERCLIP_AGENT_ID",
    classification: "SAFE_LITERAL",
    reason: "Opaque agent UUID. Confers nothing without PAPERCLIP_API_KEY, and is already a Job label.",
  },
  {
    name: "PAPERCLIP_COMPANY_ID",
    classification: "SAFE_LITERAL",
    reason: "Opaque company UUID; scoping identifier, not an authorization token.",
  },
  {
    name: "PAPERCLIP_API_URL",
    classification: "SAFE_LITERAL",
    reason: "In-cluster service URL inherited from the Deployment; an address, not a secret.",
  },
  {
    name: "PAPERCLIP_RUN_ID",
    classification: "SAFE_LITERAL",
    reason: "Opaque run UUID. Load-bearing for triage — it is how an SRE ties a wedged pod to its run.",
  },
  {
    name: "PAPERCLIP_TASK_ID",
    classification: "SAFE_LITERAL",
    reason: "Issue UUID the run was woken for; readable by anyone who can read the board.",
  },
  {
    name: "PAPERCLIP_LINKED_ISSUE_IDS",
    classification: "SAFE_LITERAL",
    reason: "Comma-separated issue UUIDs from the approval wake; board identifiers.",
  },

  // --- SAFE_LITERAL: wake context ---------------------------------------
  {
    name: "PAPERCLIP_WAKE_REASON",
    classification: "SAFE_LITERAL",
    reason: "Enum-shaped wake cause (issue_assigned, issue_commented, ...).",
  },
  {
    name: "PAPERCLIP_WAKE_COMMENT_ID",
    classification: "SAFE_LITERAL",
    reason: "Opaque comment UUID.",
  },
  {
    name: WAKE_PAYLOAD_ENV_NAME,
    classification: "SAFE_LITERAL",
    reason:
      "Compact issue summary plus the new-comment batch. Board content, not credential material, and already readable by this pod through its own API token — but it is the one SAFE_LITERAL here whose value is free-form text, so a credential pasted into an issue comment would appear on the pod spec. Accepted: the same text is equally readable via the API, so Secret-backing it would not close that path.",
  },
  {
    name: "PAPERCLIP_APPROVAL_ID",
    classification: "SAFE_LITERAL",
    reason: "Opaque approval UUID.",
  },
  {
    name: "PAPERCLIP_APPROVAL_STATUS",
    classification: "SAFE_LITERAL",
    reason: "Enum-shaped approval outcome.",
  },

  // --- SAFE_LITERAL: workspace wiring -----------------------------------
  {
    name: "PAPERCLIP_WORKSPACE_",
    prefix: true,
    classification: "SAFE_LITERAL",
    reason:
      "Workspace coordinates — cwd, source, strategy, id, repo URL/ref, branch, worktree path. Filesystem paths and a git remote; the remote is authenticated separately by the gh App token, never embedded here. Prefix because the family is set field-by-field from workspace context.",
  },
  {
    name: "PAPERCLIP_WORKSPACES_JSON",
    classification: "SAFE_LITERAL",
    reason: "Serialized list of the same workspace coordinates for multi-workspace projects.",
  },
  {
    name: "PAPERCLIP_ENV_SHED_JSON",
    classification: "SAFE_LITERAL",
    reason:
      "Names of env vars this file had to shorten to stay under the kernel's per-string execve ceiling, with their original byte lengths. Env var NAMES and integers only — never any part of a shed VALUE — so it cannot carry credential material even when the variable it reports on did.",
  },
  {
    name: "AGENT_HOME",
    classification: "SAFE_LITERAL",
    reason:
      "Filesystem path to the agent's home directory. When the agent's instructions bundle sits on the data mount this is its `agentBundleRoot` — the per-seat dir on the mounted `paperclip-data` PVC, the same path the writable instructions mount is derived from; otherwise the server-provided workspace agent home. A path either way, never a credential. (The unqualified \"on the mounted PVC\" this reason used to claim was false for the second case — see the AGENT_HOME resolution in buildEnvVars, PEN-2585.)",
  },

  // --- SAFE_LITERAL: runtime services -----------------------------------
  {
    name: "PAPERCLIP_RUNTIME_SERVICES_JSON",
    classification: "SAFE_LITERAL",
    reason: "Managed preview/dev service descriptors: names, ports, in-cluster URLs.",
  },
  {
    name: "PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON",
    classification: "SAFE_LITERAL",
    reason: "Requested runtime services not yet started; same shape as above.",
  },
  {
    name: "PAPERCLIP_RUNTIME_PRIMARY_URL",
    classification: "SAFE_LITERAL",
    reason: "In-cluster URL of the primary runtime service; an address.",
  },

  // --- SAFE_LITERAL: Penstock/Caveman launcher --------------------------
  {
    name: "PENSTOCK_AGENT_COMMAND",
    classification: "SAFE_LITERAL",
    reason: "Launcher protocol selector (normally `claude`), not executable command text.",
  },
  {
    name: "PENSTOCK_PROVIDER",
    classification: "SAFE_LITERAL",
    reason: "Validated provider selector (`anthropic` or `openai`), not a credential.",
  },
  {
    name: "PONYTAIL_DEFAULT_MODE",
    classification: "SAFE_LITERAL",
    reason: "Validated Ponytail mode enum; contains no credential material.",
  },

  // --- SAFE_LITERAL: isolation and home ---------------------------------
  {
    name: "HOME",
    classification: "SAFE_LITERAL",
    reason: "Must be readable off the pod spec — it is the first thing checked when session resume misbehaves.",
  },
  {
    name: "BASH_ENV",
    classification: "SAFE_LITERAL",
    reason: "Runtime-cache path of the RLIMIT_DATA cap file bash sources for tool-spawned children (BLO-34477); a filename, no credential material.",
  },
  {
    name: "ZDOTDIR",
    classification: "SAFE_LITERAL",
    reason: "Runtime-cache directory of the zsh dotfile stubs that apply the tool-child RLIMIT_DATA cap and chain to $HOME (BLO-34477); a path, no credential material.",
  },
  {
    name: "SHLVL",
    classification: "SAFE_LITERAL",
    reason: "Set to 2 so bash does not take its rshd/sshd startup branch and therefore honours $BASH_ENV for tool children (BLO-34477); a shell nesting counter, no credential material.",
  },
  {
    name: "CLAUDE_CONFIG_DIR",
    classification: "SAFE_LITERAL",
    reason: "Path to the run's Claude config dir under the isolation root.",
  },
  {
    name: "XDG_CONFIG_HOME",
    classification: "SAFE_LITERAL",
    reason: "Path to the run's XDG config root.",
  },
  {
    name: "PAPERCLIP_K8S_ISOLATION_MODE",
    classification: "SAFE_LITERAL",
    reason: "Enum: shared | run | workspace. Diagnostic for cross-run state bleed.",
  },

  // --- SAFE_LITERAL: caches and temp ------------------------------------
  {
    name: "XDG_CACHE_HOME",
    classification: "SAFE_LITERAL",
    reason: "Cache path on the runtime-cache volume.",
  },
  {
    name: "GOCACHE",
    classification: "SAFE_LITERAL",
    reason: "Go build cache path.",
  },
  {
    name: "GOMODCACHE",
    classification: "SAFE_LITERAL",
    reason: "Go module cache path.",
  },
  {
    name: "npm_config_cache",
    classification: "SAFE_LITERAL",
    reason: "npm cache path. Lower-cased by npm convention; matching is case-sensitive so this is exact.",
  },
  {
    name: "BUN_INSTALL_CACHE",
    classification: "SAFE_LITERAL",
    reason: "Bun install cache path.",
  },
  {
    name: "PIP_CACHE_DIR",
    classification: "SAFE_LITERAL",
    reason: "pip cache path.",
  },
  {
    name: "PLAYWRIGHT_BROWSERS_PATH",
    classification: "SAFE_LITERAL",
    reason: "Playwright browser download path.",
  },
  {
    name: "PNPM_HOME",
    classification: "SAFE_LITERAL",
    reason:
      "pnpm store path. Shared across a company's persistent workspaces so the content-addressed store is not duplicated per workspace (BLO-36583).",
  },
  {
    name: "CARGO_HOME",
    classification: "SAFE_LITERAL",
    reason: "Cargo registry cache path (BLO-15567). Not RUSTUP_HOME — the image toolchains live there.",
  },
  {
    name: "CARGO_TARGET_DIR",
    classification: "SAFE_LITERAL",
    reason: "Rust build output path (BLO-15567).",
  },
  {
    name: "TMPDIR",
    classification: "SAFE_LITERAL",
    reason: "Run-scoped temp dir (BLO-16219). Load-bearing for triaging concurrent-run collisions.",
  },
  {
    name: "TMP",
    classification: "SAFE_LITERAL",
    reason: "Same path as TMPDIR, for tools that read TMP.",
  },
  {
    name: "TEMP",
    classification: "SAFE_LITERAL",
    reason: "Same path as TMPDIR, for tools that read TEMP.",
  },

  // --- SAFE_LITERAL: container wiring -----------------------------------
  {
    name: "DOCKER_HOST",
    classification: "SAFE_LITERAL",
    reason: "unix:///var/run/dind/docker.sock — the DinD sidecar socket path. Constant, no credential.",
  },
  {
    name: "DOCKER_TLS_CERTDIR",
    classification: "SAFE_LITERAL",
    reason: "Set empty on the DinD sidecar to disable TLS on the shared emptyDir socket. A constant.",
  },
  {
    name: "PROMPT_CONTENT",
    classification: "SAFE_LITERAL",
    reason:
      "Init-container-only. The prompt the agent is about to run; it is written to an emptyDir and read via stdin. Oversized prompts already move to a Secret-backed volume for size reasons, so this path carries only small prompts. Not credential material by construction — the prompt is board-authored text.",
  },
];

/**
 * Names pinned as always-Secret because they carry credential material while
 * matching none of the patterns above (BLO-21858, from the BLO-21593 review).
 *
 * Derived from ENV_NAME_CLASSIFICATION so the table is the single source of
 * truth: declaring a name SECRET there is what pins it here. Compared
 * upper-cased so it behaves like the case-insensitive regex.
 */
const ALWAYS_SECRET_ENV_NAMES = new Set(
  ENV_NAME_CLASSIFICATION.filter((e) => e.classification === "SECRET" && !e.prefix).map((e) =>
    e.name.toUpperCase(),
  ),
);

export function isSensitiveEnvName(name: string): boolean {
  return ALWAYS_SECRET_ENV_NAMES.has(name.toUpperCase()) || SENSITIVE_ENV_NAME_RE.test(name);
}

/**
 * Look up an env name in ENV_NAME_CLASSIFICATION. Exact matches win over
 * prefix matches. Returns null when the name is undeclared — which is what
 * the classification test in job-manifest.test.ts fails on.
 */
export function classifyEnvName(name: string): EnvClassification | null {
  const exact = ENV_NAME_CLASSIFICATION.find((e) => !e.prefix && e.name === name);
  if (exact) return exact.classification;
  const prefixed = ENV_NAME_CLASSIFICATION.find((e) => e.prefix && name.startsWith(e.name));
  return prefixed ? prefixed.classification : null;
}

/**
 * Defense-in-depth: return the names of any container env entries with a
 * sensitive-looking name that still carry a literal `value`. buildEnvVars()
 * never produces these, but this runs unconditionally in buildJobManifest
 * (after every push onto the env array, including ones added later for
 * sidecar wiring) so a future code path that appends a literal env var
 * can't silently reintroduce the leak — buildJobManifest throws instead of
 * returning a Pod spec that would expose it via `GET Pod`.
 */
export function findLiteralSensitiveEnvVars(env: k8s.V1EnvVar[]): string[] {
  return env
    .filter((e) => e.name && isSensitiveEnvName(e.name) && typeof e.value === "string" && e.value.length > 0)
    .map((e) => e.name);
}

/**
 * Same check as findLiteralSensitiveEnvVars, but driven off the pod spec that
 * was actually assembled rather than off the individual env arrays the caller
 * happens to remember to pass in. Every container that ends up on the pod is
 * covered — main, init, native sidecars (the DinD sidecar is an init container
 * with restartPolicy: Always) and ephemeral — so adding a container can't
 * silently escape the guard the way it could when the check enumerated two
 * hand-maintained local arrays.
 *
 * Returns `container/ENV_NAME` so the failure names the offending container.
 */
export function findLiteralSensitiveEnvVarsInPodSpec(podSpec: k8s.V1PodSpec): string[] {
  const containers: k8s.V1Container[] = [
    ...(podSpec.initContainers ?? []),
    ...(podSpec.containers ?? []),
    ...((podSpec.ephemeralContainers ?? []) as unknown as k8s.V1Container[]),
  ];
  return containers.flatMap((c) =>
    findLiteralSensitiveEnvVars(c.env ?? []).map((name) => `${c.name || "<unnamed>"}/${name}`),
  );
}

/**
 * Defense-in-depth backstop for the inheritance allowlist (BLO-22514).
 *
 * The primary control is in `getSelfPodInfo()`, which filters the server pod's
 * env before it ever reaches this file. This is the second line: it re-checks
 * the *assembled* pod spec for server-only credential names and lets
 * buildJobManifest throw rather than return a manifest that would hand an agent
 * the JWT signing key or the database URL.
 *
 * Worth having as well as the upstream filter for two reasons. The upstream
 * filter guards one function; this guards the artifact, so a future code path
 * that reintroduces a server credential by some route other than
 * `selfPod.inheritedEnv` is still caught. And `SelfPodInfo` is a plain object
 * that tests and callers can construct directly — as `makeSelfPod()` in the
 * test suite does — so the type system alone never guarantees the values in it
 * came through the filter.
 *
 * Unlike `findLiteralSensitiveEnvVars`, this flags an entry whatever its
 * source: a `secretKeyRef` hides the value from `GET Pod` but the kubelet still
 * resolves it into the container's environment, which is the whole point of
 * this issue.
 *
 * Returns `container/ENV_NAME` so the failure names the offending container.
 */
export function findServerOnlyEnvVarsInPodSpec(podSpec: k8s.V1PodSpec): string[] {
  const containers: k8s.V1Container[] = [
    ...(podSpec.initContainers ?? []),
    ...(podSpec.containers ?? []),
    ...((podSpec.ephemeralContainers ?? []) as unknown as k8s.V1Container[]),
  ];
  return containers.flatMap((c) =>
    (c.env ?? [])
      .filter((e) => e.name && SERVER_ONLY_ENV_DENY.has(e.name))
      .map((e) => `${c.name || "<unnamed>"}/${e.name}`),
  );
}

// ---------------------------------------------------------------------------
// PEN-5026 / PEN-3183 §7.6: nothing privileged may stand BESIDE the broker.
//
// D1's property is that the push credential lives in a container the agent
// cannot read into. That property is about the POD, not about the broker
// container alone — a privileged container anywhere in the pod defeats it
// without ever mounting the credential volume, because privileged means
// `setns` into another container's mount namespace, and it means mounting the
// node's own filesystem where the kubelet already wrote the Secret.
//
// So this does not ask "did someone set enableDocker". It asks the question
// that actually matters — "is anything in this pod privileged" — on the
// ASSEMBLED spec, for the reason the two backstops below give: a container
// added later is covered automatically rather than silently bypassing it.
// §7.5's stated weakness is that AGENT_SCOPE_ONLY_CONFIG_KEYS is a list and a
// list is as complete as its last edit; that weakness has already fired twice
// (`image`, then `enableDocker`, both found by review rather than by the
// list). A third list entry would inherit it. A property check does not.
//
// ⚠ THE DISCRIMINATOR IS PRIVILEGE, NOT UID, and that is deliberate rather
// than an oversight — do not "tighten" it to `runAsUser === 0` later. The
// PEN-4932 `seed-writable-dirs` init container runs at uid 0 by necessity: it
// creates the `subPath` targets a narrow mount needs, and
// `narrowWritableSurface` is itself a precondition of the broker (see the
// broad-data-mount refusal), so uid 0 and the broker are not alternatives —
// they co-occur in exactly the configurations the broker is legal in and
// whose targets need seeding. Refusing on uid 0 would make the broker
// unrenderable there. It is also not a boundary risk: it is unprivileged,
// `allowPrivilegeEscalation: false`, every capability dropped but CHOWN and
// DAC_OVERRIDE — neither of which crosses a container — and, being a classic
// init container ahead of both sidecars, it has exited before the broker
// process exists.
//
// `allowPrivilegeEscalation` is tripped when UNSET as well as when true,
// because Kubernetes defaults it to true for a container that does not say
// otherwise. Reading "absent" as "false" here would make the backstop silently
// inert on exactly the container nobody thought about, which is the only kind
// it exists to catch.
// ---------------------------------------------------------------------------

/**
 * Capabilities that reach OUT of the container holding them. `SYS_ADMIN` is
 * `mount` and `setns`; `SYS_PTRACE` attaches to another container's processes
 * under a shared PID namespace; the rest own the kernel outright.
 *
 * Deliberately NOT here: `DAC_OVERRIDE` and `DAC_READ_SEARCH`. They bypass
 * file-permission checks *within the holder's own mount namespace*, which is
 * not a path to another container's mounts — and `DAC_OVERRIDE` is load-bearing
 * for the seed init container above.
 */
const CONTAINER_ESCAPE_CAPABILITIES = new Set([
  "SYS_ADMIN",
  "SYS_PTRACE",
  "SYS_MODULE",
  "SYS_RAWIO",
  "SYS_BOOT",
]);

/**
 * Every container in `podSpec`, other than the broker itself, that holds
 * privilege capable of crossing into the broker's container. Returns
 * `"<container>: <reason>"` strings, empty when the pod is clean.
 *
 * Exported for the tests that pin this; the enforcement is the throw in
 * `buildJobManifest`.
 */
export function findPrivilegedContainersBesideBroker(podSpec: k8s.V1PodSpec): string[] {
  const containers: k8s.V1Container[] = [
    ...(podSpec.initContainers ?? []),
    ...(podSpec.containers ?? []),
    ...((podSpec.ephemeralContainers ?? []) as unknown as k8s.V1Container[]),
  ];
  const findings: string[] = [];
  for (const container of containers) {
    const name = container.name || "<unnamed>";
    if (name === GITHUB_BROKER_CONTAINER_NAME) continue;
    const sc = container.securityContext;
    if (sc?.privileged === true) {
      findings.push(`${name}: privileged: true`);
    }
    if (sc?.allowPrivilegeEscalation !== false) {
      findings.push(
        `${name}: allowPrivilegeEscalation is ${sc?.allowPrivilegeEscalation === undefined ? "unset (Kubernetes defaults it to true)" : String(sc.allowPrivilegeEscalation)}`,
      );
    }
    for (const cap of sc?.capabilities?.add ?? []) {
      if (CONTAINER_ESCAPE_CAPABILITIES.has(cap)) {
        findings.push(`${name}: capabilities.add includes ${cap}`);
      }
    }
  }
  return findings;
}

export interface JobBuildResult {
  job: k8s.V1Job;
  jobName: string;
  namespace: string;
  prompt: string;
  claudeArgs: string[];
  promptMetrics: Record<string, number>;
  /** Non-null when the prompt is too large for an env var and must be
   *  staged as a K8s Secret before creating the Job. */
  promptSecret: PromptSecret | null;
  /** Non-null when one or more env vars matched the sensitive-name pattern
   *  and must be staged as a K8s Secret (referenced via secretKeyRef)
   *  before creating the Job. */
  envSecret: EnvSecret | null;
  /** Non-null whenever a merged mcp.json is shipped to the pod — always
   *  Secret-backed, never a literal init-container env var (BLO-17980/BLO-17973). */
  mcpConfigSecret: McpConfigSecret | null;
  /** Shared-doc bodies staged as a Secret volume; same lifecycle as the others. */
  sharedDocsSecret: SharedDocsSecret | null;
  promptBundleSecret: PromptBundleSecret | null;
  /** User-supplied extra labels that were dropped because they used a reserved prefix. */
  skippedLabels: string[];
  /** Path to the pod log file on the shared PVC. */
  podLogPath: string;
  /** True when the container ALSO frames this run's transcript onto its own
   *  stdout, because `podLogPath` addresses a volume this process cannot read.
   *
   *  PEN-5120. Returned rather than re-derived by the caller on purpose. The
   *  prompt-bundle channel has to answer the same question BEFORE calling this
   *  builder, so it re-runs `serverHoldsJobDataClaim` and carries a comment about
   *  the two not drifting. The log collector asks AFTER the manifest exists, so
   *  it can simply be told — and a value that came out of the very expression
   *  that shaped the pod command cannot disagree with it. Read this; do not
   *  re-derive it. */
  podLogStreamedToContainerStdout: boolean;
  /** Resolved ServiceAccount for the Job's pod template — echoed here so
   *  callers can log/report it without a cluster read (BLO-21812). */
  serviceAccountName: string;
  /** Pinned Claude Code version the Job bootstraps onto the data PVC, or ""
   *  when adapterConfig.claudeCodeVersion is "image" (use the bundled CLI). */
  claudeCodeVersion: string;
  /** Absolute paths, ON THE SERVER'S OWN FILESYSTEM, backing this Job's nested
   *  rw `subPath` mounts, for the caller to create before the Job starts.
   *
   *  No longer the mechanism that makes a narrowed Job startable — the Job's
   *  own `seed-writable-dirs` init container creates and chowns these targets
   *  from inside the pod (PEN-4932), which is what lets a Job narrow onto a
   *  volume this process does not hold. What survives here is the fast path for
   *  the one case where the server CAN reach the volume: creating a directory
   *  through the server's 2775 setgid mount inherits ownership, and the paths
   *  are then already present by the time the pod starts.
   *
   *  Populated ONLY when the Job's claim is the server's own PVC. These paths
   *  are joined onto `SELF_POD_DATA_MOUNT_PATH`, so for any other claim they
   *  would address the SERVER'S volume — making directories the Job never sees
   *  while the real targets went uncreated. Empty for a foreign claim and for a
   *  run that keeps the broad rw mount. */
  scopedWritableDirs: string[];
}

function sanitizeForK8sName(value: string, maxLen = 16): string {
  // Trim trailing hyphens after slicing so names don't end with `-` when
  // truncation lands on a hyphen boundary (finding #16, FAR-15).
  return value.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, maxLen).replace(/-+$/, "");
}

/**
 * Sanitize a string for use as a Kubernetes label value (RFC 1123 subset:
 * `[a-zA-Z0-9]([-_.a-zA-Z0-9]*[a-zA-Z0-9])?`, max 63 chars).  Returns `null`
 * when no usable characters remain — the caller should omit the label.
 */
export function sanitizeLabelValue(value: string, maxLen = 63): string | null {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, maxLen);
  const trimmed = cleaned.replace(/^[^a-zA-Z0-9]+/, "").replace(/[^a-zA-Z0-9]+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Build a short deterministic hash suffix from the raw inputs to avoid
 * collisions when sanitized slugs happen to be identical.
 */
function shortHash(input: string, len = 6): string {
  return createHash("sha256").update(input).digest("hex").slice(0, len);
}

/**
 * "x-penstock-session: agent:<name>" header line for ANTHROPIC_CUSTOM_HEADERS.
 * Name falls back to the agent id; CR/LF stripped (header injection) and
 * length-bounded, mirroring the opencode_k8s adapter's stamp.
 */
function penstockSessionHeaderLine(agent: { id?: string; name?: string | null }): string | null {
  const name = String(agent?.name ?? "").replace(/[\r\n]/g, "").trim();
  const id = String(agent?.id ?? "").replace(/[\r\n]/g, "").trim();
  const label = (name || id).slice(0, 128);
  return label ? `x-penstock-session: agent:${label}` : null;
}

function buildEnvVars(
  ctx: AdapterExecutionContext,
  selfPod: SelfPodInfo,
  config: Record<string, unknown>,
  isolation: JobIsolation,
  envSecretName: string,
): { envVars: k8s.V1EnvVar[]; sensitiveEnvData: Record<string, string> } {
  const { runId, agent, context } = ctx;
  const envConfig = parseObject(config.env);

  // Layer 1: PAPERCLIP_* base vars
  const paperclipEnv = buildPaperclipEnv(agent);

  // Layer 2: Context vars (run, wake, workspace — same as claude_local)
  paperclipEnv.PAPERCLIP_RUN_ID = runId;

  const setIfPresent = (envKey: string, value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      paperclipEnv[envKey] = value.trim();
    }
  };

  setIfPresent("PAPERCLIP_TASK_ID", context.taskId ?? context.issueId);
  setIfPresent("PAPERCLIP_WAKE_REASON", context.wakeReason);
  setIfPresent("PAPERCLIP_WAKE_COMMENT_ID", context.wakeCommentId ?? context.commentId);
  setIfPresent("PAPERCLIP_APPROVAL_ID", context.approvalId);
  setIfPresent("PAPERCLIP_APPROVAL_STATUS", context.approvalStatus);

  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake);
  if (wakePayloadJson) {
    paperclipEnv[WAKE_PAYLOAD_ENV_NAME] = wakePayloadJson;
  }

  const workspaceContext = parseObject(context.paperclipWorkspace);
  setIfPresent("PAPERCLIP_WORKSPACE_CWD", workspaceContext.cwd);
  setIfPresent("PAPERCLIP_WORKSPACE_SOURCE", workspaceContext.source);
  setIfPresent("PAPERCLIP_WORKSPACE_STRATEGY", workspaceContext.strategy);
  setIfPresent("PAPERCLIP_WORKSPACE_ID", workspaceContext.workspaceId);
  setIfPresent("PAPERCLIP_WORKSPACE_REPO_URL", workspaceContext.repoUrl);
  setIfPresent("PAPERCLIP_WORKSPACE_REPO_REF", workspaceContext.repoRef);
  setIfPresent("PAPERCLIP_WORKSPACE_BRANCH", workspaceContext.branchName);
  setIfPresent("PAPERCLIP_WORKSPACE_WORKTREE_PATH", workspaceContext.worktreePath);
  // PEN-2585: AGENT_HOME must name a path the POD mounts, not one the SERVER made.
  //
  // `workspaceContext.agentHome` is `resolveDefaultAgentWorkspaceDir(agent.id)` =
  // `<instanceRoot>/workspaces/<agentId>`, and the server `mkdir -p`s it on ITS own
  // `/paperclip` mount just before handing it over (services/heartbeat.ts, the
  // `buildPaperclipWorkspaceContext({ agentHome })` call site). The pod mounts no such
  // path: `instances/default` arrives as the 16 MiB `instance-overlay` emptyDir with
  // `data/` and `skills/` bound over it and NOTHING bound at `workspaces/`. So the
  // variable is exported, points at an identically-spelled directory on a volume this
  // pod does not have, and every `$AGENT_HOME/...` read is ENOENT.
  //
  // This is PEN-4932 invariant 9 — the one `isWorkspaceLessFallbackWorkspaceDir`
  // already describes for the workspace cwd ("the server realizes every execution
  // workspace onto its OWN /paperclip mount ... the pod's identically-spelled path
  // resolves to nothing") — reached through a second variable that nothing guards.
  //
  // Measured 2026-11-07 on the live Cto pod (claude_k8s, external bundle):
  //   the exported agent-home path -> <instanceRoot>/workspaces/<agentId> -> ENOENT
  //   ls /paperclip/instances/default                                     -> data  skills
  // and 4 of 4 `$AGENT_HOME`-relative paths in the `para-memory-files` skill — which
  // is MANDATED via `desiredSkills` for at least one seat — resolve to nothing.
  //
  // THE FIX IS A JOIN, NOT A VALUE. The old bug was an env var with no relation to
  // any mount. So resolve AGENT_HOME through `agentBundleRoot` — the SAME helper
  // `resolveScopedWritableMounts` derives the writable instructions mount from, fed
  // the SAME input (`config.instructionsFilePath`, which that resolver receives as
  // `agentInstructionsFilePath`). Not a second spelling of the path: the file already
  // states that discipline fifty lines below `agentBundleRoot`, for the read-only
  // withdrawal — "two derivations of this path could disagree, and the permissive
  // direction of that disagreement is the rw mount this exists to withdraw." The
  // permissive direction here is an AGENT_HOME naming a tree the pod never mounted,
  // which is the whole defect.
  //
  // Keying on `instructionsBundleMode === "external"` + `instructionsRootPath` — the
  // first cut of this fix — is such a second spelling, and the two AGREE ONLY FOR
  // `external`. `syncInstructionsBundleConfigFromFilePath` persists
  // `instructionsRootPath = dirname(instructionsFilePath)`, so for a `managed` bundle
  // at `.../agents/<id>/instructions/AGENTS.md` the root is the `instructions/` dir
  // while `agentBundleRoot` returns its PARENT `.../agents/<id>` — which is what gets
  // mounted, and what the candidate list's own comment calls for ("open the whole
  // agent dir so `memory/` is covered too"). That branch therefore missed `managed`
  // seats entirely, and extending it to `|| "managed"` would have handed them an
  // AGENT_HOME one level too deep, putting `$AGENT_HOME/memory/` inside the
  // instructions bundle: durable, mounted, and silently the wrong directory forever.
  // Caught in review by @Ceo before merge (PEN-2585, 2026-11-07T02:1xZ).
  //
  // The on-volume test is the other half of the join and is NOT redundant:
  // `agentBundleRoot` only refuses the volume root, so an operator-set bundle outside
  // the data mount (the case `warnIfPersistentTreeIsOffVolume` exists for) would
  // otherwise produce a durable-LOOKING AGENT_HOME that no mount backs — this very
  // bug by a new route. `resolveScopedWritableMounts` creates the mount iff its
  // `accept()` predicate holds, so AGENT_HOME is mounted iff the same test holds here.
  //
  // Falls back to the server-provided workspace agentHome when there is no bundle on
  // the volume (legacy / single-file agents — unchanged, and still a fallback onto
  // nothing; the suite's negative control pins that).
  //
  // NOTE for anyone porting from the sibling tree: opencode_k8s's comment at this same
  // call site asserts "claude_k8s agents (whose AGENT_HOME already IS the bundle dir)
  // worked". That premise is FALSE and was never measured here — this adapter had no
  // such branch until now, which is exactly why the bug survived the fix that named it.
  setIfPresent("AGENT_HOME", resolveMountedAgentBundleHome(config) || workspaceContext.agentHome);

  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
  if (linkedIssueIds.length > 0) {
    paperclipEnv.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  }

  if (Array.isArray(context.paperclipWorkspaces) && context.paperclipWorkspaces.length > 0) {
    paperclipEnv.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(context.paperclipWorkspaces);
  }
  if (Array.isArray(context.paperclipRuntimeServiceIntents) && context.paperclipRuntimeServiceIntents.length > 0) {
    paperclipEnv.PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON = JSON.stringify(context.paperclipRuntimeServiceIntents);
  }
  if (Array.isArray(context.paperclipRuntimeServices) && context.paperclipRuntimeServices.length > 0) {
    paperclipEnv.PAPERCLIP_RUNTIME_SERVICES_JSON = JSON.stringify(context.paperclipRuntimeServices);
  }
  setIfPresent("PAPERCLIP_RUNTIME_PRIMARY_URL", context.paperclipRuntimePrimaryUrl);

  // Auth token for agent callback to Paperclip API
  if (ctx.authToken) {
    paperclipEnv.PAPERCLIP_API_KEY = ctx.authToken;
  }

  // PAPERCLIP_API_URL is inherited from the Deployment env via selfPod.inheritedEnv.
  // buildPaperclipEnv() sets a localhost value which is wrong for Job pods —
  // the inherited value (set in the infra repo) points to the in-cluster service.
  if (selfPod.inheritedEnv.PAPERCLIP_API_URL) {
    paperclipEnv.PAPERCLIP_API_URL = selfPod.inheritedEnv.PAPERCLIP_API_URL;
  }
  // PAPERCLIP_AGENT_ID and PAPERCLIP_COMPANY_ID come from buildPaperclipEnv.
  // PAPERCLIP_RUN_ID is set above. Together they form the runContext that
  // the bundled paperclip-mcp-server stdio bridge uses to authenticate
  // /plugins/tools/execute calls when an agent invokes a plugin tool via MCP.

  // Layer 3: Inherited from Deployment (Bedrock, API keys, etc.)
  const merged: Record<string, string> = {
    ...selfPod.inheritedEnv,
    ...paperclipEnv,
  };

  // Layer 4: User-defined overrides from adapterConfig.env (wins over everything)
  const userEnvKeys = new Set(Object.keys(envConfig));
  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value === "string") merged[key] = value;
  }

  const agentCommand = validateAgentCommand(config.agentCommand, "claude");
  const usesExternalLauncher = agentCommand !== "claude";
  if (usesExternalLauncher) {
    // The launcher owns provider credentials and starts the native Claude
    // protocol itself. Keep the contract explicit in the pod environment while
    // leaving any operator-supplied values untouched.
    if (!hasExplicitEnvName("PENSTOCK_AGENT_COMMAND", envConfig, selfPod.inheritedEnv, selfPod.inheritedEnvValueFrom)) {
      merged.PENSTOCK_AGENT_COMMAND = "claude";
    }
    if (!hasExplicitEnvName("PENSTOCK_PROVIDER", envConfig, selfPod.inheritedEnv, selfPod.inheritedEnvValueFrom)) {
      merged.PENSTOCK_PROVIDER = "anthropic";
    } else if (Object.prototype.hasOwnProperty.call(merged, "PENSTOCK_PROVIDER")) {
      // Validate only literals visible to the adapter. valueFrom-backed
      // providers stay opaque and are validated by the runtime after resolution.
      merged.PENSTOCK_PROVIDER = validatePenstockProvider(merged.PENSTOCK_PROVIDER);
    }
  }
  const ponytailMode = validatePonytailDefaultMode(config.ponytailDefaultMode);
  if (
    ponytailMode &&
    !hasExplicitEnvName("PONYTAIL_DEFAULT_MODE", envConfig, selfPod.inheritedEnv, selfPod.inheritedEnvValueFrom)
  ) {
    merged.PONYTAIL_DEFAULT_MODE = ponytailMode;
  }

  // Per-agent Penstock session identity (org_penstock #accounts attribution).
  // Every agent Job shares the one org API key, so without a per-agent
  // client-session header the whole fleet melts into a single UNTAGGED bucket
  // on the consumption dashboard. Claude Code forwards ANTHROPIC_CUSTOM_HEADERS
  // ("Name: value" lines) on every API request, and Penstock's client-session
  // extraction gives x-penstock-session top precedence. Merged AFTER the user
  // env layer and skipped when an x-penstock-session line is already present,
  // so a manual override always wins (same semantics as the host's
  // claude_local X-Anthropic-Agent-Id stamp).
  const sessionHeaderLine = penstockSessionHeaderLine(agent);
  if (sessionHeaderLine) {
    const existingHeaders =
      typeof merged.ANTHROPIC_CUSTOM_HEADERS === "string" ? merged.ANTHROPIC_CUSTOM_HEADERS : "";
    if (!/(^|\n)\s*x-penstock-session\s*:/i.test(existingHeaders)) {
      merged.ANTHROPIC_CUSTOM_HEADERS = existingHeaders
        ? `${existingHeaders}\n${sessionHeaderLine}`
        : sessionHeaderLine;
    }
  }

  // HOME must live on the mounted data PVC to enable session resume. Isolated
  // mode scopes Claude config/cache/session state away from shared /paperclip.
  //
  // On its own that is a state boundary, not a trust boundary: every Job runs as
  // uid 1000. The write boundary is the narrowed data mount (BLO-32734,
  // `resolveScopedWritableMounts`). The managed Claude Code runtime
  // (runtime-pin.ts) lives under the data mount, not `isolation.homeRoot`: on a
  // broad rw mount it is one copy shared across isolation keys and companies,
  // and on a narrowed mount it moves to a per-company root that the derived
  // writable set covers, so no company writes a binary another company runs.
  // Full rationale in runtime-pin.ts.
  merged.HOME = isolation.enabled ? isolation.homeRoot : "/paperclip";
  // BLO-34477: zsh sources $ZDOTDIR/.zshenv on every start, and bash sources
  // $BASH_ENV on a non-interactive start ONLY when it does not take its
  // rshd/sshd branch, so every Bash-tool command picks up the RLIMIT_DATA cap
  // the write-prompt init container wrote onto the runtime-cache emptyDir.
  // POSIX `sh` (dash on this image) reads neither, so the `sh -c` that launches
  // `claude` — and therefore `claude` itself — is not capped.
  //
  // SHLVL=2 is load-bearing, not cosmetic. bash's run_startup_files() treats a
  // shell as "run by rshd/sshd" when isnetconn(fileno(stdin)) && SHLVL < 2; on
  // that branch it sources ~/.bashrc and RETURNS BEFORE $BASH_ENV is consulted.
  // libuv allocates child stdio with socketpair(), so fd 0 of anything Claude
  // Code spawns is a socket and the test always passes — meaning that without
  // this variable the BASH_ENV arm is dead for a bash tool shell and the cap is
  // advertised but never applied. Measured in the agent image and on a second
  // host (bash 5.2.21/5.2.37): socket stdin + SHLVL unset -> `ulimit -d`
  // unlimited; the same spawn with SHLVL=2 -> capped. Do not delete this as a
  // redundant assignment. Today's image uses zsh as the tool shell, so the
  // ZDOTDIR arm already covers it and this closes the bash-tool-shell case.
  //
  // Not an off-by-one: bash increments SHLVL during initialisation, before
  // run_startup_files() evaluates `shell_level < 2`, so a shipped 1 already
  // clears the branch (measured: child reports shlvl=2). 2 is for margin —
  // do not "correct" it to 1.
  //
  // Clearing that branch also stops bash sourcing ~/.bashrc, so BASH_ENV points
  // at a bash-specific stub that applies the cap AND chains $HOME/.bashrc
  // (TOOL_RLIMIT_BASHENV) rather than at rlimit.sh directly. Without that chain
  // this fix would swap the pod's environment file for the cap instead of
  // adding the cap to it — on a shared-HOME agent that silently drops
  // ANTHROPIC_BASE_URL/CCROTATE_SERVE_* and the PATH entries .bashrc sets.
  merged.BASH_ENV = TOOL_RLIMIT_BASHENV;
  merged.ZDOTDIR = TOOL_RLIMIT_ZDOTDIR;
  merged.SHLVL = "2";
  if (isolation.enabled) {
    merged.CLAUDE_CONFIG_DIR = `${isolation.sessionRoot}/.claude`;
    merged.XDG_CONFIG_HOME = `${isolation.sessionRoot}/.config`;
    merged.PAPERCLIP_K8S_ISOLATION_KEY = isolation.key;
    merged.PAPERCLIP_K8S_ISOLATION_MODE = isolation.mode;
    merged.PAPERCLIP_WORKSPACE_CWD = isolation.workspaceRoot;
  }
  const cacheEnv = isolation.enabled
    ? {
        XDG_CACHE_HOME: `${isolation.cacheRoot}/xdg`,
        GOCACHE: `${isolation.cacheRoot}/go-build`,
        GOMODCACHE: `${isolation.cacheRoot}/gomod`,
        npm_config_cache: `${isolation.cacheRoot}/npm`,
        BUN_INSTALL_CACHE: `${isolation.cacheRoot}/bun`,
        PIP_CACHE_DIR: `${isolation.cacheRoot}/pip`,
        PLAYWRIGHT_BROWSERS_PATH: `${isolation.cacheRoot}/ms-playwright`,
        // pnpm's store is data, not cache, so none of the vars above reach it
        // and it followed HOME onto the PVC once per workspace (BLO-36583).
        // Shared per company when the workspace is persistent — same filesystem
        // as the checkout, which pnpm requires to hardlink into node_modules;
        // per-run otherwise, where cacheRoot is already ephemeral. See
        // SHARED_PNPM_STORE_SUBPATH.
        PNPM_HOME:
          isolation.storage.workspace === "persistent"
            ? sharedPnpmStorePath(agent.companyId, resolveDataMountPath(config))
            : `${isolation.cacheRoot}/pnpm`,
        ...CARGO_CACHE_ENV(isolation.cacheRoot),
        // Run-scoped so concurrent stateless Jobs never share a writable temp
        // directory (BLO-16219) — previously unset here, defaulting to the
        // image's shared /tmp and colliding across concurrent runs.
        TMPDIR: isolation.tmpRoot,
        TMP: isolation.tmpRoot,
        TEMP: isolation.tmpRoot,
      }
    : RUNTIME_CACHE_ENV;
  for (const [key, value] of Object.entries(cacheEnv)) {
    if (!userEnvKeys.has(key)) merged[key] = value;
  }

  // PEN-3713/PEN-2527: keep the root-owned GitHub egress wrappers ahead of the
  // image CLIs on the agent's PATH, whatever PATH it ended up with.
  //
  // The chart validates this invariant at render time ("paperclip.runtimePath"
  // fails the render if a wrapper directory is missing or lands after
  // /usr/bin), but that guard only reaches the long-lived server and api
  // containers. An agent Job's PATH is whatever layer 3 inherited or layer 4
  // (`adapterConfig.env.PATH`, an operator-set database value) overwrote — see
  // the merge above, which applies no shape check to any key. Measured
  // 2026-10-02 on a live agent pod: PATH began with an agent-writable PVC
  // directory and did not contain the wrapper directory at all, so `git`
  // resolved straight to /usr/bin/git and PEN-3156's wrapper was off the
  // traffic path entirely while the chart's render guard reported healthy.
  //
  // Prepending rather than rejecting: a bad PATH here is an operator
  // misconfiguration that would otherwise fail a Job that has nothing to do
  // with GitHub, and the thing worth guaranteeing is the ordering, not the
  // rest of the value. Idempotent, so a PATH that already leads with the
  // directory is left exactly as it is.
  const existingPath = merged.PATH;
  // With no PATH to prepend to, emitting a bare wrapper directory would
  // CLOBBER the image's own `ENV PATH` — an explicit container env entry wins
  // outright — and leave the agent unable to resolve any other binary. Fall
  // back to the system default in that case rather than to one directory.
  //
  // The third option is to leave `merged.PATH` unset and let the image's own
  // `ENV PATH` stand, which preserves whatever toolchain directories the agent
  // image adds that this hand-written constant does not know about. It is
  // rejected because it silently declines to enforce the ordering in exactly
  // the case where nothing else does: no env entry means no chart guard and no
  // inherited value either, so the wrapper directory would be absent rather
  // than merely late. A missing toolchain entry breaks a build step loudly; a
  // missing wrapper directory routes GitHub traffic around the egress scrub
  // and reports healthy. This branch is in practice unreachable — layer 3
  // `inheritedEnv` carries the server pod's PATH — so the cost is theoretical
  // and the exposure is not.
  const pathEntries = (existingPath || GITHUB_WRAPPER_FALLBACK_PATH).split(":");
  const leadOrdered =
    pathEntries[0] === IMAGE_WRAPPER_BIN_DIR
      ? pathEntries
      : [IMAGE_WRAPPER_BIN_DIR, ...pathEntries.filter((entry) => entry !== IMAGE_WRAPPER_BIN_DIR)];

  // PEN-4357: making the wrapper directory PATH[0] here is necessary but NOT
  // sufficient, because this process env is not the env the agent's commands
  // resolve under. The PVC shell dotfiles (`$HOME/.bashrc`, `.profile`,
  // `.zshenv` - fleet state, not in this repo) each carry
  //
  //     case ":$PATH:" in
  //       *":$HOME/.local/bin:"*) ;;
  //       *) PATH="$HOME/.local/bin:$PATH" ;;
  //     esac
  //
  // and the same shape for `$HOME/bin`. This manifest points BASH_ENV (and
  // ZDOTDIR) at stubs that chain them on EVERY non-interactive shell, not only
  // login shells - so the stanza runs after the prepend above, in the Job's own
  // shell, and is the later writer.
  //
  // The guard is on PRESENCE, so the stanza is a no-op when the directory is
  // already on PATH and a FRONT prepend when it is not. Dropping the directory
  // therefore does not take it out of the lookup; it promotes it past the
  // root-owned wrappers. That is the whole defect: an `adapterConfig.env.PATH`
  // that merely OMITS `<home>/.local/bin` - the live layer-4 value, which swaps
  // it for `/paperclip/opencode-api-key-bin` - makes every `bash -c` resolve
  // `gh`/`git`/`github-mcp-server` out of an agent-writable directory on a PVC
  // shared across companies. Measured in an agent pod 2026-10-19: with the
  // entry absent all three resolved to `/paperclip/.local/bin` (node:node, uid
  // 1000-writable); with it present all three resolved to the image directory.
  //
  // So backfill the two tooling directories BEHIND the lead, which makes the
  // stanza a no-op by construction. Behind the lead they cannot shadow a
  // wrapper, which is the property that matters; they are agent-writable and
  // nothing security-relevant may live in them. Keyed off `merged.HOME`, set
  // above, because that is the variable the stanza itself expands - deriving it
  // from the data mount instead would miss an isolated per-run home.
  //
  // This is the adapter-layer mirror of `paperclip.toolingBinDirs` in the
  // chart, which fixes the same shape for the StatefulSet and api Deployment.
  // Fixing the N operator-set PATH values instead is not equivalent: the
  // omission originated in configuration, and configuration is not a security
  // control.
  //
  // NOT covered, and deliberately out of scope here: the same dotfiles also
  // carry UNCONDITIONAL `export PATH="$BUN_INSTALL/bin:$PATH"` lines, which
  // prepend whether or not the entry is present. No presence invariant can
  // neutralise those. They are harmless today only because those directories
  // carry no `gh`/`git`/`github-mcp-server` - which is an observation about
  // current PVC contents, not a control. Closing that needs the dotfiles to
  // stop being agent-writable; see PEN-4367.
  const homeRoot = (merged.HOME ?? "").replace(/\/+$/, "");
  const missingToolingDirs = homeRoot
    ? [`${homeRoot}/.local/bin`, `${homeRoot}/bin`].filter((dir) => !leadOrdered.includes(dir))
    : [];
  merged.PATH = [leadOrdered[0], ...missingToolingDirs, ...leadOrdered.slice(1)].join(":");

  // Convert literal env to V1EnvVar array. Names matching the sensitive
  // pattern (isSensitiveEnvName) are routed to a Secret referenced via
  // secretKeyRef instead of an inline literal `value`, so a read-only
  // `GET Pod` on the Job never returns their contents (BLO-17980/BLO-17973).
  //
  // Layer 4 (`adapterConfig.env`, the `userEnvKeys` set) is additionally
  // DEFAULT-DENY: every operator-set key is materialized regardless of name
  // (BLO-22546). A name pattern is the wrong instrument at this layer —
  // `PENSTOCK_BOARD`, `GH_PAT`, `*_CRED` and `*_SESSION` all match nothing and
  // would ship as literals. Operator env is a small map that is almost
  // entirely credentials, so a false positive costs one secretKeyRef
  // indirection while a false negative is a plaintext credential in the
  // PodSpec, readable by any principal holding `get pods`.
  //
  // Provenance is keyed on the NAME being in `userEnvKeys`, never on
  // `merged[name] === envConfig[name]`. Layers above rewrite operator values
  // in place — `ANTHROPIC_CUSTOM_HEADERS` gets the x-penstock-session line
  // appended after this merge — so value equality reports "not operator-set"
  // for exactly the transformed values that still carry operator material.
  const sensitiveEnvData: Record<string, string> = {};
  const envVars: k8s.V1EnvVar[] = [];
  // Byte length each shed variable had BEFORE reduction, keyed by name.
  const shedBytes: Record<string, number> = {};
  for (const [name, value] of Object.entries(merged)) {
    if ((userEnvKeys.has(name) || isSensitiveEnvName(name)) && value) {
      sensitiveEnvData[name] = value;
      envVars.push({ name, valueFrom: { secretKeyRef: { name: envSecretName, key: name } } });
    } else {
      const bounded = boundLiteralEnvValue(name, value, shedBytes);
      if (bounded !== null) envVars.push({ name, value: bounded });
    }
  }
  // AC3: reduction must never be silent. Consumers of a shed variable see a
  // well-formed shorter value and cannot tell it was cut, so the fact lives
  // here instead — same `truncated`/`fallbackFetchNeeded` vocabulary the wake
  // payload already uses and SKILL.md already documents as "refetch from the
  // API". Emitted only when something was shed.
  //
  // Both flags are constant-true INSIDE this object, and that is deliberate
  // rather than an oversight: the marker's *presence* is the signal and the
  // `shed` map is the payload. Do not read either flag as discriminating
  // anything here — the sibling defect fixed in c819915b3 was exactly a flag
  // that stayed true under all shed paths while being documented as telling
  // you which layer lost context.
  const shedNames = Object.keys(shedBytes);
  if (shedNames.length > 0) {
    // Bounded by construction: the marker must never itself overflow the
    // ceiling it exists to report on. Env names are attacker-shaped only via
    // adapterConfig.env, so cap the list rather than trusting it to be short.
    const listed = shedNames.slice(0, 20);
    envVars.push({
      name: ENV_SHED_MARKER_NAME,
      value: JSON.stringify({
        truncated: true,
        fallbackFetchNeeded: true,
        shedCount: shedNames.length,
        shed: Object.fromEntries(listed.map((n) => [n.slice(0, 128), shedBytes[n]])),
      }),
    });
  }

  // Append valueFrom entries from the Deployment container (secretKeyRef,
  // configMapKeyRef, fieldRef, etc.).  Skip any whose name was already set
  // by a literal value — the literal value wins (same precedence as above).
  const literalNames = new Set(Object.keys(merged));
  for (const entry of selfPod.inheritedEnvValueFrom) {
    if (!literalNames.has(entry.name)) {
      envVars.push(entry);
    }
  }

  return { envVars, sensitiveEnvData };
}

/**
 * Directory holding the shared DinD socket, mounted into both the sidecar and
 * the agent container from one emptyDir.
 *
 * Deliberately NOT `/var/run`. Mounting the emptyDir over the whole of
 * `/var/run` hid every sibling mount beneath it — the inherited
 * `gbrain-authbot-service-key` Secret at `/var/run/authbot` in particular, so
 * PAPERCLIP_GBRAIN_AUTHBOT_SERVICE_KEY_FILE resolved into an empty tmpfs
 * (BLO-40401). Silent, like BLO-40279 before it: the Secret is still in the
 * Pod spec and `kubectl describe pod` still shows it mounted; only a read
 * inside the container reveals it is gone.
 *
 * A dedicated directory keeps the socket a SIBLING of whatever else the
 * Deployment mounts under `/var/run`, so neither can shadow the other. Not
 * `/var/run/docker` — dockerd puts its own runtime state there. Consumers
 * reach the socket through DOCKER_HOST, which every docker CLI and SDK reads.
 */
const DIND_SOCKET_DIR = "/var/run/dind";
const DIND_SOCKET_PATH = `${DIND_SOCKET_DIR}/docker.sock`;

/**
 * docker:dind sidecar exposing the shared docker socket to the agent container
 * via a shared emptyDir. Deployed as a native Kubernetes 1.29+ sidecar
 * (initContainer with restartPolicy: "Always"): starts before the main
 * container, lives for the duration of the Job, terminates when main exits.
 *
 * Privileged because dockerd needs cgroups + devices. The cluster does not
 * enforce PodSecurityStandards (see the k8s repo's
 * feedback_pss_enforcement.md), so a privileged Pod is acceptable for
 * opt-in agent toolchain use.
 *
 * DOCKER_TLS_CERTDIR="" disables dockerd's auto-TLS bootstrap — traffic
 * stays on the unix socket inside the pod network namespace, no TCP
 * exposure, no TLS handshakes adding to startup time.
 */
function buildDindSidecar(opts: {
  image: string;
  cpuLimit: string;
  memoryLimit: string;
}): k8s.V1Container {
  // restartPolicy: "Always" on an init container is the native sidecar
  // pattern (k8s 1.29 GA, 1.28 beta). @kubernetes/client-node declares the
  // field on V1Container (1.4.0, V1Container.d.ts:70), so no cast or
  // intersection type is needed — tsc checks the field name here.
  const sidecar: k8s.V1Container = {
    name: "dind",
    image: opts.image,
    imagePullPolicy: "IfNotPresent",
    // `--group=1000` makes the socket appear with group 1000 (mode 0660
    // root:1000). The main agent container runs as uid 1000 with the pod's
    // primary runAsGroup=1000, so without this it can't connect to the socket
    // (dockerd otherwise creates it root:root mode 0660). BLO-5492.
    args: ["dockerd", `--host=unix://${DIND_SOCKET_PATH}`, "--storage-driver=overlay2", "--group=1000"],
    securityContext: { privileged: true, runAsUser: 0, runAsNonRoot: false },
    env: [{ name: "DOCKER_TLS_CERTDIR", value: "" }],
    resources: {
      requests: { cpu: "100m", memory: "256Mi" },
      limits: { cpu: opts.cpuLimit, memory: opts.memoryLimit },
    },
    volumeMounts: [
      { name: "docker-graph", mountPath: "/var/lib/docker" },
      { name: "docker-sock", mountPath: DIND_SOCKET_DIR },
    ],
    restartPolicy: "Always",
  };
  return sidecar;
}

// ---------------------------------------------------------------------------
// PEN-4933 / PEN-3183 D1: the GitHub publish broker sidecar.
//
// PEN-3183 measured that the surviving bypass of the egress guard is not a
// writable guard file but a READABLE CREDENTIAL: the agent and the wrapper are
// one principal (one container, uid 1000, no privilege escalation, all
// capabilities dropped), so any binary the wrapper may exec the agent may exec
// directly — and the push token was mounted `defaultMode: 292` (0444) where
// that uid could read it. The decision (§1 D1) was to move enforcement
// credential-side: hold the token in a container the agent cannot read into,
// and have that container perform the publish.
//
// So: the inherited GitHub credential Secret volumes are mounted into THIS
// sidecar and are REMOVED from the agent container, and the two containers
// share only a unix socket on an `emptyDir`.
//
// ⚠ The boundary is the CONTAINER, not the file mode. A Kubernetes Secret
// volume's files are owned by root, so `defaultMode: 0400` would deny the
// broker's own uid as readily as the agent's, and the usual way round that —
// `fsGroup` — is pod-scoped and would hand the agent a supplementary group
// instead. What makes the agent unable to read the token is that the mount is
// not in its mount namespace at all; the mode it is mounted with is then
// irrelevant, and pretending otherwise would be the kind of overclaim
// PEN-3183 §8 prohibits. The uid split below is defence in depth against a
// future `shareProcessNamespace`, not the mechanism.
// ---------------------------------------------------------------------------

/**
 * The broker container's name.
 *
 * A constant rather than a literal because `findPrivilegedContainersBesideBroker`
 * identifies the broker by name to exempt it, and a drift between the two would
 * silently exempt the wrong container — or, worse, exempt nothing and make the
 * backstop refuse every brokered pod.
 */
const GITHUB_BROKER_CONTAINER_NAME = "github-publish-broker";

/** Directory holding the broker socket, shared with the agent container. */
const GITHUB_BROKER_SOCKET_DIR = "/var/run/paperclip-github-broker";
const GITHUB_BROKER_SOCKET_PATH = `${GITHUB_BROKER_SOCKET_DIR}/broker.sock`;
const GITHUB_BROKER_SOCKET_VOLUME = "github-broker-sock";

/**
 * A shared `/tmp`.
 *
 * Needed because `gh --body-file /tmp/body.md` is the documented way to pass
 * authored text through the egress scrubber (the stdin form is refused), and
 * the broker has to READ that file to scrub it. Scrubbing agent-side and
 * trusting the result on the broker side is precisely the "gate on issuance,
 * not on use" error PEN-3183 §5 names, so the file has to cross, not the
 * verdict.
 *
 * Pushed to the FRONT of the agent's mount list: `/tmp/prompt` is already
 * mounted, and this builder's own shadowing backstop refuses a parent mounted
 * after its child (Kubernetes admits such a Pod and the child is then
 * unreachable — BLO-40401).
 */
const GITHUB_BROKER_TMP_VOLUME = "shared-tmp";
const GITHUB_BROKER_TMP_MOUNT_PATH = "/tmp";

/**
 * Scratch mounted in the BROKER CONTAINER ONLY.
 *
 * The broker creates its per-invocation `GH_CONFIG_DIR` here. It must not use
 * the shared `/tmp` above: `mkdtemp` makes a 0700 directory, but its parent is
 * an `emptyDir` the agent can write and Kubernetes sets no sticky bit on one,
 * so uid 1000 can rename that directory away and put its own in its place —
 * and `gh` would then read an alias out of it and run shell beside the
 * credential. Kept out of the agent's mount list for the same reason the
 * credential is (`BROKER_PRIVATE_DIR` in adapter-utils; §7.3 of the decision
 * doc on why the namespace, not the mode, is the mechanism).
 *
 * ⚠ `/var/lib`, not `/run`: `/var/run` is a symlink to `/run` on this image,
 * and {@link GITHUB_BROKER_SOCKET_DIR} — which the AGENT mounts — is
 * `/var/run/paperclip-github-broker`. A private dir at
 * `/run/paperclip-github-broker` is the same directory, so it would be
 * agent-writable. The shadowing backstop below compares literal mount paths
 * and would admit the pair silently.
 */
const GITHUB_BROKER_PRIVATE_VOLUME = "github-broker-private";
const GITHUB_BROKER_PRIVATE_DIR = "/var/lib/paperclip-github-broker";

/** Loopback port of the broker's read-only fetch door (BLO-65807). */
const GITHUB_BROKER_FETCH_PORT = 17418;

/** uid the broker runs as. Anything but 1000; see the uid note above. */
const GITHUB_BROKER_UID = 1001;

/**
 * Environment variable names that are THEMSELVES a GitHub push credential.
 *
 * The mount diversion below moves the credential *Secret volume* out of the
 * agent container. It does nothing about a credential delivered as an
 * environment variable, and that is a real second delivery route rather than a
 * hypothetical one: `GH_SEAT_TOKEN_VALUE` exists precisely so a token can be
 * given to one agent without mounting it fleet-wide (BLO-18927), and
 * `translateGithubSeatTokenForExecutionTarget` (server/src/services/
 * heartbeat.ts) expands it into `GH_TOKEN`/`GITHUB_TOKEN` in `adapterConfig.
 * env` — layer 4 here, which lands in the agent container's env.
 *
 * With one of these present the boundary is simply absent, and it fails in the
 * direction that looks fine: the mount is gone, every assertion about mount
 * paths passes, and `/usr/bin/git push` still authenticates. The route is the
 * system git scope — `Dockerfile.runtime` writes
 * `credential.https://github.com.helper = !/usr/bin/gh auth git-credential`
 * into `/etc/gitconfig`, which every git in the pod loads — and
 * `scripts/gh-token-wrapper.sh` answers it from `GH_SEAT_TOKEN_VALUE` in its
 * FIRST branch, before any broker consideration. So no intent and no knowledge
 * of where the credential lives is required, which is PEN-3183 §4.0: the
 * control's own threat, accidental disclosure, not the deliberate one.
 *
 * A SUPERSET of the credential names the broker hands to its own children
 * ({@link INHERITED_ENV_NAMES} in `github-publish-broker.ts`), which carries
 * three: `GH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_PERSONAL_ACCESS_TOKEN`. The extra
 * one here is `GH_SEAT_TOKEN_VALUE`, and the asymmetry is correct in both
 * directions: the broker has no reason to forward the seat token (its own
 * token wrapper does not read it), while this check must refuse it, because
 * `gh-token-wrapper.sh` answers the system credential helper from it directly
 * — it is the delivery route this whole refusal exists for.
 *
 * Kept in step deliberately in the one direction that matters: a name the
 * broker treats as a credential is a name the agent container must not carry.
 */
const AGENT_GITHUB_CREDENTIAL_ENV_NAMES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITHUB_PERSONAL_ACCESS_TOKEN",
  "GH_SEAT_TOKEN_VALUE",
] as const;

/**
 * Credential-shaped env names present on the agent container, in order.
 *
 * Matched on NAME, and a `valueFrom` entry counts exactly as much as a literal
 * one: routing a value through a `secretKeyRef` changes where the Job stores
 * it, not whether the process can read it out of its own environment.
 *
 * SCOPE, stated because the defect this function exists to fix was caused by a
 * check whose name claimed more than it tested. This reads the container's
 * `env` LIST ONLY. It does not and cannot cover `envFrom`: a `secretRef` there
 * injects every key of the referenced Secret, and those keys are not in the
 * PodSpec -- they are in the Secret -- so no manifest-time check can enumerate
 * them. `selfPod.inheritedEnvFrom` is filtered by `isAgentInheritableEnvFromRef`
 * (k8s-client.ts) by NAME rather than by key, so a GitHub credential placed in
 * an inheritable `envFrom` source would reach the agent container past this
 * refusal. That is a real residual, recorded in section 7.3 of the decision
 * doc; do not read a green render as "no credential in this container".
 */
export function findAgentGitHubCredentialEnvNames(env: k8s.V1EnvVar[]): string[] {
  const present = new Set(env.map((e) => e.name));
  return AGENT_GITHUB_CREDENTIAL_ENV_NAMES.filter((n) => present.has(n));
}

/** Where the image installs the egress wrappers and the broker runtime. */
const GITHUB_BROKER_WRAPPER_DIR = "/usr/local/libexec/paperclip/bin";
const GITHUB_BROKER_RUNTIME_JS =
  "/opt/paperclip-bundled-adapters/node_modules/@paperclipai/adapter-utils/dist/github-publish-broker-runtime.js";

/**
 * Does this inherited Secret volume carry a GitHub credential?
 *
 * Matched on the MOUNT PATH rather than the Secret or volume name, because the
 * mount path is what the consumers resolve: `PAPERCLIP_GITHUB_TOKEN_FILE` and
 * the credential helper both name a file under `/etc/paperclip/secrets/
 * github-*token/`, and that is the thing the agent container must stop being
 * able to open. A Secret renamed in the chart keeps working; a Secret mounted
 * somewhere else would not be found by its consumers either.
 *
 * Fails in the SAFE direction when it is wrong in one way and the unsafe
 * direction in the other, so the manifest test asserts the outcome (no
 * credential path reachable from the agent container) rather than this
 * predicate's return value.
 */
export function isGitHubCredentialSecretVolume(mountPath: string): boolean {
  // Trailing separators trimmed the same way the collision map below trims
  // them, so `/etc/paperclip/secrets/github-token/` and the bare path are one
  // value here. Not a shared helper with that map: this one is reached from
  // module scope and that one closes over the builder's locals.
  const normalized = mountPath.replace(/\/+$/, "") || "/";
  return /^\/etc\/paperclip\/secrets\/github-[a-z0-9-]*token$/.test(normalized);
}

/**
 * The broker sidecar.
 *
 * Deployed as a native sidecar (initContainer with `restartPolicy: "Always"`),
 * the same shape as the DinD sidecar above: it starts before the agent
 * container, lives for the Job, and terminates when the agent exits.
 *
 * Runs the SAME image as the agent, so the wrapper it re-enters and the
 * scanner it runs are byte-identical to the ones the agent would have run.
 * That is what keeps the tested door parity true: the broker has no notion of
 * its own about what a push may contain (PEN-3183 §8).
 *
 * `umask 0002` because the repository belongs to uid 1000 and a lazy fetch in a
 * partial clone writes packs into it. The broker shares gid 1000 so those land
 * group-writable rather than leaving files the agent cannot subsequently
 * update. Refs and upstream settings are recorded by the agent-side client.
 */
function buildGitHubPublishBrokerSidecar(opts: {
  image: string;
  imagePullPolicy: string;
  workspaceRoot: string;
  scratchRoot?: string;
  secretMounts: k8s.V1VolumeMount[];
  dataMounts: k8s.V1VolumeMount[];
  env: k8s.V1EnvVar[];
}): k8s.V1Container {
  const command =
    `umask 0002; exec ${GITHUB_BROKER_WRAPPER_DIR}/paperclip-github-token-env ` +
    `/usr/local/bin/node ${GITHUB_BROKER_RUNTIME_JS}`;
  return {
    name: GITHUB_BROKER_CONTAINER_NAME,
    image: opts.image,
    imagePullPolicy: opts.imagePullPolicy,
    command: ["sh", "-c", command],
    env: [
      ...opts.env,
      { name: "PAPERCLIP_GITHUB_BROKER_SOCKET", value: GITHUB_BROKER_SOCKET_PATH },
      { name: "PAPERCLIP_GITHUB_BROKER_WORKSPACE_ROOT", value: opts.workspaceRoot },
      ...(opts.scratchRoot ? [{ name: "PAPERCLIP_GITHUB_BROKER_SCRATCH_ROOT", value: opts.scratchRoot }] : []),
      { name: "PAPERCLIP_GITHUB_BROKER_FETCH_PORT", value: String(GITHUB_BROKER_FETCH_PORT) },
    ],
    securityContext: {
      capabilities: { drop: ["ALL"] },
      readOnlyRootFilesystem: false,
      runAsNonRoot: true,
      runAsUser: GITHUB_BROKER_UID,
      runAsGroup: 1000,
      allowPrivilegeEscalation: false,
    },
    resources: {
      requests: { cpu: "50m", memory: "128Mi" },
      limits: { cpu: "1", memory: "512Mi" },
    },
    volumeMounts: [
      { name: GITHUB_BROKER_TMP_VOLUME, mountPath: GITHUB_BROKER_TMP_MOUNT_PATH },
      { name: GITHUB_BROKER_PRIVATE_VOLUME, mountPath: GITHUB_BROKER_PRIVATE_DIR },
      ...opts.dataMounts,
      ...opts.secretMounts,
      { name: GITHUB_BROKER_SOCKET_VOLUME, mountPath: GITHUB_BROKER_SOCKET_DIR },
    ],
    // Holds the agent container until the fetch door listens: the socket is created after it.
    // Exec, because the kubelet cannot reach a loopback-only port.
    startupProbe: {
      exec: { command: ["test", "-S", GITHUB_BROKER_SOCKET_PATH] },
      periodSeconds: 1,
      failureThreshold: 60,
    },
    restartPolicy: "Always",
  };
}

/**
 * Shell snippet the main container prepends to its command when the DinD
 * sidecar is enabled. Polls for the shared socket to appear (sidecar
 * dockerd needs ~5–15 s to come up) and bails out if it never does, so
 * agent runs never silently proceed without docker available.
 */
const DIND_WAIT_PREAMBLE =
  `i=0; while [ ! -S ${DIND_SOCKET_PATH} ] && [ $i -lt 60 ]; do sleep 0.5; i=$((i+1)); done; ` +
  `if [ ! -S ${DIND_SOCKET_PATH} ]; then echo "dind sidecar socket ${DIND_SOCKET_PATH} never appeared after 30s" >&2; exit 1; fi`;

/**
 * Resolve the ServiceAccount a Job pod runs as. An unset per-agent
 * `serviceAccountName` used to be silently admitted as the namespace's bare
 * `default` ServiceAccount — an identity with no cluster-scoped read. That
 * silent fallback cost a full misdiagnosed incident (BLO-21499) before the
 * cause was traced to identity rather than RBAC drift. Binding cluster read
 * to `default` itself was rejected there: `default` is the ambient identity
 * every unconfigured pod in the namespace receives, including ad-hoc preview
 * workloads, so granting it read would be a fail-open grant to all of them.
 *
 * Resolution order: per-agent config, then an explicit fleet-wide default
 * (PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME set on the adapter Deployment, an
 * opt-in ops action — mirrors PAPERCLIP_NAMESPACE's role in
 * `readInClusterNamespace()`). If neither resolves, refuse to build the Job
 * manifest so misprovisioning surfaces at launch as a named, actionable
 * error instead of a scattered `Forbidden` days later.
 *
 * PEN-6275: the resolved name is then checked against an operator-controlled
 * allowlist (PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES). Until that landed this
 * function took `config.serviceAccountName` VERBATIM — no allowlist, no
 * pattern, no validation — and the adapter sets
 * `automountServiceAccountToken` nowhere, so the pod inherits it from the
 * ServiceAccount the config NAMES. Naming a sibling account in the namespace
 * therefore does not relabel the pod; it mounts that account's RBAC at
 * /var/run/secrets/kubernetes.io/serviceaccount/token.
 *
 * WHY THE GATE IS HERE rather than upstream at the config merge. Three scopes
 * can write this key and they are not all reachable from one place:
 * the agent row, the issue-scope `assigneeAdapterOverrides.adapterConfig`
 * overlay, and `mergeEnvironmentConfig` (execute.ts), which copies an
 * execution target's config over the adapter config for every non-null key.
 * PEN-6247 pinned the key into the server's AGENT_SCOPE_ONLY_CONFIG_KEYS,
 * which closes the overlay and leaves the other two — and environment scope is
 * not a theoretical route, it is the production writer of this key for the
 * Penstock fleet. `resolveServiceAccountName` is the chokepoint DOWNSTREAM of
 * all three FOR THIS ADAPTER.
 *
 * SCOPE, because the sentence above is about `claude_k8s` and not about the
 * fleet. `vendor/paperclip-adapter-opencode-k8s` is vendored into the same
 * image, renders the same `app.kubernetes.io/component: agent-job` label, and
 * has its own `resolveServiceAccountName` reading the same env var — a
 * deliberate copy, since the two packages have no dependency edge. An operator
 * who sets the allowlist gates both. Keep them in step: a change to the env var
 * name or the parse rules here is only half a change.
 *
 * WHY UNSET MEANS NOT ENFORCED. Measured 2026-11-09: 39 live agent-job pods in
 * ns `paperclip` resolve to four different ServiceAccounts, and 21 of them
 * mount a token. A resolver that refused on an unset allowlist would fail
 * every dispatch in the fleet on the deploy that carried it. The value of this
 * gate is forcing somebody to enumerate which identities are appropriate for
 * agent runs — so it ships inert and an operator turns it on.
 *
 * WHY THE FLEET DEFAULT IS NOT EXEMPT, even though it is set by the same
 * operator on the same Deployment. The Blockcast overlay sets it to
 * `paperclip` — the control plane's own ServiceAccount, with
 * `automountServiceAccountToken: true` and a Role granting namespace-wide
 * `secrets` and `batch/jobs` — and 16 of those 39 pods reach it by the DEFAULT
 * with no per-agent value anywhere. Exempting the default would exempt
 * precisely the case this gate exists for, and the gate would read as shipped
 * while refusing nothing that actually occurs. A test pins that.
 */
// ---------------------------------------------------------------------------
// BLO-34477: per-child memory ceiling for tool-spawned processes.
//
// Agent Job pods run under cgroup v2 with kubelet's default
// `memory.oom.group=1`, so when the `claude` container hits its memory limit
// the kernel SIGKILLs EVERY process in the container as a group — the run dies
// (exit 137 / OOMKilled) even when the culprit was a single runaway child.
// Claude Code's Bash tool backgrounds, rather than kills, a command that
// exceeds its timeout, so one pathological grep/node/python can walk the whole
// cgroup to its limit unobserved (12 pods >5 GiB in 24 h; typical is ~0.5 GiB).
//
// The fix bounds each child, not the container: every shell the agent spawns
// applies RLIMIT_DATA (`ulimit -d`) from a file the init container writes onto
// the per-pod runtime-cache emptyDir, which both containers mount. zsh reads
// `$ZDOTDIR/.zshenv` on every start, and bash reads `$BASH_ENV` on a
// non-interactive start — but only off its rshd/sshd branch, which is why the
// claude container also sets `SHLVL=2` (see the env builder: socket stdin from
// libuv + SHLVL < 2 makes bash source ~/.bashrc and return before BASH_ENV, so
// without SHLVL the bash arm delivers nothing). Together they bind every
// Bash-tool command, and the cap is inherited by its descendants — but NOT by
// the already-running `claude` process, which is exec'd from `sh -c` (dash on
// this image; POSIX sh reads neither variable). A runaway child now fails alone
// with ENOMEM, and the model sees a real error instead of a silent orphan.
//
// Why the emptyDir and not `$HOME/.zshenv`: HOME may be a persistent, shared
// PVC path (legacy shared mode), a per-run runtime-cache path, or — with a
// custom `workspaceMountPath` — a path the init container cannot even see.
// The emptyDir is per-pod, always mounted in both containers, and dies with
// the pod, so the cap is rewritten fresh every run with no marker, no shared
// file to race on, and no stale value to un-append. The ZDOTDIR stubs chain to
// the user's own `$HOME/.z*` files, and the `BASH_ENV` stub chains
// `$HOME/.bashrc`, so nothing an agent relies on is lost — the cap is added to
// the environment HOME would have given it, not substituted for it.
//
// RLIMIT_DATA rather than RLIMIT_AS: `claude` maps ~73 GiB of virtual address
// space (V8 pointer-compression cages) against <1 GiB resident, so no `-v`
// value that leaves node runnable is below an 8 GiB cgroup. RLIMIT_DATA counts
// writable private anonymous mappings — actual heap growth — which is what
// fills the cgroup.
//
// The default cap is half the container memory limit: the largest child plus
// everything else in the container (bounded above by the request-sized
// baseline, which is well under the other half) stays below the cgroup limit,
// so the group kill cannot be reached by one child. `resources.limits.toolMemoryKb`
// overrides it per agent; `0` disables the cap.
// ---------------------------------------------------------------------------

export const TOOL_MEMORY_LIMIT_CONFIG_KEY = "resources.limits.toolMemoryKb";
/**
 * Lowest cap the *derived* default may resolve to. V8 reserves its CodeRange
 * up front and aborts before running a line (`Failed to reserve virtual memory
 * for CodeRange`) when RLIMIT_DATA is below ~576 MiB (measured: 544 MiB fails,
 * 576 MiB starts, in the agent image and on node 24). Half of a 128Mi-1Gi
 * limit lands under that, so every node/npm/npx/pnpm a tool shell runs would
 * die while `claude` itself stays healthy. 768 MiB leaves margin. An explicit
 * `toolMemoryKb` is not clamped: an operator passing a small value said so.
 */
export const TOOL_MEMORY_LIMIT_FLOOR_KB = 768 * 1024;
export const TOOL_RLIMIT_DIR = `${RUNTIME_CACHE_MOUNT_PATH}/tool-rlimit`;
/** Sourced by zsh via the `ZDOTDIR` stub, and by bash via the `bashenv.sh` stub. */
export const TOOL_RLIMIT_FILE = `${TOOL_RLIMIT_DIR}/rlimit.sh`;
/**
 * `BASH_ENV` target. A bash-specific stub rather than `rlimit.sh` itself:
 * clearing bash's rshd/sshd branch (see `SHLVL` in the env builder) also stops
 * bash sourcing `$HOME/.bashrc`, which on a shared-HOME agent is a real file
 * supplying `ANTHROPIC_BASE_URL`/`CCROTATE_SERVE_*`, `JAVA_HOME` and `PATH`
 * entries. This stub applies the cap and then chains `$HOME/.bashrc`, so the
 * agent keeps the environment it would have had from HOME alone, plus the cap —
 * the same invariant the ZDOTDIR stubs already hold for zsh. It must be a
 * separate file from `rlimit.sh`: the `.zshenv` stub and the POSIX-`sh` path
 * source `rlimit.sh` directly, and chaining a bash rc inside it would pull
 * `.bashrc` into zsh and sh.
 */
export const TOOL_RLIMIT_BASHENV = `${TOOL_RLIMIT_DIR}/bashenv.sh`;
/** `ZDOTDIR` for the claude container; holds chaining stubs for every zsh dotfile. */
export const TOOL_RLIMIT_ZDOTDIR = `${TOOL_RLIMIT_DIR}/zdotdir`;
/** Every dotfile zsh looks up under ZDOTDIR; each stub defers to `$HOME/<name>`. */
export const ZSH_DOTFILES = [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout"] as const;

const MEMORY_QUANTITY_RE = /^([0-9]+)(Ki|Mi|Gi|Ti|Pi|k|M|G|T|P)?$/;
const MEMORY_UNIT_BYTES: Record<string, number> = {
  "": 1,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
};

/**
 * Parse an integer Kubernetes memory quantity (`8Gi`, `6144Mi`, `2G`, plain
 * bytes) to whole KiB. Fractional quantities (`1.5Gi`) and the `m`
 * (milli) suffix are rejected: the value feeds `ulimit -d`, which takes
 * integer KiB, and a memory limit expressed that way is an operator error
 * worth surfacing at manifest-build time rather than rounding silently.
 */
export function parseMemoryQuantityToKiB(raw: string, field: string): number {
  const match = MEMORY_QUANTITY_RE.exec(raw.trim());
  if (!match) {
    throw new Error(`${field} must be an integer Kubernetes memory quantity such as 8Gi or 6144Mi: ${raw}`);
  }
  const kib = Math.floor((Number(match[1]) * MEMORY_UNIT_BYTES[match[2] ?? ""]) / 1024);
  if (!Number.isSafeInteger(kib) || kib <= 0) {
    throw new Error(`${field} must be at least 1Ki: ${raw}`);
  }
  return kib;
}

/**
 * Resolve the RLIMIT_DATA cap (KiB) applied to tool-spawned children. Unset
 * derives half of the container memory limit; an explicit non-negative integer
 * (number or digit string) wins; `0` disables the cap. A malformed explicit
 * value throws — it is interpolated into a shell command, so only digits may
 * pass. A container limit this derivation cannot read (a legal but fractional
 * Kubernetes quantity such as `1.5Gi`, or a unit outside the parser) is NOT a
 * reason to refuse the Job: that limit was already valid before this cap
 * existed and the cluster still enforces it. It degrades to no cap (`0`) with
 * a warning so the operator can pin `toolMemoryKb` explicitly. A derived value
 * below `TOOL_MEMORY_LIMIT_FLOOR_KB` is raised to the floor, also with a warning.
 */
export function resolveToolMemoryLimitKb(
  config: Record<string, unknown>,
  containerMemoryLimit: string,
  warn: (message: string) => void = (message) => console.warn(message),
): number {
  const raw = config[TOOL_MEMORY_LIMIT_CONFIG_KEY];
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    let derived: number;
    try {
      derived = Math.floor(parseMemoryQuantityToKiB(containerMemoryLimit, "resources.limits.memory") / 2);
    } catch (error) {
      warn(
        `resources.limits.memory=${JSON.stringify(containerMemoryLimit)} cannot be halved into a tool RLIMIT_DATA cap ` +
          `(${error instanceof Error ? error.message : String(error)}); running tool children with no RLIMIT_DATA cap. ` +
          `Set ${TOOL_MEMORY_LIMIT_CONFIG_KEY} (KiB) explicitly to cap them.`,
      );
      return 0;
    }
    if (derived < TOOL_MEMORY_LIMIT_FLOOR_KB) {
      warn(
        `half of resources.limits.memory=${JSON.stringify(containerMemoryLimit)} is ${derived} KiB, below the ` +
          `${TOOL_MEMORY_LIMIT_FLOOR_KB} KiB floor (node aborts at startup below ~576 MiB); raising the tool RLIMIT_DATA cap to ${TOOL_MEMORY_LIMIT_FLOOR_KB} KiB. ` +
          `Set ${TOOL_MEMORY_LIMIT_CONFIG_KEY} (KiB) explicitly to override.`,
      );
      return TOOL_MEMORY_LIMIT_FLOOR_KB;
    }
    return derived;
  }
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^[0-9]+$/.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${TOOL_MEMORY_LIMIT_CONFIG_KEY} must be a non-negative integer number of KiB (0 disables the cap): ${String(raw)}`);
  }
  return value;
}

/**
 * Shell lines for the write-prompt init container (busybox `sh`) that install
 * the cap under `dir` (the runtime-cache emptyDir, mounted by both containers):
 *
 *  1. `<dir>/rlimit.sh` — the `ulimit -d` line (or a "disabled" comment when
 *     the cap is 0, so the stubs always point at a readable file).
 *  2. `<dir>/bashenv.sh` — the `BASH_ENV` target: sources rlimit.sh, then the
 *     user's `$HOME/.bashrc`. Separate from rlimit.sh because zsh and POSIX sh
 *     source that file directly and must not pull in a bash rc.
 *  3. `<dir>/zdotdir/.zshenv` — sources rlimit.sh, then the user's
 *     `$HOME/.zshenv`. The other zsh dotfiles get pure chaining stubs so an
 *     interactive/login zsh under `ZDOTDIR` behaves exactly as it would with
 *     HOME alone. `$HOME` is deliberately left unexpanded: the shell that
 *     sources the stub resolves it.
 *
 * Everything is rewritten unconditionally: the emptyDir is per-pod, so there is
 * no earlier state to preserve and a changed cap takes effect on the next run.
 */
export function buildToolRlimitInitShell(dir: string, limitKb: number): string[] {
  const q = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const rlimitFile = `${dir}/rlimit.sh`;
  const bashenvFile = `${dir}/bashenv.sh`;
  const zdotdir = `${dir}/zdotdir`;
  const rlimitLines = [
    "# paperclip claude_k8s (BLO-34477): RLIMIT_DATA cap for tool-spawned children so a runaway fails alone with ENOMEM instead of the cgroup OOM-killing the whole run. Rewritten by the write-prompt init container on every run.",
    limitKb > 0 ? `ulimit -d ${limitKb} 2>/dev/null || true` : `# cap disabled (${TOOL_MEMORY_LIMIT_CONFIG_KEY}=0)`,
  ];
  const chain = (name: string) => `if [ -r "$HOME/${name}" ]; then . "$HOME/${name}"; fi`;
  const parts = [
    `mkdir -p ${q(zdotdir)}`,
    `printf '%s\\n' ${rlimitLines.map(q).join(" ")} > ${q(rlimitFile)}`,
    // Cap first, then the user's own .bashrc — SHLVL=2 means bash no longer
    // reads it on its own, so without this chain the fix would silently strip
    // the pod's environment file from a directly-spawned bash.
    `printf '%s\\n' ${[`. ${q(rlimitFile)}`, chain(".bashrc")].map(q).join(" ")} > ${q(bashenvFile)}`,
  ];
  for (const name of ZSH_DOTFILES) {
    const lines = name === ".zshenv" ? [`. ${q(rlimitFile)}`, chain(name)] : [chain(name)];
    parts.push(`printf '%s\\n' ${lines.map(q).join(" ")} > ${q(`${zdotdir}/${name}`)}`);
  }
  return parts;
}

/**
 * Operator-controlled allowlist of ServiceAccount names an agent Job pod may
 * run as. Comma- or whitespace-separated, set on the paperclip Deployment
 * beside PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME.
 *
 * UNSET MEANS NOT ENFORCED, and that is deliberate rather than an oversight:
 * see `resolveServiceAccountName` for why, and for why the fleet default is
 * NOT implicitly exempt.
 */
export const SERVICE_ACCOUNT_ALLOWLIST_ENV = "PAPERCLIP_ALLOWED_SERVICE_ACCOUNT_NAMES";

/**
 * Parse the allowlist env var. Returns `null` for "no allowlist configured"
 * and a non-empty Set otherwise — the two are different dispositions, so they
 * get different types rather than an empty Set standing for both. An empty or
 * whitespace-only value parses to `null`, matching the `.trim()` discipline on
 * the other two values this resolver reads.
 *
 * Exported for unit tests.
 */
export function parseServiceAccountAllowlist(raw: string | null | undefined): Set<string> | null {
  const names = (raw ?? "")
    .split(/[\s,]+/)
    .map((name) => name.trim())
    .filter(Boolean);
  return names.length > 0 ? new Set(names) : null;
}

export function resolveServiceAccountName(config: Record<string, unknown>): string {
  const perAgent = asString(config.serviceAccountName, "").trim();
  const fleetDefault = (process.env.PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME ?? "").trim();
  const resolved = perAgent || fleetDefault;
  if (!resolved) {
    throw new Error(
      'claude_k8s: no serviceAccountName resolved for this agent\'s Job pods. Set the agent\'s "Service Account" config field (serviceAccountName), or set PAPERCLIP_DEFAULT_SERVICE_ACCOUNT_NAME on the paperclip Deployment for a fleet-wide default. Refusing to fall back to the namespace\'s `default` ServiceAccount, which has no cluster-scoped read (BLO-21812).',
    );
  }
  const allowlist = parseServiceAccountAllowlist(process.env[SERVICE_ACCOUNT_ALLOWLIST_ENV]);
  if (allowlist && !allowlist.has(resolved)) {
    throw new Error(
      `claude_k8s: refusing to build a Job pod running as ServiceAccount "${resolved}" — it is not in ${SERVICE_ACCOUNT_ALLOWLIST_ENV} (${[...allowlist].sort().join(", ")}). `
        + "The pod inherits automountServiceAccountToken from the ServiceAccount it NAMES, so naming a sibling account in this namespace does not relabel the pod — it mounts that account's RBAC. "
        + "Either correct the value for this agent, or add this name to the allowlist on the paperclip Deployment once someone has decided the identity is appropriate for agent runs (PEN-6275).",
    );
  }
  return resolved;
}

export function buildJobManifest(input: JobBuildInput): JobBuildResult {
  const { ctx, selfPod, promptBundle, promptBundleProjection, promptBundleSkillLinks, runtimePromptPath } = input;
  const { runId, agent, runtime, config: rawConfig, context } = ctx;
  const config = parseObject(rawConfig);

  // Resolve config values
  const namespace = asString(config.namespace, "") || selfPod.namespace;
  const serviceAccountName = resolveServiceAccountName(config);
  const image = asString(config.image, "") || selfPod.image;
  // PEN-5017 (Ally review of #3112). `config` is the MERGED run config, and an
  // issue-scope `assigneeAdapterOverrides.adapterConfig` is overlaid into it
  // last — so `image` above is settable by anyone who can create or patch an
  // issue assigned to this agent, which includes the agent itself.
  //
  // That is fine for the agent container: once the broker is rendered, the
  // agent container holds no GitHub credential at all, so what it runs is its
  // own business. It is NOT fine for the broker, which execs
  // `paperclip-github-token-env` and the broker runtime JS *out of this image*
  // with the push credential in its environment. Rendering the broker from the
  // overridable value would let an agent keep `enableGitHubPublishBroker`
  // pinned exactly as the server guard intends and still choose the code that
  // runs at uid 1001 holding the token — the boundary declined by a sibling
  // key rather than by the gate.
  //
  // `ctx.agent.adapterConfig` is the agent row verbatim, before any merge, so
  // it is the one image value in this function that no OVERLAY can move. Same
  // resolution rule as above, against that object.
  //
  // ⛔ That used to read "the one image value in this function with agent
  // provenance", and the implied premise — that the agent row is operator
  // controlled — was measured FALSE on 2026-11-08 (PEN-6188): `agent_config:
  // update` resolves `allow_self`, so the subject agent could PATCH its own
  // row. Pinning the broker here is only as strong as the row it reads.
  //
  // What makes the sentence true today is a SECOND control, server-side and in
  // a different repo layer: `routes/agents.ts` refuses an agent-authored write
  // of `adapterConfig.image` on the agent row (`agentActorUnwritableConfig
  // Keys`, PEN-6259). This pin stops a lower SCOPE choosing the broker's code;
  // that guard stops the subject PRINCIPAL choosing it. Neither covers the
  // other, and this comment is not evidence for the second — if that guard is
  // ever removed, this line stops being true and nothing here will say so.
  //
  // Divergence is allowed rather than refused. If a lower scope points the
  // agent container at a different image, the broker still runs the operator's
  // image, and any resulting socket-protocol mismatch fails loudly at publish
  // time — a self-inflicted availability fault with no credential in it.
  // Throwing instead would hand every actor able to assign an issue a way to
  // fail this agent's dispatches outright, which is the trade PEN-3183 §7.5
  // declines for the gate key itself.
  const brokerImage = asString(parseObject(agent?.adapterConfig).image, "") || selfPod.image;
  // Throws on anything but an exact version or "image" — the value is shell-interpolated.
  const claudeCodeVersion = resolveClaudeCodeVersion(config.claudeCodeVersion);
  const enableDocker = asBoolean(config.enableDocker, false);
  // PEN-4933 / PEN-3183 D1. Default OFF, and this is a ROLLOUT gate, not a kill
  // switch on the egress refusals — §6 of the decision document records why one
  // of those must never exist. With it off the pod is exactly what it was
  // before: the credential mounted into the agent container, the accepted
  // residual of §7 still running. With it on the credential moves to a sidecar
  // and the agent cannot authenticate at all, which changes every agent's
  // publish path fleet-wide. That is the one failure mode §6 cites as the
  // reason D4 was deferred, so it gets a soak behind a flag rather than a flag
  // day. Once enabled it must not be switched back off to clear an incident
  // without re-opening the §7 acceptance with Security.
  const enableGitHubPublishBroker = asBoolean(config.enableGitHubPublishBroker, false);
  const dockerImage = asString(config.dockerImage, "docker:28-dind");
  const dockerCpuLimit = asString(config.dockerCpuLimit, "4");
  const dockerMemoryLimit = asString(config.dockerMemoryLimit, "8Gi");
  const model = asString(config.model, "");
  const effort = asString(config.effort, "");
  const maxTurns = asNumber(config.maxTurnsPerRun, 0);
  // K8s Job pods are always unattended — no one to approve permission prompts
  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, true);
  const extraArgs = asStringArray(config.extraArgs);
  const agentCommand = validateAgentCommand(config.agentCommand, "claude");
  const usesExternalLauncher = agentCommand !== "claude";
  const ponytailPluginPath = validatePonytailPluginPath(config.ponytailPluginPath);
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const ttlSeconds = asNumber(config.ttlSecondsAfterFinished, 300);
  const hasConfigKey = (key: string) => Object.prototype.hasOwnProperty.call(config, key);
  const configuredNodeSelector = parseKeyValueConfig(config.nodeSelector);
  const nodeSelector = hasConfigKey("nodeSelector") ? configuredNodeSelector : selfPod.nodeSelector;
  const configuredTolerations = Array.isArray(config.tolerations) ? config.tolerations : [];
  const tolerations = hasConfigKey("tolerations") ? configuredTolerations : selfPod.tolerations;
  const extraLabels = parseKeyValueConfig(config.labels);
  const isolation = resolveJobIsolation(ctx, config);

  // Resolve working directory — use workspace cwd, fall back to /paperclip
  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const configuredCwd = asString(config.cwd, "");
  const workingDir = isolation.enabled ? isolation.workspaceRoot : workspaceCwd || configuredCwd || "/paperclip";
  const containerWorkingDir =
    isolation.mode === "run" && workspaceCwd && workspaceCwd !== isolation.workspaceRoot
      ? isolation.root || path.posix.dirname(isolation.workspaceRoot) || "/paperclip"
      : workingDir;

  // Build a deterministic, collision-resistant job name within the 63-char
  // DNS label limit.  Layout: "ac-{agentSlug}-{runSlug}-{hash}" where the
  // hash is derived from the raw (un-truncated) agent+run IDs.
  const agentSlug = sanitizeForK8sName(agent.id, 16);
  const runSlug = sanitizeForK8sName(runId, 16);
  const hash = shortHash(`${agent.id}:${runId}`);
  const jobName = `ac-${agentSlug}-${runSlug}-${hash}`;

  // Hoisted above the prompt block for PEN-5189 (PEN-4932 invariant 7).
  //
  // `resolveResumableClaudeSessionId` below has to know whether the Job's volume
  // is the server's own, because its `existsSync` runs server-side against a pod
  // address. The derivation itself is unchanged and still belongs to the volume
  // block further down — it is MOVED, not copied. A second copy here would be
  // free to drift from the one the mount actually uses, and this predicate
  // deciding "resume" off a different claim than the Pod mounts is precisely the
  // class of bug invariant 7 is.
  const agentWorkspaceClaim = resolveAgentWorkspaceClaimName({
    config: rawConfig,
    agentId: agent?.id,
  });
  const dataClaimName = resolveDataClaimName({
    workspaceVolumeClaim: config.workspaceVolumeClaim,
    agentWorkspaceClaimName: agentWorkspaceClaim,
    selfPodPvcClaimName: selfPod.pvcClaimName,
  });
  const serverHoldsDataClaim = serverHoldsJobDataClaim({
    dataClaimName,
    selfPodPvcClaimName: selfPod.pvcClaimName,
  });

  // PEN-5234 — PEN-4932 invariant 9, and the largest of them: the artifact that
  // crosses the volume here is THE WORKING TREE THE RUN OPERATES ON.
  //
  // The writer is the SERVER. `realizeExecutionWorkspace` clones, fetches and
  // (for `git_worktree`, the default strategy for `isolated_workspace`) runs
  // `git worktree add` against server-local paths — rooted at the server's own
  // `/paperclip` mount. The reader is the POD, which reaches that tree only as
  // a `data`-volume `subPath` bind. Those are the same bytes only while the two
  // processes mount the same VOLUME, which is exactly `serverHoldsDataClaim`.
  // Nothing in the realization path is claim-aware: `agentWorkspaceClaim` and
  // friends appear here, in the isolation-reclaim services and in the reaper,
  // and in NONE of `workspace-runtime.ts`, `workspace-realization.ts` or
  // `execution-workspace-policy.ts`. So on a per-agent claim the server writes
  // to a volume the pod does not mount, and the two NEVER converge — the only
  // writer is on the wrong side of the boundary.
  //
  // ⛔ Refused, for the standing reason invariants 5 and 7 both record: do not
  // fix this by translating `workspaceCwd` to a server address. A prefix swap
  // is sound only where one volume is reachable from both processes at two
  // roots. Here the pod's volume is not reachable from the server at ANY path,
  // so a translation turns a wrong answer into a confidently wrong one.
  //
  // The failure is PERMISSIVE and SILENT in both isolation modes, which is why
  // it is refused at dispatch rather than reported. Under `run` isolation the
  // bootstrap below is guarded on the source repo existing and falls to its
  // `else` branch — written for stateless runs that legitimately start outside
  // a repository — handing the run an empty directory with no error, no
  // warning, exit 0 and complete parseable stdout. Every other isolation mode
  // mounts the execution workspace directly, so the cwd simply IS the empty
  // `subPath`. Either way the run has no code at all and still scores a PASS
  // against PEN-4932's done-when 1 ("two co-located pods report distinct volume
  // IDs"), which is the false-PASS this refusal exists to prevent.
  //
  // Scoped by `serverRealizedTree`, supplied by the server (`heartbeat.ts`,
  // `isWorkspaceLessFallbackWorkspaceDir`). A run that resolved no project and
  // no session is handed a workspace-less fallback directory precisely BECAUSE
  // it is empty, and that expectation holds on a per-agent claim exactly as it
  // does on the server's own — so those runs are unaffected, and an operator
  // nominating such an agent can still observe done-when 1 on a genuinely
  // working run. The discriminator is not re-derived here on purpose: `source`,
  // `repoUrl` and `workspaceId` each leak in one direction or the other (see
  // that helper), and only the server knows which directory it resolved.
  //
  // Absent means REFUSE. A server too old to send the field tells us nothing
  // about which case this is, and the costly direction is the silent empty run,
  // not a named refusal on a claim nobody has opted into yet.
  const serverRealizedTree = asBoolean(workspaceContext.serverRealizedTree, true);
  if (!serverHoldsDataClaim && workspaceCwd && serverRealizedTree) {
    throw new Error(
      `Refusing to dispatch: this Job's data volume is claim "${dataClaimName}", not the server's own `
        + `("${selfPod.pvcClaimName ?? ""}"), but its execution workspace "${workspaceCwd}" was realized by the `
        + `server onto the server's volume. The pod cannot reach it, so the run would start from an EMPTY `
        + `working tree and still exit 0 (PEN-5234, PEN-4932 invariant 9). Realization is not claim-aware; `
        + `moving it into the pod is the fix, and until then an agent with a project or session execution `
        + `workspace cannot run on a per-agent volume. Clear "enablePerAgentWorkspaceVolume" on this `
        + `agent, or nominate an agent that resolves no execution workspace.`,
    );
  }

  // Build prompt (same logic as claude_local)
  const promptTemplate = asString(
    config.promptTemplate,
    "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work.",
  );
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  const runtimeSessionModel = asString(runtimeSessionParams.model, "");
  const claudeResumeSessionId = resolveResumableClaudeSessionId({
    requestedSessionId: runtimeSessionId,
    requestedModel: model,
    sessionModel: runtimeSessionModel,
    workingDir,
    config,
    selfPod,
    claudeConfigDir: isolation.enabled ? `${isolation.sessionRoot}/.claude` : null,
    serverHoldsDataClaim,
  });
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const renderedBootstrapPrompt =
    !claudeResumeSessionId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const wakePrompt = renderPaperclipWakePrompt(context.paperclipWake, { resumedSession: Boolean(claudeResumeSessionId) });
  // Server's heartbeat composes `context.paperclipTaskMarkdown` for wakes
  // that carry first-class task context (PR-review wakes, issue wakes,
  // wake-comment wakes). renderPaperclipWakePrompt only covers the
  // issue/comment path via paperclipWake, so without this slot a
  // github_pr_* wake reaches the pod with NO PR number / repo in the
  // prompt and the reviewer agent has nothing to act on.
  const taskMarkdown = asString(context.paperclipTaskMarkdown, "").trim();
  // PEN-5336: gated on the PAYLOAD, not on the rendered string -- see
  // `wakeHasResumeDeltaContent`. A workspace warning must reach the prompt
  // without costing the run its heartbeat prompt.
  const shouldUseResumeDeltaPrompt =
    Boolean(claudeResumeSessionId) && wakeHasResumeDeltaContent(context.paperclipWake);
  const renderedPrompt = shouldUseResumeDeltaPrompt ? "" : renderTemplate(promptTemplate, templateData);
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const prompt = joinPromptSections([
    renderedBootstrapPrompt,
    wakePrompt,
    taskMarkdown,
    sessionHandoffNote,
    renderedPrompt,
  ]);
  const promptMetrics = {
    promptChars: prompt.length,
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    wakePromptChars: wakePrompt.length,
    taskMarkdownChars: taskMarkdown.length,
    sessionHandoffChars: sessionHandoffNote.length,
    heartbeatPromptChars: renderedPrompt.length,
  };

  // Per-agent MCP layering — adapterConfig.mcpServers is a map of
  // server-name → MCP server spec ({command, args, env, ...} for stdio
  // or {type: "http"|"sse", url} for transport-typed entries).
  // Always merge with the shared baseline at /paperclip/.mcp.json
  // (paperclip + prometheus + tempo + kubernetes-readonly + github,
  // written by the helm chart's seed-init) and ship the result with
  // claude --mcp-config + --strict-mcp-config so the agent gets exactly
  // the merged set with no surprise reads from disk.
  // Spread semantics: per-agent entries override baseline by name; new
  // entries are added. To swap kubernetes-readonly for ns-rw or admin,
  // override the "kubernetes" key. To add figma, set a new "figma" key.
  const perAgentMcpServers = parseObject(config.mcpServers);
  const baselineMcpServers = loadSharedMcpBaseline();
  const mergedMcpServers = { ...baselineMcpServers, ...perAgentMcpServers };
  let mergedMcpJson: string | null = null;
  if (Object.keys(mergedMcpServers).length > 0) {
    mergedMcpJson = JSON.stringify({ mcpServers: mergedMcpServers });
  }

  // Build Claude CLI args
  // Prefer the bundle's materialized instructions file over the raw config path.
  // Never inject --append-system-prompt-file on session resumes — the instructions
  // are already in the session cache and re-injecting wastes tokens.
  const rawInstructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const effectiveInstructionsFilePath =
    promptBundle?.instructionsFilePath ?? (rawInstructionsFilePath || null);
  const claudeArgs = ["--print", "-", "--output-format", "stream-json", "--verbose"];
  if (claudeResumeSessionId) claudeArgs.push("--resume", claudeResumeSessionId);
  if (dangerouslySkipPermissions) claudeArgs.push("--dangerously-skip-permissions");
  if (model) claudeArgs.push("--model", model);
  if (effort) claudeArgs.push("--effort", effort);
  if (maxTurns > 0) claudeArgs.push("--max-turns", String(maxTurns));
  if (effectiveInstructionsFilePath && !claudeResumeSessionId) {
    claudeArgs.push("--append-system-prompt-file", effectiveInstructionsFilePath);
  }
  if (promptBundle) claudeArgs.push("--add-dir", promptBundle.addDir);
  if (mergedMcpJson) {
    // --strict-mcp-config makes claude ignore the project-scope file at
    // workingDir/.mcp.json and use ONLY the file we materialize below.
    // Without it, claude would still read /paperclip/.mcp.json and merge
    // it on top of ours — losing per-agent overrides like kubernetes
    // ns-rw replacing readonly, since the project-scope file would win.
    claudeArgs.push("--mcp-config", "/tmp/prompt/mcp.json", "--strict-mcp-config");
  }
  if (ponytailPluginPath) claudeArgs.push("--plugin-dir", ponytailPluginPath);
  if (extraArgs.length > 0) claudeArgs.push(...extraArgs);

  // Build env vars. envSecretName is computed from jobName (already resolved
  // above) so sensitive-named vars can be wired to secretKeyRef in one pass.
  const envSecretName = `${jobName}-env`;
  const { envVars, sensitiveEnvData } = buildEnvVars(ctx, selfPod, config, isolation, envSecretName);
  if (runtimePromptPath && ctx.authToken) {
    sensitiveEnvData[RUNTIME_PROMPT_TOKEN] = ctx.authToken;
    envVars.push({
      name: RUNTIME_PROMPT_TOKEN,
      valueFrom: { secretKeyRef: { name: envSecretName, key: RUNTIME_PROMPT_TOKEN } },
    });
  }

  // Resource defaults — UI stores dotted keys (e.g. "resources.requests.cpu")
  // as flat config entries, so read them directly from config with the dotted key.
  // The memory request is sized from the measured distribution of per-run peak
  // working set (7d, n=10510 agent runs): mean 439 Mi, p95 1.06 GiB, p99 2.95
  // GiB, max 7.64 GiB. 1536Mi (= 1.5 GiB) sits just above p95, so ~96% of runs
  // stay within their request. It is deliberately NOT the mean — the request is
  // admission control, and the long tail is what the (unchanged) 8Gi limit
  // absorbs. Written as "1536Mi" rather than "1.5Gi" because Kubernetes
  // canonicalizes BinarySI quantities on read-back: the two are byte-identical,
  // but a live pod renders "1536Mi", so the literal here matches what anyone
  // greps for post-deploy.
  const containerResources: k8s.V1ResourceRequirements = {
    requests: {
      cpu: asString(config["resources.requests.cpu"], "1000m"),
      memory: asString(config["resources.requests.memory"], "1536Mi"),
    },
    limits: {
      cpu: asString(config["resources.limits.cpu"], "4000m"),
      memory: asString(config["resources.limits.memory"], "8Gi"),
    },
  };

  // Labels — system identifiers must pass RFC 1123 label value format.
  const sanitizedAgentId = sanitizeLabelValue(agent.id);
  const sanitizedRunId = sanitizeLabelValue(runId);
  const sanitizedCompanyId = sanitizeLabelValue(agent.companyId);
  const skippedLabels: string[] = [];
  if (!sanitizedRunId) skippedLabels.push("paperclip.io/run-id");
  if (!sanitizedCompanyId) skippedLabels.push("paperclip.io/company-id");
  const labels: Record<string, string> = {
    "app.kubernetes.io/managed-by": "paperclip",
    "app.kubernetes.io/component": "agent-job",
    // sanitizedAgentId null-check is enforced in execute.ts before Job creation
    "paperclip.io/agent-id": sanitizedAgentId ?? agent.id,
    "paperclip.io/adapter-type": "claude_k8s",
  };
  if (sanitizedRunId) labels["paperclip.io/run-id"] = sanitizedRunId;
  if (sanitizedCompanyId) labels["paperclip.io/company-id"] = sanitizedCompanyId;
  // Reattach-target labels: let a future execute() identify this Job as the
  // continuation of the same logical unit of work (same task + same resume
  // session) so it can attach to the running pod across a Paperclip restart
  // instead of deleting it and starting over (FAR-124).
  const taskIdRaw = asString(context.taskId, "") || asString(context.issueId, "");
  const taskLabel = taskIdRaw ? sanitizeLabelValue(taskIdRaw) : null;
  if (taskLabel) labels["paperclip.io/task-id"] = taskLabel;
  const sessionLabel = runtimeSessionId ? sanitizeLabelValue(runtimeSessionId) : null;
  if (sessionLabel) labels["paperclip.io/session-id"] = sessionLabel;
  if (isolation.enabled || isolation.source === "runtime") {
    labels["paperclip.io/isolation-mode"] = isolation.mode;
    labels["paperclip.io/isolation-key"] = isolation.key;
  }
  for (const [key, value] of Object.entries(extraLabels)) {
    if (key.startsWith("paperclip.io/") || key.startsWith("app.kubernetes.io/")) {
      skippedLabels.push(key);
    } else {
      labels[key] = value;
    }
  }

  // Volumes
  const volumes: k8s.V1Volume[] = [
    {
      name: "prompt",
      emptyDir: {},
    },
    {
      name: RUNTIME_CACHE_VOLUME_NAME,
      emptyDir: { sizeLimit: RUNTIME_CACHE_SIZE_LIMIT },
    },
  ];
  const volumeMounts: k8s.V1VolumeMount[] = [
    {
      name: "prompt",
      mountPath: "/tmp/prompt",
    },
    {
      name: RUNTIME_CACHE_VOLUME_NAME,
      mountPath: RUNTIME_CACHE_MOUNT_PATH,
    },
  ];

  // Mount shared PVC for /paperclip (session state, workspaces, data).
  //
  // Phase E.1 — when paperclip's k8s execution target supplies
  // `workspaceVolumeClaim` / `workspaceMountPath`, those win over the
  // adapter defaults derived from selfPod.  When unset, retain the
  // selfPod-derived PVC and the conventional /paperclip mount path.
  // `effectiveConfig` (built in execute.ts) lands these env-supplied
  // values into `config.workspaceVolumeClaim` / `config.workspaceMountPath`.
  //
  // PEN-4932 stage 4b adds one slot between those two: this agent's own claim,
  // when the agent is opted in. `execute.ts` provisions it from the SAME pure
  // derivation before calling this builder, which is the only thing keeping the
  // Job from mounting a claim nothing created.
  //
  // `agentWorkspaceClaim` / `dataClaimName` / `serverHoldsDataClaim` are
  // resolved ABOVE the prompt block rather than here — see the hoist comment
  // there. They are the same values; only the position moved.
  const dataMountPath = resolveDataMountPath(config);
  // Kubernetes rejects a Pod outright when one container declares two
  // volumeMounts at the same `mountPath`, so an operator-supplied
  // `workspaceMountPath` that happens to equal a path this builder already
  // emits (`/tmp/prompt`, `/runtime-cache`, or an inherited secret mount) does
  // not "win" — it produces a manifest that never admits, and the operator sees
  // an opaque API rejection rather than the config mistake that caused it.
  // `assertSafeAbsolutePath` in `resolveDataMountPath` does not catch this: it
  // validates the shape of the path, not whether the path is already taken.
  //
  // Fail closed at construction with a message that names the conflict. Only
  // EXACT duplicates are a conflict HERE — nesting (`/paperclip` alongside
  // `/paperclip/cache`) is legal when the parent is declared first, and stays
  // allowed. The per-container backstop below rejects the one nesting order
  // that is not legal: a parent declared AFTER the child it would hide
  // (BLO-40401).
  const normalizeMountPath = (value: string): string =>
    value.length > 1 ? value.replace(/\/+$/, "") : value;
  const claimedMountPaths = new Map<string, string>();
  for (const mount of volumeMounts) {
    claimedMountPaths.set(normalizeMountPath(mount.mountPath), mount.name);
  }
  const normalizedDataMountPath = normalizeMountPath(dataMountPath);
  const reservedCollision = claimedMountPaths.get(normalizedDataMountPath);
  if (reservedCollision) {
    throw new Error(
      `config.workspaceMountPath must not collide with the reserved "${reservedCollision}" mount at ${normalizedDataMountPath}`,
    );
  }
  claimedMountPaths.set(normalizedDataMountPath, "data");
  // The `data` volume is ALWAYS declared — PVC-backed when a claim is
  // configured, `emptyDir` otherwise.
  //
  // It was previously declared only alongside a claim, which forced every
  // consumer to mirror that condition on its mount. Two failure modes came out
  // of that, at different stages: an unconditional mount emitted a Pod that
  // Kubernetes rejects outright (a volumeMount naming an undeclared volume is
  // an admission error for the *whole* Pod), and the conditional mount that
  // replaced it merely moved the failure later — the init container still runs
  // `mkdir -p ${dataMountPath}/instances/...` unconditionally as runAsUser:1000,
  // which is EACCES on the image's read-only root when nothing is mounted there.
  // So no-PVC could not start either way.
  //
  // Declaring the volume unconditionally removes the condition instead of
  // duplicating it: mounts are unconditional again (so the two lists cannot
  // drift), the Pod always passes admission, and the mount point is always
  // writable. Without a claim the state is ephemeral and dies with the pod,
  // which is the honest semantic for "no persistent claim configured" — and is
  // strictly better than rejecting the configuration, since a run that keeps no
  // persistent state still completes.
  volumes.push(
    dataClaimName
      ? { name: "data", persistentVolumeClaim: { claimName: dataClaimName } }
      : { name: "data", emptyDir: {} },
  );
  // BLO-32734 — the `data` PVC is shared by every company and every agent pod
  // runs as uid 1000, so the mount is the only thing that can scope it. Mount it
  // READ-ONLY and re-mount the few trees a run genuinely writes rw, nested
  // inside it, via `subPath` (see `resolveScopedWritableMounts`).
  //
  // Gated on `isolation.enabled`: a run with no per-run roots (`homeRoot` is "")
  // falls back to HOME=`dataMountPath`, so a read-only mount would fail it at
  // env-guard install. Since BLO-47526 a runtime `shared` descriptor carries
  // agent-scoped roots and narrows like any other; only a config-only run with
  // no descriptor and no `isolationMode` still reaches this fallback.
  //
  // Also gated on the Job's `data` volume being a PERSISTENT CLAIM. A per-Job
  // `emptyDir` is never shared with anything, so there is nothing to scope and
  // the narrowing would only cost a mount.
  //
  // PEN-4932 stage 4a re-based this gate. It used to additionally require
  // `dataClaimName === selfPod.pvcClaimName` — the Job's volume being the
  // SERVER'S OWN PVC — because the `subPath` targets were pre-created by the
  // server through its own mount (see `scopedWritableDirs`), which only lands in
  // the Job's volume when both name the same claim. For a foreign claim the
  // kubelet would create the targets root:root and uid 1000 would EACCES at
  // init, so the broad rw mount was the only Job that could start.
  //
  // `seed-writable-dirs` removes that dependency: it runs as uid 0 ahead of
  // every other init container, mounts the data volume at its ROOT with no
  // `subPath`, and does the `mkdir -p` + `chown` itself. Creation no longer
  // needs a second process holding the same volume, so the gate no longer needs
  // to ask whose volume it is — which is the precondition for stage 4b handing
  // each agent a claim of its own. `foreign_claim` is consequently no longer a
  // reachable broad-mount reason.
  const narrowWritableSurface = isolation.enabled && dataClaimName !== "";
  // Whether the SERVER can reach this Job's volume through its own mount. Still
  // exactly the old gate, and deliberately kept apart from the one above: it is
  // the condition on `scopedWritableDirs`, whose paths are addressed at
  // `SELF_POD_DATA_MOUNT_PATH`. Folding the two together would make the server
  // `mkdir` a foreign Job's tree inside its OWN volume — creating junk the Job
  // never sees while leaving the real targets uncreated.
  //
  // Re-expressed through `serverHoldsJobDataClaim` in PEN-4932 stage 4b. Same
  // value — the predicate's empty case is false, and `narrowWritableSurface`
  // already required a non-empty claim — but the claim-identity half now has a
  // name, because the prompt-bundle delivery channel below asks the SAME
  // question for a different reason and the two must not drift apart.
  //
  // `serverHoldsDataClaim` itself is computed in the hoisted block above the
  // prompt assembly (PEN-5189 needs it there); this is the same binding.
  const serverCanPreCreate = narrowWritableSurface && serverHoldsDataClaim;
  // Hoisted above its historical position so the prompt-bundle block below can
  // use it: that block has to run before the `data_claim_foreign` warning, which
  // reports whether the bundle is being delivered. Pure, and used unchanged by
  // every later caller.
  const quoteShellArg = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

  // PEN-4932 stage 4b, invariant 1 — the prompt bundle's delivery channel.
  //
  // `execute.ts` writes the bundle at `SELF_POD_DATA_MOUNT_PATH` and the pod
  // reads it at `dataMountPath`, under a comment stating the assumption exactly:
  // *"One volume, TWO mount points"*. That is true only while the two mounts are
  // the same VOLUME. The moment the Job's claim is not the server's own, the
  // server writes a complete bundle into its own volume and the pod gets the
  // seeded, empty directory — `--add-dir` names an empty tree and
  // `--append-system-prompt-file` names a file that does not exist.
  //
  // That is the agent losing its INSTRUCTIONS, and it is silent: nothing on the
  // write side errors, and a run with no instructions looks like a run that
  // chose not to use them. So the bytes move onto a channel that does not assume
  // a shared volume, which is the same thing the prompt text already does.
  //
  // GATED ON THE CLAIM, NOT ON THE NARROWING. `serverHoldsDataClaim` is the
  // identity the assumption rests on; `narrowWritableSurface` is a different
  // question (does the Job get scoped rw mounts) and gating on it would turn
  // this channel ON for today's fleet's non-isolated runs, where the server's
  // write IS visible and the Secret buys nothing.
  //
  // INERT TODAY. Every agent resolves `dataClaimName` to the server's own PVC,
  // so `serverHoldsDataClaim` is true and no Secret is produced. It becomes live
  // in the same change that swaps `dataClaimName` — deliberately, so the channel
  // is on `master` and reviewed before it is load-bearing, which is the posture
  // #3153/#3157/#3158 took for the projection itself and #3164/#3165 for the
  // seeder split.
  //
  // ⚠️ The `emptyDir` case (`dataClaimName === ""`) is ALSO not the server's
  // volume, and `serverHoldsJobDataClaim` reports false for it — so a deployment
  // whose server has no PVC gets the Secret too. That is a fix, not a widening:
  // such a pod cannot see the server's bundle today either. It is called out
  // because it is the one branch here that is reachable WITHOUT the 4b swap.
  let promptBundleSecret: PromptBundleSecret | null = null;
  let promptBundleMaterialization = "";
  // The link step is NOT conditional on there being a projection: a run whose
  // skills are ALL image-path projects nothing, and those are exactly the
  // entries that need a link. Tying the two together would have left such a run
  // with an empty bundle root and no signal.
  let promptBundleSkillLinkStep = "";
  if (!serverHoldsDataClaim && promptBundle && promptBundleSkillLinks?.length) {
    promptBundleSkillLinkStep = buildPromptBundleSkillLinkShell({
      bundleRoot: promptBundle.rootDir,
      links: promptBundleSkillLinks,
      quote: quoteShellArg,
    });
  }
  if (!serverHoldsDataClaim && promptBundle && promptBundleProjection) {
    // Throws on a path that is not bundle-relative. Deliberate, and deliberately
    // NOT caught: a projection carrying such a path is a bug in the projection,
    // and emitting a step that silently dropped the file would reintroduce the
    // exact silent loss this channel exists to remove. Failing the build puts it
    // in front of whoever changed the projection.
    promptBundleMaterialization = buildPromptBundleMaterializationShell({
      // POD address. `serverRootDir` is the server's own view of the same bytes
      // and is the wrong one here by construction — on a foreign claim the two
      // name different volumes, which is the whole reason this block exists.
      bundleRoot: promptBundle.rootDir,
      paths: promptBundleProjection.items.map((item) => item.path),
      sourceDir: PROMPT_BUNDLE_SECRET_MOUNT_PATH,
      quote: quoteShellArg,
    });
    if (promptBundleMaterialization) {
      const promptBundleSecretName = `${jobName}-prompt-bundle`;
      promptBundleSecret = {
        name: promptBundleSecretName,
        namespace,
        stringData: promptBundleProjection.stringData,
        base64Data: promptBundleProjection.base64Data,
      };
      volumes.push({
        name: PROMPT_BUNDLE_SECRET_VOLUME_NAME,
        secret: {
          secretName: promptBundleSecretName,
          // `optional: false` — a Secret that failed to create must surface as a
          // pod that cannot start, with an event naming it. The alternative is a
          // pod that starts and runs an agent with no instructions, which is the
          // failure this invariant is about and is indistinguishable from an
          // agent that simply ignored them.
          optional: false,
          // Projects each key back to its bundle-relative path, so the copy loop
          // needs no knowledge of the staging scheme.
          items: promptBundleProjection.items,
        },
      });
      volumeMounts.push({
        name: PROMPT_BUNDLE_SECRET_VOLUME_NAME,
        mountPath: PROMPT_BUNDLE_SECRET_MOUNT_PATH,
        readOnly: true,
      });
    }
  }

  // Reachable TODAY, not only in stage 4b: `dataClaimName` falls back to the
  // server's claim but is overridden by `config.workspaceVolumeClaim`, so an
  // operator can already point a Job at a foreign claim. Before this stage such
  // a Job got the broad rw mount; it is now narrowed like any other.
  //
  // Warned about rather than blocked, because the Job is expected to START:
  // `seed-writable-dirs` creates every target, so nothing EACCESes. What it
  // CANNOT do is populate them.
  //
  // TWO of those targets are materialized by the SERVER, and only ever into the
  // server's own volume, so on a foreign claim they come up EMPTY. Neither
  // fails loudly, and the second is the severe one:
  //
  //   `skills/<companyId>` — the company skill tree. Empty means the prompt
  //       bundle's skill links dangle, which degrades SILENTLY.
  //   `<promptCacheRoot>` — the prompt bundle ITSELF. `execute.ts` prepares it
  //       with `prepareClaudePromptBundle`, which writes at
  //       `SELF_POD_DATA_MOUNT_PATH` while the pod reads the same relative path
  //       at `dataMountPath` — "one volume, TWO mount points" (execute.ts).
  //       That identity holds only while the two mounts are the same VOLUME. On
  //       a per-agent claim the server writes a complete bundle into its OWN
  //       volume and the pod gets the seeded, empty directory: `--add-dir` names
  //       an empty tree and `--append-system-prompt-file` names a file that does
  //       not exist. That is the agent's INSTRUCTIONS going missing, not a
  //       degraded skill set — and it was absent from this list until PEN-4932
  //       re-read the write path, which is why it is spelled out rather than
  //       appended.
  //
  // The two do not share a REMEDY. The skills tree can be fixed by getting the
  // right bytes onto the claim. The bundle cannot: it is written per-run by the
  // server at Job-creation time, to a path the server chooses, so there is no
  // tree to pre-populate — the write TARGET has to move onto a channel that does
  // not assume a shared volume, the same kind of channel the prompt text already
  // rides (`prompt-secret`).
  //
  // `.local/share/paperclip-git-hooks` used to be listed here and is not any
  // more: stage 3b-iii emptied `ROOT_TOOLCHAIN_SUBPATHS`, so the Job does not
  // mount it on ANY claim and there is nothing left for a per-agent claim to
  // fail to populate. §3.6's relocation into the image closed it for good rather
  // than moving it onto 4b's plate.
  //
  // Stage 4b must materialize both of the remaining two into the per-agent claim
  // or relocate them. Say so here so the FIRST per-agent run reports the reason
  // rather than the symptom.
  if (narrowWritableSurface && !serverCanPreCreate) {
    // Pod address -> volume-relative subPath, for the bundle root only. The
    // other entry is a volume-relative constant; this one is derived per-run,
    // through the SAME function `execute.ts` uses to choose the write target,
    // so the warning cannot name a directory no run reads.
    //
    // Emitted only when it is under `dataMountPath`. An operator-set
    // `promptCacheRoot` can point off-volume (at the `/runtime-cache` emptyDir,
    // say), and such a path has no volume-relative address at all: slicing a
    // prefix that does not match would put a confident wrong path into the one
    // field stage 4b reads. Omission is the honest answer — and an off-volume
    // bundle is a different fault, already reported as
    // `claude_k8s.prompt_bundle_off_volume` by `prepareClaudePromptBundle`.
    //
    // Canonicalised before the prefix test. `promptCacheRoot` is the one input
    // here that reaches us unchecked: the isolation roots are built from
    // sanitised components and `resolveScopedWritableMounts` puts them through
    // `assertNormalizedPath`, but an operator-set `config.promptCacheRoot` is
    // returned verbatim. Without this, `/paperclip/x/` or `/paperclip/a/../b`
    // would be sliced into a subPath Kubernetes itself would reject. Diagnostic
    // only — the write target keeps the operator's own spelling, and
    // normalising cannot change WHICH directory is named, only how it is spelt.
    const rawPromptCacheRoot = resolvePromptCacheRoot(config, ctx, isolation);
    const promptCacheRoot = rawPromptCacheRoot
      ? path.posix.normalize(rawPromptCacheRoot).replace(/\/+$/, "")
      : null;
    const dataPrefix = dataMountPath.endsWith("/") ? dataMountPath : `${dataMountPath}/`;
    const promptCacheSubPath = promptCacheRoot?.startsWith(dataPrefix)
      ? promptCacheRoot.slice(dataPrefix.length)
      : null;
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "claude_k8s.data_claim_foreign",
        // PEN-4932 stage 4b wired invariant 1, so the bundle half of this
        // warning is conditional now. Saying "prompt bundle absent" while the
        // Secret is mounted would report, on every per-agent run forever, the
        // exact fault this change fixes — and the next reader would chase it.
        //
        // ⚠️ An earlier revision of this line said "company skills will be
        // empty" on the delivered branch. That was BACKWARDS, and review caught
        // it: the projection carries the run's RESOLVED skill entries, so
        // company skills are exactly what does arrive. What the Secret does not
        // carry is the image-path set — deliberately, since the pod already has
        // those bytes — and those are delivered as rebuilt farm LINKS instead.
        // Naming the wrong half is worse than naming neither, because it sends
        // the reader to the tree that is working.
        msg: promptBundleSecret
          ? "Job volume is not the server's own claim; the prompt bundle is delivered by Secret (projected skills and instructions arrive; image-path skills are relinked in-pod), so the company skills TREE is unpopulated but unread"
          : "Job volume is not the server's own claim; server-materialized trees will be empty (company skills missing, prompt bundle absent so the agent loses its instructions)",
        // The bundle root drops out of this list when the Secret carries it: the
        // directory is no longer unpopulated, it is populated from the Secret by
        // the materialization step. The skills tree stays — it is still a
        // server-materialized tree that nothing populates on a foreign claim,
        // and the projection carries the run's RESOLVED skill entries rather
        // than that tree.
        unpopulatedSubPaths: [
          path.posix.join(INSTANCE_ROOT_SUBPATH, "skills", sanitizeForK8sPath(agent.companyId)),
          ...(promptCacheSubPath && !promptBundleSecret ? [promptCacheSubPath] : []),
        ],
        promptBundleDelivery: promptBundleSecret ? "secret" : "none",
        // The two halves of the bundle, reported separately: bytes that
        // travelled in the Secret, and image-path skills relinked in-pod. A
        // run with skills but zero of both is the shape to go looking at.
        promptBundleProjectedFiles: promptBundleProjection?.fileCount ?? 0,
        promptBundleRelinkedSkills: promptBundleSkillLinkStep ? (promptBundleSkillLinks?.length ?? 0) : 0,
        // What this run gave up to reach a foreign claim, named rather than
        // left to be inferred from an absence. PEN-5189 recorded exactly this
        // as its residual: a refusal that is not published has no observable
        // except a missing flag in the Job spec.
        //
        // `executionWorkspace` is the PEN-5234 verdict. Reaching this line at
        // all means it is `workspace_less_fallback`: the only other value the
        // dispatch admits is refused above, and this warn is downstream of
        // that throw. It is emitted anyway so a reader does not have to know
        // that, and so the field goes wrong loudly if the refusal is ever
        // narrowed.
        executionWorkspace: serverRealizedTree ? "server_realized_unreachable" : "workspace_less_fallback",
        // PEN-5189: the session is never resumed on a foreign claim, because
        // the transcript the predicate stats is on the server's volume. READ
        // off the resolved value rather than written as the constant it is
        // today, so that if that gate is ever changed this line reports what
        // happened instead of what used to.
        //
        // PEN-5238: THREE-valued, because the fact it reports is. The earlier
        // two-valued form labelled a run that never asked to resume anything
        // `refused_foreign_claim`, which sends an operator looking for a
        // refusal that did not occur — the failure mode this whole warn exists
        // to remove. `resolveResumableClaudeSessionId` returns "" for both
        // cases and cannot be told apart from its result alone, so the arms
        // are distinguished by the REQUEST instead:
        //   - `resumed`                -> unreachable here today and emitted
        //     anyway, per the paragraph above: `serverCanPreCreate` is
        //     `narrowWritableSurface && serverHoldsDataClaim` and this block is
        //     `narrowWritableSurface && !serverCanPreCreate`, so the claim is
        //     always foreign on this line and the resolver always returns "".
        //     It goes wrong loudly if that ever stops holding.
        //   - `refused_foreign_claim`  -> a session WAS requested, and the
        //     claim gate is what took it: that `return ""` sits above both the
        //     model-mismatch and the transcript-existence checks, so on this
        //     line no other cause can be the one that refused.
        //   - `none_requested`         -> nothing was asked for, so nothing was
        //     refused. A cold wake, not a loss.
        // Trimmed to match the resolver's own admission: `asString` does not
        // trim, so a whitespace-only session id is truthy here while the
        // resolver treats it as absent and returns "" at its `!sessionId`
        // guard. Untrimmed, that run reports a refusal it never suffered.
        sessionResume: claudeResumeSessionId
          ? "resumed"
          : runtimeSessionId.trim()
            ? "refused_foreign_claim"
            : "none_requested",
        runId,
        jobName,
        dataClaimName,
        selfPvcClaimName: selfPod.pvcClaimName ?? "",
      }),
    );
  }
  // Every one of those fallbacks used to be silent, so whether a production Job
  // actually got the narrowed mount depended on runtime config nobody could
  // read off the cluster. Name the reason the gate fell through — once as a
  // structured server-side warn, once as a Job annotation (see `metadata`) so
  // it is observable per Job. Classification only: the decision above is the
  // gate, this merely says which leg of it did not hold.
  const broadDataMountReason: "isolation_disabled" | "no_claim" | null = narrowWritableSurface
    ? null
    : !isolation.enabled
      ? "isolation_disabled"
      : "no_claim";
  if (broadDataMountReason !== null) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "claude_k8s.data_mount_broad_rw",
        msg: "data volume mounted broad rw; BLO-32734 subPath narrowing not applied",
        reason: broadDataMountReason,
        runId,
        jobName,
        dataClaimName,
        selfPvcClaimName: selfPod.pvcClaimName ?? "",
      }),
    );
  }
  // Parent-first, so the BLO-40401 backstop below accepts every bind under it.
  const rootMounts: k8s.V1VolumeMount[] = narrowWritableSurface
    ? [
        { name: ROOT_OVERLAY_VOLUME_NAME, mountPath: dataMountPath },
        ...ROOT_TOOLCHAIN_SUBPATHS.map((subPath) => ({
          name: "data",
          mountPath: path.posix.join(dataMountPath, subPath),
          subPath,
          readOnly: true,
        })),
      ]
    : [{ name: "data", mountPath: dataMountPath }];
  if (narrowWritableSurface) {
    volumes.push({ name: ROOT_OVERLAY_VOLUME_NAME, emptyDir: { sizeLimit: INSTANCE_OVERLAY_SIZE_LIMIT } });
  }
  volumeMounts.push(...rootMounts);
  // Declared right after its read-only parent and before every subPath bind
  // under it, so the BLO-40401 backstop rejects any derived mount that would
  // land on or above the instance root instead of silently hiding it.
  const instanceOverlayMount: k8s.V1VolumeMount | null = narrowWritableSurface
    ? { name: INSTANCE_OVERLAY_VOLUME_NAME, mountPath: path.posix.join(dataMountPath, INSTANCE_ROOT_SUBPATH) }
    : null;
  if (instanceOverlayMount) {
    volumes.push({ name: INSTANCE_OVERLAY_VOLUME_NAME, emptyDir: { sizeLimit: INSTANCE_OVERLAY_SIZE_LIMIT } });
    volumeMounts.push(instanceOverlayMount);
  }

  // Mount secret volumes inherited from the Deployment pod
  //
  // These are platform state, not operator config: the running Deployment is
  // already using them, so a collision here must not wedge every run. An
  // inherited mount that duplicates a path already claimed above is therefore
  // SKIPPED rather than thrown on — except when it collides with the
  // operator-chosen workspace mount, which is a config mistake the operator can
  // actually fix and so is surfaced instead of silently dropping a secret.
  // Credential mounts diverted to the broker sidecar (PEN-4933). Empty unless
  // the broker is enabled, in which case the agent container loses them.
  const brokerSecretMounts: k8s.V1VolumeMount[] = [];
  for (const sv of selfPod.secretVolumes) {
    const normalized = normalizeMountPath(sv.mountPath);
    if (normalized === normalizedDataMountPath) {
      throw new Error(
        `config.workspaceMountPath must not collide with inherited secret mount "${sv.volumeName}" at ${normalized}`,
      );
    }
    // NOTE the asymmetry with `SelfPodSecretVolume.optional` (PEN-3705), which
    // is decided the other way on purpose. There, an ABSENT credential Secret
    // now wedges the Job rather than starting the agent blind, because
    // `PAPERCLIP_GITHUB_TOKEN_FILE` points inside the mount and the path falls
    // through to the agent-writable shared PVC underneath. Here, a COLLIDING
    // path still silently drops the inherited volume — but a colliding path is
    // by definition already claimed, so it keeps resolving to whatever claimed
    // it, never to the PVC. The workspace mount is the one collision that
    // would land on the PVC, and it throws above. What reaches this `continue`
    // is a collision with `/tmp/prompt` or `/runtime-cache` (per-pod
    // `emptyDir`) or with an earlier inherited volume at the same path (that
    // earlier Secret projection). The failure is therefore a missing
    // credential, or for the two `emptyDir` paths a per-pod writable path —
    // not the fleet-shared substitution the `optional` change closed.
    //
    // That is a deliberate trade, not an oversight: a collision needs an
    // operator to have configured one, whereas a missing Secret is ordinary
    // platform drift that must not wedge every run in the fleet. Tracked as
    // PEN-3808. If this is ever revisited, note it is a behaviour change with
    // its own blast radius, not a comment fix.
    if (claimedMountPaths.has(normalized)) continue;
    claimedMountPaths.set(normalized, sv.volumeName);
    volumes.push({
      name: sv.volumeName,
      secret: {
        secretName: sv.secretName,
        defaultMode: sv.defaultMode,
        // Carry the source's key selector through. Without this, a source mount
        // that projects one key out of a multi-key Secret is re-expanded here
        // into every key of that Secret, so the agent pod ends up holding more
        // key material than the container the mount was copied from.
        ...(sv.items ? { items: sv.items } : {}),
        // Carry the source's `optional` through for the same reason, instead of
        // forcing `true` (PEN-3705). This used to read:
        //
        //   // Deliberately always optional, regardless of the source's
        //   // setting: a propagated Secret that is absent must not hard-fail
        //   // the agent Job.
        //   optional: true,
        //
        // which silently downgraded a Secret the chart declares as required.
        // For a credential mount that is not graceful degradation: the env var
        // keeps pointing into the mount after the mount is gone, so the Job
        // starts with PAPERCLIP_GITHUB_TOKEN_FILE naming a path that does not
        // resolve, and every `gh`/git call fails at use time instead of at
        // start. Fail closed: a missing GitHub token must stop the Job loudly.
        //
        // Historically (pre-BLO-40279) the stakes were worse, which is why this
        // comment exists at all. The token then mounted at /paperclip/.secrets/
        // github-token/, *underneath* the shared CephFS volume, so losing the
        // mount did not make the path unreadable — it exposed the bare PVC
        // directory beneath it: mode 2775, writable by uid 1000, the uid every
        // agent runs as, fleet-shared. Failing open there did not give the agent
        // "no credential", it pointed the agent at a path any agent could write.
        // BLO-40279 moved the mount to /etc/paperclip/secrets/, outside the
        // shared volume, so that specific hazard is gone; fail-closed stands on
        // the plain-unreadable argument above.
        //
        // `undefined` is left as-is rather than coerced: upstream reads an
        // absent `optional` as `false`, so omitting it preserves the source's
        // "required" meaning without this code having to restate it.
        ...(sv.optional === undefined ? {} : { optional: sv.optional }),
      },
    });
    const mount: k8s.V1VolumeMount = { name: sv.volumeName, mountPath: sv.mountPath, readOnly: true };
    // PEN-4933: the whole of the change, in three lines. A GitHub credential
    // volume is still PROPAGATED (it is in `volumes` above, and the broker
    // sidecar mounts it), but it is not mounted into the agent container, so
    // uid 1000 has no path to open. Everything else about the credential —
    // which Secret, which key, whether it is optional — is unchanged.
    if (enableGitHubPublishBroker && isGitHubCredentialSecretVolume(sv.mountPath)) {
      brokerSecretMounts.push(mount);
      continue;
    }
    volumeMounts.push(mount);
  }

  // Security context matching the main Deployment
  const securityContext: k8s.V1SecurityContext = {
    capabilities: { drop: ["ALL"] },
    readOnlyRootFilesystem: false,
    runAsNonRoot: true,
    runAsUser: 1000,
    allowPrivilegeEscalation: false,
  };

  const podSecurityContext: k8s.V1PodSecurityContext = {
    runAsNonRoot: true,
    runAsUser: 1000,
    runAsGroup: 1000,
  };

  // Build the claude command string for the main container
  const claudeArgsEscaped = claudeArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
  const logPathCompanyId = sanitizeForK8sPath(agent.companyId);
  const logPathAgentId = sanitizeForK8sPath(agent.id);
  const logPathRunId = sanitizeForK8sPath(runId);
  assertSafePathComponent("companyId", logPathCompanyId);
  assertSafePathComponent("agentId", logPathAgentId);
  assertSafePathComponent("runId", logPathRunId);
  // ONE log file, TWO absolute paths, because the server and the agent pod
  // mount the same volume at different roots. `podLogPath` is the server's view
  // and is what this function returns (execute.ts tails, reads back and unlinks
  // through it). `containerLogPath` is the pod's view and is what the container
  // actually writes. They are byte-identical on the default mount path, and
  // must not be conflated when `config.workspaceMountPath` is set.
  const podLogPath = buildPodLogPath(logPathCompanyId, logPathAgentId, logPathRunId, isolation.enabled ? isolation.key : undefined);
  const containerLogPath = buildPodLogPath(
    logPathCompanyId,
    logPathAgentId,
    logPathRunId,
    isolation.enabled ? isolation.key : undefined,
    normalizedDataMountPath,
  );
  // Where the managed Claude Code runtime installs (runtime-pin.ts): the shared
  // root on a broad rw mount, a per-company root on a narrowed one, which then
  // has to be among the writable mounts below.
  const claudeCodeRuntimeCompanyId = narrowWritableSurface ? logPathCompanyId : undefined;
  // Nested rw re-mounts that restore write access to exactly the trees this run
  // needs, inside the read-only `data` mount above. Built here rather than beside
  // that mount because the log path is only known now. Pushed AFTER the read-only
  // parent, and the list itself is parent-first, as the BLO-40401 shadowing
  // backstop below requires.
  const scopedWritableMounts = narrowWritableSurface
    ? resolveScopedWritableMounts({
        dataMountPath,
        isolation,
        podLogPath: containerLogPath,
        instructionsFilePath: effectiveInstructionsFilePath,
        agentInstructionsFilePath: rawInstructionsFilePath || null,
        addDir: promptBundle?.addDir ?? null,
        companyId: logPathCompanyId,
        claudeCodeRuntimeRoot: claudeCodeVersion ? claudeCodeRuntimeRoot(dataMountPath, logPathCompanyId) : "",
        // PEN-5191. Same predicate the delivery channel and `serverCanPreCreate`
        // read, through the same resolver, so a third answer to "whose volume is
        // this" cannot drift into the permissive direction.
        serverHoldsDataClaim,
      })
    : [];
  // Absolute paths the SERVER must create before the Job exists. Without
  // fsGroup, the kubelet creates a missing `subPath` dir as root:root 0755,
  // which is EACCES for uid 1000 — so a first run for a new company or workspace
  // would fail. The server already holds the broad rw mount, and pre-creating
  // lets ownership inherit from the 2775 setgid parent instead. Deliberately NOT
  // fsGroup: on a whole-volume mount that recursively chowns ~1.5 TB of CephFS
  // on every pod start.
  //
  // Addressed through the SERVER's mount of the volume, not the pod's: a
  // `subPath` is relative to the volume root, and the server reaches that root
  // at SELF_POD_DATA_MOUNT_PATH whatever `workspaceMountPath` the pod uses.
  // Joining onto `dataMountPath` would, under a custom mount path, mkdir on the
  // server's own root filesystem and leave the Job's volume untouched.
  // The run's company skills, read-only. Prompt-bundle skill links point into
  // `skills/<companyId>/` (or the image's `/app/skills`), which the instance
  // overlay would otherwise hide; only this company's tree is re-exposed.
  const companySkillsMount: k8s.V1VolumeMount | null = instanceOverlayMount
    ? (() => {
        const subPath = path.posix.join(INSTANCE_ROOT_SUBPATH, "skills", logPathCompanyId);
        return { name: "data", mountPath: path.posix.join(dataMountPath, subPath), subPath, readOnly: true };
      })()
    : null;
  //
  // Relative to the VOLUME ROOT. `seed-writable-dirs` consumes this list as-is
  // (it mounts the volume root); `scopedWritableDirs` re-addresses it onto the
  // server's own mount for the caller.
  const writableSubPaths = [
    ...scopedWritableMounts.map((m) => m.subPath),
    // Pre-created like the rw targets: a kubelet-created subPath dir is
    // root:root and would EACCES the server's own skill materializer later.
    ...(companySkillsMount?.subPath ? [companySkillsMount.subPath] : []),
  ];
  // The read-only toolchain binds. Empty since stage 3b-iii, so this contributes
  // nothing today — kept because the derivation, not the list, is the invariant:
  // any entry re-added to `ROOT_TOOLCHAIN_SUBPATHS` must be pre-created so the
  // kubelet does not leave an un-owned root:root directory on the volume, and
  // must NOT be chowned, since a read-only bind the agent uid can rewrite is not
  // a boundary.
  const readOnlySubPaths = rootMounts.flatMap((m) => (m.subPath ? [m.subPath] : []));
  // Gated on `serverCanPreCreate`, NOT on `narrowWritableSurface`. Since the
  // gate above was re-based, a narrowed Job may be running on a claim this
  // process does not hold; joining those subPaths onto `SELF_POD_DATA_MOUNT_PATH`
  // would mkdir them inside the SERVER'S volume, which is both junk the Job
  // never sees and a silent no-op for the targets that actually needed
  // creating. `seed-writable-dirs` covers that case from inside the pod.
  const scopedWritableDirs = serverCanPreCreate
    ? [...writableSubPaths, ...readOnlySubPaths].map((subPath) =>
        path.posix.join(SELF_POD_DATA_MOUNT_PATH, subPath),
      )
    : [];
  // Deliberately NOT checked against `claimedMountPaths` here. A scoped mount
  // landing exactly on an already-claimed path (an inherited secret mount under
  // the data mount) is a real hazard, but it is already caught by the
  // per-container duplicate-mountPath assertion at the end of this function,
  // which names both volumes and the container. That assertion exists
  // specifically so append sites do NOT each re-implement the condition — see
  // its comment. Adding a check here would be the second copy it argues against.
  for (const mount of scopedWritableMounts) {
    volumeMounts.push({
      name: "data",
      mountPath: mount.mountPath,
      subPath: mount.subPath,
      // Absent for every mount but the PEN-5191 one, so the emitted manifest is
      // byte-identical on the shared claim.
      ...(mount.readOnly ? { readOnly: true } : {}),
    });
  }
  if (companySkillsMount) volumeMounts.push(companySkillsMount);
  // Refresh OAuth credentials via ccrotate before invoking claude. The shared
  // /paperclip/.claude/.credentials.json on the RWX PVC may contain an expired
  // access token (claude OAuth tokens last ~30-60 min and the paperclip pod
  // doesn't refresh them automatically — that's ccrotate's job). Without this,
  // claude in the Job pod fails with `401 Invalid authentication credentials`
  // whenever the cached token is older than its expiresAt.
  //
  // Just `next --yes` — no pre-snap. Claude-code's installed Stop hook
  // already snaps the active account's just-refreshed tokens at session
  // end, so the previous Job's exit handles the normal save path. Doing
  // an extra `snap --force` here under multiple-concurrent-Jobs raced
  // with another Job's `next` mid-write of the active config files
  // (ccrotate.js writeClaudeFiles writes credentials and config in two
  // steps); a pre-snap reading partial state then committed mismatched
  // creds into a profile labeled with the previous account's email,
  // clobbering tokens across unrelated profiles. Edge case lost: if a
  // prior agent crashed without firing its Stop hook, its just-refreshed
  // access token isn't saved — recoverable on the next switchTo via the
  // refresh-token, costing one extra OAuth refresh.
  // `--yes` is still required because Job pods have no stdin, so without
  // it ccrotate prompts and hangs/exits when all accounts are at extra
  // usage. Failure is non-fatal: if ccrotate isn't on PATH or all
  // accounts are exhausted, we still try claude with whatever
  // credentials are on disk so the operator gets a meaningful
  // 401-from-claude instead of an opaque init failure.
  // When the environment driver supplies a per-env Anthropic account pool
  // (effectiveConfig.providers.anthropic.accounts, plumbed through
  // mergeEnvironmentConfig from executionTarget.config), constrain ccrotate's
  // rotation to just that pool via `--accounts a@b.net,c@d.net`. An absent pool
  // → the appended segment is the empty string and the command stays
  // bit-for-bit identical to the global-rotation behavior.
  //
  // The pool is operator-supplied config, and it lands in a string that the main
  // container runs through `sh -c`. Interpolating it raw made it a command
  // injection point: an account of `a@example.test; env; #` executes `env`
  // *before* Claude starts, so it runs ahead of the PreToolUse env-guard and
  // dumps the pod's inherited credentials into the log. Two independent
  // defences, since either alone is one typo from being bypassed:
  //   1. validate — an account identifier is an email/handle, so anything
  //      outside this conservative set cannot be a real account and is dropped
  //      rather than passed on;
  //   2. single-quote the whole `--accounts` value, which is what actually
  //      guarantees the shell treats it as one literal word.
  //
  // Absent configuration and invalid configuration are deliberately NOT the same
  // thing. Dropping invalid entries and emitting no `--accounts` segment looks
  // fail-safe but is fail-*open*: an operator who scoped this environment to a
  // specific pool would silently get ccrotate's documented *global* rotation
  // instead, consuming credentials from outside the pool they asked for —
  // widening credential scope on a config typo. So:
  //   - no `accounts` key at all      → global rotation (the documented default)
  //   - a configured pool, some valid → use the valid entries
  //   - a configured pool, none valid → skip rotation entirely, and say so
  //
  // PRESENCE IS TESTED SEPARATELY FROM VALIDITY, and that distinction is the
  // whole fix. Collapsing "malformed" into "absent" with a single
  // `Array.isArray(...) ? ... : null` reintroduced exactly the fail-open this
  // block exists to prevent: `accounts: "a@example.test"` (a bare string rather
  // than a list — the likeliest possible typo) is not an array, became `null`,
  // read as "no pool configured", and selected unrestricted global rotation.
  // `parseObject` returns `{}` for any non-object, so `providers.anthropic`
  // itself has the same failure mode one level up and is checked the same way.
  //
  // An explicitly empty pool (`accounts: []`) is also treated as configured but
  // unusable. It is a deliberate statement that no account is eligible, so
  // widening it to every account on the box is the same fail-open in miniature.
  //
  // Diagnostics report the offending TYPE only, never the value: this config is
  // adjacent to credential material and the message lands in the pod log.
  const ACCOUNT_ID_RE = /^[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+)?$/;
  const isConfigured = (value: unknown): boolean => value !== undefined && value !== null;
  const isPlainObject = (value: unknown): boolean =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const describeType = (value: unknown): string => (Array.isArray(value) ? "array" : typeof value);

  const providersConfig = parseObject(config.providers);
  const rawAnthropic = providersConfig.anthropic;
  const anthropicConfig = parseObject(rawAnthropic);
  const rawAnthropicAccounts = anthropicConfig.accounts;

  // A configured value that this builder cannot interpret. Fail closed.
  const malformedPoolReason = !isConfigured(rawAnthropic)
    ? null
    : !isPlainObject(rawAnthropic)
      ? `providers.anthropic must be an object, got ${describeType(rawAnthropic)}`
      : !isConfigured(rawAnthropicAccounts)
        ? null
        : !Array.isArray(rawAnthropicAccounts)
          ? `providers.anthropic.accounts must be an array, got ${describeType(rawAnthropicAccounts)}`
          : null;

  const configuredAccounts: ReadonlyArray<unknown> = Array.isArray(rawAnthropicAccounts)
    ? rawAnthropicAccounts
    : [];
  const anthropicAccounts = configuredAccounts.filter(
    (s): s is string => typeof s === "string" && s.length > 0 && ACCOUNT_ID_RE.test(s),
  );
  // A pool was configured but nothing in it is usable — malformed shape, an
  // explicitly empty list, or entries that all failed validation.
  const accountPoolConfiguredButUnusable =
    malformedPoolReason !== null ||
    (Array.isArray(rawAnthropicAccounts) && anthropicAccounts.length === 0);
  const unusablePoolReason =
    malformedPoolReason ??
    (configuredAccounts.length === 0
      ? "providers.anthropic.accounts is an empty list, so no account is eligible"
      : "no entry in providers.anthropic.accounts is a valid account identifier");
  const accountsArg =
    anthropicAccounts.length > 0 ? ` --accounts ${quoteShellArg(anthropicAccounts.join(","))}` : "";
  const ccrotateRefresh = usesExternalLauncher
    ? ""
    : accountPoolConfiguredButUnusable
      ? `echo "[paperclip] ${unusablePoolReason}; skipping ccrotate rather than falling back to global rotation" >&2`
      : `(command -v ccrotate >/dev/null 2>&1 && ccrotate next --yes --target claude${accountsArg} >/dev/null 2>&1) || true`;
  // RCA 2026-05-06: terminal rate-limit fail-fast. Before this, a
  // `rate_limit_event` with `overageStatus:"rejected"` +
  // `overageDisabledReason:"out_of_credits"` was not a terminal signal to
  // claude — the CLI keeps the session open and the wrapper sat there
  // indefinitely (one observed pod hung 20h on this exact event). Watch
  // the stream for that combination and exit non-zero; SIGPIPE then
  // unwinds the upstream claude process and pipefail surfaces the
  // failure. The harness recovery path will retry on a fresh account
  // when quotas reset, instead of letting a wedged pod consume a slot.
  //
  // awk runs after `tee`, so the rate_limit_event line is already
  // persisted to the pod log before we exit. `fflush()` keeps the awk
  // pipeline line-buffered (default `gawk`/`mawk` would buffer otherwise
  // and stream-json events would batch to ~4 KiB before flushing).
  //
  // PEN-5120: on a claim the server does not hold, this awk is also the thing
  // that puts the transcript on container stdout, because the file it was
  // teed to is on a volume the server cannot read. `print` becomes
  // `print MARKER $0` and the trailing `> /dev/null` goes away. Both halves are
  // conditional, so the command on today's fleet is byte-identical — asserted
  // by a negative control rather than left to inspection.
  const streamPodLogToStdout = !serverHoldsDataClaim;
  const podLogLinePrint = streamPodLogToStdout
    ? `print \"${POD_LOG_STREAM_MARKER}\" $0`
    : "print";
  const failFastFilter =
    `awk '{ ${podLogLinePrint}; fflush() } /\"overageStatus\":\"rejected\"/ && /\"overageDisabledReason\":\"out_of_credits\"/ { print \"[wrapper] terminal rate-limit: out_of_credits overage rejected; exiting non-zero so harness can retry on quota reset\" > \"/dev/stderr\"; exit 1 }'`;
  // Discarding the filter's stdout is what keeps a 10 Mi transcript out of the
  // node's container log on every run in the fleet. Kept, except on the one
  // path where that stdout IS the delivery channel.
  const podLogFilterSink = streamPodLogToStdout ? "" : " > /dev/null";
  // `set -o pipefail` so a claude binary crash (OOM, segfault, missing-bin)
  // OR the fail-fast awk surfaces as a non-zero shell exit code instead
  // of being masked by the trailing `cat`'s exit code. Without pipefail
  // the pod marks Succeeded even when claude never emits any stream-json
  // — paperclip-server's parser only catches type:error events from
  // inside the JSON stream, not pre-stream crashes.
  const launcherCommand = agentCommand === "claude" ? "claude" : quoteShellArg(agentCommand);
  // BLO-31359: `git clone` points the new clone's `origin` at whatever it was
  // cloned from, so cloning the project base checkout hands every ephemeral run
  // a remote that writes back into shared, long-lived state on the PVC. Git only
  // refuses a push to the base's *currently checked out* branch; any other
  // refname lands, which is how base checkouts accumulate agent-authored
  // `blo-*` branches. Keep the clone — cloning from local disk with `--shared`
  // is what makes provisioning cheap — but repoint `origin` at the real
  // upstream so a push leaves the cluster instead of mutating the base.
  //
  // Remove-then-add rather than `set-url`: `git remote remove` drops the whole
  // `remote.origin` section, so the re-added remote cannot inherit a stale
  // `pushurl` still aimed at the base.
  //
  // `remote remove` also deletes every `refs/remotes/origin/*`, so the clone is
  // briefly left with no remote-tracking refs and `origin/<branch>` is an
  // unknown revision. That is deliberate, not collateral: those refs described
  // the *base's* local branches while being named as though they described
  // upstream, and a lying ref is worse than a missing one. The best-effort
  // fetch below repopulates `refs/remotes/origin/<branch>` from the real
  // upstream, which is the first time `origin/master` in a run workspace has
  // actually meant upstream.
  //
  // `fetch` restores branches but NOT `refs/remotes/origin/HEAD` (a symbolic
  // ref that a plain clone does carry, and that tooling reads via
  // `git symbolic-ref refs/remotes/origin/HEAD` to find the default branch),
  // so the fetch is paired with `remote set-head -a`. Same reasoning as the
  // branches: the old `origin/HEAD` pointed at the *base's* current branch, so
  // it too was a lying ref, and this repoints it at upstream's default.
  //
  // Guarding rule for this chain: commands that establish the security property
  // (the base must not be reachable as a remote) stay UNGUARDED so a failure
  // fails the run closed rather than handing back a base-writable workspace.
  // Commands that only provide ergonomics or diagnostics are guarded, so a
  // network blip or a read-only config cannot take down pod startup.
  const upstreamRepoUrl = asString(workspaceContext.repoUrl, "").trim();
  const runWorkspaceGit = `git -C ${quoteShellArg(isolation.workspaceRoot)}`;
  // Both calls below reach the network, so both carry the same bound rather
  // than only the fetch: `set-head -a` queries the remote for its default
  // branch even when every remote-tracking ref is already present locally.
  // Measured against an unreachable https remote with refs/remotes/origin/HEAD
  // and origin/master intact and `symbolic-ref refs/remotes/origin/HEAD`
  // already resolving: exit 128, `unable to access ...: Failed to connect`.
  // Sharing one constant keeps the two from drifting apart.
  //
  // Two bounds, because neither one catches the other's failure. Reading
  // either as covering both is the mistake worth naming here:
  //   - the low-speed knobs bound the connection once it is ESTABLISHED: if it
  //     then carries less than 1 KiB/s for 15s, curl aborts. Measured against a
  //     server that accepts the connection and never speaks: dropped at exactly
  //     lowSpeedTime, exit 128. They do not bound the connect itself — a SYN
  //     that is never answered is invisible to them — and both knobs are
  //     consumed by the curl-based HTTP transport, so an `ssh://` or
  //     `git@host:` remote ignores them silently. Every configured workspace
  //     `repoUrl` is https today, so nothing reaches that second path yet.
  //   - `timeout` bounds WALL CLOCK whatever the transport, so it is the only
  //     one of the two that covers a connect that hangs, and the only one a
  //     future SSH remote would inherit rather than silently discard. Measured
  //     against a blackholed address with lowSpeedTime=3 set: the low-speed
  //     bound never fired and the call ran 135s before the kernel gave up
  //     (tcp_syn_retries=6). Over ssh, an established-but-silent connection has
  //     no equivalent backstop at all.
  //
  // 60s therefore tightens the https connect case rather than restating it, and
  // sits far above a healthy fetch here: the clone is `--shared` off a local
  // base checkout, so this fetch carries only what upstream has gained since
  // that base was last updated. Being killed is degradation, not failure — the
  // chain is guarded and each breadcrumb reports the exit code, so 124 (killed
  // by the wall-clock bound) stays distinguishable from git's own 128.
  const boundedRunWorkspaceGit = `timeout 60 ${runWorkspaceGit} -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=15`;
  // PEN-5234: the degenerate combination the `else` branch below must not
  // absorb silently — the server realized a tree, and this pod mounts a
  // different volume from the one it realized onto.
  const workspaceSourceSevered = serverRealizedTree && !serverHoldsDataClaim;
  const workspaceSetup = isolation.mode === "run" && workspaceCwd && workspaceCwd !== isolation.workspaceRoot
    ? [
        `if git -C ${quoteShellArg(workspaceCwd)} rev-parse --verify HEAD >/dev/null 2>&1; then`,
        `${[
          `source_head=$(git -C ${quoteShellArg(workspaceCwd)} rev-parse HEAD)`,
          `rm -rf ${quoteShellArg(isolation.workspaceRoot)}`,
          // Git objects are immutable/content-addressed and may be shared read-only;
          // the clone still owns its refs, index, worktree, and lock files.
          //
          // `--origin origin` pins the remote name: `git clone` otherwise honors
          // `clone.defaultRemoteName`, and because the removal below is unguarded,
          // an image that ever set that config would hard-fail every run-isolated
          // pod with `error: No such remote: 'origin'`.
          `git clone --shared --no-checkout --origin origin -- ${quoteShellArg(workspaceCwd)} ${quoteShellArg(isolation.workspaceRoot)}`,
          `${runWorkspaceGit} checkout --detach "$source_head"`,
          `${runWorkspaceGit} remote remove origin`,
          ...(upstreamRepoUrl
            ? [
                // `--` because `quoteShellArg` stops shell injection but not git's
                // own option parsing, and a repoUrl starting with `-` would
                // otherwise be read as a flag.
                `${runWorkspaceGit} remote add origin -- ${quoteShellArg(upstreamRepoUrl)}`,
                // Ergonomics, not security: restore `origin/<branch>` so the
                // common `git rebase origin/master` / `git log origin/master..HEAD`
                // phrasings resolve, then `set-head` so `origin/HEAD` resolves
                // too. Guarded, and leaves a breadcrumb when it cannot run, so
                // an offline pod degrades to "fetch first" rather than to a
                // failed run or an unexplained `unknown revision`.
                //
                // This runs on every run-isolated pod start, so both network
                // calls are bounded — see `boundedRunWorkspaceGit` above for
                // exactly what each of the two bounds does and does not cover.
                //
                // Each breadcrumb carries the failed call's exit code, spliced
                // in by closing the single quotes around `"$?"` rather than
                // double-quoting the whole message — the messages contain
                // backticks, which double quotes would turn into command
                // substitution. `$?` is read at word-expansion time, after the
                // `||` has already decided to run the breadcrumb, so it is the
                // status of the call that just failed. Without it the two
                // bounds are indistinguishable after the fact, and a
                // breadcrumb that names the wrong cause is worse than none.
                //
                // `set-head` is nested inside its own guard so that when the
                // fetch succeeds but `set-head` fails, the chain does not fall
                // through and write the misleading `originFetchFailed`
                // breadcrumb about a fetch that actually worked. It records its
                // own breadcrumb instead, so both failure paths in this chain
                // explain themselves on the workspace rather than leaving a
                // bare `symbolic-ref` failure for an agent to diagnose. (The
                // sibling `originRemoved` breadcrumb below is not a failure —
                // it is the no-upstream branch.)
                `(${boundedRunWorkspaceGit} fetch --no-tags --quiet origin && (${boundedRunWorkspaceGit} remote set-head origin -a >/dev/null 2>&1 || ${runWorkspaceGit} config paperclip.originHeadUnset 'origin/HEAD could not be resolved (exit '"$?"'; 124 means the wall-clock bound killed the call, any other code came from the call itself — a transfer aborted by the low-speed bound reports 128); run \`git remote set-head origin -a\` if you need the default branch (BLO-31359)' || true) || ${runWorkspaceGit} config paperclip.originFetchFailed 'best-effort fetch failed (exit '"$?"'; 124 means the wall-clock bound killed the call, any other code came from the call itself — a transfer aborted by the low-speed bound reports 128); run \`git fetch origin\` before using origin/<branch> (BLO-31359)' || true)`,
              ]
            : [
                // No recorded upstream: leave the clone with no remote at all
                // rather than one aimed at the base, and say so on the
                // workspace so the resulting `fatal: 'origin' does not appear
                // to be a git repository` is self-explaining.
                //
                // The reachable case is a `local_path` project workspace.
                // `validateProjectWorkspace` requires only *one* of `cwd` or
                // `repoUrl`, so a workspace configured by path satisfies it via
                // `cwd` and carries `repoUrl: null` by construction. A project
                // with no git workspace at all never reaches here — it fails the
                // `rev-parse --verify HEAD` guard above.
                `(${runWorkspaceGit} config paperclip.originRemoved 'no upstream recorded for this run; origin removed so the clone source (a shared base checkout) is not a push target (BLO-31359)' || true)`,
              ]),
        ].join(" && ")};`,
        // Stateless PR-review agents may start from the generic per-agent fallback
        // directory, which is intentionally not a repository. Give those runs a
        // clean private cwd; the review workflow clones its target repository.
        //
        // PEN-5234 (PEN-4932 invariant 9) — this branch is now SAID OUT LOUD.
        //
        // Three very different runs arrive here and, until this line, produced
        // byte-identical behaviour: a run that was never meant to find a
        // repository; a run whose project workspace is a `local_path`
        // directory that is not a git checkout; and an opted-in run whose
        // server-realized tree is on a volume this pod does not mount. Only
        // the third has no code at all, and it still exits 0 — which is how it
        // would have scored a PASS against PEN-4932's done-when 1. The server
        // knows which it is at manifest build time, so the pod states it
        // rather than leaving a reader to infer it from an absence.
        //
        // The severed case is `serverRealizedTree && !serverHoldsDataClaim` —
        // BOTH conjuncts, and getting that wrong is easy in the costly
        // direction. `serverRealizedTree` alone is routinely true on the
        // server's own claim for the `local_path` case above, where this
        // branch is the correct, working outcome; failing on it would turn a
        // run that works today into a hard pod failure.
        //
        // The severed case is unreachable: `buildJobManifest` refuses that
        // dispatch before this script is written. It is emitted anyway, and it
        // EXITS NON-ZERO, because the value of this branch is precisely that
        // it stops being silent if the refusal is ever narrowed or bypassed.
        // An empty working tree is not a degraded run to be reported
        // afterwards; it is a run that cannot do anything, and failing the pod
        // is the only outcome that cannot be mistaken for success.
        `else echo ${quoteShellArg(
          JSON.stringify({
            level: workspaceSourceSevered ? "error" : "info",
            event: "claude_k8s.workspace_source_absent",
            msg: workspaceSourceSevered
              ? "execution workspace is absent from this pod's volume; the server realized it onto its own claim (PEN-5234, PEN-4932 invariant 9), so this run would start from an empty working tree"
              : serverRealizedTree
                ? "execution workspace is present but is not a repository; starting from a clean private cwd"
                : "no execution workspace was resolved for this run; starting from a clean private cwd as intended",
            expected: serverRealizedTree ? "server_realized_tree" : "workspace_less_fallback",
            dataClaimForeign: !serverHoldsDataClaim,
            workspaceCwd,
            dataClaimName,
            runId,
          }),
        )} >&2;`,
        ...(workspaceSourceSevered ? ["exit 1;"] : []),
        `rm -rf ${quoteShellArg(isolation.workspaceRoot)} && mkdir -p ${quoteShellArg(isolation.workspaceRoot)};`,
        `fi && cd ${quoteShellArg(isolation.workspaceRoot)}`,
      ].join(" ")
    : "";
  // PEN-3329. Both branches of `workspaceSetup` above lose the shared docs the server
  // materialized into the execution workspace: the clone carries tracked objects only,
  // and the fallback branch hands the run an empty directory. This runs after either one
  // and copies the declared set across. Gated on the same condition as `workspaceSetup`
  // because every other isolation mode mounts that workspace directly and already has
  // them. See `shared-doc-overlay.ts` for why the set is declared rather than discovered.
  const sharedDocOverlay = workspaceSetup ? parseSharedDocOverlay(context.paperclipSharedDocs) : null;
  // The bodies travel with the Job. `sourceCwd` is the server's execution workspace and a
  // run-isolated pod does not mount it, so a copy from there reports every doc absent —
  // measured on a live pod, 2026-10-29. Staging a Secret makes delivery depend on the Job
  // alone rather than on the pod's mount set. The path copy stays as the fallback for a
  // server too old to send bodies; `buildSharedDocOverlayShell` picks whichever applies.
  const sharedDocProjection = sharedDocOverlay ? buildSharedDocSecretProjection(sharedDocOverlay) : null;
  let sharedDocsSecret: SharedDocsSecret | null = null;
  if (sharedDocProjection) {
    const sharedDocsSecretName = `${jobName}-shared-docs`;
    sharedDocsSecret = { name: sharedDocsSecretName, namespace, data: sharedDocProjection.data };
    volumes.push({
      name: SHARED_DOC_SECRET_VOLUME_NAME,
      // `items` restores `docs/<name>.md` from the positional keys, so the mount has the
      // same shape the copy loop expects and the loop needs no per-path knowledge of the
      // staging scheme. `optional: false` — a Secret that failed to create must surface
      // as a pod that cannot start, not as a run that silently reads no documentation.
      secret: { secretName: sharedDocsSecretName, optional: false, items: sharedDocProjection.items },
    });
    volumeMounts.push({
      name: SHARED_DOC_SECRET_VOLUME_NAME,
      mountPath: SHARED_DOC_SECRET_MOUNT_PATH,
      readOnly: true,
    });
  }
  const sharedDocOverlaySetup = sharedDocOverlay
    ? buildSharedDocOverlayShell({
        overlay: sharedDocOverlay,
        workspaceRoot: isolation.workspaceRoot,
        quote: quoteShellArg,
        ...(sharedDocProjection ? { sourceDir: SHARED_DOC_SECRET_MOUNT_PATH } : {}),
      })
    : "";
  // The mkdir, the redactor's fall-open sentinel and the tee all run INSIDE the
  // container, so they address the volume through the pod's mount path, never
  // the server's (BLO-32734).
  const preparePodLog = `mkdir -p ${quoteShellArg(path.posix.dirname(containerLogPath))} || exit $?`;
  // Adapter-managed Claude Code runtime (see runtime-pin.ts). Runs after the
  // env guard and before the ccrotate preflight, so a slow first install cannot
  // age the freshly rotated OAuth token. The pod-log redactor setup comes later,
  // after `preparePodLog`. Empty when
  // claudeCodeVersion is "image": the pipeline is then byte-identical to the
  // pre-pin command and `claude` resolves to the image's bundled CLI. The
  // external launchers inherit the same PATH, so they pick up the pin too.
  const claudeRuntime = claudeCodeVersion
    ? `${buildClaudeCodeRuntimeShell({ version: claudeCodeVersion, dataMountPath, companyId: claudeCodeRuntimeCompanyId })}; `
    : "";
  // BLO-29553 AC1(b): the redactor goes BEFORE `tee`, so the credential never
  // reaches the file on the shared PVC rather than being cleaned up afterwards.
  // Anything after `tee` would be scrubbing a copy that already landed, which is
  // the same "a batch scrubber must read every credential it redacts" objection
  // that ruled out retroactive scrubbing on this ticket.
  //
  // `$PAPERCLIP_POD_LOG_FILTER` is the command word and `_ARG` its optional
  // single argument, both quoted. They are split precisely so that quoting is
  // possible: `$GUARD_DIR` derives from the operator-configurable
  // `CLAUDE_CONFIG_DIR`, so the script path can legitimately contain a space,
  // and one unquoted `$VAR` holding `node <path>` would word-split it and fail
  // every run on that config through `set -o pipefail`. `${_ARG:+"$_ARG"}` is
  // the empty-safe form: it expands to nothing at all for the `cat` fallback
  // rather than passing `cat` an empty argument.
  //
  // The redactor setup follows `preparePodLog`: on fall-open it writes a
  // `<podLogPath>.unredacted` sentinel, which needs the directory to exist.
  // PEN-4446: state, in this pod's own log, whether this image carries the
  // root-owned GitHub egress wrappers and whether they win resolution. Placed
  // ahead of `workspaceSetup` because that stage already runs `git` against
  // origin, so a verdict emitted after it would describe a pod that had
  // already made unscrubbed egress. Unconditional by design: it must cover the
  // `claudeCodeVersion: "image"` runs too, where `claudeRuntime` is empty.
  const imageWrapperPreflight = buildImageWrapperPreflightShell();
  // PEN-4518: state, in this pod's own log, whether the pre-push publish guard
  // is reachable FROM HERE. The seed writes it to the PVC and a narrowed Job
  // pod sees an overlay, so the seed's success log cannot answer this and the
  // three source-string suites that cover the path were all green while the
  // fleet could not push. Placed beside the wrapper preflight and ahead of
  // `workspaceSetup` for the same reason: that stage runs `git` against origin,
  // so a verdict after it would describe a pod that had already reached GitHub.
  // Advisory — the push path already fails closed; this buys time-to-diagnosis.
  const prePushHookPreflight = buildPrePushHookPreflightShell({ dataMountPath });
  const claudeInvocation = `set -o pipefail; ${imageWrapperPreflight}; ${prePushHookPreflight}; ${workspaceSetup ? `${workspaceSetup} || exit $?; ` : ""}${promptBundleMaterialization ? `${promptBundleMaterialization} || exit $?; ` : ""}${promptBundleSkillLinkStep ? `${promptBundleSkillLinkStep} ` : ""}${sharedDocOverlaySetup ? `${sharedDocOverlaySetup}; ` : ""}${buildEnvGuardSetupShell()}; ${claudeRuntime}${buildClaudeConfigRepairShell()}; ${ccrotateRefresh ? `${ccrotateRefresh}; ` : ""}${preparePodLog}; ${buildPodLogRedactorSetupShell(containerLogPath, { failClosedOnFallOpen: streamPodLogToStdout })}; cat /tmp/prompt/prompt.txt | ${launcherCommand} ${claudeArgsEscaped} | "$${POD_LOG_FILTER_VAR}" \${${POD_LOG_FILTER_ARG_VAR}:+"$${POD_LOG_FILTER_ARG_VAR}"} | tee ${quoteShellArg(containerLogPath)} | ${failFastFilter}${podLogFilterSink}`;
  // When the DinD sidecar is wired in, prepend the wait-for-socket loop
  // so the agent never starts before dockerd is listening on the shared
  // unix socket. Mirrors the opencode_k8s adapter.
  const mainCommand = enableDocker ? `${DIND_WAIT_PREAMBLE}; ${claudeInvocation}` : claudeInvocation;

  // Wire the DinD sidecar's shared volumes + DOCKER_HOST env into the main
  // container. Done after volumes/volumeMounts/envVars are otherwise built
  // so this is a single localized change, easy to remove if we later move
  // dockerd to a dedicated pod.
  if (enableDocker) {
    volumes.push(
      { name: "docker-graph", emptyDir: {} },
      { name: "docker-sock", emptyDir: {} },
    );
    volumeMounts.push({ name: "docker-sock", mountPath: DIND_SOCKET_DIR });
    envVars.push({ name: "DOCKER_HOST", value: `unix://${DIND_SOCKET_PATH}` });
  }

  // PEN-4933: wire the publish broker.
  //
  // Gated on there being a credential to move as well as on the flag. Enabling
  // the broker in a deployment that mounts no GitHub Secret would add a sidecar
  // with nothing to broker and take away the agent's doors, so the condition is
  // "there is a credential AND we were asked to move it", never the flag alone.
  const brokerEnabled = enableGitHubPublishBroker && brokerSecretMounts.length > 0;
  // Fail closed on a broad data mount rather than render a boundary that does
  // not hold.
  //
  // The broker executes the PEN-3156 pre-push hook with the push credential in
  // its environment. That hook is now image-resident (`BAKED_HOOKS_DIR`,
  // `root:root 0755`) rather than a read-only `subPath` bind, so the "uid 1000
  // cannot rewrite the code the credential holder runs" leg holds on ownership
  // and no longer depends on this gate at all — stage 3b-iii emptied
  // `ROOT_TOOLCHAIN_SUBPATHS`.
  //
  // The throw stays, on its OTHER leg, which was always independent: the
  // broker's `workspaceRoot` is `dataMountPath`, so this condition decides
  // whether a request's `cwd` is confined to this run's workspace or to every
  // agent's. Under the broad fallback the whole volume is mounted rw, which
  // turns the broker from a boundary into a longer path to the same token. Do
  // not relax this because the hook argument moved.
  //
  // Thrown, not skipped. Silently not rendering would leave the credential in
  // the agent container with the operator believing it had moved, and §7.2
  // already names `data-mount-scope: broad:*` as a trigger that ENDS the
  // residual acceptance — so a broad-scope Job is the one case where shipping
  // a degraded broker is worse than shipping none. The message names the leg
  // that failed because both are operator-fixable config.
  if (enableGitHubPublishBroker && brokerSecretMounts.length > 0 && !narrowWritableSurface) {
    throw new Error(
      `claude_k8s: refusing to build Job manifest — enableGitHubPublishBroker is set, but the data volume ` +
        `would be mounted broad read-write (reason: ${broadDataMountReason}). The broker runs the pre-push ` +
        `hook with the push credential in its environment, and under a broad mount that hook lives in a ` +
        `directory the agent can write, so the credential boundary would not hold. Fix the data mount ` +
        `scope (see BLO-32734) or leave the broker disabled; do not ship it broad.`,
    );
  }
  // Fail closed on an env-delivered credential, for the same reason and in the
  // same direction as the broad-mount check above.
  //
  // Moving the Secret VOLUME is the whole of the mount diversion, and it is not
  // the whole of the credential surface: `GH_SEAT_TOKEN_VALUE` is a supported,
  // volume-free delivery route (BLO-18927) that heartbeat expands into
  // `GH_TOKEN`/`GITHUB_TOKEN` on this container. One of those present and the
  // boundary buys nothing — `/etc/gitconfig`'s system helper answers a bare
  // `/usr/bin/git push` out of the environment, with no mount to read and no
  // intent required (PEN-3183 §4.0).
  //
  // Thrown rather than stripped, and the choice matters. Stripping would leave
  // a seat-bound agent with no credential anywhere: the broker's env is
  // filtered to the two variables its own token wrapper reads, so it would not
  // inherit the seat token either, and every publish would fail at a boundary
  // that reported success. Routing the seat token INTO the broker is the fix
  // that preserves the function, but it mounts a credential into a new
  // container, which is exactly §7.2 trigger 3 — a Security decision, not one
  // this builder takes on its own (§8). So: refuse, name both ways out, and
  // leave the fleet on the mounted-Secret path where the boundary does hold.
  if (brokerEnabled) {
    const credentialEnvNames = findAgentGitHubCredentialEnvNames(envVars);
    if (credentialEnvNames.length > 0) {
      throw new Error(
        `claude_k8s: refusing to build Job manifest — enableGitHubPublishBroker is set, but the agent ` +
          `container would still carry a GitHub push credential in its environment ` +
          `(${credentialEnvNames.join(", ")}). The broker moves the credential SECRET VOLUME out of this ` +
          `container; it cannot move a credential delivered as an environment variable, and ` +
          `/etc/gitconfig routes a bare \`/usr/bin/git push\` to \`gh auth git-credential\`, which answers ` +
          `from exactly these variables. Rendering this would report a boundary that is not there. Either ` +
          `deliver the credential by mounted Secret (the path the broker brokers) and remove the agent- or ` +
          `project-scope env binding, or leave the broker disabled. Routing the seat-token path through the ` +
          `broker is PEN-3183 §7.2 trigger 3 and needs Security, not a change here.`,
      );
    }
  }
  if (brokerEnabled) {
    volumes.push(
      { name: GITHUB_BROKER_SOCKET_VOLUME, emptyDir: {} },
      { name: GITHUB_BROKER_TMP_VOLUME, emptyDir: {} },
      // Broker-only: deliberately NOT pushed onto `volumeMounts`.
      { name: GITHUB_BROKER_PRIVATE_VOLUME, emptyDir: {} },
    );
    // FRONT of the list, ahead of `/tmp/prompt`: see GITHUB_BROKER_TMP_VOLUME.
    volumeMounts.unshift({ name: GITHUB_BROKER_TMP_VOLUME, mountPath: GITHUB_BROKER_TMP_MOUNT_PATH });
    volumeMounts.push({ name: GITHUB_BROKER_SOCKET_VOLUME, mountPath: GITHUB_BROKER_SOCKET_DIR });
    envVars.push({ name: "PAPERCLIP_GITHUB_BROKER_SOCKET", value: GITHUB_BROKER_SOCKET_PATH });
    // BLO-65807: the agent's own git fetches private repos through the broker. `pushInsteadOf`
    // keeps push URLs on github.com, which is what the `gh` repository lookup reads.
    if (envVars.some((v) => v.name === "GIT_CONFIG_COUNT")) {
      throw new Error(
        "claude_k8s: refusing to build Job manifest — enableGitHubPublishBroker sets GIT_CONFIG_COUNT for the " +
          "agent container and it is already set; remove the agent- or project-scope env binding.",
      );
    }
    const rewrites = [
      [`url.http://127.0.0.1:${GITHUB_BROKER_FETCH_PORT}/.insteadOf`, "https://github.com/"],
      ["url.https://github.com/.pushInsteadOf", "https://github.com/"],
    ] as const;
    const gitEnv = [
      ["GIT_CONFIG_COUNT", String(rewrites.length)],
      ...rewrites.flatMap(([key, value], i) => [
        [`GIT_CONFIG_KEY_${i}`, key],
        [`GIT_CONFIG_VALUE_${i}`, value],
      ]),
    ] as [string, string][];
    for (const [name, value] of gitEnv) {
      // `..._KEY_n` reads as sensitive by name, so it takes the Secret route or the guard below refuses the build.
      if (isSensitiveEnvName(name)) {
        sensitiveEnvData[name] = value;
        envVars.push({ name, valueFrom: { secretKeyRef: { name: envSecretName, key: name } } });
      } else {
        envVars.push({ name, value });
      }
    }
  }
  const envSecret: EnvSecret | null =
    Object.keys(sensitiveEnvData).length > 0 ? { name: envSecretName, namespace, data: sensitiveEnvData } : null;

  // Decide prompt delivery strategy: env var (small) or Secret volume (large).
  const promptBytes = Buffer.byteLength(prompt, "utf-8");
  let runtimePromptUrl: string | undefined;
  if (runtimePromptPath) {
    const base = new URL(selfPod.inheritedEnv.PAPERCLIP_API_URL || process.env.PAPERCLIP_API_URL || "");
    const expectedPath = `/api/heartbeat-runs/${encodeURIComponent(runId)}/runtime-prompt`;
    if (runtimePromptPath !== expectedPath || !["http:", "https:"].includes(base.protocol) ||
        base.username || base.password || !ctx.authToken) {
      throw new Error("Runtime prompt download requires the Paperclip API origin and a run token");
    }
    runtimePromptUrl = new URL(base.pathname.replace(/\/+$/, "") + expectedPath, base).href;
  }
  const useLargePromptPath = !runtimePromptUrl && promptBytes > LARGE_PROMPT_THRESHOLD_BYTES;
  let promptSecret: PromptSecret | null = null;
  const promptSecretName = `${jobName}-prompt`;

  if (useLargePromptPath) {
    // Stage prompt as a Secret; the init container copies from the mounted
    // secret volume to the emptyDir so the main container reads it the
    // same way regardless of prompt size.
    promptSecret = {
      name: promptSecretName,
      namespace,
      data: { "prompt.txt": prompt },
    };
    volumes.push({
      name: "prompt-secret",
      secret: { secretName: promptSecretName, optional: false },
    });
  }

  // Build the init container — writes the prompt (always) and, when an
  // agent supplied adapterConfig.mcpServers, the merged mcp.json next to
  // it in the same prompt emptyDir. mcp.json routinely embeds MCP server
  // credentials (e.g. an HTTP-transport server's `Authorization` header,
  // or stdio server env) supplied via adapterConfig.mcpServers, so — unlike
  // the prompt, which only goes Secret-backed above a size threshold —
  // mcp.json is ALWAYS staged as a Secret-backed volume, never a literal
  // init-container env var, regardless of size (BLO-17980/BLO-17973).
  const initCommandParts = runtimePromptUrl
    ? []
    : useLargePromptPath
    ? ["cp /tmp/prompt-secret/prompt.txt /tmp/prompt/prompt.txt"]
    : [`printf '%s' "$${PROMPT_ENV_NAME}" > /tmp/prompt/prompt.txt`];
  const initEnv: k8s.V1EnvVar[] = runtimePromptUrl
    ? [
        { name: "PAPERCLIP_RUNTIME_PROMPT_URL", value: runtimePromptUrl },
        { name: RUNTIME_PROMPT_TOKEN, valueFrom: { secretKeyRef: { name: envSecretName, key: RUNTIME_PROMPT_TOKEN } } },
      ]
    : useLargePromptPath
    ? []
    : [{ name: PROMPT_ENV_NAME, value: prompt }];
  let mcpConfigSecret: McpConfigSecret | null = null;
  if (mergedMcpJson) {
    const mcpConfigSecretName = `${jobName}-mcp`;
    mcpConfigSecret = {
      name: mcpConfigSecretName,
      namespace,
      data: { "mcp.json": mergedMcpJson },
    };
    volumes.push({
      name: "mcp-config-secret",
      secret: { secretName: mcpConfigSecretName, optional: false },
    });
    initCommandParts.push("cp /tmp/mcp-secret/mcp.json /tmp/prompt/mcp.json");
  }
  // Redirect Chrome's BrowserMetrics spool to the per-pod ephemeral
  // runtime-cache. The `agent-browser` designer tool launches system Chrome
  // with the default ${dataMountPath}/.config/google-chrome profile; on
  // headless Chrome's unclean shutdown the ~4MiB *.pma metrics buffers are
  // never reaped, and they accumulated to 42GiB on the shared CephFS HOME,
  // walling the whole agent fleet at workspace setup with EDQUOT (BLO-10699).
  // Only BrowserMetrics is redirected — the rest of the profile (claude.ai
  // /design auth + cookies) stays persistent on the data PVC. Idempotent:
  // skip when it already points at this target (the shared HOME may have been
  // converted by an earlier pod), and re-point a link an older layout aimed
  // elsewhere, e.g. a shared-isolation home still linked to the PVC
  // `${root}/cache/chrome-browser-metrics`. The runtime-cache emptyDir is
  // shared with the main container, so Chrome there writes through the
  // symlink to ephemeral storage that dies with the pod.
  const browserHome = isolation.enabled ? isolation.homeRoot : dataMountPath;
  const browserMetricsTarget = isolation.enabled ? `${isolation.cacheRoot}/chrome-browser-metrics` : `${RUNTIME_CACHE_MOUNT_PATH}/chrome-browser-metrics`;
  // Every path below is operator-configurable (`config.workspaceMountPath` →
  // `dataMountPath`, `config.homeRoot` → `isolation.homeRoot`) and is
  // interpolated into the init container's `sh -c`, which runs *before* the
  // Claude PreToolUse guard is installed — so an unquoted `/tmp/x; env; #` as a
  // mount path would execute with the prompt/MCP/PVC mounts already attached.
  // Quote at every interpolation site; `assertSafeAbsolutePath` (applied where
  // these are derived) is the second, independent defence.
  const browserChromeDir = quoteShellArg(`${browserHome}/.config/google-chrome`);
  const browserMetricsLink = quoteShellArg(`${browserHome}/.config/google-chrome/BrowserMetrics`);
  const browserMetricsTargetQ = quoteShellArg(browserMetricsTarget);
  initCommandParts.push(
    ...(isolation.enabled
      ? [`mkdir -p ${[isolation.homeRoot, isolation.sessionRoot, isolation.workspaceRoot, isolation.cacheRoot, isolation.tmpRoot, isolation.promptCacheRoot]
          .filter(Boolean)
          .map(quoteShellArg)
          .join(" ")}`]
      : []),
    `mkdir -p ${browserChromeDir} ${browserMetricsTargetQ}`,
    `[ "$(readlink ${browserMetricsLink})" = ${browserMetricsTargetQ} ] || { rm -rf ${browserMetricsLink}; ln -sfn ${browserMetricsTargetQ} ${browserMetricsLink}; }`,
  );
  // BLO-34477: install the tool-child RLIMIT_DATA cap onto the runtime-cache
  // emptyDir. Both containers mount it at RUNTIME_CACHE_MOUNT_PATH (see
  // initVolumeMounts below and the main container's volumeMounts), and the
  // claude container's BASH_ENV / ZDOTDIR point at what is written here.
  initCommandParts.push(
    ...buildToolRlimitInitShell(TOOL_RLIMIT_DIR, resolveToolMemoryLimitKb(config, containerResources.limits?.memory ?? "")),
  );
  // Declared in the SAME ORDER as the main container's list above. Mounts are
  // applied in declaration order, so a nested pair is shadowed in whichever
  // container declares the parent second — and this list used to lead with
  // `data`, i.e. the exact opposite of the main container. A workspaceMountPath
  // of /runtime-cache/workspace was then visible in `claude` and hidden in
  // `write-prompt`, so the init container's `mkdir -p ${dataMountPath}/...`
  // landed in the runtime-cache emptyDir and the main container never saw it.
  // Keeping one order means the shadowing verdict is the same in both
  // containers, which is what makes the backstop below decidable (BLO-40401).
  //
  // The `data` volume is declared unconditionally above (PVC-backed, or an
  // `emptyDir` when no claim is configured), so this mount needs no condition
  // and cannot drift from the main container's list. `job-manifest.test.ts` pins
  // the invariant ("every volumeMount resolves to a declared volume", asserted
  // across both containers and every PVC/secret combination).
  const initVolumeMounts: k8s.V1VolumeMount[] = [
    { name: "prompt", mountPath: "/tmp/prompt" },
    // Needed so the BrowserMetrics symlink target above resolves in the init
    // container; same emptyDir instance the main container mounts.
    { name: RUNTIME_CACHE_VOLUME_NAME, mountPath: RUNTIME_CACHE_MOUNT_PATH },
    ...rootMounts,
    // Same nested rw re-mounts as the main container. The init container creates
    // the isolation roots and the Chrome profile dir INSIDE this mount, so
    // without these it would EACCES against the read-only parent on every run.
    ...(instanceOverlayMount ? [instanceOverlayMount] : []),
    ...scopedWritableMounts.map((mount) => ({
      name: "data",
      mountPath: mount.mountPath,
      subPath: mount.subPath,
      // The init container gets the same direction as the agent container. It
      // has no business writing the agent's charter either, and a container
      // holding the tree rw while the agent holds it ro is a boundary that is
      // only as strong as the init script.
      ...(mount.readOnly ? { readOnly: true } : {}),
    })),
    ...(companySkillsMount ? [companySkillsMount] : []),
  ];
  if (useLargePromptPath) {
    initVolumeMounts.push({
      name: "prompt-secret",
      mountPath: "/tmp/prompt-secret",
      readOnly: true,
    });
  }
  if (mcpConfigSecret) {
    initVolumeMounts.push({
      name: "mcp-config-secret",
      mountPath: "/tmp/mcp-secret",
      readOnly: true,
    });
  }
  // BLO-32734 / PEN-4932 — create this Job's `subPath` targets, as root, before
  // anything that mounts them.
  //
  // Without fsGroup a missing `subPath` dir is created by the kubelet as
  // root:root 0755 at the moment the container that mounts it starts, which is
  // EACCES for uid 1000. Something must therefore create them FIRST, owned by
  // 1000. That used to be the server (`scopedWritableDirs`), which forced the
  // Job onto the server's own claim; doing it here instead is what lets stage 4b
  // give each agent its own.
  //
  // Ordering is load-bearing: init containers run in declaration order and this
  // one is FIRST, so `write-prompt` — which mounts every one of these as a
  // `subPath` — finds them already present and correctly owned.
  //
  // fsGroup is NOT the answer here and was rejected with measurement, not
  // instinct: `values.blockcast.yaml` records that on cephfs the kubelet's
  // recursive chown does not reliably short-circuit under
  // `fsGroupChangePolicy: OnRootMismatch`, so a whole-volume walk grinds for
  // 30-45 min on every pod start. Measured 2026-10-29, one company's subtree is
  // already ~232k inodes — minutes of chown per pod, for a Job that should start
  // in seconds. This is O(skeleton): a fixed handful of `mkdir -p` calls,
  // whatever the volume holds. It is also the pattern the chart itself names as
  // the reason fsGroup is unnecessary ("the seed initContainer already does
  // targeted chowns of the paths it writes").
  //
  // `mkdir -p` and `chown` (non-recursive) are both idempotent, so a re-run, a
  // restarted pod and a second agent on the same volume all converge.
  const seedSubPaths = [...writableSubPaths, ...readOnlySubPaths];
  const seedTargets = seedSubPaths
    .map((sp) => quoteShellArg(path.posix.join(SEED_VOLUME_ROOT_MOUNT_PATH, sp)))
    .join(" ");
  const seedWritableTargets = writableSubPaths
    .map((sp) => quoteShellArg(path.posix.join(SEED_VOLUME_ROOT_MOUNT_PATH, sp)))
    .join(" ");
  // Refuse a target that is ALREADY a symlink, before anything follows it.
  // `mkdir -p` and `chown` both follow symlinks, so a link planted at a target
  // path by a uid 1000 writer would redirect whatever the seeder does next.
  // On the self-claim shape below that next thing is a root `chown`; the
  // sharpest version of it is a link aimed at the git-hooks dir, which would
  // hand uid 1000 ownership of the PEN-3156 pre-push guard.
  //
  // SCOPE: every COMPONENT of every target, not just its final one. `mkdir -p`
  // creates THROUGH a symlinked parent onto a real directory reached by an
  // unintended route, so checking only the leaf leaves the redirect primitive
  // intact one level up. The walk strips one component at a time back to the
  // volume root and refuses at the first link it meets.
  //
  // `${d%/*}` rather than `dirname`: no subprocess per component, and no
  // argument for a leading-dash path to be read as a flag. The `case`
  // re-asserts containment on every step, so the walk also refuses a target
  // that resolves outside the volume root at all, and it is what bounds the
  // loop — `d` strictly shortens each pass, so it either reaches the root,
  // meets a link, or leaves the root, and every one of those exits. A guard
  // that can spin is worse than no guard: it hangs the init container and the
  // Job never starts, which reads as an infrastructure fault, not a refusal.
  const seedGuard = `for p in ${seedTargets}; do d="$p"; while [ "$d" != '${SEED_VOLUME_ROOT_MOUNT_PATH}' ]; do case "$d" in '${SEED_VOLUME_ROOT_MOUNT_PATH}/'*) ;; *) echo "seed-writable-dirs: $p is not under the volume root; refusing" >&2; exit 1 ;; esac; if [ -L "$d" ]; then echo "seed-writable-dirs: $d is a symlink; refusing" >&2; exit 1; fi; d=\${d%/*}; done; done`;
  const seedVolumeMounts: k8s.V1VolumeMount[] = [
    // The volume ROOT, no `subPath` — see SEED_VOLUME_ROOT_MOUNT_PATH.
    { name: "data", mountPath: SEED_VOLUME_ROOT_MOUNT_PATH },
  ];
  const seedResources = {
    requests: { cpu: "10m", memory: "16Mi" },
    limits: { cpu: "100m", memory: "64Mi" },
  };
  // SHAPE 1 — the server's own claim. Unchanged, and deliberately so: this is
  // every Job the fleet runs today.
  //
  // uid 0 is necessary here because the shared volume already carries
  // root-owned INTERMEDIATE directories. `mkdir -p a/b/c` creates `a` and `b`
  // as root under this container's umask (0755) and the chown below touches
  // only the leaf `c`, so every past run left its intermediates root:root. A
  // later run that needs a sibling inside one of them — a new
  // `run-logs/<c>/<a>/isolated/<key>` under an existing agent log dir is the
  // routine case — can only create it as root. That is also why shape 2 cannot
  // simply be applied to this claim: see the note there.
  //
  // DAC_OVERRIDE is load-bearing, not belt-and-braces. uid 0 with
  // CAP_DAC_OVERRIDE dropped is an ORDINARY DAC subject: against a parent
  // owned by uid 1000 it matches neither owner nor group, so it falls to the
  // `other` bits, and both modes in play here deny it — kubelet-created `0755`
  // and the server's `2775` alike grant `other` only `r-x`. It also covers
  // directory SEARCH, so a `0700` component stays traversable. DAC_OVERRIDE is
  // in the PSS *baseline* allowed set (the default Docker capability set), so
  // this stays baseline-clean; it is not in *restricted*, which the agent
  // containers hold and this one deliberately does not.
  //
  // FOWNER is NOT here, and that is deliberate rather than an oversight: it
  // bypasses the owner-match check on chmod/utimes, and neither syscall this
  // container makes needs it. `chown` is covered by CAP_CHOWN, and this shape
  // passes no `-m` to `mkdir`, so it issues no chmod at all.
  const selfClaimSeedContainer: k8s.V1Container = {
    name: "seed-writable-dirs",
    image: "busybox:1.36",
    imagePullPolicy: "IfNotPresent",
    command: [
      "sh",
      "-c",
      [
        "set -e",
        seedGuard,
        // One `mkdir -p` for everything, then chown only the writable set.
        `mkdir -p ${seedTargets}`,
        // `-h` so a target whose FINAL component is a symlink is chowned as the
        // link rather than as whatever it points at. That is the whole of what
        // `-h` buys — `lchown(2)` declines to follow only the LAST component,
        // and every intermediate is resolved the ordinary way. Measured on a
        // runner rather than reasoned from the man page: with `elsewhere/leaf`
        // real and `link -> elsewhere`, `chown -h link/leaf` exits 0 and lands
        // on `elsewhere/leaf`.
        //
        // So guard → `mkdir -p` → `chown` is a check-then-act window, and both
        // halves are exposed: a writer that swaps a parent component for a
        // symlink inside it gets root `mkdir` at a route it chose and a root
        // `chown` handing uid 1000 a directory it chose. NOTHING CAN TAKE THAT
        // WINDOW ON THIS SHAPE: init containers are sequential, so while this
        // one runs nothing else in the Pod is, and on the server's own claim
        // `resolveScopedWritableMounts` drops nested targets while a narrowed
        // pod has no path to another agent's subtree.
        //
        // That argument is POD-scoped, which is exactly what a per-agent claim
        // dissolves — the concurrent writer there is a uid-1000 agent container
        // in a DIFFERENT pod, on a different node, sharing the claim (read live
        // 2026-10-30: two agents each held 2 concurrent run pods and one of them
        // spanned two nodes, which is also why a per-agent claim has to stay
        // ReadWriteMany). Shape 2 below closes it by REMOVING THE PRIVILEGE
        // BOUNDARY rather than by hardening the race across it — a re-check
        // between `mkdir` and `chown` is itself check-then-act and shortens the
        // race without closing it.
        ...(writableSubPaths.length > 0 ? [`chown -h ${AGENT_UID_GID} ${seedWritableTargets}`] : []),
      ].join("; "),
    ],
    volumeMounts: seedVolumeMounts,
    // The one container in this Pod that is root, and the narrowest root the
    // job allows: no privilege escalation, every capability dropped but the two
    // its `mkdir`/`chown` actually need. Overrides `podSecurityContext`'s
    // `runAsNonRoot`, which the agent keeps.
    securityContext: {
      capabilities: { drop: ["ALL"], add: ["CHOWN", "DAC_OVERRIDE"] },
      readOnlyRootFilesystem: true,
      runAsNonRoot: false,
      runAsUser: 0,
      allowPrivilegeEscalation: false,
    },
    resources: seedResources,
  };
  // SHAPE 2 — a claim the server does not hold, i.e. stage 4b's per-agent
  // volume. Two containers, and the split IS the fix for the check-then-act
  // window described above.
  //
  // `own-volume-root` is the only uid 0 in the Pod and its entire job is one
  // inode: `chown` of the MOUNT POINT. Its argument has no path components
  // inside the volume, so there is nothing for a concurrent writer to swap, and
  // a mount root cannot be replaced from inside the volume — there is no TOCTOU
  // to win. It needs CHOWN and nothing else; DAC_OVERRIDE is dropped because
  // uid 0 chowning a `root:root` fresh-volume root matches the owner.
  //
  // `seed-writable-dirs` then runs as uid 1000 — the SAME uid as the agent
  // containers and as any concurrent run sharing this claim — so the guard →
  // `mkdir` race is uid-1000-on-uid-1000 and not a privilege boundary at all.
  // A symlink planted by that writer buys the planter nothing it could not do
  // directly. The guard is kept anyway: it is free, and it still refuses a
  // target that escapes the volume root.
  //
  // Available only because stage 3b-iii emptied `ROOT_TOOLCHAIN_SUBPATHS`, so
  // `readOnlySubPaths` derives to `[]` and `seedSubPaths === writableSubPaths`
  // — nothing this container touches needs to stay root-owned. Reintroducing a
  // root-owned read-only subPath has to re-open this question rather than ride
  // this shape, and `resolveSeedShape` throws if it rides anyway: the condition
  // is checked at build time, not left to whoever reads this comment.
  //
  // ⛔ Do NOT apply this shape to the server's own claim. That claim carries
  // root-owned intermediate directories left by every past uid-0 run (see shape
  // 1), and a uid-1000 `mkdir` of a new sibling inside one of them EACCESes
  // under `set -e`, which fails the init container and the Job never starts.
  // A per-agent volume has no such residue: its root is handed to uid 1000 by
  // `own-volume-root` and every component beneath it is then created by uid
  // 1000, so the tree is 1000-owned by construction. The corollary is a
  // rollback hazard worth naming — seeding a per-agent claim with shape 1 even
  // once leaves root-owned intermediates on it that shape 2 cannot then create
  // inside.
  //
  // `-m 2775` answers invariant 3 (`docs/plans/2026-10-28-pen-4932-per-agent-volumes.md`
  // §4). The seeder previously set no mode, so its dirs inherited its umask
  // (0755) where the server-side path got `2775` from its parent — moot while
  // the dirs already existed, and a real regression on a genuinely fresh
  // volume, which is what a per-agent claim is. `g+w` plus setgid is what the
  // `github-publish-broker` sidecar needs: it runs as a DIFFERENT uid with
  // `runAsGroup: 1000`, so it reaches these trees by group, and setgid is what
  // keeps gid 1000 on everything created inside them afterwards.
  //
  // `chmod` is NOT reachable from this container and `-m` is what avoids
  // needing it. `chmod(2)`'s owner-match check is gated on CAP_FOWNER, which
  // CAP_DAC_OVERRIDE does not cover and which nothing here holds; on a
  // PERSISTENT per-agent volume the targets already exist from a previous run,
  // so an explicit `chmod` would be a non-owner chmod → EPERM → `set -e` → the
  // Job never starts. busybox's `mkdir` does not have that problem: on EEXIST
  // at the FINAL component it `goto ret0`s without attempting the chmod
  // (`libbb/make_directory.c`), so the only chmod it ever issues is on a
  // directory it just created and therefore owns. Intermediates are created
  // under `umask & ~0300` and do NOT carry `-m` — they come up 0755, 1000-owned,
  // which is traversable by the broker and writable by their creator.
  // ⚠ coreutils `mkdir` agrees on both points, so an execution test on a
  // developer machine or a CI runner is corroboration, not proof: the guarantee
  // read here is busybox's, because busybox:1.36 is what runs.
  const ownVolumeRootContainer: k8s.V1Container = {
    name: "own-volume-root",
    image: "busybox:1.36",
    imagePullPolicy: "IfNotPresent",
    command: ["sh", "-c", `set -e; chown ${AGENT_UID_GID} '${SEED_VOLUME_ROOT_MOUNT_PATH}'`],
    volumeMounts: seedVolumeMounts,
    securityContext: {
      capabilities: { drop: ["ALL"], add: ["CHOWN"] },
      readOnlyRootFilesystem: true,
      runAsNonRoot: false,
      runAsUser: 0,
      allowPrivilegeEscalation: false,
    },
    resources: seedResources,
  };
  const agentSeedContainer: k8s.V1Container = {
    name: "seed-writable-dirs",
    image: "busybox:1.36",
    imagePullPolicy: "IfNotPresent",
    command: ["sh", "-c", ["set -e", seedGuard, `mkdir -m ${SEED_DIR_MODE} -p ${seedTargets}`].join("; ")],
    volumeMounts: seedVolumeMounts,
    // PSS *restricted*, which shape 1 cannot reach. No chown, so no CHOWN; no
    // chmod on anything it does not own, so no FOWNER; it owns the root, so no
    // DAC_OVERRIDE.
    securityContext: {
      capabilities: { drop: ["ALL"] },
      readOnlyRootFilesystem: true,
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      allowPrivilegeEscalation: false,
    },
    resources: seedResources,
  };
  // `mkdir` (with or without `-m`) and `chown` are all idempotent, so a re-run,
  // a restarted pod and a second agent on the same volume all converge.
  const seedShape = resolveSeedShape({
    narrowWritableSurface,
    serverCanPreCreate,
    seedSubPathCount: seedSubPaths.length,
    readOnlySubPaths,
  });
  const seedInitContainers: k8s.V1Container[] =
    seedShape === "none"
      ? []
      : seedShape === "self-claim"
        ? [selfClaimSeedContainer]
        : [ownVolumeRootContainer, agentSeedContainer];

  const initContainer: k8s.V1Container = {
    name: "write-prompt",
    image: runtimePromptUrl ? selfPod.image : "busybox:1.36",
    imagePullPolicy: "IfNotPresent",
    // initCommandParts is not only the prompt write: it also creates the isolation roots under
    // /runtime-cache, the Chrome BrowserMetrics link, the tool-child RLIMIT files and the mcp.json
    // copy, and the main container fails at startup without them. A runtime-prompt Job therefore
    // runs every step first and the downloader last, so the downloader's exit status is the init
    // container's. Replacing the whole command with the downloader dropped them all and every run
    // died on `mkdir /runtime-cache/paperclip-runs/<run>/workspace: Permission denied`.
    command: [
      "sh",
      "-c",
      (runtimePromptUrl
        ? [...initCommandParts, `exec node -e ${quoteShellArg(DOWNLOAD_RUNTIME_PROMPT)}`]
        : initCommandParts
      ).join("; "),
    ],
    ...(initEnv.length > 0 ? { env: initEnv } : {}),
    volumeMounts: initVolumeMounts,
    securityContext,
    resources: {
      requests: { cpu: "10m", memory: "16Mi" },
      // A node process needs more than busybox's 64Mi; the opencode adapter's downloader uses 128Mi.
      limits: { cpu: "100m", memory: runtimePromptUrl ? "128Mi" : "64Mi" },
    },
  };

  // Backstop for the mount-shadowing rules, asserted once both lists are
  // final. The targeted check on `config.workspaceMountPath` above gives the
  // better error message and catches the operator-reachable case, but it runs
  // before `docker-sock`, `prompt-secret` and `mcp-config-secret` are
  // appended — and the init container keeps a SECOND, independently-built list.
  // Kubernetes rejects the whole Pod for a duplicate path in *any* container, so
  // assert the invariant per container rather than trusting each append site to
  // remember it. This is the same "assert the invariant, don't duplicate the
  // condition" shape already used for volume/mount correspondence.
  //
  // Two distinct failures, and only the first is one Kubernetes catches:
  //
  //   duplicate — two mounts at the SAME path. Admission error, loud.
  //   shadowing — a mount that is a strict PARENT of one declared EARLIER.
  //               Mounts are applied in declaration order, so the later parent
  //               stacks over the child and the child's content is unreachable
  //               from inside the container. Kubernetes admits this Pod happily
  //               and `kubectl describe pod` still lists the hidden mount; only
  //               a read inside the container shows it is gone. That is how
  //               BLO-40401 (docker-sock at /var/run over the inherited authbot
  //               Secret at /var/run/authbot) and BLO-40279 before it stayed
  //               invisible. Fail closed at construction instead.
  //
  // The reverse order — parent declared first, child after — is legal, visible,
  // and stays allowed (`/runtime-cache` alongside `/runtime-cache/workspace`).
  for (const [containerName, mounts] of [
    ["write-prompt (init)", initVolumeMounts],
    ["claude (main)", volumeMounts],
  ] as ReadonlyArray<readonly [string, ReadonlyArray<k8s.V1VolumeMount>]>) {
    const seen = new Map<string, string>();
    for (const mount of mounts) {
      const normalized = normalizeMountPath(mount.mountPath);
      const previous = seen.get(normalized);
      if (previous !== undefined) {
        throw new Error(
          `container ${containerName} would declare duplicate volumeMounts at ${normalized} (volumes "${previous}" and "${mount.name}"); Kubernetes rejects such a Pod`,
        );
      }
      const childPrefix = normalized === "/" ? "/" : `${normalized}/`;
      for (const [earlierPath, earlierName] of seen) {
        if (earlierPath.startsWith(childPrefix)) {
          throw new Error(
            `container ${containerName} would mount "${mount.name}" at ${normalized}, hiding the earlier "${earlierName}" mount at ${earlierPath}; Kubernetes admits such a Pod but the nested mount is unreachable from inside the container`,
          );
        }
      }
      seen.set(normalized, mount.name);
    }
  }

  const job: k8s.V1Job = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: jobName,
      namespace,
      labels,
      annotations: {
        "paperclip.io/adapter-type": "claude_k8s",
        "paperclip.io/agent-name": agent.name,
        // `scoped` when the BLO-32734 read-only-plus-subPath narrowing applied,
        // `broad:<reason>` when the gate fell through to the whole-PVC rw mount.
        "paperclip.io/data-mount-scope":
          broadDataMountReason === null ? "scoped" : `broad:${broadDataMountReason}`,
        // Stamped verbatim so a *foreign* run reaping this Job can unlink the
        // pod log without recomputing the path (BLO-39114).  Reconstructing it
        // from labels would be cheaper but not sound: companyId, agentId and
        // runId each reach the path via `sanitizeForK8sPath` and the label via
        // `sanitizeLabelValue`, from the same raw value, and those disagree on
        // `.`/`_` and above 63 chars.  (`isolationKey` is exempt — it is
        // pre-sanitized once in `resolveJobIsolation` and both consume that.)
        // A reconstruction that diverges computes a path that does not exist,
        // and a missing file is indistinguishable from a successful reap — i.e.
        // it fails silently, which is the exact leak this is meant to close.
        "paperclip.io/pod-log-path": podLogPath,
      },
    },
    spec: {
      backoffLimit: 0,
      ...(timeoutSec > 0 ? { activeDeadlineSeconds: timeoutSec } : {}),
      ttlSecondsAfterFinished: ttlSeconds,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: "Never",
          serviceAccountName,
          securityContext: podSecurityContext,
          ...(selfPod.imagePullSecrets.length > 0 ? { imagePullSecrets: selfPod.imagePullSecrets } : {}),
          ...(selfPod.dnsConfig ? { dnsConfig: selfPod.dnsConfig } : {}),
          ...(Object.keys(nodeSelector).length > 0 ? { nodeSelector } : {}),
          ...(tolerations.length > 0 ? { tolerations: tolerations as k8s.V1Toleration[] } : {}),
          initContainers: [
            // FIRST: creates the `subPath` targets every later container mounts.
            ...seedInitContainers,
            initContainer,
            ...(enableDocker
              ? [buildDindSidecar({ image: dockerImage, cpuLimit: dockerCpuLimit, memoryLimit: dockerMemoryLimit })]
              : []),
            ...(brokerEnabled
              ? [
                  buildGitHubPublishBrokerSidecar({
                    // Agent scope, NOT the merged `image` — see brokerImage.
                    image: brokerImage,
                    imagePullPolicy: asString(config.imagePullPolicy, "IfNotPresent"),
                    workspaceRoot: dataMountPath,
                    // A run-isolated checkout is on the runtime-cache emptyDir. The mount point, not the
                    // checkout directory, which the agent could replace with a link to `/`.
                    scratchRoot: isolation.workspaceRoot.startsWith(`${RUNTIME_CACHE_MOUNT_PATH}/`)
                      ? RUNTIME_CACHE_MOUNT_PATH
                      : undefined,
                    secretMounts: brokerSecretMounts,
                    // The agent's `data` and runtime-cache mounts, with the
                    // same read-only/writable split the agent got — including
                    // the read-only `subPath` bind over the pre-push hook the
                    // broker executes. Copied rather than re-derived because a
                    // different split here would be a second opinion about
                    // which paths exist, and the one that matters (the
                    // repository being published) must be the same tree the
                    // agent committed in.
                    //
                    // NOT every mount the agent has: the two overlay emptyDirs
                    // are dropped, and `dataMountPath` itself is one of them. So
                    // outside the `data` subPath binds the broker sees its own
                    // image's filesystem there, neither the volume's content nor
                    // the agent's scratch copy. That is narrower, which is the
                    // safe direction, but it is not parity.
                    dataMounts: volumeMounts.filter(
                      (m) => m.name === "data" || m.name === RUNTIME_CACHE_VOLUME_NAME,
                    ),
                    // Only what the broker's own token wrapper and runtime read.
                    // Deliberately NOT the agent's environment: a credential
                    // holder that inherits the agent's env inherits the agent's
                    // ability to redirect it (PEN-3183 §5).
                    env: envVars.filter((v) =>
                      ["PAPERCLIP_HOME", "PAPERCLIP_GITHUB_TOKEN_FILE"].includes(v.name),
                    ),
                  }),
                ]
              : []),
          ],
          containers: [
            {
              name: "claude",
              image,
              imagePullPolicy: asString(config.imagePullPolicy, "IfNotPresent"),
              workingDir: containerWorkingDir,
              command: ["sh", "-c", mainCommand],
              env: envVars,
              ...(selfPod.inheritedEnvFrom.length > 0 ? { envFrom: selfPod.inheritedEnvFrom } : {}),
              volumeMounts,
              securityContext,
              resources: containerResources,
            },
          ],
          volumes,
        },
      },
    },
  };

  // Defense-in-depth (BLO-17980/BLO-17973): fail the build rather than ship a
  // Pod spec that would expose a credential-shaped env var via `GET Pod`.
  // Deliberately checked against the assembled pod spec, not against the
  // envVars/initEnv locals: the pod also carries the DinD sidecar container,
  // whose env is built inside buildDindSidecar() and never passed through
  // those locals. Reading the containers back off the spec means any container
  // added later is covered automatically instead of silently bypassing this.
  const literalSensitiveNames = findLiteralSensitiveEnvVarsInPodSpec(job.spec!.template.spec!);
  if (literalSensitiveNames.length > 0) {
    throw new Error(
      `claude_k8s: refusing to build Job manifest — sensitive-named env var(s) would be injected as a literal value instead of secretKeyRef: ${literalSensitiveNames.join(", ")}`,
    );
  }

  // Fail-closed backstop for the inheritance allowlist (BLO-22514). Checked on
  // the assembled spec for the same reason as the guard above: it covers every
  // container, including ones added later. A server-only credential reaching an
  // agent pod is a control-plane compromise, so refuse to build rather than
  // return a manifest that leaks it.
  const serverOnlyNames = findServerOnlyEnvVarsInPodSpec(job.spec!.template.spec!);
  if (serverOnlyNames.length > 0) {
    throw new Error(
      `claude_k8s: refusing to build Job manifest — server-only credential env var(s) would be propagated to the agent pod: ${serverOnlyNames.join(", ")}`,
    );
  }

  // PEN-5026 / PEN-3183 §7.6: refuse a brokered pod that also carries
  // privilege, rather than render a credential boundary that does not hold.
  //
  // This is the third member of a set this builder already has, not a new kind
  // of refusal: a broad data mount throws, an env-delivered credential throws,
  // and both say the same thing — the pod would REPORT a boundary that is not
  // there, the config is operator-fixable, so refuse and name the leg that
  // failed. A privileged root container beside the broker was the one member
  // of that set still rendered silently.
  //
  // §7.5 declined to throw on the issue-scope version of this, and that ground
  // does not carry here. It was an availability argument about a THIRD PARTY:
  // anyone able to assign an issue could park the key on another agent's issue
  // and fail every dispatch of it. At agent scope there is no third party —
  // the only principal who can set `enableDocker` on a brokered agent is the
  // operator who also set `enableGitHubPublishBroker`, and the failure is
  // immediate, attributed, and fixed by the same hand that caused it. The
  // env-credential refusal below is itself agent-scope-only (the seat-token
  // binding is pinned by `withAgentScopedEnvProvenance`), so "this builder
  // does not throw on an operator's own decision" is not a rule it follows.
  //
  // Thrown rather than dropping the sidecar, for §7.4's reason: silently
  // removing docker would leave the agent's toolchain failing at a boundary
  // that reported success. The operator asked for two things that cannot both
  // be true; say so.
  //
  // THE WAY OUT IS NAMED IN THE MESSAGE, because a refusal with no exit is how
  // a capability gets quietly deleted. An unprivileged container runtime
  // (rootless dockerd, or a non-Docker builder) would make this combination
  // renderable with the boundary intact, and that is the release condition for
  // this refusal — not a reason to weaken it. Taking it needs §8's sign-off,
  // since it touches `allowPrivilegeEscalation` / dropped capabilities.
  if (brokerEnabled) {
    const privilegedBesideBroker = findPrivilegedContainersBesideBroker(job.spec!.template.spec!);
    if (privilegedBesideBroker.length > 0) {
      throw new Error(
        `claude_k8s: refusing to build Job manifest — enableGitHubPublishBroker is set, but this pod would ` +
          `also carry privilege outside the broker (${privilegedBesideBroker.join("; ")}). The broker holds ` +
          `the GitHub push credential at uid ${GITHUB_BROKER_UID} and the boundary is that the agent cannot ` +
          `read into that container; a privileged container anywhere in the pod defeats it without mounting ` +
          `the credential at all — privileged means \`setns\` into another container's mount namespace, and ` +
          `it means mounting the node filesystem where the kubelet already wrote the Secret. Rendering this ` +
          `would report a boundary that is not there.` +
          (enableDocker
            ? ` The container here is the DinD sidecar: turn off \`enableDocker\` on this agent, or leave the ` +
              `broker disabled. Note the agent container is handed that sidecar's docker socket, so it can ` +
              `start further privileged containers with arbitrary host mounts — this is not only about the ` +
              `sidecar itself.`
            : ``) +
          ` An unprivileged container runtime would make the combination renderable with the boundary intact; ` +
          `that is PEN-3183 §7.6's release condition and needs Security (§8), not a change here.`,
      );
    }
  }

  return { job, jobName, namespace, prompt, claudeArgs, promptMetrics, promptSecret, envSecret, mcpConfigSecret, sharedDocsSecret, promptBundleSecret, skippedLabels, podLogPath, podLogStreamedToContainerStdout: streamPodLogToStdout, serviceAccountName, claudeCodeVersion, scopedWritableDirs };
}
