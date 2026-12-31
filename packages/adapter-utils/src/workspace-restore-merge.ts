import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { shouldExcludePath } from "./exclude-patterns.js";

type SnapshotEntry =
  | { kind: "dir" }
  | { kind: "file"; mode: number; hash: string }
  | { kind: "symlink"; target: string };

export interface DirectorySnapshot {
  exclude: string[];
  entries: Map<string, SnapshotEntry>;
}

// Run on the remote before it is archived: `tar` fails on what the run left unreadable, and
// skipping those paths would read as the run deleting them.
export const MAKE_OWNER_READABLE_COMMAND = "{ chmod -R u+rX . || true; }";

// Staging trees keep the run's directory modes, and entries of a read-only directory cannot be unlinked.
export async function removeStagingDir(dir: string): Promise<void> {
  await promisify(execFile)("chmod", ["-R", "u+rwX", dir]).catch(() => undefined);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

async function hashFile(filePath: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function walkDirectory(
  root: string,
  exclude: readonly string[],
  stagedCopy: boolean,
  relative = "",
  out: Map<string, SnapshotEntry> = new Map(),
): Promise<Map<string, SnapshotEntry>> {
  const current = relative ? path.join(root, relative) : root;
  const list = () => fs.readdir(current, { withFileTypes: true });
  const entries = await list().catch(async (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    if (!stagedCopy) return [];
    // Read as empty, the run's directory would look deleted. Its modes are never copied to the host.
    await fs.chmod(current, 0o700);
    return await list();
  });
  entries.sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    const nextRelative = relative ? path.posix.join(relative, entry.name) : entry.name;
    if (shouldExcludePath(nextRelative, exclude)) continue;

    const fullPath = path.join(root, nextRelative);
    const stats = await fs.lstat(fullPath);
    if (!stats.isDirectory() && !stats.isSymbolicLink() && !stats.isFile()) {
      continue;
    }

    if (stats.isDirectory()) {
      // Our temporary copy must stay removable: entries of a read-only directory cannot be unlinked.
      if (stagedCopy && (stats.mode & 0o700) !== 0o700) await fs.chmod(fullPath, 0o700);
      out.set(nextRelative, { kind: "dir" });
      await walkDirectory(root, exclude, stagedCopy, nextRelative, out);
      continue;
    }

    if (stats.isSymbolicLink()) {
      out.set(nextRelative, {
        kind: "symlink",
        target: await fs.readlink(fullPath),
      });
      continue;
    }

    out.set(nextRelative, {
      kind: "file",
      mode: stats.mode,
      hash: await hashFile(fullPath),
    });
  }

  return out;
}

async function readSnapshotEntry(root: string, relative: string): Promise<SnapshotEntry | null> {
  const fullPath = path.join(root, relative);
  let stats;
  try {
    stats = await fs.lstat(fullPath);
  } catch {
    return null;
  }

  if (stats.isDirectory()) return { kind: "dir" };
  if (stats.isSymbolicLink()) {
    return {
      kind: "symlink",
      target: await fs.readlink(fullPath),
    };
  }
  if (!stats.isFile()) return null;

  return {
    kind: "file",
    mode: stats.mode,
    hash: await hashFile(fullPath),
  };
}

function entriesMatch(left: SnapshotEntry | null | undefined, right: SnapshotEntry | null | undefined): boolean {
  if (!left || !right) return false;
  if (left.kind !== right.kind) return false;
  if (left.kind === "dir") return true;
  if (left.kind === "symlink" && right.kind === "symlink") {
    return left.target === right.target;
  }
  if (left.kind === "file" && right.kind === "file") {
    return left.mode === right.mode && left.hash === right.hash;
  }
  return false;
}

// A lock folder with no owner file is being released, or its holder has not written the file yet.
const OWNER_WRITE_GRACE_MS = 5_000;

async function isLockDirYoung(lockDir: string): Promise<boolean> {
  const stat = await fs.stat(lockDir).catch(() => null);
  // A folder that is gone was released: retry, as a delete here could hit the next holder's lock.
  return stat === null || Date.now() - stat.mtimeMs < OWNER_WRITE_GRACE_MS;
}

// New at every process start: a restarted server in a container often gets the same pid as the killed one.
// On globalThis so two copies of this module in one process (bundled twice) share it and do not judge each other's lock dead.
const START_ID_KEY = Symbol.for("paperclip.workspaceRestoreMerge.processStartId");
const PROCESS_START_ID: string = ((globalThis as Record<symbol, unknown>)[START_ID_KEY] ??= randomUUID()) as string;

// A short, dot-free stand-in for the hostname, which can be 253 bytes: the owner file name has a 255-byte limit.
const hostId = () => createHash("sha256").update(os.hostname()).digest("hex").slice(0, 16);

// The staged folder's name must not carry the target's basename: with the owner file (~100 bytes) it passes the
// 255-byte name limit for a basename over ~130 bytes. shortcut: staged folders left by earlier versions are not swept.
const stagedPrefix = (lockDir: string) =>
  `.paperclip-restore-staged.${createHash("sha256").update(path.basename(lockDir)).digest("hex").slice(0, 16)}.`;

async function isHolderAlive(lockDir: string, ownerFile: string): Promise<boolean> {
  // owner.<pid>.<uuid>.<startId>.<hostId>. Names from earlier versions stop after the pid, or the uuid.
  const [, pidText, , startId, host] = ownerFile.split(".");
  let pid: unknown = Number(pidText);
  if (ownerFile === "owner.json") {
    // Written by an earlier version, which kept the pid inside the file.
    const raw = await fs.readFile(path.join(lockDir, ownerFile), "utf8").catch(() => "");
    try {
      pid = (JSON.parse(raw) as { pid?: unknown } | null)?.pid;
    } catch {
      pid = null;
    }
  }
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return isLockDirYoung(lockDir);
  // Same pid, other start: the holder was a killed earlier process. Only on the same host, as a pid from
  // another host (shared volume) says nothing about our own pid space.
  if (pid === process.pid && startId && startId !== PROCESS_START_ID && host === hostId()) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // The process is there, but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// The name of the owner file is the holder. So a dead holder's lock is taken by renaming that file: the folder
// stays in place, exactly one waiter wins, and the rename fails if the lock has changed hands since it was read.
async function tryTakeLock(lockDir: string, ownerFile: string): Promise<boolean> {
  const lost = (error: NodeJS.ErrnoException) => {
    if (["ENOENT", "EEXIST", "ENOTEMPTY"].includes(error.code ?? "")) return false;
    // How Windows refuses a rename onto an existing folder. Elsewhere it is a real permission error.
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code ?? "")) return false;
    throw error;
  };
  const names = await fs.readdir(lockDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (names === null) {
    // Filled before it is put in place, so the folder never stands there without its owner.
    const staged = path.join(path.dirname(lockDir), `${stagedPrefix(lockDir)}${ownerFile}`);
    await fs.mkdir(staged);
    try {
      await fs.writeFile(path.join(staged, ownerFile), "", "utf8");
      return await fs.rename(staged, lockDir).then(() => true, lost);
    } finally {
      await fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const holder = names.find((name) => name.startsWith("owner."));
  if (!holder) {
    // Left behind by a crash. rmdir removes it only while it is empty.
    if (!(await isLockDirYoung(lockDir))) await fs.rmdir(lockDir).catch(() => undefined);
    return false;
  }
  if (await isHolderAlive(lockDir, holder)) return false;
  return await fs.rename(path.join(lockDir, holder), path.join(lockDir, ownerFile)).then(() => true, lost);
}

// A kill between `mkdir(staged)` and its cleanup leaves the staged folder next to the lock.
async function removeStagedLocksOfDeadProcesses(lockDir: string): Promise<void> {
  const parent = path.dirname(lockDir);
  const prefix = stagedPrefix(lockDir);
  for (const name of await fs.readdir(parent).catch(() => [])) {
    if (!name.startsWith(`${prefix}owner.`)) continue;
    const staged = path.join(parent, name);
    // The age covers a process on another host, whose pid means nothing here.
    if ((await isLockDirYoung(staged)) || (await isHolderAlive(staged, name.slice(prefix.length)))) continue;
    await fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function acquireDirectoryMergeLock(lockDir: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + 30_000;
  const ownerFile = `owner.${process.pid}.${randomUUID()}.${PROCESS_START_ID}.${hostId()}`;
  while (!(await tryTakeLock(lockDir, ownerFile))) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for workspace restore lock at ${lockDir}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await removeStagedLocksOfDeadProcesses(lockDir);
  return async () => {
    // Only this holder's file, then the folder if that left it empty: never the next holder's lock.
    await fs.rm(path.join(lockDir, ownerFile), { force: true }).catch(() => undefined);
    await fs.rmdir(lockDir).catch(() => undefined);
  };
}

// `<basename>.paperclip-restore.lock` passes the 255-byte name limit only for a basename up to ~230 bytes. Past 200 the
// name is a hash of the basename: still one fixed lock per target, so restorers contend on it. Shorter names are
// unchanged, so a lock folder left by an earlier version keeps its holder.
const lockDirFor = (targetDir: string) => {
  const base = path.basename(targetDir);
  if (Buffer.byteLength(base) <= 200) return `${targetDir}.paperclip-restore.lock`;
  return path.join(path.dirname(targetDir), `.paperclip-restore.${createHash("sha256").update(base).digest("hex").slice(0, 32)}.lock`);
};

export async function withDirectoryMergeLock<T>(
  targetDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const releaseLock = await acquireDirectoryMergeLock(lockDirFor(targetDir));
  try {
    return await fn();
  } finally {
    await releaseLock();
  }
}

// True when removing this host directory could lose a file or link.
async function holdsFiles(dir: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
    return entries.some((entry) => entry.isFile() || entry.isSymbolicLink());
  } catch (error) {
    // Unreadable means not shown to be empty, so try to save it.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

// `fs.cp` throws on sockets and FIFOs, which hold no content and which snapshots skip too.
export async function isCopyable(source: string): Promise<boolean> {
  const stats = await fs.lstat(source);
  return stats.isDirectory() || stats.isFile() || stats.isSymbolicLink();
}

async function copySnapshotEntry(sourceDir: string, targetDir: string, relative: string, entry: SnapshotEntry): Promise<void> {
  const sourcePath = path.join(sourceDir, relative);
  const targetPath = path.join(targetDir, relative);

  if (entry.kind === "dir") {
    const existing = await fs.lstat(targetPath).catch(() => null);
    if (existing?.isDirectory()) {
      return;
    }
    if (existing) {
      await fs.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
    }
    await fs.mkdir(targetPath, { recursive: true });
    return;
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
  if (entry.kind === "symlink") {
    await fs.symlink(entry.target, targetPath);
    return;
  }

  await fs.copyFile(sourcePath, targetPath, fsConstants.COPYFILE_FICLONE).catch(async () => {
    await fs.copyFile(sourcePath, targetPath);
  });
  await fs.chmod(targetPath, entry.mode);
}

export async function captureDirectorySnapshot(
  rootDir: string,
  // An unlistable host directory reads as empty: nothing under it is deleted, but it can still be
  // overwritten without a backup. `stagedCopy` is our copy of the run's files, which is made listable.
  options: { exclude?: string[]; stagedCopy?: boolean } = {},
): Promise<DirectorySnapshot> {
  const exclude = [...new Set(options.exclude ?? [])];
  return {
    exclude,
    entries: await walkDirectory(rootDir, exclude, options.stagedCopy ?? false),
  };
}

export interface DirectoryMergeResult {
  saved: string[];
  // Host paths left as they were because they could not be copied aside first.
  skipped: string[];
  // Paths the host had deleted that the run's change brought back, so there was nothing to copy.
  recreated: string[];
  // Host files missing from the run's copy that `keepMissing` left in place.
  kept: string[];
  backupDir: string;
  // Where the run's copy was kept, when a path was skipped.
  runCopyDir?: string;
}

export const RUN_COPY_RETENTION_DAYS = 7;

// Bounds the kept copies, which could otherwise fill the disk that made a backup fail.
async function pruneRunCopies(): Promise<void> {
  const cutoff = Date.now() - RUN_COPY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const name of await fs.readdir(os.tmpdir()).catch(() => [])) {
    if (!name.startsWith("paperclip-unrestored-")) continue;
    const dir = path.join(os.tmpdir(), name);
    const stats = await fs.lstat(dir).catch(() => null);
    if (!stats?.isDirectory() || stats.mtimeMs >= cutoff) continue;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// Moves the run's copy out of the caller's temp directory, which is deleted when the restore returns.
// shortcut: kept in the OS temp directory, so it does not survive a host restart; move it somewhere durable if that is too short.
async function keepRunCopy(sourceDir: string): Promise<string | undefined> {
  await pruneRunCopies();
  try {
    // mkdtemp is private to this user; the source directory may not be.
    const kept = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-unrestored-")), "workspace");
    await fs.rename(sourceDir, kept);
    return kept;
  } catch {
    return undefined;
  }
}

export function runCopyLine(runCopyDir: string | undefined): string {
  return runCopyDir
    ? `The run's files are in ${runCopyDir} until this host restarts; copy them out soon (copies older than ${RUN_COPY_RETENTION_DAYS} days are removed)`
    : "The run's files could not be kept on this host; recover them from the run's own workspace before it is removed";
}

export async function mergeDirectoryWithBaseline(input: {
  baseline: DirectorySnapshot;
  sourceDir: string;
  targetDir: string;
  // May return a directory: host changes the source is about to replace are copied there.
  beforeApply?: () => Promise<string | void>;
  // Used when `beforeApply` returns none, for host content that a change of entry type removes.
  replacedBackupDir?: () => Promise<string>;
  afterApply?: () => Promise<void>;
  // Delete nothing, for a source that may have lost files rather than removed them.
  keepMissing?: boolean;
  // Called even when the merge throws, so host files already moved aside are still reported.
  report?: (result: DirectoryMergeResult) => Promise<void>;
}): Promise<DirectoryMergeResult> {
  const source = await captureDirectorySnapshot(input.sourceDir, {
    exclude: input.baseline.exclude,
    stagedCopy: true,
  });
  // `skipped` holds host paths not replaced because they could not be copied aside first.
  const result: DirectoryMergeResult = { saved: [], skipped: [], recreated: [], kept: [], backupDir: "" };
  const { saved, skipped, recreated } = result;
  let locked = false;
  await withDirectoryMergeLock(input.targetDir, async () => {
    locked = true;
    let backupDir: string | void;
    try {
      backupDir = await input.beforeApply?.();
    } catch (error) {
      // Nothing has been applied, and the caller deletes its copy of the run's files.
      const runCopyDir = await keepRunCopy(input.sourceDir);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}\nThe run's files were not restored. ${runCopyLine(runCopyDir)}`, { cause: error });
    }
    const current = await captureDirectorySnapshot(input.targetDir, { exclude: input.baseline.exclude });
    const deletedLeafEntries = [...input.baseline.entries.entries()]
      .filter(([relative, entry]) => entry.kind !== "dir" && !source.entries.has(relative))
      .sort(([left], [right]) => right.length - left.length);

    for (const [relative, baselineEntry] of deletedLeafEntries) {
      if (!entriesMatch(current.entries.get(relative), baselineEntry)) continue;
      if (input.keepMissing) {
        result.kept.push(relative);
        continue;
      }
      await fs.rm(path.join(input.targetDir, relative), { recursive: true, force: true }).catch(() => undefined);
    }

    const deletedDirs = input.keepMissing ? [] : [...input.baseline.entries.entries()]
      .filter(([relative, entry]) => entry.kind === "dir" && !source.entries.has(relative))
      .sort(([left], [right]) => right.length - left.length);

    for (const [relative] of deletedDirs) {
      // The snapshot does not follow links, so this never removes through a host symlink.
      if (current.entries.get(relative)?.kind !== "dir") continue;
      await fs.rmdir(path.join(input.targetDir, relative)).catch(() => undefined);
    }

    const changed = new Set(
      [...source.entries]
        .filter(([relative, entry]) => !entriesMatch(input.baseline.entries.get(relative), entry))
        .map(([relative]) => relative),
    );
    // Where the host has a file or symlink where the run created or changed a directory, restore
    // the run's whole directory. Copying just the changed paths would write through the link.
    const replacedDirs = [...source.entries]
      .filter(([dir, entry]) => {
        const host = current.entries.get(dir);
        return entry.kind === "dir" && host && host.kind !== "dir" &&
          [...changed].some((relative) => relative === dir || relative.startsWith(`${dir}/`));
      })
      .map(([dir]) => dir);
    result.backupDir = backupDir || "";
    const changedSourceEntries = [...source.entries.entries()]
      .filter(([relative]) =>
        changed.has(relative) || replacedDirs.some((dir) => relative === dir || relative.startsWith(`${dir}/`)))
      .sort(([left], [right]) => left.localeCompare(right));

    for (const [relative, entry] of changedSourceEntries) {
      if (skipped.some((parent) => relative.startsWith(`${parent}/`))) continue;
      const host = current.entries.get(relative);
      // A run file or link over a host directory removes everything in it.
      const mayRemoveHostContent = backupDir || host?.kind === "dir" || replacedDirs.includes(relative);
      if (mayRemoveHostContent && host && !entriesMatch(host, entry)) {
        const hostPath = path.join(input.targetDir, relative);
        // Unchanged files were already deleted above, so whatever a directory still holds is the host's.
        const holdsHostContent = host.kind === "dir"
          ? await holdsFiles(hostPath)
          : !entriesMatch(host, input.baseline.entries.get(relative)) && await fs.lstat(hostPath).catch(() => null);
        // Asked for only once something needs saving. Each call makes a new directory, so keep the first.
        if (holdsHostContent) result.backupDir ||= (await input.replacedBackupDir?.()) ?? "";
        if (holdsHostContent && result.backupDir) {
          const backupPath = path.join(result.backupDir, relative);
          try {
            await fs.cp(hostPath, backupPath, { recursive: true, verbatimSymlinks: true, filter: isCopyable });
          } catch {
            // Drop the partial copy, so a full disk does not also fail the remaining paths.
            await fs.rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
            skipped.push(relative);
            continue;
          }
          saved.push(relative);
        }
      }
      await copySnapshotEntry(input.sourceDir, input.targetDir, relative, entry);
      // Under a replaced directory the host entry is missing because of the replacement, which `saved` names.
      if (
        backupDir && !host && input.baseline.entries.has(relative) &&
        !replacedDirs.some((dir) => relative.startsWith(`${dir}/`))
      ) {
        recreated.push(relative);
      }
    }

    // A run file over a kept directory still replaced it, which `saved` names.
    result.kept = result.kept.filter((relative) => !saved.some((dir) => relative.startsWith(`${dir}/`)));

    await input.afterApply?.();
  }).catch(async (error: unknown) => {
    if (locked) throw error;
    // Lock never acquired (e.g. timeout): nothing was applied, and the caller deletes its copy.
    const runCopyDir = await keepRunCopy(input.sourceDir);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\nThe run's files were not restored. ${runCopyLine(runCopyDir)}`, { cause: error });
  }).finally(async () => {
    if (skipped.length > 0) result.runCopyDir = await keepRunCopy(input.sourceDir);
    await input.report?.(result);
  });
  return result;
}

export async function directoryEntryMatchesBaseline(
  rootDir: string,
  relative: string,
  baselineEntry: SnapshotEntry,
): Promise<boolean> {
  return entriesMatch(await readSnapshotEntry(rootDir, relative), baselineEntry);
}
