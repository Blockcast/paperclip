import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Not getSshEnvLabSupport(): it needs a real sshd, which CI lacks, so these would never run there.
const cannotRun = process.platform === "win32" || spawnSync("ssh-keygen", ["-?"]).error !== undefined;

// Fake sshd/ssh on PATH: `sshExit` decides whether readiness passes, and no real sshd is needed.
describe.skipIf(cannotRun)("ssh env-lab fixture startup (BLO-67707)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function startInChild(sshExit: number) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-startup-"));
    const pidPath = path.join(dir, "fake-sshd.pid");
    const probedPath = path.join(dir, "fake-ssh.probed");
    await writeFile(path.join(dir, "sshd"), `#!/bin/sh\necho $$ > '${pidPath}'\nexec sleep 60\n`, { mode: 0o755 });
    await writeFile(path.join(dir, "ssh"), `#!/bin/sh\n: > '${probedPath}'\nexit ${sshExit}\n`, { mode: 0o755 });
    const script = `import(${JSON.stringify(new URL("./ssh.ts", import.meta.url).href)})
      .then((ssh) => ssh.startSshEnvLabFixture({ statePath: ${JSON.stringify(path.join(dir, "state.json"))} }));`;
    const caller = spawn(process.execPath, ["--import", "tsx", "-e", script], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PAPERCLIP_ENABLE_DARWIN_SSH_ENV_LAB: "1" },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const exited = new Promise<number | null>((resolve) => caller.once("exit", resolve));
    let sshdPid = 0;
    cleanups.push(async () => {
      caller.kill("SIGKILL");
      if (sshdPid && isRunning(sshdPid)) process.kill(sshdPid, "SIGKILL");
      await rm(dir, { recursive: true, force: true });
    });
    sshdPid = await vi.waitFor(async () => {
      // The first readiness probe runs after the guard is armed, so a kill from here on is covered.
      await readFile(probedPath);
      const pid = Number((await readFile(pidPath, "utf8")).trim());
      expect(pid).toBeGreaterThan(0);
      return pid;
    }, { timeout: 20_000 });
    return { caller, exited, sshdPid };
  }

  it("stops a still-starting sshd when the caller's process is killed", async () => {
    const { caller, sshdPid } = await startInChild(1);
    expect(isRunning(sshdPid)).toBe(true);

    caller.kill("SIGKILL");

    await vi.waitFor(() => expect(isRunning(sshdPid)).toBe(false), { timeout: 5_000 });
  });

  it("leaves a ready sshd running after the caller exits", async () => {
    const { exited, sshdPid } = await startInChild(0);

    expect(await exited).toBe(0);
    // A guard that was not dismissed would act on EOF just after the exit.
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(isRunning(sshdPid)).toBe(true);
  });
});
