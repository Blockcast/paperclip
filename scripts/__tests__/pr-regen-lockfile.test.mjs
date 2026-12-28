import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const { packageManager } = JSON.parse(read("package.json"));

// The real `run:` script of policy's regen step, run with real git and pnpm.
const step = read(".github/workflows/pr.yml").split("\n        id: regen_lockfile\n")[1];
const script = step
  .split("\n        run: |\n")[1]
  .split("\n\n")[0]
  .replace(/^ {10}/gm, "");

const patchBlock = (hash) => `\npatchedDependencies:\n  x@1.0.0:\n    hash: ${hash}\n    path: patches/x.patch\n`;

// BLO-68552: `master` holds a manifest change whose lockfile refresh has not landed.
function runStep(t, { staleBase, change, edit = () => "change\n", patchHash, filler = 0 }) {
  const root = mkdtempSync(join(tmpdir(), "regen-lockfile-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const write = (path, content) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const manifest = (name, extra) => JSON.stringify({ name, version: "1.0.0", ...extra });
  const exec = (command, args, env) =>
    execFileSync(command, args, { cwd: repo, encoding: "utf8", stdio: "pipe", env: { ...process.env, ...env } });
  const git = (...args) => exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args]).trim();
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };

  write("package.json", manifest("root", { private: true, packageManager }));
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("packages/a/package.json", manifest("a"));
  write("packages/b/package.json", manifest("b"));
  exec("pnpm", ["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"]);
  const lockfilePath = join(repo, "pnpm-lock.yaml");
  if (patchHash) write("pnpm-lock.yaml", `${readFileSync(lockfilePath, "utf8")}${patchBlock(patchHash)}`);
  git("init", "-q");
  let base = commit();
  if (staleBase) {
    write("packages/a/package.json", manifest("a", { dependencies: { b: "workspace:*" } }));
    base = commit();
  }
  const lockfileBefore = readFileSync(lockfilePath, "utf8");
  write(change, change.endsWith("package.json") ? manifest("b", { private: true }) : edit(lockfileBefore));
  for (let i = 0; i < filler; i++) write(`zz/${String(i).padStart(150, "0")}`, "");
  const head = commit();

  const output = join(root, "output");
  writeFileSync(output, "");
  exec("bash", ["-eo", "pipefail", "-c", script], { PR_BASE_SHA: base, PR_HEAD_SHA: head, GITHUB_OUTPUT: output });
  return { output: readFileSync(output, "utf8"), lockfile: readFileSync(join(repo, "pnpm-lock.yaml"), "utf8") };
}

test("a diff with no manifest change regenerates a stale base lockfile", (t) => {
  const { output, lockfile } = runStep(t, { staleBase: true, change: "Dockerfile" });
  assert.equal(output, "regenerated=1\n");
  assert.match(lockfile, /specifier: workspace:\*/);
});

test("a diff with no manifest change keeps a current lockfile", (t) => {
  assert.equal(runStep(t, { staleBase: false, change: "Dockerfile" }).output, "regenerated=0\n");
});

test("a manifest change still regenerates", (t) => {
  assert.equal(runStep(t, { staleBase: false, change: "packages/b/package.json" }).output, "regenerated=1\n");
});

test("a lockfile the diff edited is left for the frozen installs to judge", (t) => {
  const edit = (lockfile) => `${lockfile}# edited\n`;
  const { output, lockfile } = runStep(t, { staleBase: true, change: "pnpm-lock.yaml", edit });
  assert.equal(output, "regenerated=0\n");
  assert.match(lockfile, /# edited/);
});

test("a diff that only moves patch hashes still regenerates a stale base lockfile", (t) => {
  const edit = (lockfile) => lockfile.replace("hash: aaa", "hash: bbb");
  const { output } = runStep(t, { staleBase: true, change: "pnpm-lock.yaml", edit, patchHash: "aaa" });
  assert.equal(output, "regenerated=1\n");
});

test("a manifest match survives a changed-file list larger than the pipe buffer", (t) => {
  // 300 KB of names sorting after the manifest, so an early-exit grep leaves the writer blocked.
  assert.equal(runStep(t, { staleBase: false, change: "packages/b/package.json", filler: 2000 }).output, "regenerated=1\n");
});
