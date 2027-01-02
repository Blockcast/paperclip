/**
 * Which parts of the data volume a run's pod gets.
 *
 * Every company's data is on one volume and every agent pod runs as uid 1000,
 * so file modes cannot separate them; only the mounts can. Codex's own sandbox
 * is bypassed, so whatever is mounted here is what the model can reach.
 *
 * The pod never gets the volume root. It gets a list of `subPath` mounts, each
 * named by the run's own company, agent, project or execution workspace. Paths
 * from config or context never add an entry: they select one of the run's own
 * trees or the run is refused.
 *
 * Every entry sits directly under a directory that no codex_k8s pod can write
 * (`projects/<company>/`, `agents/`, ...). The kubelet follows symlinks inside a
 * volume when it resolves a `subPath`, so an entry deeper in an agent-writable
 * tree, such as one worktree, could be swapped for a link to another company's
 * tree by an earlier run. That is also why a project is mounted as one tree: its
 * checkouts, worktrees and their shared `.git` are all in it, and no git pointer
 * file has to be trusted to find them.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import type { RunIsolationDescriptor } from "./job-manifest.js";

/** Where the server mounts the data volume. Server-side paths are under it. */
export const SERVER_DATA_ROOT = "/paperclip";

export interface DataMount {
  /** Relative to the volume root. Never empty. */
  subPath: string;
  /** Relative to the pod's data root. Differs from `subPath` for scratch only. */
  podPath: string;
  readOnly: boolean;
}

export interface DataMountPlan {
  mounts: DataMount[];
  /** Absolute pod path of the mount holding the run's cwd, when it is on the volume. */
  cwdMountPath: string | null;
  /** Skill sources on the volume that this run may not see. */
  hiddenSkillSources: string[];
}

export interface DataMountInput {
  companyId: string;
  agentId: string;
  instanceId: string;
  /** Pod path of the data root (`workspaceMountPath`). */
  mountRoot: string;
  isolation: RunIsolationDescriptor;
  cwd?: string | null;
  /** The run works in its own clone, so its source checkout is only read. */
  cwdReadOnly?: boolean;
  skillSources?: string[];
}

function refuse(field: string, value: string, why: string): never {
  throw new Error(`codex_k8s: refusing ${field} "${value}": ${why}`);
}

/** Pod paths at which the data root appears. Server-side paths keep working under a custom mount path. */
export function dataRoots(mountRoot: string): string[] {
  if (!path.posix.isAbsolute(mountRoot) || mountRoot === "/" || path.posix.normalize(mountRoot) !== mountRoot || mountRoot.endsWith("/")) {
    refuse("workspaceMountPath", mountRoot, "it must be a normalized absolute path other than /");
  }
  return [...new Set([mountRoot, SERVER_DATA_ROOT])];
}

/** `value` relative to the volume root, or null when it is not on the volume. */
function volumePath(field: string, value: string, mountRoot: string): string | null {
  if (!path.posix.isAbsolute(value)) refuse(field, value, "it is not an absolute path");
  const clean = value.replace(/(?<=.)\/+$/, "");
  if (path.posix.normalize(clean) !== clean) refuse(field, value, 'it contains "." or ".." segments or repeated slashes');
  for (const root of dataRoots(mountRoot)) {
    if (clean === root) refuse(field, value, "it is the root of the data volume, which holds every company's data");
    if (clean.startsWith(`${root}/`)) return clean.slice(root.length + 1);
  }
  return null;
}

/** The mountable tree of this run that contains `rel`, or null if it is not one of the run's own. */
function ownTree(rel: string, input: DataMountInput): string | null {
  const parts = rel.split("/");
  if (parts[0] !== "instances" || parts[1] !== input.instanceId) return null;
  const [, , kind, owner, child, agent] = parts;
  let depth = 0;
  if (kind === "projects" && owner === input.companyId && child) depth = 5;
  if ((kind === "workspaces" || kind === "empty-workspaces") && owner === input.agentId) depth = 4;
  if (kind === "companies" && owner === input.companyId && child === "agents" && agent === input.agentId) depth = 6;
  return depth > 0 ? parts.slice(0, depth).join("/") : null;
}

/** `workspace` isolation keeps HOME and the session outside the checkout, keyed by the execution workspace. */
function ownIsolationRoot(rel: string, input: DataMountInput): boolean {
  const workspaceId = /^workspace:([A-Za-z0-9-]+)$/.exec(input.isolation.key ?? "")?.[1];
  if (input.isolation.source !== "runtime" || !workspaceId) return false;
  return ["default", input.instanceId].some((instance) =>
    ["home", "session"].some(
      (leaf) => rel === `instances/${instance}/data/k8s-isolation/workspaces/${workspaceId}/${leaf}`,
    ),
  );
}

