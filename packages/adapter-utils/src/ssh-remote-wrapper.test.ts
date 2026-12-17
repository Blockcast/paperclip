import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSshSpawnTarget } from "./ssh.js";

// These run the exact string ssh would hand to the remote login shell, locally,
// under a throwaway HOME. They cover what the mocked-ssh tests cannot: how real
// `sh`/`bash` treat the wrapper, the profile prelude and a failed decode.

const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function which(binary: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(dir, binary);
    if (dir && existsSync(candidate)) return candidate;
  }
  return null;
}

const hasBash = which("bash") !== null;
const hasBase64 = which("base64") !== null;

async function makeHome(files: Record<string, string>): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-wrapper-"));
  cleanupDirs.push(home);
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(home, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body, "utf8");
  }
  return home;
}

async function wrapped(home: string, script: string): Promise<string> {
  const target = await buildSshSpawnTarget({
    spec: {
      host: "ssh.example.test",
      port: 22,
      username: "ssh-user",
      remoteCwd: home,
      remoteWorkspacePath: home,
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: false,
    },
    command: "sh",
    args: ["-c", script],
    env: {},
  });
  return target.args[target.args.length - 1]!;
}

function runRemote(remoteCmd: string, home: string, pathValue = process.env.PATH ?? "") {
  return spawnSync("sh", ["-c", remoteCmd], {
    env: { HOME: home, PATH: pathValue },
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("SSH remote command wrapper", () => {
  it("is one simple command, so fish and csh login shells parse it like sh does", async () => {
    const home = await makeHome({});
    const remoteCmd = await wrapped(home, "true");
    // `sh -c '<fixed script>'` and nothing else: no top-level `if`, `;` or `$(`.
    expect(remoteCmd).toMatch(/^sh -c '(?:[^']|'"'"')*'$/);
  });

  it.skipIf(!hasBash || !hasBase64)(
    "loads the profile and nvm under bash without leaking banners or .zprofile",
    async () => {
      const home = await makeHome({
        ".profile": "echo banner-out; echo banner-err >&2\nexport FROM_PROFILE=profile-ok\n",
        ".zprofile": "export FROM_ZPROFILE=zprofile-should-not-load\n",
        ".nvm/nvm.sh": "export NVM_LOADED=nvm-ok\n",
      });
      const remoteCmd = await wrapped(
        home,
        'printf "%s|%s|%s" "$FROM_PROFILE" "$NVM_LOADED" "${FROM_ZPROFILE:-}"',
      );

      const result = runRemote(remoteCmd, home);

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("profile-ok|nvm-ok|");
      expect(result.stderr).toBe("");
    },
  );

  it.skipIf(!hasBase64)(
    "without bash, sources .profile/.zprofile and nvm, and survives a profile with a syntax error",
    async () => {
      const home = await makeHome({
        ".profile": "export FROM_PROFILE=profile-ok\n",
        // Bash-only process substitution is a syntax error in dash.
        ".zprofile": "cat <(echo hi)\n",
        ".nvm/nvm.sh": "export NVM_LOADED=nvm-ok\n",
      });
      // A PATH holding only `sh` and `base64` makes `command -v bash` fail.
      const bin = path.join(home, "bin");
      await mkdir(bin);
      await symlink(which("sh")!, path.join(bin, "sh"));
      await symlink(which("base64")!, path.join(bin, "base64"));
      const remoteCmd = await wrapped(home, 'printf "%s|%s" "$FROM_PROFILE" "$NVM_LOADED"');

      const result = runRemote(remoteCmd, home, bin);

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("profile-ok|nvm-ok");
    },
  );

  it.skipIf(!hasBash)("fails with 127 and runs nothing when the remote cannot decode the script", async () => {
    const home = await makeHome({});
    const marker = path.join(home, "ran");
    const bin = path.join(home, "bin");
    await mkdir(bin);
    // A `base64` that rejects both -d and -D, ahead of the real one.
    await writeFile(path.join(bin, "base64"), "#!/bin/sh\nexit 1\n", "utf8");
    await chmod(path.join(bin, "base64"), 0o755);
    const remoteCmd = await wrapped(home, `touch ${marker}`);

    const result = runRemote(remoteCmd, home, `${bin}${path.delimiter}${process.env.PATH ?? ""}`);

    expect(result.status).toBe(127);
    expect(result.stderr).toContain("cannot decode remote script");
    expect(existsSync(marker)).toBe(false);
  });
});
