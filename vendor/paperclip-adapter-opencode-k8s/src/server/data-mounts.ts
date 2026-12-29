/**
 * Which parts of the data volume a run's pod gets.
 *
 * Every company's data is on one volume and every agent pod runs as uid 1000,
 * so file modes cannot separate them; only the mounts can.
 *
 * The pod never gets the volume root. It gets a list of `subPath` mounts, each
 * named by the run's own company, agent, project or execution workspace. Paths
 * from config or context never add an entry: they select one of the run's own
 * trees or the run is refused.
 *
 * Every entry sits directly under a directory that no opencode_k8s pod can write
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
import { opencodeRuntimeSubPath } from "./runtime-pin.js";

/** Where the server mounts the data volume. Server-side paths are under it. */
export const SERVER_DATA_ROOT = "/paperclip";

/** The instance whose directories on the data volume the server uses. */
export function dataInstanceId(): string {
  return process.env.PAPERCLIP_INSTANCE_ID?.trim() || "default";
}

export interface DataMount {
  /** Relative to the volume root. Never empty. */
  subPath: string;
  /** Relative to the pod's data root. Differs from `subPath` for scratch and linked bundles. */
  podPath: string;
  readOnly: boolean;
}

export interface DataMountPlan {
  mounts: DataMount[];
  /** Absolute pod path of the mount holding the run's cwd, when it is on the volume. */
  cwdMountPath: string | null;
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
  bundle?: ExternalBundle | null;
  /** The directory of the instructions. A project of the company can hold them. */
  instructionsRoot?: string;
  /** The adapter installs a pinned OpenCode on the volume. */
  managedRuntime?: boolean;
}