export function resolveDataMounts(input: DataMountInput): DataMountPlan {
  const { companyId, agentId, instanceId, mountRoot, isolation } = input;
  for (const [field, id] of Object.entries({ companyId, agentId, instanceId })) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) refuse(field, id, "it is not a safe path component");
  }
  const instance = `instances/${instanceId}`;
  const mounts = new Map<string, DataMount>();
  const add = (subPath: string, readOnly = false, podPath = subPath) => {
    mounts.set(subPath, { subPath, podPath, readOnly: readOnly && (mounts.get(subPath)?.readOnly ?? true) });
  };

  // The agent's own directory: instructions, memory, and CODEX_HOME in shared mode.
  add(`${instance}/companies/${companyId}/agents/${agentId}`);
  // AGENT_HOME, the fallback cwd, and HOME in shared mode.
  add(`${instance}/workspaces/${agentId}`);
  // Written by the server; the agent only reads them.
  add(`${instance}/companies/${companyId}/docs`, true);
  add(`${instance}/skills/${companyId}`, true);
  // Agents keep scratch checkouts at /paperclip/work and /paperclip/wt. Each
  // company sees its own directory there, as in claude_k8s.
  add(`work/${companyId}`, false, "work");
  add(`wt/${companyId}`, false, "wt");

  let cwdMountPath: string | null = null;
  if (input.cwd) {
    const rel = volumePath("workspace path", input.cwd, mountRoot);
    if (rel !== null) {
      const tree = ownTree(rel, input);
      if (!tree) refuse("workspace path", input.cwd, "it is not in this agent's own workspace or a project of its company");
      add(tree, input.cwdReadOnly);
      cwdMountPath = input.cwd.replace(/\/+$/, "").slice(0, -rel.length) + tree;
    }
  }
  for (const field of ["workspaceRoot", "homeRoot", "sessionRoot", "cacheRoot", "tmpRoot"] as const) {
    const root = isolation[field];
    const rel = root ? volumePath(`isolation ${field}`, root, mountRoot) : null;
    if (!root || rel === null) continue;
    const tree = ownTree(rel, input) ?? (ownIsolationRoot(rel, input) ? rel : null);
    if (!tree) refuse(`isolation ${field}`, root, "it does not belong to this agent, a project of its company, or this execution workspace");
    add(tree);
  }

  const hiddenSkillSources: string[] = [];
  for (const source of input.skillSources ?? []) {
    let rel: string | null;
    try {
      rel = volumePath("skill source", source, mountRoot);
    } catch {
      hiddenSkillSources.push(source);
      continue;
    }
    // Null: part of the image.
    if (rel === null || rel.startsWith(`${instance}/skills/${companyId}/`)) continue;
    const tree = ownTree(rel, input);
    if (tree) add(tree, true);
    else hiddenSkillSources.push(source);
  }

  return {
    mounts: [...mounts.values()].sort((a, b) => (a.podPath < b.podPath ? -1 : 1)),
    cwdMountPath,
    hiddenSkillSources,
  };
}

/** Refuse an instructions path that is outside what the run's pod may see. */
export function assertVisiblePath(field: string, value: string, mounts: DataMount[], mountRoot: string): void {
  const rel = volumePath(field, value, mountRoot);
  const visible = (mount: DataMount) =>
    mount.podPath === mount.subPath && (rel === mount.subPath || rel?.startsWith(`${mount.subPath}/`));
  if (rel === null || !mounts.some(visible)) {
    refuse(field, value, "it is outside the directories this agent may read. Use a managed instructions bundle");
  }
}

/** The same limit as a downloaded prompt. */
const MAX_FILE_BYTES = 16 * 1024 * 1024;

/**
 * Read a file on the agent's behalf, in the server process. The agent can write
 * most of these trees, so a link in one must not make the server fetch what the
 * pod itself cannot see: the check is on the file actually opened.
 */
export async function readVisibleFile(
  file: string,
  mounts: DataMount[],
  volumeRoot: string = SERVER_DATA_ROOT,
): Promise<string> {
  // Non-blocking: opening a planted FIFO would otherwise hang.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const actual = await readlink(`/proc/self/fd/${handle.fd}`);
    const root = await realpath(volumeRoot);
    if (!mounts.some((mount) => actual.startsWith(`${root}/${mount.subPath}/`))) {
      refuse("file", file, "it resolves outside the directories this agent may read");
    }
    const stat = await handle.stat();
    if (!stat.isFile()) refuse("file", file, "it is not a regular file");
    if (stat.size > MAX_FILE_BYTES) refuse("file", file, `it is larger than ${MAX_FILE_BYTES} bytes`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Create the mount targets through the server's own mount, so they get the
 * server's ownership, and refuse a symlink anywhere on the way to one. Whatever
 * cannot be created here is created by the kubelet and handed to uid 1000 by the
 * Job's first init container.
 */
export async function prepareDataDirs(mounts: DataMount[], volumeRoot: string = SERVER_DATA_ROOT): Promise<void> {
  for (const { subPath } of mounts) {
    let dir = volumeRoot;
    for (const part of subPath.split("/")) {
      dir = path.join(dir, part);
      const entry = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (entry && !entry.isDirectory()) refuse("data directory", dir, "it is a link or a file, not a directory");
      if (entry) continue;
      try {
        await mkdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") break;
      }
    }
  }
}
