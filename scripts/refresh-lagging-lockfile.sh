#!/usr/bin/env bash
# BLO-68579: the lockfile is refreshed only after a manifest lands, so a PR lane's
# frozen install can fail on a diff that touched neither. Run on the pull_request
# merge commit (fetch-depth: 2). A lockfile the PR edited is checked as committed.
set -euo pipefail

changed="$(git diff --name-only HEAD^1 HEAD -- pnpm-lock.yaml)"
if [ -z "$changed" ]; then
  pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile
  # Staged, so a later `git diff --exit-code pnpm-lock.yaml` compares with the refresh.
  git add pnpm-lock.yaml
fi
