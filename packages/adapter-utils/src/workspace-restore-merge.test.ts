import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { captureDirectorySnapshot, mergeDirectoryWithBaseline } from "./workspace-restore-merge.js";

describe("workspace restore merge", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it.each(["symlink", "file"] as const)(
    "replaces a %s the host put where the run changed a directory, without writing through it",
    async (kind) => {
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
        },
        // No history error, as on a successful restore: the replaced host entry is still saved.
        replacedBackupDir: async () => backupDir,
      });

      await expect(readFile(path.join(outsideDir, "child.txt"), "utf8")).resolves.toBe("outside\n");
      await expect(readdir(outsideDir)).resolves.toEqual(["child.txt", "gone"]);
      expect((await lstat(path.join(targetDir, "d"))).isDirectory()).toBe(true);
      await expect(readFile(path.join(targetDir, "d", "child.txt"), "utf8")).resolves.toBe("from run\n");
      await expect(readFile(path.join(targetDir, "d", "same.txt"), "utf8")).resolves.toBe("same\n");
      expect(result).toEqual({ saved: ["d"], skipped: [], backupDir });
      if (kind === "symlink") await expect(readlink(path.join(backupDir, "d"))).resolves.toBe(outsideDir);
      else await expect(readFile(path.join(backupDir, "d"), "utf8")).resolves.toBe("host file\n");
    },
  );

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
