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

// A holder between mkdir(lockDir) and writeFile(owner.json) has no owner record yet.
const OWNER_WRITE_GRACE_MS = 5_000;

async function isLockDirYoung(lockDir: string): Promise<boolean> {
  const stat = await fs.stat(lockDir).catch(() => null);
  // A folder that is gone was released: retry, as a delete here could hit the next holder's lock.
  return stat === null || Date.now() - stat.mtimeMs < OWNER_WRITE_GRACE_MS;
}

async function isHolderAlive(lockDir: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(path.join(lockDir, "owner.json"), "utf8");
    const owner = JSON.parse(raw) as { pid?: unknown };
    const pid = typeof owner.pid === "number" && Number.isFinite(owner.pid) && owner.pid > 0 ? owner.pid : null;
    if (pid === null) {
      // Owner record is unparseable / missing pid — stale unless still being written.
      return isLockDirYoung(lockDir);
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  } catch {
    // owner.json missing or unreadable — stale unless the lock was just created or is already gone.
    return isLockDirYoung(lockDir);
  }
}

// Breaking is check-then-act, so breakers take a mutex and re-check inside it: otherwise a slow
// waiter can rm the fresh lock a faster waiter just created after breaking the same dead one.
// The mutex is published by renaming a pre-filled dir into place, so it is never empty (a rename cannot
// replace it) and carries a token; the holder re-verifies the token before rm so a mutex a peer wrongly
// claimed can never let two breakers act. shortcut: a crashed breaker's mutex is reclaimed by age (10s)
// and leaves a `.break.<pid>.<uuid>` dir behind; upgrade if breaks get slow or leftovers pile up.
async function breakStaleLock(lockDir: string): Promise<void> {
  const breakDir = `${lockDir}.break`;
  const token = randomUUID();
  const tmp = `${breakDir}.${process.pid}.${token}`;
  const owns = () => fs.readFile(path.join(breakDir, "token"), "utf8").then((t) => t === token, () => false);
  await fs.mkdir(tmp);
  await fs.writeFile(path.join(tmp, "token"), token, "utf8");
  try {
    await fs.rename(tmp, breakDir);
  } catch (error) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    const stale = (st: { mtimeMs: number } | null) => st !== null && Date.now() - st.mtimeMs > 10_000;
    if (stale(await fs.stat(breakDir).catch(() => null))) {
      // rename is atomic: only one waiter claims the dir. Re-check what we claimed, since a peer may
      // have replaced the stale mutex between our stat and rename; if so, put the live one back (this
      // fails harmlessly if a new mutex exists, and its holder's token check then refuses to break).
      const claimed = `${breakDir}.${process.pid}.${randomUUID()}`;
      if (await fs.rename(breakDir, claimed).then(() => true, () => false)) {
        if (!stale(await fs.stat(claimed).catch(() => null))) {
          await fs.rename(claimed, breakDir).catch(() => undefined);
        }
        await fs.rm(claimed, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return;
  }
  try {
    // Identity-checked break: pin the dir's inode BEFORE judging it dead, rename it away (atomic), and
    // only delete it if the renamed dir is that same inode. If a fresh lock slipped in, put it back.
    const judged = await fs.lstat(lockDir).catch(() => null);
    if ((await owns()) && !(await isHolderAlive(lockDir))) {
      const grave = `${lockDir}.dead.${process.pid}.${token}`;
      if (judged && (await fs.rename(lockDir, grave).then(() => true, () => false))) {
        const got = await fs.lstat(grave).catch(() => null);
        if (got && got.ino === judged.ino && got.dev === judged.dev) {
          await fs.rm(grave, { recursive: true, force: true }).catch(() => undefined);
        } else {
          await fs.rename(grave, lockDir).catch(() => undefined);
        }
      }
    }
  } finally {
    if (await owns()) await fs.rm(breakDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function acquireDirectoryMergeLock(lockDir: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      await fs.mkdir(lockDir);
      await fs.writeFile(
        path.join(lockDir, "owner.json"),
        `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`,
        "utf8",
      );
      return async () => {
        await fs.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
      };
    } catch (error) {
      const code = error && typeof error === "object" ? (error as { code?: unknown }).code : null;
      if (code !== "EEXIST") throw error;
      // Stale-lock detection: if the owner PID is dead (SIGKILL / OOM / crash),
      // the lockDir would otherwise persist forever and stall restores. Mirror
      // the materializePaperclipSkillCopy lock pattern — remove and retry.
      if (!(await isHolderAlive(lockDir))) {
        await breakStaleLock(lockDir);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for workspace restore lock at ${lockDir}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

export async function withDirectoryMergeLock<T>(
  targetDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const releaseLock = await acquireDirectoryMergeLock(`${targetDir}.paperclip-restore.lock`);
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
