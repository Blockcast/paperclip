#!/usr/bin/env bash
# BLO-68579: the lockfile is refreshed only after a manifest lands, so a PR lane's
# frozen install can fail on a diff that touched neither. Run on the pull_request
# merge commit (fetch-depth: 2). A lockfile the PR edited, beyond patch hashes, is
# checked as committed.
set -euo pipefail

# As in pr.yml: a patch hash does not say that the rest of the lockfile is current.
hashless() {
  git show "$1:pnpm-lock.yaml" |
    sed -E 's/patch_hash=[a-z0-9]+/patch_hash=/g; s/^(    hash: )[a-z0-9]+$/\1/'
}
before="$(hashless HEAD^1)"
after="$(hashless HEAD)"
if [ "$before" = "$after" ]; then
  pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile
  # Staged, so a later `git diff --exit-code pnpm-lock.yaml` compares with the refresh.
  git add pnpm-lock.yaml
fi
