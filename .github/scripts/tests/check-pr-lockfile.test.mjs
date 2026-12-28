import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkLockfile, onlyPatchHashesChanged } from '../check-pr-lockfile.mjs';

const makeFiles = (filenames) => filenames.map(f => ({ filename: f, status: 'modified' }));

test('passes when lockfile is not changed', () => {
  assert.equal(checkLockfile(makeFiles(['src/foo.ts']), 'someuser', 'fix/bug').passed, true);
});

test('passes when lockfile changed by refresh bot on correct branch', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'github-actions[bot]',
    'chore/refresh-lockfile',
    true
  );
  assert.equal(result.passed, true);
});

test('fails a non-bot author on the refresh branch', () => {
  const result = checkLockfile(makeFiles(['pnpm-lock.yaml']), 'someuser', 'chore/refresh-lockfile', true);
  assert.equal(result.passed, false);
});

test('fails the refresh branch from a fork', () => {
  const files = makeFiles(['pnpm-lock.yaml']);
  assert.equal(checkLockfile(files, 'someuser', 'chore/refresh-lockfile', false).passed, false);
  assert.equal(checkLockfile(files, 'github-actions[bot]', 'chore/refresh-lockfile', false).passed, false);
});

test('fails when lockfile changed by regular user', () => {
  const result = checkLockfile(makeFiles(['pnpm-lock.yaml']), 'someuser', 'fix/bug');
  assert.equal(result.passed, false);
  assert.ok(result.failures[0].includes('pnpm-lock.yaml'));
});

test('fails when lockfile changed by bot on wrong branch', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'github-actions[bot]',
    'fix/something-else',
    true
  );
  assert.equal(result.passed, false);
});

test('the refresh workflow rejects a PR author the guard would not exempt', () => {
  const workflow = readFileSync(new URL('../../workflows/refresh-lockfile.yml', import.meta.url), 'utf8');
  const [block] = workflow.match(/case "\$author" in[\s\S]*?esac/);
  const workflowAccepts = author => spawnSync('bash', ['-c', block], { env: { ...process.env, author } }).status === 0;
  for (const author of ['github-actions[bot]', 'allyblockcast[bot]', 'blockcast-ci-packages[bot]', 'dependabot[bot]', 'someuser', 'other-app[bot]']) {
    const guard = checkLockfile(makeFiles(['pnpm-lock.yaml']), author, 'chore/refresh-lockfile', true);
    assert.equal(workflowAccepts(author), guard.passed, author);
  }
});

// Exemptions must match pr.yml's `Block manual lockfile edits` step, which is
// the policy that actually hard-fails the PR. Regression for BLO-17412: an
// allyblockcast[bot] security bump carrying a lockfile diff passes pr.yml but
// was wrongly failed here.
test('passes when lockfile changed by allyblockcast[bot]', () => {
  const result = checkLockfile(
    makeFiles(['package.json', 'pnpm-lock.yaml']),
    'allyblockcast[bot]',
    'security/blo-17412-brace-expansion'
  );
  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
});

test('passes when lockfile changed by blockcast-ci-packages[bot]', () => {
  const result = checkLockfile(
    makeFiles(['ui/package.json', 'pnpm-lock.yaml']),
    'blockcast-ci-packages[bot]',
    'chore/upstream-merge'
  );
  assert.equal(result.passed, true);
});

test('fails a shared-bot lockfile diff with no manifest change (an ordinary agent PR)', () => {
  for (const author of ['allyblockcast[bot]', 'blockcast-ci-packages[bot]']) {
    const files = makeFiles(['server/src/index.ts', 'docs/package.json.md', 'pnpm-lock.yaml']);
    assert.equal(checkLockfile(files, author, 'fix/bug', true).passed, false, author);
  }
});

test('passes the refresh PR opened by the shared bot', () => {
  const files = makeFiles(['pnpm-lock.yaml']);
  assert.equal(checkLockfile(files, 'allyblockcast[bot]', 'chore/refresh-lockfile', true).passed, true);
  assert.equal(checkLockfile(files, 'allyblockcast[bot]', 'chore/refresh-lockfile', false).passed, false);
});

