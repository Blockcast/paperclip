# opencode_k8s: mount only the run's own parts of the data volume

The Job mounts a list of `subPath` entries at `workspaceMountPath`, each named
by the run's company, agent, project or execution workspace, over a pod-local
directory. The list and the reasons for it are in `src/server/data-mounts.ts`.

- **`src/server/data-mounts.ts`** (new): builds the list, refuses a workspace,
  isolation or instructions path outside it, reads instructions on the run's
  behalf only from what the pod can see, and creates the mount targets.
- **`src/server/job-manifest.ts`**: uses the list in every isolation mode and
  under a custom claim or mount path. An init container hands directories the
  kubelet created to uid 1000. HOME in shared mode is the agent's own workspace
  directory. `enableDocker` needs `PAPERCLIP_OPENCODE_K8S_ALLOW_DOCKER=true`.
- **`src/server/execute.ts`**: takes the claim and mount path only from the
  environment config, warns when the agent's config names one, and warns about a
  configured tool path that is on the volume but not in the pod.
- **`src/server/runtime-pin.ts`**: the pinned OpenCode is installed per company.
- The pod log moves to `run-logs/<company>/<agent>/isolated/opencode/`, a layout
  the server already reads and sweeps.

An external instructions bundle (`<company id>/agents/<name>`, set on the agent
itself) is mounted writable, because it is the agent's AGENT_HOME. Its company
`docs/` are read-only.
