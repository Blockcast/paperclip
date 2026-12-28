#!/usr/bin/env node
/**
 * check-pr-lockfile.mjs
 * Checks that pnpm-lock.yaml was not manually edited.
 * Export: checkLockfile(files, prAuthor, prBranch, sameRepo) → { passed, failures }
 *         onlyPatchHashesChanged(patch) → boolean
 */
import { fileURLToPath } from 'node:url';

const hashless = line => line
  .replace(/patch_hash=[a-z0-9]+/g, 'patch_hash=')
  .replace(/^( {4}hash: )[a-z0-9]+$/, '$1');

// True when a GitHub file `patch` changes nothing but pnpm patch hashes: every
// run of removed lines is replaced in place by the same lines with only their
// hashes differing. A missing (too large) patch is not hash-only.
export function onlyPatchHashesChanged(patch) {
  if (!patch) return false;
  let removed = [];
  let added = [];
  const flush = () => {
    const same = removed.join('\n') === added.join('\n');
    removed = [];
    added = [];
    return same;
  };
  for (const line of patch.split('\n')) {
    if (line.startsWith('-')) {
      if (added.length && !flush()) return false;
      removed.push(hashless(line.slice(1)));
    } else if (line.startsWith('+')) {
      added.push(hashless(line.slice(1)));
    } else if (!flush()) {
      return false;
    }
  }
  return flush();
}

// blockcast-ci-packages is the shared bot's pre-rename login.
const SHARED_BOT_AUTHORS = new Set(['allyblockcast[bot]', 'blockcast-ci-packages[bot]']);
// Same pattern as `manifest_pattern` in pr.yml.
const MANIFEST = /(^|\/)package\.json$|^pnpm-workspace\.yaml$|^\.npmrc$|^pnpmfile\.(cjs|js|mjs)$/;

export function checkLockfile(files, prAuthor, prBranch, sameRepo = false) {
  const lockfile = files.find(f => f.filename === 'pnpm-lock.yaml');
  if (!lockfile) return { passed: true, failures: [] };
  // pr.yml allows a lockfile that differs from base only in patch hashes: a
  // patch-file edit must change them, and the overrides-consistency check
  // proves each matches its committed patch file.
  if (onlyPatchHashesChanged(lockfile.patch)) return { passed: true, failures: [] };

  // Exemptions MUST mirror the `Block manual lockfile edits` step in pr.yml —
  // that is the policy which actually hard-fails the PR (a narrower list here
  // produced false failures: BLO-17412).
  // Every Blockcast agent posts as the shared bot, so its login proves nothing:
  // it needs the manifest change that upstream merges and security bumps carry.
  // shortcut: a hand edit beside any manifest change still passes; compare against a regenerated lockfile if that happens.
  const sharedBot = SHARED_BOT_AUTHORS.has(prAuthor);
  // The refresh PR changes only the lockfile. A branch name alone proves nothing.
  const refreshPr = sameRepo && prBranch === 'chore/refresh-lockfile' &&
    (sharedBot || prAuthor === 'github-actions[bot]');
  const exempt =
    prAuthor === 'dependabot[bot]' ||
    refreshPr ||
    (sharedBot && files.some(f => MANIFEST.test(f.filename)));

  return {
    passed: exempt,
    failures: exempt ? [] : [
      'You have changes to `pnpm-lock.yaml` — `pr.yml` will hard-fail this PR with a confusing message about lockfile edits. ' +
      'To fix: run `pnpm install` locally, exclude the lockfile from your commit, push again. ' +
      'The lockfile is regenerated automatically by the refresh bot on a schedule.',
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = JSON.parse(process.env.PR_FILES ?? '[]');
  const result = checkLockfile(files, process.env.PR_AUTHOR ?? '', process.env.PR_BRANCH ?? '');
  console.log(JSON.stringify(result));
  process.exit(result.passed ? 0 : 1);
}
