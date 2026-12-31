# `docker/github-hooks/` — the PEN-3156 pre-push publish guard, as a file

One file, `pre-push`: the launcher git runs via `core.hooksPath` before a publish.
It is a one-line `exec` into `github-git-egress-runtime.js`, exactly the shape of
the wrappers in `../github-wrappers/`, and it is installed the same way — root-owned,
mode 0755, under `/usr/local/libexec/paperclip/`.

## Why this directory exists (PEN-4932 stage 3b)

Until now this file had no home in the repo. It was written at deploy time by a
heredoc in `deploy/helm/paperclip/templates/statefulset.yaml`, onto the shared
`paperclip-data` PVC, and every agent pod reached it through a `subPath` mount
(`ROOT_TOOLCHAIN_SUBPATHS`). That arrangement has two costs this directory retires.

**It was the last cross-agent mount.** PEN-4932 set out to remove the shared RWX
volume so that one hung `NodeUnstageVolume` could no longer brick a whole node's
agents. `.local/share/paperclip-git-hooks` was the last toolchain entry still mounted
from it.

**On the PVC it is agent-writable, and cannot be otherwise.** The chart's seed says so
itself: it runs `runAsUser: 1000` against an `fsGroup: 1000` volume, so "the chart has
no root to make it otherwise". The guard's launcher being rewritable by the very uid it
constrains is a gap the wrappers already closed for themselves in PEN-3715/PEN-3840 —
baking the file closes it here by the same mechanism, because `COPY` with no `--chown`
lands root-owned and uid 1000 cannot replace it.

It also deletes a drift class rather than documenting one. PEN-4518 cost the fleet
2h17m of publishing because the seed wrote the hook to the PVC while the Job pod saw an
overlay — the seed's success log stayed true the whole time. A file that ships in the
image either builds or does not; there is no seed-versus-visibility gap left for a mount
change to open.

## The contract

- **The body is joined by test, not by convention.** `agent-egress-path.test.mjs`
  compares this file byte-for-byte against the chart seed's heredoc. The two must agree
  for as long as both exist, which is how the staged rollout stays safe.
- **`*.md` is excluded from the `COPY`.** Everything installed from here lands 0755, so
  a doc file added later would ship executable. Same rule as `../github-wrappers/`.
- **Every other client-side hook name is a stub (not `push-to-checkout`, a receive-side hook that replaces git's own worktree update, nor `fsmonitor-watchman`, which never runs) that hands over to the repository** (BLO-69925).
  The guard injects `core.hooksPath` on every git command, so that a `git push` started by a
  program git runs (a `commit` editor, a filter, textconv, ssh) still reaches `pre-push`.
  Each stub `exec`s `paperclip-delegate <hook>`, which runs the repository's own hook of that
  name (its configured `core.hooksPath` outside the command-line scope, else
  `<git-common-dir>/hooks`) and succeeds when there is none. `pre-push` hands over the same
  way after the scan passes, from `runRepositoryPrePush` in the runtime, which re-feeds the
  stdin git gave only once. A new client-side hook name needs a stub in this directory, or
  repositories defining it stop running it.

## The runtime runs this copy

`hooksDirectory()` in `github-git-egress-runtime.ts` returns `BAKED_HOOKS_DIR`, the image path, not
the `DEFAULT_HOOKS_DIR` copy the chart seeds on the PVC. So the hook uid 1000 cannot rewrite is the
one that runs, and it ships in the same image as the code it execs. An agent image from before that
repoint (`adapterConfig.image` can pin one) still looks on the data volume path, which uid 1000
controls on either mount scope: it can rewrite the PVC copy under a broad mount, or supply its own
hook on a narrowed Job, where the path is a writable `emptyDir`.

⛔ **The presence check is what makes that safe. Do not remove it.** Git itself treats a
`core.hooksPath` holding no `pre-push` as success and publishes unscanned — silently.
`prePushHookPresent` is the only thing converting that into a refusal, and the
temptation once this file is image-resident is to read the check as redundant. It is
not: it is the control that keeps the failure loud.
