# claude_k8s: require an isolation descriptor

`src/server/execute.ts` now stops a run that has no isolation descriptor when
the Job would mount a data claim (`k8s_isolation_key_invalid`). The Paperclip
server sends a descriptor with every claude_k8s run and already blocks dispatch
without one, so no run in use changes. A deployment with no data claim is
unaffected.

`src/server/job-manifest.mount-set.test.ts` pins the agent container's mounts
for the `shared`, `run` and `workspace` descriptors. It passes unchanged on the
builder before and after this commit.
