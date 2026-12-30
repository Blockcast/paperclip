import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const script = fileURLToPath(new URL("../refresh-lagging-lockfile.sh", import.meta.url));
const { packageManager } = JSON.parse(read("package.json"));

// HEAD is a merge of a PR into its base, as `pull_request` checks it out. With
// `staleBase`, the base holds a manifest change whose lockfile refresh has not landed.
function mergeCommit(t, { staleBase, change = "Dockerfile", edit = () => "change\n", patchHash }) {
  const repo = mkdtempSync(join(tmpdir(), "refresh-lockfile-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const write = (path, content) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const manifest = (name, extra) => JSON.stringify({ name, version: "1.0.0", ...extra });
  const exec = (command, ...args) => execFileSync(command, args, { cwd: repo, encoding: "utf8", stdio: "pipe" });
  const git = (...args) => exec("git", "-c", "user.name=t", "-c", "user.email=t@t", ...args);
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "c");
  };
  const lockfile = () => readFileSync(join(repo, "pnpm-lock.yaml"), "utf8");

  write("package.json", manifest("root", { private: true, packageManager }));
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("packages/a/package.json", manifest("a"));
  write("packages/b/package.json", manifest("b"));
  exec("pnpm", "install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile");
  if (patchHash) {
    write("pnpm-lock.yaml", `${lockfile()}\npatchedDependencies:\n  x@1.0.0:\n    hash: ${patchHash}\n    path: patches/x.patch\n`);
  }
  git("init", "-q", "-b", "master");
  commit();
  if (staleBase) {
    write("packages/a/package.json", manifest("a", { dependencies: { b: "workspace:*" } }));
    commit();
  }
  git("checkout", "-qb", "pr");
  write(change, edit(lockfile()));
  commit();
  git("checkout", "-q", "master");
  git("merge", "-q", "--no-ff", "pr", "-m", "merge");

  return {
    lockfile,
    git,
    refresh: () => exec("bash", script),
    frozenInstall: () => exec("pnpm", "install", "--lockfile-only", "--ignore-scripts", "--frozen-lockfile"),
  };
}

// pnpm reports its error code on stdout.
const outdated = (error) => error.stdout.includes("ERR_PNPM_OUTDATED_LOCKFILE");

test("a diff with no manifest or lockfile edit installs on a stale base", (t) => {
  const repo = mergeCommit(t, { staleBase: true });
  assert.throws(repo.frozenInstall, outdated);
  repo.refresh();
  repo.frozenInstall();
  // The sandbox lane's closing assertion.
  repo.git("diff", "--exit-code", "pnpm-lock.yaml");
});

test("a current lockfile is left alone", (t) => {
  const repo = mergeCommit(t, { staleBase: false });
  const before = repo.lockfile();
  repo.refresh();
  assert.equal(repo.lockfile(), before);
});

test("a lockfile the PR edited is checked as committed", (t) => {
  const edit = (lockfile) => `${lockfile}# edited\n`;
  const repo = mergeCommit(t, { staleBase: true, change: "pnpm-lock.yaml", edit });
  repo.refresh();
  assert.match(repo.lockfile(), /# edited/);
  assert.throws(repo.frozenInstall, outdated);
});

test("a diff that only moves patch hashes is refreshed on a stale base", (t) => {
  const edit = (lockfile) => lockfile.replace("hash: aaa", "hash: bbb");
  const repo = mergeCommit(t, { staleBase: true, change: "pnpm-lock.yaml", edit, patchHash: "aaa" });
  repo.refresh();
  repo.frozenInstall();
});

test("both PR lanes fetch the base parent and refresh before installing", () => {
  for (const lane of ["storybook-visual", "sandbox-provider-tests"]) {
    const workflow = read(`.github/workflows/${lane}.yml`);
    assert.match(workflow, /uses: actions\/checkout@.*\n\s+with:\n\s+fetch-depth: 2\n/, lane);
    const refresh = workflow.indexOf("run: bash scripts/refresh-lagging-lockfile.sh\n");
    assert.ok(refresh !== -1 && refresh < workflow.indexOf("run: pnpm install --frozen-lockfile"), lane);
  }
});