test('passes when lockfile changed by dependabot[bot]', () => {
  const result = checkLockfile(
    makeFiles(['pnpm-lock.yaml']),
    'dependabot[bot]',
    'dependabot/npm_and_yarn/foo'
  );
  assert.equal(result.passed, true);
});

// A patch-file edit must change the lockfile's patch hashes; pr.yml allows a
// lockfile diff that changes nothing else, so the gate must too.
const HASH_ONLY = [
  '@@ -61,7 +61,7 @@ patchedDependencies:',
  '   postgres@3.4.9:',
  '-    hash: wypnepoeoyyvesrbh36xjd5n74',
  '+    hash: bvzv2vbruzpoh7jyfuzjiwp3da',
  '     path: patches/postgres@3.4.9.patch',
  '@@ -85,1 +85,1 @@ importers:',
  '-        version: 0.45.2(postgres@3.4.9(patch_hash=wypnepoeoyyvesrbh36xjd5n74))',
  '+        version: 0.45.2(postgres@3.4.9(patch_hash=bvzv2vbruzpoh7jyfuzjiwp3da))',
].join('\n');

test('passes a lockfile diff that changes only patch hashes', () => {
  const result = checkLockfile(
    [{ filename: 'pnpm-lock.yaml', status: 'modified', patch: HASH_ONLY }],
    'someuser',
    'fix/bug'
  );
  assert.equal(result.passed, true);
});

test('fails a lockfile diff that changes anything besides patch hashes', () => {
  const versionBump = HASH_ONLY.replace('+        version: 0.45.2', '+        version: 0.45.3');
  assert.equal(onlyPatchHashesChanged(versionBump), false);
  const integrity = [
    '@@ -900,1 +900,1 @@',
    '-    resolution: {integrity: sha512-aaaa}',
    '+    resolution: {integrity: sha512-bbbb}',
  ].join('\n');
  assert.equal(onlyPatchHashesChanged(integrity), false);
  assert.equal(
    checkLockfile([{ filename: 'pnpm-lock.yaml', status: 'modified', patch: versionBump }], 'someuser', 'fix/bug').passed,
    false
  );
});

test('fails a lockfile diff that moves a line across context', () => {
  const moved = ['@@ -1,3 +1,3 @@', '-  a: 1', '   b: 2', '+  a: 1'].join('\n');
  assert.equal(onlyPatchHashesChanged(moved), false);
});

test('fails a lockfile change with no patch text (too large for the API)', () => {
  assert.equal(onlyPatchHashesChanged(undefined), false);
  assert.equal(checkLockfile(makeFiles(['pnpm-lock.yaml']), 'someuser', 'fix/bug').passed, false);
});

// Runs the shell of pr.yml's guard step against a real two-commit repo.
function runWorkflowGuard(changedFiles, sharedBot) {
  const workflow = readFileSync(new URL('../../workflows/pr.yml', import.meta.url), 'utf8');
  const step = workflow.split('- name: Block manual lockfile edits')[1].split('\n      - name:')[0];
  const script = step.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'lockfile-guard-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'base\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    for (const file of changedFiles) writeFileSync(join(dir, file), 'changed\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'head');
    return spawnSync('bash', ['-e', '-c', script], {
      cwd: dir,
      env: { ...process.env, PR_BASE_SHA: base, PR_HEAD_SHA: git('rev-parse', 'HEAD'), SHARED_BOT: String(sharedBot) },
    }).status;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('pr.yml blocks a shared-bot lockfile edit unless a manifest changes too', () => {
  assert.notEqual(runWorkflowGuard(['pnpm-lock.yaml'], true), 0);
  assert.equal(runWorkflowGuard(['pnpm-lock.yaml', 'package.json'], true), 0);
  assert.notEqual(runWorkflowGuard(['pnpm-lock.yaml', 'package.json'], false), 0);
});
