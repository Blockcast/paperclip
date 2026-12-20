# Shared-isolation build caches and TMPDIR back on the runtime-cache emptyDir

Files: `src/server/job-manifest.ts`, `src/server/job-manifest.test.ts`.

`resolveJobIsolation`'s runtime `shared` branch now sets
`cacheRoot: /runtime-cache` and `tmpRoot: /runtime-cache/tmp` (and labels
`storage.cache` `ephemeral`). HOME, the session root (`CLAUDE_CONFIG_DIR`) and
`prompt-cache` stay on the agent-scoped PVC root, and the narrowed data mount
from BLO-47526 is unchanged. The init step that links Chrome's
`BrowserMetrics` into `/runtime-cache` now re-points a link whose target
differs, so an existing shared home still linked to
`${root}/cache/chrome-browser-metrics` on the PVC moves too.

## Why

26a16c1cd (BLO-47526, 2026-10-19) gave shared runs agent-scoped roots under
`k8s-isolation/<co>/<agent>/agent-shared<id>/` so the data mount could narrow.
It also copied the config-isolated layout for `cache/` and `tmp/`, which put
GOCACHE, GOMODCACHE, CARGO_HOME, CARGO_TARGET_DIR, XDG_CACHE_HOME, npm, bun,
pip, Playwright and TMPDIR on the CephFS PVC. Nothing prunes that tree. Neither
BLO-47526 nor the commit asked for warm build caches. Its goal was the mount
surface, plus session persistence (BLO-47526 AC3).

On 2026-12-20 the `cephfs_data` pool hit its quota at 03:35Z, and production
DNS was down from 03:36Z to 04:47Z because the prod Traffic Router db is a
CephFS PVC. `paperclip/paperclip-data` was about 96% of the pool. It had grown
36-40 GB/day since 12-17, against 7.8 GB/day before. At 05:42:24Z the
`cache/` and `tmp/` trees under the `agent-shared*` roots held about 78 GB
(go-build, gomod and cargo-target 68.4 GB), for example cd284f1d at 26.1 GB
(cargo-target 14.4, go-build 6.1, gomod 4.8) and e6a0f265 at 23.7 GB (go-build
19.1). That is about 24 GB/day over the 3.3 days since the roots appeared at
12-16 23:18Z, and this change moves it off the PVC.

The same roots' `home/` held about 9.4 GB more (about 2.9 GB/day: clones,
`~/.mozbuild`, and the Claude transcripts BLO-47526 keeps). It stays on the PVC
and needs a follow-up.

## Choice and trade-off

This uses the per-pod emptyDir. The cache vars get the exact paths
`RUNTIME_CACHE_ENV` gave them before 26a16c1cd, and TMPDIR becomes
`/runtime-cache/tmp`. `opencode_k8s` shared mode uses the same paths for every
var except CARGO_HOME, which it leaves at `/paperclip/.cargo`. Run mode keeps
its caches on the same emptyDir, so this brings no new layout.
A bounded persistent cache was rejected for two reasons. A size-triggered wipe
at Job start is a bulk unlink of hundreds of thousands of small go-build and
cargo files on CephFS, which is MDS load and a slow start. It would also be new
code. Here the kubelet frees the emptyDir when the pod goes away.

Cost: these agents lose warm build caches between runs, as they had before
2026-10-19. A single run's caches are again bounded by the 20Gi emptyDir
`sizeLimit` and the container's ephemeral-storage limit (24Gi on live pods).
Going over either evicts the pod mid-run. `RUNTIME_CACHE_SIZE_LIMIT` is a
constant with no per-agent knob, so it is left as is. Paperclip nodes have
243-423 GiB of allocatable ephemeral storage if it needs raising later.

The cache trees already on the PVC (`k8s-isolation/*/*/agent-shared*/cache`
and `.../tmp`) are no longer written by this adapter. Reclaiming them is a
separate operation.