function refuse(field: string, value: string, why: string): never {
  throw new Error(`opencode_k8s: refusing ${field} "${value}": ${why}`);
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

const BUNDLE_RE = /^((?:\.paperclip\/)?instances\/[A-Za-z0-9_-]+\/companies\/([A-Za-z0-9_-]+))\/agents\/[A-Za-z0-9_-]+$/;

/**
 * An instructions bundle kept outside the agent's managed directory. Writable, as
 * in claude_k8s: it is the agent's AGENT_HOME, where it keeps its memory.
 */
export interface ExternalBundle {
  subPath: string;
  podPath: string;
  /** The `docs/` directory two levels up, which the instructions refer to. Read-only. */
  docsSubPath: string | null;
  docsPodPath: string;
}

function bundleCompanyDir(rel: string, companyId: string): string | null {
  const match = BUNDLE_RE.exec(rel);
  if (!match) return null;
  const [, dir, company] = match;
  return company === companyId ? dir! : null;
}

/**
 * The bundle named by `instructionsRootPath`, or null when it is already in the
 * run's own trees. It has to be in a directory named by the company's id, and
 * an operator has to have written it on the agent itself: an agent may not change
 * that field, and a value from an issue or a profile does not match it.
 */
export function resolveExternalBundle(input: {
  config: Record<string, unknown>;
  agentConfig: unknown;
  companyId: string;
  agentId: string;
  instanceId: string;
  mountRoot: string;
}): ExternalBundle | null {
  const root = bundleRoot(input.config);
  // A relative root names no directory. The caller reports the unreadable file.
  if (!path.posix.isAbsolute(root)) return null;
  const rel = volumePath("instructionsRootPath", root, input.mountRoot);
  if (rel === null) refuse("instructionsRootPath", root, "it is not on the data volume");
  if (ownTree(rel, input) || inCompanyFiles(rel, input)) return null;
  const companyDir = bundleCompanyDir(rel, input.companyId);
  if (!companyDir) {
    refuse("instructionsRootPath", root, "it is neither in this agent's own directory nor a bundle in agents/ of a directory named by its company's id");
  }
  const agentConfig = input.agentConfig && typeof input.agentConfig === "object" ? input.agentConfig : {};
  if (bundleRoot(agentConfig as Record<string, unknown>) !== root) {
    refuse("instructionsRootPath", root, "an external bundle must be set on the agent itself");
  }
  return { subPath: rel, podPath: rel, docsSubPath: `${companyDir}/docs`, docsPodPath: `${companyDir}/docs` };
}

/** The company's docs and skills, which every pod of the company has read-only. */
function inCompanyFiles(rel: string, input: { companyId: string; instanceId: string }): boolean {
  const instance = `instances/${input.instanceId}`;
  return [`${instance}/companies/${input.companyId}/docs`, `${instance}/skills/${input.companyId}`].some(
    (dir) => rel === dir || rel.startsWith(`${dir}/`),
  );
}

export function bundleRoot(config: Record<string, unknown>): string {
  const read = (key: string) => (typeof config[key] === "string" ? (config[key] as string).trim() : "");
  const root = read("instructionsRootPath") || (read("instructionsFilePath") && path.posix.dirname(read("instructionsFilePath")));
  return root.replace(/(?<=.)\/+$/, "");
}

/** Follow links in the bundle's own path, so the mount names the real directory. */
export async function locateExternalBundle(
  bundle: ExternalBundle,
  companyId: string,
  volumeRoot: string = SERVER_DATA_ROOT,
): Promise<ExternalBundle> {
  const root = await realpath(volumeRoot);
  const locate = async (rel: string) => {
    const real = await realpath(path.join(root, rel)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (real === null) return null;
    return real.startsWith(`${root}/`) ? real.slice(root.length + 1) : refuse("instructionsRootPath", rel, "it links outside the data volume");
  };
  const subPath = await locate(bundle.subPath);
  if (subPath === null) return { ...bundle, docsSubPath: null };
  if (!bundleCompanyDir(subPath, companyId)) {
    refuse("instructionsRootPath", bundle.subPath, "it links to something other than an instructions bundle");
  }
  const docs = await locate(bundle.docsSubPath ?? bundle.docsPodPath);
  const docsCompanyDir = docs && docs.endsWith("/docs") ? bundleCompanyDir(`${docs.slice(0, -5)}/agents/x`, companyId) : null;
  return { ...bundle, subPath, docsSubPath: docsCompanyDir ? docs : null };
}

/** Where the pod writes its copy of the output, relative to the volume root. */
export function podLogDir(instanceId: string, companyId: string, agentId: string): string {
  return `instances/${instanceId}/data/run-logs/${companyId}/${agentId}/isolated/opencode`;
}

/** The mountable tree of this run that contains `rel`, or null if it is not one of the run's own. */
function ownTree(
  rel: string,
  input: Pick<DataMountInput, "companyId" | "agentId" | "instanceId">,
): string | null {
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
    mounts.set(podPath, { subPath, podPath, readOnly: readOnly && (mounts.get(podPath)?.readOnly ?? true) });
  };

  // The agent's own directory: instructions and memory.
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
  // The pod's copy of its output, which the server reads if it lost the run. Not
  // the parent: that is the server's own run-log store.
  add(podLogDir(instanceId, companyId, agentId));
  // One install per company: agents run what is in here.
  if (input.managedRuntime) add(opencodeRuntimeSubPath(companyId));
  if (input.bundle) {
    add(input.bundle.subPath, false, input.bundle.podPath);
    if (input.bundle.docsSubPath) add(input.bundle.docsSubPath, true, input.bundle.docsPodPath);
  }

  let cwdMountPath: string | null = null;
  if (input.cwd) {
    const rel = volumePath("workspace path", input.cwd, mountRoot);
    if (rel !== null) {
      const tree = ownTree(rel, input);
      if (!tree) {
        refuse(
          "workspace path",
          input.cwd,
          rel.startsWith(`${instance}/worktrees/`)
            ? "worktrees there are not sorted by company, so opencode_k8s does not mount them. Remove workspaceStrategy.worktreeParentDir, so that worktrees are created in the project's checkout, and start the issue in a new execution workspace"
            : "it is not in this agent's own workspace or a project of its company",
        );
      }
      add(tree, input.cwdReadOnly);
      cwdMountPath = input.cwd.replace(/\/+$/, "").slice(0, -rel.length) + tree;
    }
  }
  if (input.instructionsRoot && path.posix.isAbsolute(input.instructionsRoot)) {
    const rel = volumePath("instructionsRootPath", input.instructionsRoot, mountRoot);
    const tree = rel && ownTree(rel, input);
    if (tree) add(tree, true);
  }
  for (const field of ["workspaceRoot", "homeRoot", "sessionRoot", "cacheRoot", "tmpRoot"] as const) {
    const root = isolation[field];
    const rel = root ? volumePath(`isolation ${field}`, root, mountRoot) : null;
    if (!root || rel === null) continue;
    const tree = ownTree(rel, input) ?? (ownIsolationRoot(rel, input) ? rel : null);
    if (!tree) refuse(`isolation ${field}`, root, "it does not belong to this agent, a project of its company, or this execution workspace");
    add(tree);
  }

  return {
    mounts: [...mounts.values()].sort((a, b) => (a.podPath < b.podPath ? -1 : 1)),
    cwdMountPath,
  };
}

function isMounted(rel: string, mounts: DataMount[]): boolean {
  return mounts.some((mount) => rel === mount.podPath || rel.startsWith(`${mount.podPath}/`));
}

/** Tools the config names on the data volume that the pod does not have, to say so in the run's log. */
export function unmountedToolPaths(config: Record<string, unknown>, mounts: DataMount[], mountRoot: string): string[] {
  const env = config.env && typeof config.env === "object" ? (config.env as Record<string, unknown>) : {};
  const searchPath = typeof env.PATH === "string" ? env.PATH.split(":") : [];
  return [config.agentCommand, config.ponytailPluginPath, ...searchPath].filter((value): value is string => {
    if (typeof value !== "string" || !path.posix.isAbsolute(value)) return false;
    try {
      const rel = volumePath("tool path", path.posix.normalize(value), mountRoot);
      return rel !== null && !isMounted(rel, mounts);
    } catch {
      return true;
    }
  });
}

/** Where the server finds a file that the config names by its path in the pod. */
export function serverDataPath(value: string, mounts: DataMount[], mountRoot: string): string {
  const rel = volumePath("file", value, mountRoot);
  const mount = mounts
    .filter((entry) => rel !== null && isMounted(rel, [entry]))
    .sort((a, b) => b.podPath.length - a.podPath.length)[0];
  return mount ? `${SERVER_DATA_ROOT}/${mount.subPath}${rel!.slice(mount.podPath.length)}` : value;
}

/** Refuse an instructions path that is outside what the run's pod may see. */
export function assertVisiblePath(field: string, value: string, mounts: DataMount[], mountRoot: string): void {
  const rel = volumePath(field, value, mountRoot);
  if (rel === null || !isMounted(rel, mounts)) {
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
    // Unlike the refusal above, these have a code, as other read errors do.
    if (!stat.isFile()) throw Object.assign(new Error("it is not a regular file"), { code: "EINVAL" });
    if (stat.size > MAX_FILE_BYTES) throw Object.assign(new Error(`it is larger than ${MAX_FILE_BYTES} bytes`), { code: "EFBIG" });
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
export async function prepareDataDirs(subPaths: string[], volumeRoot: string = SERVER_DATA_ROOT): Promise<void> {
  for (const subPath of subPaths) {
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
