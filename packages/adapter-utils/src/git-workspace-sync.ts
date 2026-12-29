import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardGitArgs } from "./git-exec-guard.js";
import { type DirectoryMergeResult, runCopyLine } from "./workspace-restore-merge.js";

export interface GitCommandResult {
  stdout: string;
  stderr: string;
}

export interface GitWorkspaceSnapshot {
  headCommit: string;
  branchName: string | null;
  overlayPaths: string[];
  deletedPaths: string[];
  ignoredPaths: string[];
}

// Paperclip's local worktree metadata can contain many nested checkouts. It is
// runtime state, not project source, and must not be copied into remote runs.
export const GIT_ARCHIVE_EXCLUDES = [".git", ".git/*", ".paperclip", ".paperclip/*"] as const;

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

export async function runLocalGit(
  localDir: string,
  args: string[],
  options: {
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<GitCommandResult> {
  const timeout = options.timeout ?? 15_000;
  const deadline = Date.now() + timeout;
  const guarded = await guardGitArgs(["-C", localDir, ...args], process.cwd(), timeout);
  return await new Promise<GitCommandResult>((resolve, reject) => {
    execFile(
      "git",
      guarded,
      {
        timeout: Math.max(1, deadline - Date.now()),
        maxBuffer: options.maxBuffer ?? 1024 * 128,
      },
      (error, stdout, stderr) => {
        if (error) {
          // execFile's message names neither the signal nor our timeout.
          if (error.signal) {
            const reason = error.killed ? `Timed out after ${timeout / 1000} s` : "Killed";
            error.message = `${reason} (${error.signal}): ${error.message}`;
          }
          reject(Object.assign(error, { stdout: stdout ?? "", stderr: stderr ?? "" }));
          return;
        }
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
        });
      },
    );
  });
}

/** For a catch: null when git itself said no. Any other failure, such as a timeout, says nothing about the repository. */
export function nullIfGitAnswered(error: unknown): null {
  const { code, killed } = error as { code?: unknown; killed?: boolean };
  if (typeof code === "number" && !killed) return null;
  throw error;
}

