import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { captureDirectorySnapshot, mergeDirectoryWithBaseline, type DirectoryMergeResult } from "./workspace-restore-merge.js";

describe("workspace restore merge", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it.each([["symlink", false], ["file", false], ["file", true]] as const)(
    "replaces a %s the host put where the run changed a directory, without writing through it (history error: %s)",
    async (kind, historyError) => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
      cleanupDirs.push(rootDir);
      const targetDir = path.join(rootDir, "target");
      const sourceDir = path.join(rootDir, "source");
      const outsideDir = path.join(rootDir, "outside");
      const backupDir = path.join(rootDir, "backup");
      // "gone" is a directory the run removes; the link target has one too.
      await mkdir(path.join(targetDir, "d", "gone"), { recursive: true });
      await writeFile(path.join(targetDir, "d", "child.txt"), "base\n", "utf8");
      await writeFile(path.join(targetDir, "d", "same.txt"), "same\n", "utf8");
      const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
      await cp(targetDir, sourceDir, { recursive: true });
      await rm(path.join(sourceDir, "d", "gone"), { recursive: true });
      await writeFile(path.join(sourceDir, "d", "child.txt"), "from run\n", "utf8");

      await mkdir(path.join(outsideDir, "gone"), { recursive: true });
      await writeFile(path.join(outsideDir, "child.txt"), "outside\n", "utf8");

      const result = await mergeDirectoryWithBaseline({
        baseline,
        sourceDir,
        targetDir,
        beforeApply: async () => {
          await rm(path.join(targetDir, "d"), { recursive: true });
          if (kind === "symlink") await symlink(outsideDir, path.join(targetDir, "d"));
          else await writeFile(path.join(targetDir, "d"), "host file\n", "utf8");
          // A returned directory is what a history error does.
          return historyError ? backupDir : undefined;
        },
        // No history error, as on a successful restore: the replaced host entry is still saved.
        replacedBackupDir: async () => backupDir,
      });

      await expect(readFile(path.join(outsideDir, "child.txt"), "utf8")).resolves.toBe("outside\n");
      await expect(readdir(outsideDir)).resolves.toEqual(["child.txt", "gone"]);
      expect((await lstat(path.join(targetDir, "d"))).isDirectory()).toBe(true);
      await expect(readFile(path.join(targetDir, "d", "child.txt"), "utf8")).resolves.toBe("from run\n");
      await expect(readFile(path.join(targetDir, "d", "same.txt"), "utf8")).resolves.toBe("same\n");
      expect(result).toEqual({ saved: ["d"], skipped: [], recreated: [], kept: [], backupDir });
      if (kind === "symlink") await expect(readlink(path.join(backupDir, "d"))).resolves.toBe(outsideDir);
      else await expect(readFile(path.join(backupDir, "d"), "utf8")).resolves.toBe("host file\n");
    },
  );

  it.each([
    ["an empty run directory replaces a host file", "dir", "file"],
    ["a run file replaces a host directory", "file", "dir"],
    ["a run symlink replaces a host directory", "symlink", "dir"],
  ] as const)("saves the host content when %s", async (_name, runKind, hostKind) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const sourceDir = path.join(rootDir, "source");
    const backupDir = path.join(rootDir, "backup");
    const hostFile = hostKind === "dir" ? path.join("d", "added.txt") : "d";
    await mkdir(targetDir, { recursive: true });
    if (hostKind === "dir") {
      await mkdir(path.join(targetDir, "d"));
      await writeFile(path.join(targetDir, "d", "base.txt"), "base\n", "utf8");
    }
    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
    await mkdir(sourceDir);
    if (runKind === "dir") await mkdir(path.join(sourceDir, "d"));
    else if (runKind === "file") await writeFile(path.join(sourceDir, "d"), "from run\n", "utf8");
    else await symlink("elsewhere", path.join(sourceDir, "d"));
    await writeFile(path.join(targetDir, hostFile), "host\n", "utf8");

    const result = await mergeDirectoryWithBaseline({
      baseline,
      sourceDir,
      targetDir,
      replacedBackupDir: async () => backupDir,
    });

    expect((await lstat(path.join(targetDir, "d"))).isDirectory()).toBe(runKind === "dir");
    expect(result).toMatchObject({ saved: ["d"], skipped: [], backupDir });
    await expect(readFile(path.join(backupDir, hostFile), "utf8")).resolves.toBe("host\n");
  });

  it("saves nothing when the replaced host directory held only unchanged files", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const sourceDir = path.join(rootDir, "source");
    await mkdir(path.join(targetDir, "d", "sub"), { recursive: true });
    await writeFile(path.join(targetDir, "d", "sub", "base.txt"), "base\n", "utf8");
    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
    await mkdir(sourceDir);
    await writeFile(path.join(sourceDir, "d"), "from run\n", "utf8");

    const result = await mergeDirectoryWithBaseline({
      baseline,
      sourceDir,
      targetDir,
      // Nothing needs saving, so a backup directory that cannot be made must not matter.
      replacedBackupDir: async () => {
        throw new Error("no git dir");
      },
    });

    await expect(readFile(path.join(targetDir, "d"), "utf8")).resolves.toBe("from run\n");
    expect(result.saved).toEqual([]);
  });

  it.each([[[]], [["added.txt"]]])("replaces a host directory holding a socket, saving only %j", async (files) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const sourceDir = path.join(rootDir, "source");
    const backupDir = path.join(rootDir, "backup");
    await mkdir(path.join(targetDir, "d"), { recursive: true });
    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
    await mkdir(sourceDir);
    await writeFile(path.join(sourceDir, "d"), "from run\n", "utf8");
    for (const file of files) await writeFile(path.join(targetDir, "d", file), "host\n", "utf8");
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(path.join(targetDir, "d", "s"), resolve));

    try {
      const result = await mergeDirectoryWithBaseline({
        baseline,
        sourceDir,
        targetDir,
        replacedBackupDir: async () => backupDir,
      });

      expect(result).toMatchObject({ saved: files.length ? ["d"] : [], skipped: [] });
      await expect(readFile(path.join(targetDir, "d"), "utf8")).resolves.toBe("from run\n");
      if (files.length) await expect(readdir(path.join(backupDir, "d"))).resolves.toEqual(files);
    } finally {
      server.close();
    }
  });

  // root can list anything, so the unlistable case cannot be staged for it.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "restores the run's directories that it left unlistable, without deleting host files",
    async () => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-unlistable-"));
      cleanupDirs.push(rootDir);
      const targetDir = path.join(rootDir, "target");
      const sourceDir = path.join(rootDir, "source");
      await mkdir(path.join(targetDir, "d", "e"), { recursive: true });
      await writeFile(path.join(targetDir, "d", "e", "host.txt"), "base\n", "utf8");
      const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
      await cp(targetDir, sourceDir, { recursive: true });
      await writeFile(path.join(sourceDir, "d", "e", "new.txt"), "from run\n", "utf8");
      await chmod(path.join(sourceDir, "d", "e"), 0o000);
      await chmod(path.join(sourceDir, "d"), 0o000);

      try {
        // Without `stagedCopy` the directory is left alone and reads as empty.
        const host = await captureDirectorySnapshot(sourceDir, { exclude: [] });
        expect([...host.entries.keys()]).toEqual(["d"]);

        await mergeDirectoryWithBaseline({ baseline, sourceDir, targetDir });
        await expect(readFile(path.join(targetDir, "d", "e", "host.txt"), "utf8")).resolves.toBe("base\n");
        await expect(readFile(path.join(targetDir, "d", "e", "new.txt"), "utf8")).resolves.toBe("from run\n");
      } finally {
        await chmod(path.join(sourceDir, "d"), 0o755).catch(() => undefined);
        await chmod(path.join(sourceDir, "d", "e"), 0o755).catch(() => undefined);
      }
    },
  );

  // root can unlink under any directory, so it cannot show the failure.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves a staged copy with read-only directories removable (BLO-66234)",
    async () => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-readonly-"));
      cleanupDirs.push(rootDir);
      const targetDir = path.join(rootDir, "target");
      const sourceDir = path.join(rootDir, "source");
      await mkdir(targetDir);
      const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
      await mkdir(path.join(sourceDir, "d"), { recursive: true });
      await writeFile(path.join(sourceDir, "d", "new.txt"), "from run\n", "utf8");
      await chmod(path.join(sourceDir, "d"), 0o500);

      await mergeDirectoryWithBaseline({ baseline, sourceDir, targetDir });
      await expect(rm(sourceDir, { recursive: true })).resolves.toBeUndefined();
      await expect(readFile(path.join(targetDir, "d", "new.txt"), "utf8")).resolves.toBe("from run\n");
    },
  );

  it("keeps the run's files when the merge cannot start (BLO-66234)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-nostart-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const sourceDir = path.join(rootDir, "source");
    await mkdir(targetDir);
    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
    await mkdir(sourceDir);
    await writeFile(path.join(sourceDir, "new.txt"), "from run\n", "utf8");

    const error = await mergeDirectoryWithBaseline({
      baseline,
      sourceDir,
      targetDir,
      beforeApply: async () => {
        throw new Error("no backup directory");
      },
    }).then(() => null, (caught: Error) => caught);

    expect(error?.message).toMatch(/^no backup directory\n/);
    const kept = error?.message.match(/The run's files are in (.+) until this host restarts/)?.[1] ?? "";
    cleanupDirs.push(path.dirname(kept));
    await expect(readFile(path.join(kept, "new.txt"), "utf8")).resolves.toBe("from run\n");
  });

  it("says so when the run's files are neither restored nor kept", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const sourceDir = path.join(rootDir, "source");
    await mkdir(targetDir);
    await mkdir(sourceDir);
    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
    const originalTmpdir = process.env.TMPDIR;

    const error = await mergeDirectoryWithBaseline({
      baseline,
      sourceDir,
      targetDir,
      beforeApply: async () => {
        // No temp directory to keep the run's copy in.
        process.env.TMPDIR = path.join(rootDir, "missing");
        throw new Error("no backup directory");
      },
    }).then(() => null, (caught: Error) => caught).finally(() => {
      if (originalTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmpdir;
    });

    expect(error?.message).toMatch(/^no backup directory\n/);
    expect(error?.message).toContain("could not be kept on this host");
  });

  it("uses one backup directory for every path it saves", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const sourceDir = path.join(rootDir, "source");
    await mkdir(targetDir, { recursive: true });
    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
    await mkdir(sourceDir);
    for (const name of ["a", "b"]) {
      await writeFile(path.join(sourceDir, name), "from run\n", "utf8");
      await mkdir(path.join(targetDir, name));
      await writeFile(path.join(targetDir, name, "added.txt"), "host\n", "utf8");
    }
    let calls = 0;

    const result = await mergeDirectoryWithBaseline({
      baseline,
      sourceDir,
      targetDir,
      replacedBackupDir: async () => path.join(rootDir, `backup-${++calls}`),
    });

    expect(result).toMatchObject({ saved: ["a", "b"], backupDir: path.join(rootDir, "backup-1") });
    expect(calls).toBe(1);
  });

  it("preserves sibling files when sequential stale-baseline restores create the same nested directory tree", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
    cleanupDirs.push(rootDir);

    const targetDir = path.join(rootDir, "target");
    const sourceADir = path.join(rootDir, "source-a");
    const sourceBDir = path.join(rootDir, "source-b");
    await mkdir(targetDir, { recursive: true });
    await mkdir(path.join(sourceADir, "manual-qa", "environment-matrix", "ssh"), { recursive: true });
    await mkdir(path.join(sourceBDir, "manual-qa", "environment-matrix", "ssh"), { recursive: true });

    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });

    await writeFile(
      path.join(sourceADir, "manual-qa", "environment-matrix", "ssh", "claude_local.md"),
      "ssh claude\n",
      "utf8",
    );
    await writeFile(
      path.join(sourceBDir, "manual-qa", "environment-matrix", "ssh", "codex_local.md"),
      "ssh codex\n",
      "utf8",
    );

    await mergeDirectoryWithBaseline({
      baseline,
      sourceDir: sourceADir,
      targetDir,
    });
    await mergeDirectoryWithBaseline({
      baseline,
      sourceDir: sourceBDir,
      targetDir,
    });

    await expect(
      readFile(path.join(targetDir, "manual-qa", "environment-matrix", "ssh", "claude_local.md"), "utf8"),
    ).resolves.toBe("ssh claude\n");
    await expect(
      readFile(path.join(targetDir, "manual-qa", "environment-matrix", "ssh", "codex_local.md"), "utf8"),
    ).resolves.toBe("ssh codex\n");
  });

  // The run changed `a.txt` and turned `x` into a file; the host has its own file under `x/`,
  // so the merge applies `a.txt` and then asks for a backup directory.
  async function partwayMergeFixture() {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const sourceDir = path.join(rootDir, "source");
    await mkdir(targetDir);
    await mkdir(sourceDir);
    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
    await mkdir(path.join(targetDir, "x"));
    await writeFile(path.join(targetDir, "x", "host.txt"), "from host\n", "utf8");
    await writeFile(path.join(sourceDir, "a.txt"), "from run\n", "utf8");
    await writeFile(path.join(sourceDir, "x"), "from run\n", "utf8");
    return { baseline, sourceDir, targetDir };
  }

  const thrownBy = (merge: Promise<unknown>) => merge.then(() => undefined, (thrown: Error) => thrown);

  const keptIn = /\nThe run's files were not fully restored\. The run's files are in (.+) until this host restarts; copy them out soon/;

  it("keeps the run's copy and names it when the merge stops partway", async () => {
    const fixture = await partwayMergeFixture();
    const cause = new Error("backup dir failed");

    const error = await thrownBy(mergeDirectoryWithBaseline({
      ...fixture,
      replacedBackupDir: async () => {
        throw cause;
      },
    }));

    expect(error?.cause).toBe(cause);
    const kept = keptIn.exec(error?.message ?? "")?.[1];
    expect(kept).toBeDefined();
    cleanupDirs.push(path.dirname(kept!));
    // What the caller does with its temp directory.
    await rm(fixture.sourceDir, { recursive: true, force: true });
    await expect(readFile(path.join(kept!, "x"), "utf8")).resolves.toBe("from run\n");
  });

  it("reports the kept copy once when a path was skipped and a later step throws", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-merge-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const sourceDir = path.join(rootDir, "source");
    const notADir = path.join(rootDir, "not-a-dir");
    await mkdir(targetDir);
    await mkdir(sourceDir);
    await writeFile(notADir, "", "utf8");
    const baseline = await captureDirectorySnapshot(targetDir, { exclude: [] });
    await mkdir(path.join(targetDir, "x"));
    await writeFile(path.join(targetDir, "x", "host.txt"), "from host\n", "utf8");
    await writeFile(path.join(sourceDir, "x"), "from run\n", "utf8");
    await writeFile(path.join(sourceDir, "z"), "from run\n", "utf8");
    let reported: DirectoryMergeResult | undefined;

    const error = await thrownBy(mergeDirectoryWithBaseline({
      baseline,
      sourceDir,
      targetDir,
      // Taken after the snapshot, so `z` is missing when it is copied, after `x` was skipped.
      beforeApply: async () => {
        await rm(path.join(sourceDir, "z"));
      },
      // Backing `x` up under a file fails, which skips it.
      replacedBackupDir: async () => notADir,
      report: async (result) => {
        reported = result;
      },
    }));

    const kept = keptIn.exec(error?.message ?? "")?.[1];
    expect(kept).toBeDefined();
    cleanupDirs.push(path.dirname(kept!));
    expect(reported?.skipped).toEqual(["x"]);
    expect(reported?.runCopyDir).toBe(kept);
  });

  it("says so when the run's copy cannot be kept", async () => {
    const fixture = await partwayMergeFixture();

    const error = await thrownBy(mergeDirectoryWithBaseline({
      ...fixture,
      replacedBackupDir: async () => {
        await rm(fixture.sourceDir, { recursive: true, force: true });
        throw new Error("backup dir failed");
      },
    }));

    expect(error?.message).toMatch(/^backup dir failed\nThe run's files were not fully restored\. The run's files could not be kept on this host/);
  });

  it("keeps no copy when every change was applied before the throw", async () => {
    const fixture = await partwayMergeFixture();
    const cause = new Error("index reset failed");

    const error = await thrownBy(mergeDirectoryWithBaseline({
      ...fixture,
      afterApply: async () => {
        throw cause;
      },
    }));

    expect(error).toBe(cause);
    await expect(readFile(path.join(fixture.targetDir, "a.txt"), "utf8")).resolves.toBe("from run\n");
    await expect(readFile(path.join(fixture.sourceDir, "a.txt"), "utf8")).resolves.toBe("from run\n");
  });

  // Root and Windows can read a mode-000 file.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the run's copy when its files cannot be read",
    async () => {
      const fixture = await partwayMergeFixture();
      await chmod(path.join(fixture.sourceDir, "a.txt"), 0o000);

      const error = await thrownBy(mergeDirectoryWithBaseline(fixture));

      const kept = keptIn.exec(error?.message ?? "")?.[1];
      expect(kept).toBeDefined();
      cleanupDirs.push(path.dirname(kept!));
      await expect(readdir(kept!)).resolves.toContain("a.txt");
    },
  );

  it("ignores non-file entries when capturing snapshots", async () => {
    if (process.platform === "win32") return;

    // GitHub Actions can set TMPDIR to a long workspace path; Unix domain
    // socket paths have a small platform limit, so keep this fixture short.
    const rootDir = await mkdtemp(path.join("/tmp", "pcr-"));
    cleanupDirs.push(rootDir);
    const socketPath = path.join(rootDir, "runtime.sock");
    const server = net.createServer();

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });

      const snapshot = await captureDirectorySnapshot(rootDir, { exclude: [] });

      expect(snapshot.entries.has("runtime.sock")).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
