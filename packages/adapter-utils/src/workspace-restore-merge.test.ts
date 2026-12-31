import { promises as fsPromises } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { captureDirectorySnapshot, mergeDirectoryWithBaseline, restoreLockPath, withDirectoryMergeLock } from "./workspace-restore-merge.js";

const hostId = () => createHash("sha256").update(os.hostname()).digest("hex").slice(0, 16);

describe("workspace restore merge", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  const deadPid = 2 ** 22 + 12345;

  it.each([
    ["this version", `owner.${deadPid}.crashed`, ""],
    ["an earlier version", "owner.json", JSON.stringify({ pid: deadPid })],
  ])("lets exactly one of many waiters at a time take a dead lock of %s", async (_, ownerFile, content) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, ownerFile), content);
    let runs = 0;
    let holders = 0;
    let maxHolders = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withDirectoryMergeLock(targetDir, async () => {
          runs++;
          maxHolders = Math.max(maxHolders, ++holders);
          await new Promise((resolve) => setTimeout(resolve, 20));
          holders--;
        }),
      ),
    );
    expect(runs).toBe(8);
    expect(maxHolders).toBe(1);
    expect(await readdir(rootDir)).toEqual([]);
  });

  it("leaves a peer's lock in place when the peer took the dead one first", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, `owner.${deadPid}.crashed`), "");
    const peer = `owner.${process.pid}.peer`;
    // The waiter has judged the holder dead; the peer takes the lock just before the waiter's own rename.
    const realRename = fsPromises.rename.bind(fsPromises);
    const renames: unknown[] = [];
    const spy = vi.spyOn(fsPromises, "rename").mockImplementation((async (from: string, to: string) => {
      if (renames.length === 0) await realRename(path.join(lockDir, `owner.${deadPid}.crashed`), path.join(lockDir, peer));
      renames.push(from);
      return realRename(from, to);
    }) as typeof fsPromises.rename);
    let ran = false;
    const waiter = withDirectoryMergeLock(targetDir, async () => {
      ran = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    spy.mockRestore();
    expect(ran).toBe(false);
    expect(await readdir(lockDir)).toEqual([peer]);
    expect(renames).toEqual([path.join(lockDir, `owner.${deadPid}.crashed`)]);
    await rm(lockDir, { recursive: true });
    await waiter;
    expect(ran).toBe(true);
  });

  it("does not release a lock that is no longer its own", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    await withDirectoryMergeLock(targetDir, async () => {
      const [mine] = await readdir(lockDir);
      await fsPromises.rename(path.join(lockDir, mine!), path.join(lockDir, "owner.1.peer"));
    });
    expect(await readdir(lockDir)).toEqual(["owner.1.peer"]);
  });

  it("removes an empty lock folder that a crash left behind", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    await mkdir(lockDir);
    const old = new Date(Date.now() - 60_000);
    await utimes(lockDir, old, old);
    await withDirectoryMergeLock(targetDir, async () => undefined);
    expect(await readdir(rootDir)).toEqual([]);
  });

  it.each([
    ["linux", "EACCES", "throws"],
    ["linux", "EPERM", "throws"],
    ["win32", "EPERM", "waits"],
  ])("on %s a %s from taking the lock %s", async (platform, code, outcome) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const refusal = Object.assign(new Error(`${code}: operation not permitted`), { code });
    const rename = vi.spyOn(fsPromises, "rename").mockRejectedValueOnce(refusal);
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      const run = withDirectoryMergeLock(targetDir, async () => "ran");
      await (outcome === "throws" ? expect(run).rejects.toBe(refusal) : expect(run).resolves.toBe("ran"));
      expect(rename).toHaveBeenCalledTimes(outcome === "throws" ? 1 : 2);
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      rename.mockRestore();
    }
    expect(await readdir(rootDir)).toEqual([]);
  });

  it("waits for a holder that runs as another user", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, "owner.1.peer"), "");
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    let ran = false;
    const waiter = withDirectoryMergeLock(targetDir, async () => {
      ran = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ran).toBe(false);
    expect(await readdir(lockDir)).toEqual(["owner.1.peer"]);
    await rm(lockDir, { recursive: true });
    await waiter;
    kill.mockRestore();
  });

  it("takes at once a lock with this pid from another process start", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, `owner.${process.pid}.old.killed-server.${hostId()}`), "");
    const began = Date.now();
    await withDirectoryMergeLock(targetDir, async () => undefined);
    expect(Date.now() - began).toBeLessThan(2_000);
  });

  it("waits for a lock held by another copy of the module in this process", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    vi.resetModules();
    const other = await import("./workspace-restore-merge.js");
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const taken = new Promise<void>((resolve) => {
      void other.withDirectoryMergeLock(targetDir, async () => {
        resolve();
        await held;
      });
    });
    await taken;
    let ran = false;
    const waiter = withDirectoryMergeLock(targetDir, async () => {
      ran = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ran).toBe(false);
    release();
    await waiter;
    expect(ran).toBe(true);
  });

  it("takes a lock when the hostname is 253 characters long", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const host = vi.spyOn(os, "hostname").mockReturnValue(Array(8).fill("a".repeat(31)).join("."));
    let ran = false;
    await withDirectoryMergeLock(path.join(rootDir, "target"), async () => {
      ran = true;
    });
    host.mockRestore();
    expect(ran).toBe(true);
  });

  it.each([
    ["this process start", () => `owner.${process.pid}.x.START.${hostId()}`],
    ["an earlier version", () => `owner.${process.pid}.x`],
    ["another host", () => `owner.${process.pid}.x.other-start.other-host`],
  ])("still waits for a lock with this pid from %s", async (_, name) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    // This process's own start id is only visible in the name of a lock it really takes.
    let file = name();
    let outer: Promise<void> | undefined;
    if (file.includes(".START.")) {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const taken = new Promise<void>((resolve) => {
        outer = withDirectoryMergeLock(targetDir, async () => {
          file = (await readdir(lockDir))[0]!;
          resolve();
          await held;
        });
      });
      await taken;
      let ran = false;
      const waiter = withDirectoryMergeLock(targetDir, async () => {
        ran = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ran).toBe(false);
      release();
      await outer;
      await waiter;
      expect(ran).toBe(true);
      return;
    }
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, file), "");
    let ran = false;
    const waiter = withDirectoryMergeLock(targetDir, async () => {
      ran = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ran).toBe(false);
    await rm(lockDir, { recursive: true });
    await waiter;
  });

  it("removes the staged lock folder of a killed process, and no other", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const prefix = (base: string) =>
      `.paperclip-restore-staged.${createHash("sha256").update(`${base}.paperclip-restore.lock`).digest("hex").slice(0, 16)}.`;
    const staged = (holder: string, base = "target") => `${prefix(base)}owner.${holder}`;
    const kept = [staged(`${process.pid}.alive`), staged(`${deadPid}.young`), staged(`${deadPid}.old`, "other")];
    const old = new Date(Date.now() - 60_000);
    for (const name of [staged(`${deadPid}.killed`), ...kept]) {
      await mkdir(path.join(rootDir, name));
      if (!name.endsWith("young")) await utimes(path.join(rootDir, name), old, old);
    }
    await withDirectoryMergeLock(targetDir, async () => undefined);
    expect((await readdir(rootDir)).sort()).toEqual(kept.sort());
  });

  it("takes the lock of a target whose folder name is 200 characters long", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "t".repeat(200));
    await expect(withDirectoryMergeLock(targetDir, async () => "ran")).resolves.toBe("ran");
    expect(await readdir(rootDir)).toEqual([]);
  });

  it.each([
    ["232 bytes keeps the plain lock name", "t".repeat(232), true],
    ["233 bytes is hashed", "t".repeat(233), false],
    ["231 bytes of 3-byte characters keeps the plain lock name", "€".repeat(77), true],
    ["234 bytes of 3-byte characters is hashed", "€".repeat(78), false],
  ] as const)("lock of a target folder name of %s", async (_label, base, plain) => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, base);
    expect(restoreLockPath(targetDir) === `${targetDir}.paperclip-restore.lock`).toBe(plain);
    await expect(withDirectoryMergeLock(targetDir, async () => "ran")).resolves.toBe("ran");
    expect(await readdir(rootDir)).toEqual([]);
  });

  it("names the lock of a 250-byte target folder per target", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const lockOf = (c: string) => restoreLockPath(path.join(rootDir, c.repeat(250)));
    expect(lockOf("t")).toBe(lockOf("t"));
    expect(lockOf("t")).not.toBe(lockOf("u"));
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

  it("does not break a lock whose owner.json is not written yet", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    await mkdir(lockDir); // holder is between mkdir and writeFile(owner.json)
    let ran = false;
    const waiter = withDirectoryMergeLock(targetDir, async () => {
      ran = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ran).toBe(false);
    await rm(lockDir, { recursive: true });
    await waiter;
    expect(ran).toBe(true);
  });

  it("does not delete the next holder's lock when the last one is released during the check", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const targetDir = path.join(rootDir, "target");
    const lockDir = `${targetDir}.paperclip-restore.lock`;
    await mkdir(lockDir);
    // The waiter finds no lock folder; the next holder takes the lock before the waiter acts on that.
    vi.spyOn(fsPromises, "stat").mockImplementationOnce(async () => {
      await writeFile(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid }));
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    let ran = false;
    const waiter = withDirectoryMergeLock(targetDir, async () => {
      ran = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ran).toBe(false);
    await rm(lockDir, { recursive: true });
    await waiter;
    expect(ran).toBe(true);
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

  it("keeps the run's copy and names it when the merge lock cannot be acquired", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-restore-lock-"));
    cleanupDirs.push(rootDir);
    const sourceDir = path.join(rootDir, "source");
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, "a.txt"), "run output");
    const baseline = await captureDirectorySnapshot(sourceDir);
    // The target's parent is missing, so creating the lock throws (not EEXIST).
    const targetDir = path.join(rootDir, "missing-parent", "target");

    const error = await mergeDirectoryWithBaseline({ baseline, sourceDir, targetDir }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const kept = /files are in (\S+) until/.exec((error as Error).message)?.[1];
    expect(kept).toBeTruthy();
    cleanupDirs.push(path.dirname(kept!));
    expect(await readFile(path.join(kept!, "a.txt"), "utf8")).toBe("run output");
  });
});