/** The files can still be restored, so this is returned as the reason that the history was not. */
export function gitStateNotRead(error: unknown): Error {
  return new Error(
    `The workspace's git state could not be read, so the run's commits were not integrated: ${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}

/** Lists of paths. Without all of them the workspace cannot be read. */
export const GIT_LISTING_MAX_BUFFER = 64 * 1024 * 1024;
/**
 * For reading a workspace before a run. It fails when the time is up, and the first `git status` of a
 * large workspace on network storage took 50 s, so this only stops a read that hangs.
 */
export const GIT_READ_TIMEOUT_MS = 120_000;

// `--abbrev-ref` prints `heads/<name>` when a tag shares the name, and `branch --show-current`
// exits 128 for a HEAD outside refs/heads, so read the full ref.
export function branchFromHeadRef(headRef: string): string | null {
  const ref = headRef.trim();
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

/**
 * The HEAD of the repository in `localDir`, or `null` when there is no history to send: not a work tree
 * with no `.git` entry, or no commits yet. Any other git failure throws, so a damaged repository is never
 * taken for a plain folder (BLO-68218, BLO-68917).
 */
export async function readLocalGitHead(
  localDir: string,
): Promise<{ headCommit: string; branchName: string | null } | null> {
  const git = (args: string[]) => runLocalGit(localDir, args, { timeout: GIT_READ_TIMEOUT_MS, maxBuffer: 16 * 1024 });
  try {
    if ((await git(["rev-parse", "--is-inside-work-tree"])).stdout.trim() !== "true") return null;
  } catch (error) {
    nullIfGitAnswered(error);
    // git also says "not a git repository" for a damaged one, so only a folder without `.git` is plain.
    const dotGit = await fs.lstat(path.join(localDir, ".git")).catch((lstatError: NodeJS.ErrnoException) => {
      if (lstatError.code === "ENOENT") return null;
      throw lstatError;
    });
    if (dotGit) throw error;
    return null;
  }

  let headCommit: string;
  try {
    headCommit = (await git(["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw error;
    // Exit 1 is no commits yet, but also a broken branch ref, which `rev-list --all` rejects.
    await git(["rev-list", "-n1", "--all"]);
    return null;
  }
  const branchResult = await git(["rev-parse", "--symbolic-full-name", "HEAD"]);
  return { headCommit, branchName: branchFromHeadRef(branchResult.stdout) };
}

export async function readGitWorkspaceSnapshot(localDir: string): Promise<GitWorkspaceSnapshot | null> {
  const head = await readLocalGitHead(localDir);
  if (!head) return null;
  {
    const [overlayDiffResult, untrackedResult, deletedResult, ignoredResult] = await Promise.all([
      runLocalGit(localDir, ["diff", "--name-only", "-z", "--diff-filter=ACMRTUXB", "HEAD", "--"], {
        timeout: GIT_READ_TIMEOUT_MS,
        maxBuffer: GIT_LISTING_MAX_BUFFER,
      }),
      runLocalGit(localDir, ["ls-files", "--others", "--exclude-standard", "-z"], {
        timeout: GIT_READ_TIMEOUT_MS,
        maxBuffer: GIT_LISTING_MAX_BUFFER,
      }),
      runLocalGit(localDir, ["diff", "--name-only", "-z", "--diff-filter=D", "HEAD", "--"], {
        timeout: GIT_READ_TIMEOUT_MS,
        maxBuffer: GIT_LISTING_MAX_BUFFER,
      }),
      runLocalGit(localDir, ["status", "--ignored", "--porcelain=v1", "-z", "--untracked-files=normal"], {
        timeout: GIT_READ_TIMEOUT_MS,
        maxBuffer: GIT_LISTING_MAX_BUFFER,
      }),
    ]);

    const splitNul = (value: string) => value.split("\0").map((entry) => entry.trim()).filter(Boolean);
    return {
      ...head,
      overlayPaths: [...new Set([...splitNul(overlayDiffResult.stdout), ...splitNul(untrackedResult.stdout)])]
        .sort((left, right) => left.localeCompare(right)),
      deletedPaths: [...new Set(splitNul(deletedResult.stdout))]
        .sort((left, right) => left.localeCompare(right)),
      ignoredPaths: splitNul(ignoredResult.stdout)
        .filter((entry) => entry.startsWith("!! "))
        .map((entry) => entry.slice(3).replace(/\/+$/, ""))
        .filter(Boolean)
        .sort((left, right) => left.localeCompare(right)),
    };
  }
}

// Only what history integration needs, so a failing status or diff does not block it.
export async function readGitHead(
  localDir: string,
): Promise<{ headCommit: string; branchName: string | null } | null> {
  const read = async (args: string[]) =>
    (await runLocalGit(localDir, args, { timeout: GIT_READ_TIMEOUT_MS, maxBuffer: 16 * 1024 })).stdout.trim();
  try {
    const headCommit = await read(["rev-parse", "HEAD"]);
    // Fails for a HEAD outside refs/heads on purpose: `update-ref HEAD` would write through that symref.
    const branchName = await read(["branch", "--show-current"]);
    return { headCommit, branchName: branchName || null };
  } catch (error) {
    return nullIfGitAnswered(error);
  }
}

export async function withShallowGitWorkspaceClone<T>(
  input: {
    localDir: string;
    snapshot: GitWorkspaceSnapshot;
  },
  fn: (cloneDir: string) => Promise<T>,
): Promise<T> {
  const cloneDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-git-workspace-"));
  const tempRef = `refs/paperclip/git-sync/import/${randomUUID()}`;
  try {
    await runLocalGit(input.localDir, ["update-ref", tempRef, input.snapshot.headCommit], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    await runLocalGit(cloneDir, ["init"], {
      timeout: 10_000,
      maxBuffer: 64 * 1024,
    });
    await runLocalGit(cloneDir, ["fetch", "--depth=1", input.localDir, tempRef], {
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    await runLocalGit(
      cloneDir,
      input.snapshot.branchName
        ? ["checkout", "--force", "-B", input.snapshot.branchName, "FETCH_HEAD"]
        : ["checkout", "--force", "--detach", "FETCH_HEAD"],
      {
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      },
    );
    await runLocalGit(cloneDir, ["reset", "--hard", input.snapshot.headCommit], {
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    return await fn(cloneDir);
  } finally {
    await runLocalGit(input.localDir, ["update-ref", "-d", tempRef], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    }).catch(() => undefined);
    await fs.rm(cloneDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function createImportedGitRef(scope = "remote"): string {
  return `refs/paperclip/git-sync/imported/${scope}/${randomUUID()}`;
}

export function createRemoteGitExportRef(scope = "remote"): string {
  return `refs/paperclip/git-sync/export/${scope}/${randomUUID()}`;
}

export async function deleteLocalGitRef(input: {
  localDir: string;
  ref: string;
}): Promise<void> {
  await runLocalGit(input.localDir, ["update-ref", "-d", input.ref], {
    timeout: 10_000,
    maxBuffer: 16 * 1024,
  }).catch(() => undefined);
}

export function buildRemoteShallowBoundariesScript(remoteDir: string): string {
  const shallowFile = path.posix.join(remoteDir, ".git", "shallow");
  return `git -C ${shellQuote(remoteDir)} rev-list --max-parents=0 HEAD | grep -Fxf ${shellQuote(shallowFile)}`;
}

// A `fetch --depth` on the remote during the run leaves parents out of the export
// bundle and only the upstream has them, so fetch the boundaries under HEAD (BLO-64407).
async function fetchShallowBoundariesFromOrigin(
  localDir: string,
  listing: string,
): Promise<{ found: boolean; fetchError?: unknown }> {
  // Object ids only: this is remote content headed for a local git argv.
  const shas = listing.split("\n").filter((line) => /^[0-9a-f]{40,64}$/.test(line));
  // A bare `fetch origin` would fetch every branch.
  if (shas.length === 0) return { found: false };

  // No `cat-file` pre-check: the failed bundle fetch already stored the boundary commit, without parents.
  // shortcut: only `origin` is tried; a boundary fetched from elsewhere still fails.
  const fetchFromOrigin = (ids: string[], timeout: number) => {
    const fetch = (config: string[]) =>
      runLocalGit(localDir, [...config, "fetch", "--no-tags", "origin", ...ids], {
        timeout,
        maxBuffer: 1024 * 1024,
      });
    return fetch([]).catch((error: unknown) => {
      // The server holds no SSH key (BLO-48535), so retry a GitHub SSH origin over HTTPS.
      // Only after SSH itself refused, so hosts that rely on a key are unaffected.
      if (!/Permission denied \(publickey|Host key verification failed/.test(String(error))) throw error;
      return fetch([
        "-c",
        "url.https://github.com/.insteadOf=ssh://git@github.com/",
        "-c",
        "url.https://github.com/.insteadOf=git@github.com:",
      ]);
    });
  };

  try {
    await fetchFromOrigin(shas, 60_000);
    return { found: true };
  } catch (fetchError) {
    // One id `origin` cannot serve fails the whole fetch, and 60s may not cover them all,
    // so go one at a time under an overall bound.
    const deadline = Date.now() + 300_000;
    for (const sha of shas.length > 1 ? shas : []) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await fetchFromOrigin([sha], Math.min(60_000, left)).catch(() => undefined);
    }
    return { found: true, fetchError };
  }
}

export async function fetchGitBundleRecoveringShallow(input: {
  localDir: string;
  bundlePath: string;
  refspec: string;
  listRemoteShallowBoundaries: () => Promise<string>;
}): Promise<void> {
  const fetchBundle = () =>
    runLocalGit(input.localDir, ["fetch", "--force", input.bundlePath, input.refspec], {
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
  await fetchBundle().catch(async (bundleError: unknown) => {
    let recovery: Awaited<ReturnType<typeof fetchShallowBoundariesFromOrigin>> | undefined;
    try {
      recovery = await fetchShallowBoundariesFromOrigin(input.localDir, await input.listRemoteShallowBoundaries());
      await fetchBundle();
    } catch (retryError) {
      // Without a boundary this is not about shallow history (a full disk, say).
      if (recovery?.found === false) throw retryError;
      const label = recovery ? "Shallow-boundary recovery failed" : "Reading remote shallow boundaries failed";
      const cause = recovery?.fetchError ?? retryError;
      const retry = recovery?.fetchError ? `\nRetried bundle fetch failed: ${String(retryError)}` : "";
      throw new Error(`${String(bundleError)}\n${label}: ${String(cause)}${retry}`, { cause });
    }
  });
}

export async function fetchGitBundleIntoLocalRef(input: {
  localDir: string;
  bundlePath: string;
  exportRef: string;
  importedRef: string;
  baseSha: string;
  listRemoteShallowBoundaries: () => Promise<string>;
}): Promise<string> {
  const bundleSize = (await fs.stat(input.bundlePath).catch(() => null))?.size ?? 0;
  if (bundleSize === 0) {
    return input.baseSha;
  }

  await fetchGitBundleRecoveringShallow({
    localDir: input.localDir,
    bundlePath: input.bundlePath,
    refspec: `${input.exportRef}:${input.importedRef}`,
    listRemoteShallowBoundaries: input.listRemoteShallowBoundaries,
  });
  const importedHead = await runLocalGit(input.localDir, ["rev-parse", input.importedRef], {
    timeout: 10_000,
    maxBuffer: 16 * 1024,
  });
  return importedHead.stdout.trim();
}

// `.git` can outlive the repository (emptied, no HEAD), so ask git to open it.
export function buildRemoteGitOpenCheckScript(remoteDir: string): string {
  return `git --git-dir=${shellQuote(path.posix.join(remoteDir, ".git"))} rev-parse --git-dir`;
}

export function buildRemoteGitDeltaBundleScript(input: {
  remoteDir: string;
  baseSha: string;
  exportRef: string;
  bundlePath: string;
  statusPath?: string;
  catBundle?: boolean;
  cleanupBundle?: boolean;
  // Send the base commit too, for a host that no longer has it.
  includeBase?: boolean;
}): string {
  const remoteDir = shellQuote(input.remoteDir);
  const bundlePath = shellQuote(input.bundlePath);
  const exportRef = shellQuote(input.exportRef);
  const baseSha = shellQuote(input.baseSha);
  const statusPath = input.statusPath ? shellQuote(input.statusPath) : null;
  const cleanupParts = [
    `rm -f ${bundlePath}`,
    ...(statusPath ? [`rm -f ${statusPath}`] : []),
    `git -C ${remoteDir} update-ref -d ${exportRef} >/dev/null 2>&1 || true`,
  ];
  return [
    "set -e",
    // Without this, git exports an enclosing checkout when the workspace has lost its own repository.
    `export GIT_DIR=${shellQuote(path.posix.join(input.remoteDir, ".git"))}`,
    input.cleanupBundle ? `cleanup() { ${cleanupParts.join("; ")}; }` : "",
    input.cleanupBundle ? "trap cleanup EXIT" : "",
    `mkdir -p ${shellQuote(path.posix.dirname(input.bundlePath))}`,
    `rm -f ${bundlePath}`,
    `git -C ${remoteDir} cat-file -e ${baseSha}^{commit}`,
    `commit_count=$(git -C ${remoteDir} rev-list --count HEAD --not ${baseSha})`,
    'if [ "$commit_count" -gt 0 ]; then',
    `  git -C ${remoteDir} update-ref ${exportRef} HEAD`,
    `  git -C ${remoteDir} bundle create ${bundlePath} ${exportRef}${input.includeBase ? "" : ` --not ${baseSha}`} >/dev/null`,
    "else",
    `  : > ${bundlePath}`,
    "fi",
    statusPath
      ? [
        `if [ -z "$(git -C ${remoteDir} status --porcelain=v1 --untracked-files=normal)" ]; then`,
        `  printf clean > ${statusPath}`,
        "else",
        `  printf dirty > ${statusPath}`,
        "fi",
      ].join("\n")
      : "",
    input.catBundle ? `cat ${bundlePath}` : "",
  ].filter(Boolean).join("\n");
}

async function keepRunCommits(
  localDir: string,
  importedHead: string,
  reason: string,
  cause?: unknown,
  // Already holds the commits, and is not deleted unless something else does.
  importedRef?: string | null,
): Promise<Error> {
  const keptRef = `refs/paperclip/git-sync/conflict/${importedHead}`;
  // A failed ref write must not replace the reason we are here.
  const kept = await runLocalGit(localDir, ["update-ref", keptRef, importedHead]).then(() => true, () => false);
  const heldBy = kept ? keptRef : importedRef;
  return new Error(heldBy ? `${reason}\nThe run's commits are kept at ${heldBy}.` : reason, { cause });
}

// The restore deletes its imported ref, so run commits that HEAD does not contain need another one.
export async function keepUnintegratedRunCommits(input: {
  localDir: string;
  importedHead: string | null;
  importedRef: string | null;
  baseCommit: string | undefined;
  error: unknown;
}): Promise<unknown> {
  const { localDir, importedHead, importedRef, baseCommit, error } = input;
  if (!importedHead || importedHead === baseCommit) return error;
  const message = error instanceof Error ? error.message : String(error);
  // A failed merge has already kept them and said so.
  if (message.includes(`refs/paperclip/git-sync/conflict/${importedHead}`)) return error;
  const integrated = await runLocalGit(localDir, ["merge-base", "--is-ancestor", importedHead, "HEAD"])
    .then(() => true, () => false);
  return integrated ? error : await keepRunCommits(localDir, importedHead, message, error, importedRef);
}

// The imported ref goes only once something else holds the run's commits: writing the conflict ref can fail too.
export async function deleteImportedGitRef(input: {
  localDir: string;
  ref: string;
  importedHead: string;
  baseCommit: string | undefined;
}): Promise<void> {
  const { localDir, ref, importedHead, baseCommit } = input;
  const holds = (args: string[]) => runLocalGit(localDir, args).then(() => true, () => false);
  if (
    importedHead !== baseCommit &&
    !(await holds(["merge-base", "--is-ancestor", importedHead, "HEAD"])) &&
    !(await holds(["rev-parse", "--verify", "--quiet", `refs/paperclip/git-sync/conflict/${importedHead}`]))
  ) return;
  await deleteLocalGitRef({ localDir, ref });
}

// Inside the git directory, so it is never synced to a run and outlives a removed worktree.
export async function overwrittenHostFilesDir(localDir: string): Promise<string> {
  const { stdout } = await runLocalGit(localDir, ["rev-parse", "--git-common-dir"]);
  return path.resolve(localDir, stdout.trim(), "paperclip", "overwritten", randomUUID());
}

function overwrittenHostFileLines(
  { saved, skipped, recreated, kept, backupDir, runCopyDir }: DirectoryMergeResult,
): string[] {
  const lines: string[] = [];
  if (kept.length > 0) {
    // A wiped remote makes this every file in the workspace.
    const more = kept.length > 20 ? ` and ${kept.length - 20} more` : "";
    lines.push(
      `The run's history could not be restored, so these files missing from its copy were not deleted on the host: ${kept.slice(0, 20).join(", ")}${more}`,
    );
  }
  if (skipped.length > 0) {
    lines.push(
      `The run's versions of these paths were not restored, because the host copy could not be saved first: ${skipped.join(", ")}`,
    );
    lines.push(runCopyLine(runCopyDir));
  }
  if (recreated.length > 0) {
    lines.push(`The run's files brought back paths the host had deleted: ${recreated.join(", ")}`);
  }
  if (saved.length > 0) {
    lines.push(`The run's files replaced host changes to: ${saved.join(", ")}`, `The host copies are saved in ${backupDir}`);
  }
  return lines;
}

export function withOverwrittenHostFiles(error: unknown, overwritten: DirectoryMergeResult): unknown {
  const lines = overwrittenHostFileLines(overwritten);
  if (lines.length === 0) return error;
  return new Error([error instanceof Error ? error.message : String(error), ...lines].join("\n"), { cause: error });
}

// What a finished restore must still throw: the history error, or run files that were left out.
export function restoreFailure(historyError: unknown, overwritten: DirectoryMergeResult, runCopy: string): unknown {
  if (historyError) return withOverwrittenHostFiles(historyError, overwritten);
  if (overwritten.skipped.length === 0) return undefined;
  return withOverwrittenHostFiles(new Error(`The workspace restore is incomplete. The run's copy is ${runCopy}.`), overwritten);
}

// A restore that succeeds has no error to carry this, so it goes to the run log.
export async function reportOverwrittenHostFiles(
  overwritten: DirectoryMergeResult,
  sink: (line: string) => void | Promise<void> = console.warn,
): Promise<void> {
  const lines = overwrittenHostFileLines(overwritten);
  if (lines.length === 0) return;
  await Promise.resolve(sink(`${lines.join("\n")}\n`)).catch(() => undefined);
}

// A later failure must not hide why the history was not restored.
export function withHistoryError(error: unknown, historyError: unknown): unknown {
  if (!historyError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const earlier = historyError instanceof Error ? historyError.message : String(historyError);
  if (message.includes(earlier)) return error;
  return new Error(`${message}\nGit history was also not restored: ${earlier}`, { cause: error });
}

// The host amended, rebased, reset or switched away from the run's starting commit, so merging
// or fast-forwarding to the run's commits would bring back what it dropped.
export async function hostDroppedBaseCommit(
  localDir: string,
  baseCommit: string | undefined,
  currentHead: string,
): Promise<boolean> {
  if (!baseCommit) return false;
  return await runLocalGit(localDir, ["merge-base", "--is-ancestor", baseCommit, currentHead])
    // Any answer but yes counts: a commit the host no longer has (exit 128) was dropped too.
    .then(() => false, (error: unknown) => nullIfGitAnswered(error) === null);
}

// Returns the merged tree id, or an Error to report once the run's files are restored.
export async function mergeImportedGitTree(input: {
  localDir: string;
  currentHead: string;
  importedHead: string;
  baseCommit?: string;
}): Promise<string | Error> {
  const { localDir, currentHead, importedHead, baseCommit } = input;
  const dropped = await hostDroppedBaseCommit(localDir, baseCommit, currentHead).catch(gitStateNotRead);
  if (dropped instanceof Error) return dropped;
  if (dropped) {
    return await keepRunCommits(
      localDir,
      importedHead,
      `The host HEAD no longer contains the run's starting commit, so the run's commits were not merged.`,
    );
  }
  try {
    const merged = await runLocalGit(localDir, ["merge-tree", "--write-tree", currentHead, importedHead], {
      timeout: 60_000,
      maxBuffer: 256 * 1024,
    });
    return merged.stdout.trim().split("\n")[0]?.trim() ?? "";
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw await keepRunCommits(localDir, importedHead, reason, error);
  }
}

export async function integrateImportedGitHead(input: {
  localDir: string;
  importedHead: string;
  baseCommit?: string;
}): Promise<Error | undefined> {
  const isConcurrentRefUpdateError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("cannot lock ref") && message.includes("expected");
  };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const snapshot = await readGitHead(input.localDir).catch(gitStateNotRead);
    if (snapshot instanceof Error) return snapshot;
    if (!snapshot) return new Error("The workspace's git state could not be read (HEAD must be on a branch under refs/heads or detached), so the run's commits were not integrated.");

    const currentHead = snapshot.headCommit;
    if (!currentHead || currentHead === input.importedHead) return;

    const headRef = snapshot.branchName ? `refs/heads/${snapshot.branchName}` : "HEAD";
    const mergeBase = await runLocalGit(input.localDir, ["merge-base", currentHead, input.importedHead], {
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    }).catch(nullIfGitAnswered).catch(gitStateNotRead);
    if (mergeBase instanceof Error) return mergeBase;
    const mergeBaseHead = mergeBase?.stdout.trim() ?? "";

    if (mergeBaseHead === input.importedHead) {
      return;
    }

    const canFastForward = mergeBaseHead === currentHead
      && await hostDroppedBaseCommit(input.localDir, input.baseCommit, currentHead).then((dropped) => !dropped, gitStateNotRead);
    if (canFastForward instanceof Error) return canFastForward;
    if (canFastForward) {
      try {
        await runLocalGit(input.localDir, ["update-ref", headRef, input.importedHead, currentHead], {
          timeout: 10_000,
          maxBuffer: 16 * 1024,
        });
        return;
      } catch (error) {
        if (isConcurrentRefUpdateError(error) && attempt < 4) continue;
        throw error;
      }
    }

    let mergedTreeId;
    try {
      mergedTreeId = await mergeImportedGitTree({ ...input, currentHead });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to merge concurrent remote git histories for ${currentHead.slice(0, 12)} and ${input.importedHead.slice(0, 12)}: ${reason}`,
      );
    }
    if (mergedTreeId instanceof Error) return mergedTreeId;
    if (!mergedTreeId) {
      throw new Error("Failed to compute a merged git tree for workspace restore.");
    }

    const mergeCommit = await runLocalGit(
      input.localDir,
      [
        "commit-tree",
        mergedTreeId,
        "-p",
        currentHead,
        "-p",
        input.importedHead,
        "-m",
        `Paperclip remote git sync merge ${input.importedHead.slice(0, 12)}`,
      ],
      {
        timeout: 60_000,
        maxBuffer: 64 * 1024,
      },
    );
    try {
      await runLocalGit(input.localDir, ["update-ref", headRef, mergeCommit.stdout.trim(), currentHead], {
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      });
      return;
    } catch (error) {
      if (isConcurrentRefUpdateError(error) && attempt < 4) continue;
      throw error;
    }
  }

  throw new Error(`Failed to integrate concurrent remote git history for ${input.importedHead.slice(0, 12)} after multiple retries.`);
}

export async function resetLocalGitIndexToHead(input: {
  localDir: string;
  checkWorkingTreeClean?: boolean;
}): Promise<void> {
  try {
    await runLocalGit(input.localDir, ["reset", "--quiet", "HEAD", "--", "."], {
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    const detail = error && typeof error === "object"
      ? [
        (error as { message?: unknown }).message,
        (error as { stderr?: unknown }).stderr,
        (error as { stdout?: unknown }).stdout,
      ].filter((value): value is string => typeof value === "string" && value.trim().length > 0).join("\n")
      : String(error);
    throw new Error(`Failed to reset local git index to HEAD after workspace restore: ${detail}`);
  }

  const stagedDiff = await runLocalGit(input.localDir, ["diff", "--cached", "--name-status", "HEAD", "--"], {
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  if (stagedDiff.stdout.trim().length > 0) {
    throw new Error(
      `Workspace restore left staged git index changes after reset:\n${stagedDiff.stdout.trim()}`,
    );
  }

  if (!input.checkWorkingTreeClean) return;

  const workingTreeDiff = await runLocalGit(input.localDir, ["diff", "--name-status", "HEAD", "--"], {
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  if (workingTreeDiff.stdout.trim().length > 0) {
    console.warn(
      "[paperclip] Workspace restore preserved local working tree changes after clean sandbox restore.",
    );
  }
}
