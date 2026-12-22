import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeRemoteScript } from "./ssh.js";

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

// A PATH holding only `sh` and `base64` makes `command -v bash` fail, which is
// how the wrapper picks its no-bash branch.
async function makeNoBashPath(home: string): Promise<string> {
  const bin = path.join(home, "bin");
  await mkdir(bin);
  await symlink(which("sh")!, path.join(bin, "sh"));
  await symlink(which("base64")!, path.join(bin, "base64"));
  return bin;
}

// `script` runs in the wrapper's own shell, as `runSshCommand`'s does (the spawn
// path `exec`s its command, which would hide anything a profile leaks).
function wrapped(script: string): string {
  return encodeRemoteScript(script);
}

function runRemote(remoteCmd: string, home: string, pathValue = process.env.PATH ?? "", input?: string) {
  return spawnSync("sh", ["-c", remoteCmd], {
    input,
    env: { HOME: home, PATH: pathValue },
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("SSH remote command wrapper", () => {
  it("is one simple command, so fish and csh login shells parse it like sh does", async () => {
    const remoteCmd = wrapped("true");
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
      const remoteCmd = wrapped('printf "%s|%s|%s" "$FROM_PROFILE" "$NVM_LOADED" "${FROM_ZPROFILE:-}"');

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
      const bin = await makeNoBashPath(home);
      const remoteCmd = wrapped('printf "%s|%s" "$FROM_PROFILE" "$NVM_LOADED"');

      const result = runRemote(remoteCmd, home, bin);

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("profile-ok|nvm-ok");
    },
  );

  it.skipIf(!hasBase64)(
    "without bash, a profile that calls exit cannot stop the command from running",
    async () => {
      const home = await makeHome({ ".profile": "exit 0\n" });
      const bin = await makeNoBashPath(home);
      const remoteCmd = wrapped('printf "%s" ran');

      const result = runRemote(remoteCmd, home, bin);

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("ran");
    },
  );

  it.skipIf(!hasBase64)(
    "without bash, a profile's exports reach the command but its set -eu and traps do not",
    async () => {
      const home = await makeHome({
        ".profile": [
          "set -eu",
          "trap 'echo trap-leaked' EXIT",
          "export FROM_PROFILE=profile-ok",
          // Quote, space, dollar and newline must survive the export -p round trip.
          `TRICKY=$(printf "a'b c \\$x\\nline2"); export TRICKY`,
          "",
        ].join("\n"),
      });
      const bin = await makeNoBashPath(home);
      // `$-` lists the shell's option flags; neither e nor u may be set.
      const remoteCmd = wrapped('printf "%s|%s|%s" "$FROM_PROFILE" "$-" "$TRICKY"');

      const result = runRemote(remoteCmd, home, bin);

      expect(result.status).toBe(0);
      const [fromProfile, flags, tricky] = result.stdout.split("|");
      expect(fromProfile).toBe("profile-ok");
      expect(flags).not.toMatch(/[eu]/);
      expect(tricky).toBe("a'b c $x\nline2");
      expect(result.stdout).not.toContain("trap-leaked");
    },
  );

  it.skipIf(!hasBase64).each(
    [false, true].flatMap((bash) =>
      ["read -r _eaten", "exec 0<&-"].flatMap((theft) =>
        [".profile", ".nvm/nvm.sh"].map((file) => ({ bash, theft, file })),
      ),
    ),
  )("delivers all of stdin when $file runs `$theft` (bash: $bash)", async ({ bash, theft, file }) => {
    const home = await makeHome({ [file]: `${theft}\n` });
    const pathValue = bash ? process.env.PATH : await makeNoBashPath(home);
    const remoteCmd = wrapped('while IFS= read -r line; do printf "%s," "$line"; done');

    const result = runRemote(remoteCmd, home, pathValue, "one\ntwo\n");

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("one,two,");
  });

  it.skipIf(!hasBash || !hasBase64).each([3, 4, 5])(
    "fails with 127 and runs nothing when the profile closes parked fd %i",
    async (fd) => {
      const home = await makeHome({ ".profile": `exec ${fd}>&-\n` });
      const marker = path.join(home, "ran");
      const remoteCmd = wrapped(`touch ${marker}`);

      const result = runRemote(remoteCmd, home);

      expect(result.status).toBe(127);
      expect(existsSync(marker)).toBe(false);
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
    const remoteCmd = wrapped(`touch ${marker}`);

    const result = runRemote(remoteCmd, home, `${bin}${path.delimiter}${process.env.PATH ?? ""}`);

    expect(result.status).toBe(127);
    expect(result.stderr).toContain("cannot decode remote script");
    expect(existsSync(marker)).toBe(false);
  });
});
