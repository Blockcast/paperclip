# paperclip

Self-hosted Paperclip AI — company orchestration platform with a single-replica StatefulSet, embedded Postgres, and PVC-backed state.

**Homepage:** <https://github.com/paperclipai/paperclip>

## TL;DR

```bash
helm install paperclip ./deploy/helm/paperclip \
  --namespace paperclip --create-namespace
```

Default install creates a single-replica StatefulSet with a 20Gi `local-path` PVC, a ClusterIP Service on port 3100, and auto-generates the `agentJwtSecret`. No Ingress is created unless you opt in.

## Quickstart

1. **Install the chart** into a dedicated namespace (`paperclip` by convention):
   ```bash
   helm install paperclip ./deploy/helm/paperclip \
     --namespace paperclip --create-namespace
   ```
2. **Wait for the pod to become Ready**:
   ```bash
   kubectl -n paperclip rollout status sts/paperclip --timeout=5m
   ```
3. **Run the first-run bootstrap** — see below.
4. **Expose the UI** via port-forward, Ingress, or cloudflared — see "Exposure".

## Bootstrap auth

Paperclip's auth is always on. After the first pod becomes Ready, create the initial admin (CEO) account by generating a one-time invite URL:

```bash
kubectl -n paperclip exec -it paperclip-0 -- \
  npx paperclipai auth bootstrap-ceo \
    --base-url https://paperclip.example.com
```

The command prints an invite link that embeds a short-lived token. Open it in a browser to complete sign-up and set an admin password. Replace `--base-url` with whatever host users will browse to — the URL printed must be reachable, or the invite link will be unusable.

Extra flags:

- `--force` — re-issue the invite even if an admin already exists (use when the previous invite expired before it was redeemed).
- `--expires-hours N` — override the invite TTL.

To log the CLI in separately (for `paperclipai` admin commands from your workstation):

```bash
paperclipai auth login --api-base https://paperclip.example.com
```

## Exposure

The chart does **not** create an Ingress by default. Pick one:

- **Ingress** (cluster-internal or LAN-only): set `ingress.enabled=true`, `ingress.className=nginx`, and configure `ingress.hosts[]`.
- **Cloudflare Tunnel** (external, via `cloudflared` running in-cluster): leave `ingress.enabled=false` and add a route in your tunnel config pointing at `http://paperclip.paperclip.svc.cluster.local:3100`. Paperclip's built-in auth gates the UI.
- **Port-forward** (ad-hoc):
  ```bash
  kubectl -n paperclip port-forward svc/paperclip 3100:3100
  ```

## Upgrading

The image is selected via `image.tag` in `values.yaml`. Set `image.digest` to pin the deployed manifest immutably; when present, it takes precedence over the tag. Two common paths:

- **Follow upstream**: every upstream master push and stable tag publishes an image (`sha-<short>` and `vYYYY.MMM.P` respectively). Point `image.tag` at whichever channel you want to track.
- **Manual**:
  ```bash
  helm upgrade paperclip ./deploy/helm/paperclip \
    --namespace paperclip \
    --set image.tag=v2026.XXX.Y
  ```

Roll back by reverting the bump commit, or:

```bash
helm rollback paperclip <REVISION>
```

The PVC is untouched on rollback — data persists across image versions.

## Backup & restore

### Hourly pg_dump (built-in)

Paperclip writes hourly SQL dumps to `/paperclip/instances/<instanceId>/data/backups/` with 30-day retention. No configuration needed.

### On-demand dump

```bash
kubectl -n paperclip exec paperclip-0 -- npx paperclipai db:backup
```

### Full instance tar

```bash
kubectl -n paperclip exec paperclip-0 -- \
  tar czf - --exclude=data/backups -C /paperclip instances/default \
  > paperclip-instance.tgz
```

### Restore onto a fresh PVC

1. Install the chart with an empty PVC.
2. Scale the StatefulSet to 0:
   ```bash
   kubectl -n paperclip scale sts paperclip --replicas=0
   ```
3. Mount the PVC from a debug pod and extract the tar into `/paperclip/`:
   ```bash
   kubectl -n paperclip run seed --rm -i --tty --image=alpine \
     --overrides='{"spec":{"containers":[{"name":"seed","image":"alpine","stdin":true,"tty":true,"volumeMounts":[{"name":"data","mountPath":"/paperclip"}]}],"volumes":[{"name":"data","persistentVolumeClaim":{"claimName":"data-paperclip-0"}}]}}'
   # Inside: apk add --no-cache tar; tar xzf /path/to/paperclip-instance.tgz -C /paperclip
   # Then: chown -R 1000:1000 /paperclip; chmod 0600 /paperclip/instances/default/secrets/master.key
   ```
4. Scale back to 1. Paperclip detects existing data and skips DB init.

## Maintainers

| Name | Email | Url |
| ---- | ------ | --- |
| Nuno Ferro | <mail@nunoferro.com> |  |

## Source Code

* <https://github.com/paperclipai/paperclip>

## Values

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| affinity | object | `{}` | Affinity rules. |
| api | object | `{"approvalPlanSha256":"","enabled":false,"maxSurge":1,"maxUnavailable":0,"replicas":2,"spreadAcrossNodes":true}` | HA API tier — splits the single-pod StatefulSet into a multi-replica HTTP API Deployment plus a singleton worker StatefulSet. When enabled, the workers tier owns the heartbeat scheduler + plugin workers + Linear tunnel + database backup; the API tier serves HTTP traffic only with `PAPERCLIP_NODE_ROLE=api` (so plugin operations 503 cleanly on it). See server/src/services/plugin-worker-manager-stub.ts. |
| api.approvalPlanSha256 | string | `""` | Approval plan marker (BLO-20733), stamped onto the API pod template as `paperclip.blockcast.net/approval-plan-sha256`. 64 lowercase hex, or empty to render no annotation (the default -- local and non-Blockcast deploys do not go through the admission approval channel).  Set ONLY by the release job, and never by hand: the value is the SHA-256 of the canonical rendered Deployment with this annotation removed, so it can only be obtained by rendering the chart unstamped first. A hand-set value makes `approve-paperclip-api-digest.sh` refuse the plan. |
| api.enabled | bool | `false` | Enable the API/worker split. When `false` (default) the chart behaves like the single-replica StatefulSet that ships with upstream paperclip — no migration impact for existing deploys. |
| api.maxSurge | int | `1` | Rolling update budget for the API Deployment. `maxSurge: 1` + `maxUnavailable: 0` gives zero-downtime rolls for HTTP traffic. |
| api.replicas | int | `2` | Number of API tier replicas. 2+ is the point of the split. Each replica runs `PAPERCLIP_NODE_ROLE=api`, no plugin workers, no scheduler. |
| api.spreadAcrossNodes | bool | `true` | Spread API replicas across nodes: a hard `topologySpreadConstraints` (maxSkew 1, minDomains 2, whenUnsatisfiable DoNotSchedule) plus a soft podAntiAffinity preference. The hard constraint requires at least 2 Ready nodes matching `nodeSelector`; with only one, a second replica sits `Pending` rather than co-locating with the first (BLO-20901 — a `false` setting here, or a `nodeSelector`/`nodeAffinity` narrowed to fewer than 2 eligible nodes, reintroduces the single-node-outage blast radius this exists to prevent). |
| env | object | `{"extra":[],"host":"0.0.0.0","instanceId":"default","port":3100,"serveUi":true}` | Paperclip runtime environment. |
| env.extra | list | `[]` | Extra environment variables merged verbatim into the container spec. Example: `[{name: NODE_OPTIONS, value: --max-old-space-size=3072}]`. |
| env.host | string | `"0.0.0.0"` | Bind address. |
| env.instanceId | string | `"default"` | Paperclip instance identifier. Directory under `/paperclip/instances/` is named after this. |
| env.port | int | `3100` | HTTP port inside the container (must match `service.port`). |
| env.serveUi | bool | `true` | Serve the bundled web UI alongside the API. |
| extraVolumeMounts | list | `[]` | Additional volumeMounts for the main `paperclip` container. Pair with `extraVolumes`; each entry must reference a name declared there. Example:   extraVolumeMounts:     - name: plugin-service-key       mountPath: /var/run/plugin-service-keys       readOnly: true |
| extraVolumes | list | `[]` | Additional pod-level volumes. Used to mount Secrets/ConfigMaps that plugins or runtime helpers read from disk (for example Authbot service keys). Example:   extraVolumes:     - name: plugin-service-key       secret:         secretName: plugin-service-keys         defaultMode: 0444 |
| fullnameOverride | string | `""` | Override the full name used as the prefix for every resource. |
| githubApp | object | `{"appIdKey":"app_id","enabled":false,"installationIdKey":"installation_id","prReviewGateStatusContext":"","privateKeyKey":"private_key.pem","reviewGateCaptureEnabled":false,"reviewGateEnabled":false,"reviewGateExpectedAppId":"","reviewGateExpectedInstallationId":"","reviewGateRepositories":[],"reviewerBotLogin":"","secretName":"paperclip-github-app-creds"}` | GitHub App creds for server-side installation-token minting. Lets the API authoritatively verify (via the GitHub API) that a PR-review run actually left a review/comment before completing it (BLO-10448). Deployments that run the PR reviewer must enable this; missing credentials warn at API startup and fail review completion closed. Disabled by default for deployments that do not use the reviewer workflow. |
| githubApp.appIdKey | string | `"app_id"` | Secret keys (override only if your secret uses different key names). |
| githubApp.enabled | bool | `false` | Mount the GitHub App creds into the API env and enable GitHub-verified PR-review evidence. |
| githubApp.prReviewGateStatusContext | string | `""` | Commit-status context to FAIL when a PR-review run exhausts its automatic retries (e.g. "review/ally-complete"). A required status that is never posted reads as "Expected — waiting for status" forever, so an exhausted reviewer chain silently wedges the PR. Empty (default) -> the server posts no status. Requires the App to hold `statuses: write` on the target repos. |
| githubApp.reviewGateCaptureEnabled | bool | `false` | Durably capture signed review-gate webhooks without processing them. Roll this out to every API replica before enabling authority. |
| githubApp.reviewGateEnabled | bool | `false` | Process captured review-gate deliveries and dispatch reconciliation. Requires capture; the Blockcast release workflow also proves the live capture rollout completed before promotion. |
| githubApp.reviewGateExpectedAppId | string | `""` | GitHub App identity allowed to produce the protected review-gate status. |
| githubApp.reviewGateExpectedInstallationId | string | `""` | Installation identity allowed to produce the protected review-gate status. |
| githubApp.reviewGateRepositories | list | `[]` | Repositories whose signed webhook deliveries drive review-gate revocation and reconciliation. |
| githubApp.reviewerBotLogin | string | `""` | GitHub App login used to filter reviews/comments. Must be `<slug>[bot]` or `app/<slug>`; bare user logins are rejected. Empty -> server default ("allyblockcast[bot]"). |
| githubApp.secretName | string | `"paperclip-github-app-creds"` | Name of the pre-existing Secret holding the App creds. |
| image | object | `{"digest":"","pullPolicy":"IfNotPresent","repository":"ghcr.io/paperclipai/paperclip","tag":"latest"}` | Container image settings. |
| image.digest | string | `""` | Image manifest digest. When set, this takes precedence over `tag` and pins the deployed artifact immutably. |
| image.pullPolicy | string | `"IfNotPresent"` | Image pull policy. |
| image.repository | string | `"ghcr.io/paperclipai/paperclip"` | Image repository. Upstream publishes to `ghcr.io/paperclipai/paperclip` on every master push and stable tag. |
| image.tag | string | `"latest"` | Image tag. Override to a specific stable release (e.g. `v2026.416.0`) or pin to a `sha-<commit>` tag. |
| imagePullSecrets | list | `[]` | Image pull secrets. Only needed if the GHCR package is private. Example: `[{name: ghcr-pull}]`. |
| ingress | object | `{"annotations":{},"className":"nginx","enabled":false,"hosts":[{"host":"paperclip.example.com","paths":[{"path":"/","pathType":"Prefix"}]}],"tls":[]}` | Optional Ingress. Leave disabled if fronting via cloudflared only. |
| ingress.annotations | object | `{}` | Annotations on the Ingress (e.g. cert-manager, rate limits). |
| ingress.className | string | `"nginx"` | Ingress class name. `nginx` matches the cluster's ingress-nginx install. |
| ingress.enabled | bool | `false` | Enable an Ingress resource. |
| ingress.hosts | list | single host at `paperclip.example.com` serving `/`. | Hosts and paths served by the Ingress. |
| ingress.tls | list | `[]` | TLS configuration. Leave empty to serve HTTP only. Example: `[{hosts: [paperclip.example.com], secretName: paperclip-tls}]`. |
| nameOverride | string | `""` | Override the chart name used in resource names. |
| networkPolicy | object | `{"allowFromNamespaces":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"ingress-nginx"}}},{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"cloudflare"}}}],"enabled":true}` | Ingress NetworkPolicy restricting which namespaces may reach the pod. |
| networkPolicy.allowFromNamespaces | list | `ingress-nginx` and `cloudflare` namespaces. | Namespaces whose pods may reach the Paperclip service port. Add an entry for the release namespace if you need same-namespace traffic (e.g. Prometheus scrape, debug pods). |
| networkPolicy.enabled | bool | `true` | Create a NetworkPolicy. Defaults to allowing from `ingress-nginx` and `cloudflare` namespaces only — **same-namespace pods (sidecars, scrapers, `kubectl debug` pods) are also blocked**, so extend `allowFromNamespaces` or disable the policy for any in-cluster tooling that needs to reach the service. |
| nodeSelector | object | `{}` | Node selector. |
| pdb | object | `{"enabled":true,"maxUnavailable":1}` | PodDisruptionBudget. Uses `maxUnavailable` rather than `minAvailable` so node drains and cluster upgrades remain possible on the single-replica StatefulSet (a `minAvailable: 1` budget would block every voluntary eviction). |
| pdb.enabled | bool | `true` | Create a PodDisruptionBudget. |
| pdb.maxUnavailable | int | `1` | Maximum number of pods that may be unavailable during voluntary disruptions. `1` lets a single-replica StatefulSet be drained. |
| persistence | object | `{"accessMode":"ReadWriteOnce","enabled":true,"existingClaim":"","mountPath":"/paperclip","size":"20Gi","storageClassName":"local-path"}` | Persistent volume settings for `/paperclip`. |
| persistence.accessMode | string | `"ReadWriteOnce"` | Access mode for the PVC. ReadWriteOnce is correct for the single-replica StatefulSet. |
| persistence.enabled | bool | `true` | Whether to create a PVC for `/paperclip`. Required for any real use — disabling loses all state on pod restart. |
| persistence.existingClaim | string | `""` | Use a pre-created PVC by name instead of `volumeClaimTemplates`. Required for ReadWriteMany migrations where the StatefulSet's immutable volumeClaimTemplates lock-in must be avoided. When set, `storageClassName`, `accessMode`, and `size` are ignored — the PVC must already exist in the release namespace. |
| persistence.mountPath | string | `"/paperclip"` | Mount path inside the container. Paperclip's `PAPERCLIP_HOME` defaults to `/paperclip`; keep these aligned. |
| persistence.size | string | `"20Gi"` | PVC size. Sized for live state + ~30 days of hourly pg_dumps. |
| persistence.storageClassName | string | `"local-path"` | StorageClass for the PVC. `local-path` on the Talos cluster; set to empty string to use the cluster default. |
| pod | object | `{"annotations":{},"containerSecurityContext":{"runAsGroup":1000,"runAsNonRoot":true,"runAsUser":1000},"labels":{},"securityContext":{"fsGroup":1000,"fsGroupChangePolicy":"OnRootMismatch"},"shareProcessNamespace":true,"terminationGracePeriodSeconds":120}` | Pod spec knobs. |
| pod.annotations | object | `{}` | Extra annotations on the pod template. |
| pod.containerSecurityContext | object | `{runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true}`. | Container-level security context. |
| pod.labels | object | `{}` | Extra labels on the pod template. |
| pod.securityContext | object | `{fsGroup: 1000, fsGroupChangePolicy: OnRootMismatch}`. | Pod-level security context. |
| pod.shareProcessNamespace | bool | `true` | Share the process namespace so tini (pid 1) reaps orphaned child processes spawned by Claude agents. |
| pod.terminationGracePeriodSeconds | int | `120` | Seconds the kubelet waits between SIGTERM and SIGKILL. Must cover the preStop sleep (5s) plus the server's full graceful-drain sequence: SSE drain (bounded 25s), server.close, telemetry/OTel flushes, and Linear tunnel teardown. The k8s default of 30s truncated that drain on every rollout (BLO-12563). |
| priorityClassName | string | `""` | Priority class name. |
| probes | object | `{"liveness":{"failureThreshold":3,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/livez","port":"http"},"initialDelaySeconds":60,"periodSeconds":30,"timeoutSeconds":5},"readiness":{"failureThreshold":3,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/api/health","port":"http"},"initialDelaySeconds":15,"periodSeconds":20,"timeoutSeconds":20},"startup":{"failureThreshold":30,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/healthz","port":"http"},"periodSeconds":10}}` | API tier probe configuration. Each probe carries an explicit `Host: 127.0.0.1:3100` header — Paperclip's hostname allowlist always accepts loopback (see server/src/middleware/private-hostname-guard.ts), while the pod-IP Host header kubelet would otherwise send is rejected. `/healthz` and `/livez` are mounted ahead of that guard and do not need it; `/api/health` is behind it and does.  BLO-28615 — the API tier now carries the same three-way split the worker StatefulSet got in BLO-35948 and BLO-40591. All three API probes used to target `/healthz`, which answers exactly one question — "can the event loop service a request right now" — from upstream of the hostname guard, actorMiddleware and the whole `/api` router. Three distinct failure modes were therefore invisible to Kubernetes on this tier: a dead connection pool, an `/api` pipeline accepting requests and completing none, and (until BLO-32164 declared a real handler) the probe being answered by the SPA catch-all rather than by anything that attests health. |
| probes.liveness | object | `{"failureThreshold":3,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/livez","port":"http"},"initialDelaySeconds":60,"periodSeconds":30,"timeoutSeconds":5}` | Liveness probe.  BLO-28615 — why this targets `/livez` and not `/healthz`, mirroring the worker change in BLO-40591. On 2026-10-05 `/api/*` served zero bytes for ~29 minutes while a `/healthz` probe passed every time: `restartCount` was 0 before and after and the outage had no upper bound, it happened to self-clear. `/healthz` answers from upstream of everything that can wedge and is structurally unable to report this. `/livez` is the same dependency-free shape — no query, no disk, synchronous, mounted ahead of logging and auth — plus one in-memory test: have `/api` requests been arriving with nothing completing for 180s.  Deliberately NOT `/api/health`. A query on the liveness path imports pool latency into a kill decision, and restarting a pod does not repair a downstream outage — it converts one DB blip into a rolling crash loop across every replica at once. The `/livez` detector keys on completions rather than latency precisely so the saturation regime (slow but completing; measured 13.19s on 2026-09-10) stays green.  timeoutSeconds=5 (k8s default is 1) — under load the event loop can hold an in-memory handler past 1s (e.g. during a fs-write batch under contention with ccrotate-auth-bot's pool sweep). Observed 2026-05-09 ~04:55Z: kubelet flagged "Killing — failed liveness probe" but the process recovered before the kill landed. See values.blockcast.yaml, which raises this further for a steal-prone hypervisor (BLO-32054).  Rollback, during an incident: `helm upgrade --set probes.liveness.httpGet.path=/healthz`. Nothing else has to move. A committed revert of this file also needs the `/livez` assertion in deploy/helm/paperclip/tests/probes.test.mjs, which pins the path. |
| probes.readiness | object | `{"failureThreshold":3,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/api/health","port":"http"},"initialDelaySeconds":15,"periodSeconds":20,"timeoutSeconds":20}` | Readiness probe.  BLO-28615 — why this targets `/api/health` and not `/healthz`. This is the only probe on the tier that exercises a dependency. `/api/health` runs `SELECT 1` through the pool (plus, in authenticated mode, the bootstrap role count) inside one guard and answers 503 if any of them throws (`server/src/routes/health.ts`). On `/healthz` a replica with a dead pool stays Ready and keeps receiving traffic it cannot serve — the API-tier instance of the 2026-09-24 worker wedge, where the pod read 1/1 Ready for 2h15m with no Kubernetes signal at all.  Tolerances are derived, not inherited from the `/healthz` settings this replaces. BLO-31945's rule is that a timeout below the endpoint's own tail is a false-positive generator rather than a sensitivity knob, and `/api/health` has a much longer tail than `/healthz`: measured 2026-09-10 under pool saturation it took 13.19s while `/healthz` answered in 6ms in the same second. timeoutSeconds is therefore 20 (~1.5x that worst recorded non-wedge sample) and periodSeconds follows it so a probe cannot outlast its own period. The previous 5s/10s would have failed on a merely saturated pool. Time to NotReady, stated derivably rather than as `3 x period`: probes fire at t=0/20/40 and each times out 20s in, so the third consecutive failure is observed at t=60s plus endpoint propagation.  The cost, recorded rather than left implicit: the database is a SHARED dependency, so unlike an event-loop stall this failure is CORRELATED across replicas. A genuinely unreachable pool takes every API replica NotReady together, which empties the Service rather than shedding to a healthy peer, and the ingress then 502s even the requests that need no database (the UI shell, static assets). That is accepted because in that state the product is down either way and failing fast is the more useful signal, but it is the reason the 20s timeout is load-bearing: it is what separates "pool is dead" from "pool is slow", and only the first should ever empty the Service. `failureThreshold: 3` requires three *consecutive* failures for the same reason. `deploy/helm/paperclip/tests/probes.test.mjs` pins both so neither can be tightened back.  Note `bootstrapStatus: bootstrap_pending` answers 200, not 503, and that is deliberate: a fresh instance has no instance_admin until someone accepts the bootstrap invite through the UI, so 503ing here would make the tier permanently NotReady and unreachable exactly when it must be reached. Only a thrown query — the case a restart or a failover can actually resolve — takes the pod out of rotation.  One coupling, which is why the timeout is 20s and not the 15s the tail alone would justify: moving liveness to `/livez` in the same change makes this probe an input to that detector, because the detector counts completed `/api` responses and this is now `/api` traffic. kubelet abandons a probe at its timeout, which the detector reads as an arrival with no completion — so an `/api/health` held above this value for the detector's 180s window would restart the pod rather than merely de-register it. 20s is the same margin the worker carries.  That window is not only the saturation case. An unreachable pool fails on the driver's 30s `connect_timeout`, and a wedged one on the role's 30s `statement_timeout` — both longer than this timeout, so a *dead* database would reach that restart loop by the ordinary path, on every replica at once, not as an edge case. What closes it is in the handler, not here: HEALTH_PROBE_DEADLINE_MS bounds the dependency work at 17s so the probe always completes, and a completed 503 keeps the detector green while readiness does its job. Raising that constant above this timeout re-opens it; lowering it below the 13.19s saturation tail makes the deadline, not this timeout, the effective readiness threshold. See server/src/routes/health.ts and server/src/services/api-pipeline-liveness.ts. |
| probes.startup | object | `{"failureThreshold":30,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/healthz","port":"http"},"periodSeconds":10}` | Startup probe. Long timeout tolerates first-run DB init + 45 migrations. Stays on the dependency-free `/healthz` (BLO-28615): this probe gates when readiness and liveness begin, and pointing it at `/api/health` would make a pod that is still migrating fail to start rather than start NotReady. |
| prometheusRule | object | `{"additionalGroups":[],"agentJobNameRegex":"ac-.*","backoffLimitExceededFor":"2m","backoffLimitExceededWindow":"5m","enabled":false,"githubDeliveryDeadLetterFor":"5m","githubDeliveryDeadLetterWindow":"30m","githubDeliverySuppressionFor":"5m","githubDeliverySuppressionOutageCauses":"heartbeat.scheduling_suppressed|dispatch_rejected|other","githubDeliverySuppressionWindow":"30m","labels":{},"namespace":"","processLostElevatedFor":"10m","processLostLivenessNullWindowCount":5,"processLostPageFor":"2h","processLostPagePerDay":40,"processLostSignalBlindFor":"15m","processLostWarnPerDay":20,"unschedulableFor":"15m","unschedulablePodThreshold":0,"wakeTerminalFailedAgeSeconds":1800,"wakeTerminalFailedFor":"5m","wakeTerminalFailedRunbookUrl":"https://github.com/Blockcast/paperclip/blob/master/runbooks/agent-wakeup-terminal-failed.md","zeroTokenFor":"2m","zeroTokenStreakThreshold":3}` | Prometheus Operator rules for Paperclip runtime health. Requires the `monitoring.coreos.com/v1` CRDs and the ServiceMonitor scrape above. Disabled by default so the chart still installs on clusters without the operator. |
| prometheusRule.additionalGroups | list | `[]` | Additional PrometheusRule groups appended verbatim. |
| prometheusRule.agentJobNameRegex | string | `"ac-.*"` | Regex for Kubernetes Job names owned by Paperclip agents. |
| prometheusRule.backoffLimitExceededFor | string | `"2m"` | How long the BackoffLimitExceeded rate condition must persist before firing. |
| prometheusRule.backoffLimitExceededWindow | string | `"5m"` | Rate window for BackoffLimitExceeded Job failures. |
| prometheusRule.enabled | bool | `false` | Create a PrometheusRule with Paperclip runtime alerts. |
| prometheusRule.githubDeliveryDeadLetterFor | string | `"5m"` | How long a non-zero dead-letter rate must persist before firing. Kept short: a dead-lettered delivery is already terminal, so there is nothing to self-resolve. |
| prometheusRule.githubDeliveryDeadLetterWindow | string | `"30m"` | Rolling window for the GitHub review-request dead-letter rate (BLO-18859). Any dead-lettered delivery in this window fires; the counter is flat at zero in steady state. |
| prometheusRule.githubDeliverySuppressionFor | string | `"5m"` | How long outage-like suppression must persist before firing. Same reasoning as the dead-letter alert: suppression is terminal, nothing self-resolves. |
| prometheusRule.githubDeliverySuppressionOutageCauses | string | `"heartbeat.scheduling_suppressed|dispatch_rejected|other"` | Prometheus regex of suppression causes that mean an outage rather than a deliberate decline (BLO-18859). Expected policy declines (company.inactive, heartbeat.cooldown.active, heartbeat.disabled, heartbeat.wakeOnDemand.disabled, budget.blocked, agent.not_invokable, heartbeat.worktree_execution_cutoff, issue_tree_hold_active) are excluded so they never page. `other` is included: it is the bucket for a skip reason missing from KNOWN_GITHUB_SUPPRESSION_CAUSES, and an untriaged cause is not a known-good decline. |
| prometheusRule.githubDeliverySuppressionWindow | string | `"30m"` | Rolling window for outage-like terminal suppression of GitHub review-request wakes (BLO-18859). |
| prometheusRule.labels | object | `{}` | Extra labels so a Prometheus `ruleSelector` can adopt it (e.g. `{release: kube-prometheus-stack}`). |
| prometheusRule.namespace | string | `""` | Namespace for the PrometheusRule. Empty renders it into the release namespace. |
| prometheusRule.scheduledRetryParkHorizonFor | string | `"5m"` | Scrape-flap tolerance for the scheduled-retry park-horizon alert (BLO-25036). |
| prometheusRule.scheduledRetryParkHorizonRefreshFailureFor | string | `"5m"` | Alert hold for failed scheduled-retry park-horizon metric refreshes (BLO-25036). |
| prometheusRule.scheduledRetryParkHorizonRunbookUrl | string | `"https://github.com/Blockcast/paperclip/blob/master/runbooks/queued-run-stranded.md#scheduled-retry-park-horizon-blo-25036"` | Runbook URL for scheduled-retry park-horizon and freshness alerts. |
| prometheusRule.scheduledRetryParkHorizonBackstopSeconds | int | `86400` | Backstop park-horizon ceiling for scheduled_retry reasons with no per-class writer constant (BLO-25036/BLO-31174). Classes that clamp explicitly carry their own constants inline in the alert expression; the superseded flat `5400` was measured 100% false positive. |
| prometheusRule.processLostElevatedFor | string | `"10m"` | How long the elevated process_lost daily count must persist before warning. |
| prometheusRule.processLostLivenessNullWindowCount | int | `5` | Warn when the reaper gets more than this many null kube Job-status lists in 15m (blind-to-kube denominator guard: a low process_lost count is untrustworthy while this fires). |
| prometheusRule.processLostPageFor | string | `"2h"` | How long the high process_lost daily count must be sustained before paging. |
| prometheusRule.processLostPagePerDay | int | `40` | Page when process_lost reaps exceed this many per rolling 24h. |
| prometheusRule.processLostSignalBlindFor | string | `"15m"` | How long the reaper-blind-to-kube condition must persist before warning. |
| prometheusRule.processLostWarnPerDay | int | `20` | Warn when process_lost reaps exceed this many per rolling 24h (BLO-16184 numerator). |
| prometheusRule.unschedulableFor | string | `"15m"` | How long agent pods must stay Unschedulable before warning (transient blips self-resolve; this catches sustained starvation). |
| prometheusRule.unschedulablePodThreshold | int | `0` | Warn when more than this many ac-* agent pods are Unschedulable for unschedulableFor (node-pool scheduling starvation, BLO-16224). Reuses agentJobNameRegex to match agent pods. |
| prometheusRule.wakeTerminalFailedAgeSeconds | int | `1800` | How long a pr_review-scoped agent_wakeup_requests row may sit in terminal status='failed' before firing (BLO-20255). Expressed in SECONDS and compared against paperclip_agent_wakeup_terminal_failed_oldest_age_seconds, which carries the real per-row age. It is deliberately NOT a Prometheus `for:` duration: `for:` measures how long the alert EXPRESSION has been continuously true, so with a summed count two short failures overlapping by one scrape keep the expression true and page for a row seconds old. Retry safety does NOT depend on this value: a scheduled retry writes its successor wake ("queued") and successor run ("scheduled_retry") inside the scheduling transaction, so a row the BLO-18030 bounded retry re-queues clears the gauge immediately via the successor exclusion — at every step of BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS, including the 30m and 2h ones. Set past the 45m HARD_STALE window purely so the alert cannot fire on a row still inside its natural lifecycle. |
| prometheusRule.wakeTerminalFailedFor | string | `"5m"` | Scrape-flap tolerance only (BLO-20255). The ageing lives in wakeTerminalFailedAgeSeconds above; this just requires the threshold to hold across a couple of scrapes so a single bad scrape cannot page. |
| prometheusRule.wakeTerminalFailedRunbookUrl | string | `"https://github.com/Blockcast/paperclip/blob/master/runbooks/agent-wakeup-terminal-failed.md"` | Runbook for the terminal-failed wake alert, linked from its annotation. |
| prometheusRule.zeroTokenFor | string | `"2m"` | How long the zero-token streak condition must persist before firing. |
| prometheusRule.zeroTokenStreakThreshold | int | `3` | Alert when an agent has at least this many consecutive terminal runs with zero token usage. |
| rbac | object | `{"create":false,"k8sAdaptersRole":{"create":true,"resourcePolicy":""}}` | Namespace-scoped RBAC for the k8s-Job adapters. When `rbac.create: true` (and `k8sAdaptersRole.create` is not false), the chart renders a Role + RoleBinding granting the SA permission to manage Jobs/Pods/Secrets/PVCs in this namespace, plus a ClusterRole + ClusterRoleBinding for SelfSubjectAccessReview (used by both adapters' install-time self-test). Only enable in tandem with `serviceAccount.automountToken: true`. |
| rbac.create | bool | `false` | Render Role/RoleBinding/ClusterRole/ClusterRoleBinding for the k8s-Job adapters. |
| rbac.k8sAdaptersRole.create | bool | `true` | Render the `<release>-k8s-adapters` Role + RoleBinding (only when `rbac.create` is also true). Set false when an identity that cannot satisfy RBAC escalation prevention (e.g. a scoped CI deploy SA) runs `helm upgrade` and that pair is owned out-of-band (BLO-21598). The cluster-scoped SSAR ClusterRole/Binding still follow `rbac.create` alone. |
| rbac.k8sAdaptersRole.resourcePolicy | string | `""` | Sets `helm.sh/resource-policy` on the Role + RoleBinding (e.g. `keep`). Roll out `keep` in one release BEFORE setting `create: false`: Helm reads the policy from the previous release's manifest, so flipping `create` first deletes the live Role and the app loses its Job adapters. |
| resources | object | requests `500m/1Gi`, limits `2/4Gi`. | Container resource requests/limits. |
| runtimeCache | object | `{"enabled":true,"mountPath":"/runtime-cache","sizeLimit":"20Gi"}` | Pod-local cache storage for regenerable build/package/browser downloads. Keep durable identity/config state on `persistence.mountPath`; this emptyDir is safe to discard on pod restart. Rollback: set `enabled: false`, run a Helm upgrade, and restart affected Paperclip pods/jobs so they fall back to image/default cache paths. |
| runtimeCache.enabled | bool | `true` | Mount an emptyDir cache volume and point common cache env vars at it. |
| runtimeCache.mountPath | string | `"/runtime-cache"` | Mount path for the cache emptyDir. |
| runtimeCache.sizeLimit | string | `"20Gi"` | Optional emptyDir size limit. Set to empty string for no explicit limit. |
| runtimeConfig | object | `{"enabled":true,"mountPath":"/runtime-config","sizeLimit":"10Gi"}` | Pod-local XDG config storage for browser profile/config directories such as `google-chrome*`. Durable Paperclip identity/config remains on `persistence.mountPath`; this volume is intentionally ephemeral now that browser session source-of-truth is owned by authbot. Rollback: set `enabled: false`, run a Helm upgrade, and restart affected Paperclip pods/jobs so XDG_CONFIG_HOME falls back to the process default. |
| runtimeConfig.enabled | bool | `true` | Mount an emptyDir config volume and point XDG_CONFIG_HOME at it. |
| runtimeConfig.mountPath | string | `"/runtime-config"` | Mount path for the config emptyDir. |
| runtimeConfig.sizeLimit | string | `"10Gi"` | Optional emptyDir size limit. Set to empty string for no explicit limit. |
| secret | object | `{"agentJwtSecret":"","existingSecret":"","masterKey":""}` | Secret containing `agentJwtSecret` and optional `masterKey` seed. |
| secret.agentJwtSecret | string | `""` | JWT secret for the Paperclip agent. Only used when `existingSecret` is empty — avoid under GitOps (non-deterministic render). |
| secret.masterKey | string | `""` | Base64-encoded master key to seed `/paperclip/instances/<instanceId>/secrets/master.key` on first boot. Ignored if the file already exists on the PVC. Only used when `existingSecret` is empty. Leave empty to let Paperclip generate its own on first run. |
| service | object | `{"port":3100,"type":"ClusterIP"}` | Kubernetes Service exposing the HTTP UI/API. |
| service.port | int | `3100` | Service port. Must match `env.port`. |
| service.type | string | `"ClusterIP"` | Service type. Keep `ClusterIP`; cloudflared or Ingress handle external exposure. |
| serviceAccount | object | `{"annotations":{},"automountToken":false,"create":true,"name":""}` | Dedicated ServiceAccount for the pod. |
| serviceAccount.annotations | object | `{}` | Annotations on the ServiceAccount. |
| serviceAccount.automountToken | bool | `false` | Mount the SA token into the pod. Required when `rbac.create` is true so the k8s-Job adapters (paperclip-adapter-claude-k8s / -opencode-k8s) can authenticate to the K8s API. Default false to preserve the legacy posture. |
| serviceAccount.create | bool | `true` | Create a dedicated ServiceAccount. |
| serviceAccount.name | string | `""` | Name override. Defaults to the full release name when empty. |
| serviceMonitor | object | `{"enabled":false,"interval":"30s","labels":{},"namespace":"","path":"/metrics","scrapeAllowFromNamespaces":[],"scrapeTimeout":"10s"}` | Prometheus Operator ServiceMonitor for scraping the control-plane `/metrics` endpoint (BLO-8328). Requires the `monitoring.coreos.com/v1` CRDs (Prometheus Operator / kube-prometheus-stack). Disabled by default so the chart still installs on clusters without the operator. Enabling this also opens the NetworkPolicy scrape path when `scrapeAllowFromNamespaces` is set. |
| serviceMonitor.enabled | bool | `false` | Create a ServiceMonitor. Leave false on clusters without the Prometheus Operator CRDs. |
| serviceMonitor.interval | string | `"30s"` | Scrape interval. |
| serviceMonitor.labels | object | `{}` | Extra labels so a Prometheus `serviceMonitorSelector` can adopt it (e.g. `{release: kube-prometheus-stack}`). |
| serviceMonitor.namespace | string | `""` | Namespace for the ServiceMonitor. Empty renders it into the release namespace. |
| serviceMonitor.path | string | `"/metrics"` | Scrape path. Matches the control-plane `/metrics` route. |
| serviceMonitor.scrapeAllowFromNamespaces | list | `[]` | Namespaces of the Prometheus pods that scrape this Service. Appended to the NetworkPolicy ingress `from` (when `networkPolicy.enabled`) so scrapes are not blocked. Same shape as `networkPolicy.allowFromNamespaces`. Example: `[{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: monitoring}}}]`. |
| serviceMonitor.scrapeTimeout | string | `"10s"` | Per-scrape timeout. Must be `<=` `interval`. |
| tolerations | list | `[]` | Tolerations. |
| workerProbes | object | `{"liveness":{"failureThreshold":6,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/livez","port":"http"},"initialDelaySeconds":30,"periodSeconds":30,"timeoutSeconds":10},"readiness":{"failureThreshold":3,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/api/health","port":"http"},"initialDelaySeconds":5,"periodSeconds":20,"timeoutSeconds":20},"startup":{"failureThreshold":30,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/healthz","port":"http"},"periodSeconds":10,"timeoutSeconds":5}}` | Worker StatefulSet probe configuration. The worker serves the same `/healthz` endpoint as the API tier; probing HTTP prevents Kubernetes from routing API-to-worker requests before the worker is actually listening. |
| workerProbes.liveness | object | `{"failureThreshold":6,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/livez","port":"http"},"initialDelaySeconds":30,"periodSeconds":30,"timeoutSeconds":10}` | Worker liveness probe.  BLO-19722 — why this is deliberately laxer than `probes.liveness` above.  What `/healthz` actually measures: "is the event loop able to service a request right now", and nothing else. It says nothing about database or heartbeat health, and that is deliberate — see below.  BLO-32164 update (2026-09-10). This used to read "nothing declares this route": the request fell through to the SPA catch-all, which answered 200 with the UI shell after a synchronous `readFileSync` of index.html. There is now an explicit handler (`app.get("/healthz")`, mounted beside /metrics ahead of httpLogger, the hostname guard and actorMiddleware). The measured semantics are unchanged; what changed is that the probe no longer does blocking disk I/O on the path it is timing, no longer depends on the UI existing, and no longer needs the `Host: 127.0.0.1:3100` header to clear the private-hostname allowlist. `server/src/__tests__/healthz-probe-route.test.ts` pins the route against the probe paths in this file so the two cannot drift apart again.  The "latent landmine" previously recorded here — a build serving no `ui-dist` skips the catch-all, so every probe 404s and CrashLoops the worker for a reason unrelated to its health — is closed by that handler.  At the previous `timeoutSeconds: 5 / periodSeconds: 30 / failureThreshold: 3` a ~90s event-loop stall was enough for kubelet to kill the pod. That is not theoretical: on 2026-07-31 `Liveness probe failed: context deadline exceeded` on `paperclip-0` was followed ~5s later by every active `agent-opencode-*` pod dying with it. A busy heartbeat pass is not a wedged process, but this probe could not tell them apart.  The asymmetry with the API tier is the point. An API replica is stateless and horizontally scaled, so killing one early is cheap. The worker is a singleton supervising every in-flight agent run, so a false kill orphans all of them — the exact failure this issue exists to stop. We therefore buy stall tolerance at the cost of slower detection of a true wedge: 6 × 30s ≈ 180s before a kill, versus ~90s previously.  Still not fixed, and now the dominant remaining cause: making `/healthz` un-blockable. Node runs our request handling on one thread, so any in-process endpoint is blocked by whatever blocks the loop; a genuinely independent health responder needs a worker thread (or a sidecar). The explicit handler removes the probe's *own* blocking work but cannot protect it from someone else's. Measured 2026-09-10 on `paperclip-0`: `exitCode: 137` at 08:09:25Z with memory steady at ~3 GiB against a 10 GiB limit (OOM excluded), i.e. a liveness kill at 6 × 30s — the widened threshold above bought time but did not remove the cause. Tracking as BLO-32164 (a); the stall's own mechanism is BLO-32668.  Do NOT add a database check to this probe. BLO-32164 originally proposed exactly that; measured 2026-09-10, `/api/health` took 13.19s under pool saturation while `/healthz` answered in 6ms in the same second. A query here would import that stall onto the liveness path and kill the singleton worker for pool saturation, converting a latency problem into an outage.  BLO-40591 — why this targets `/livez` and not `/healthz`.  On 2026-10-05 `/api/*` served zero bytes for ~29 minutes while this probe passed every time: `restartCount` was 0 before and after, and the outage had no upper bound — it happened to self-clear. `/healthz` is declared ahead of the hostname guard, actorMiddleware and the whole `/api` router, so it answers from upstream of everything that can wedge and is structurally unable to report this. BLO-35948 gave readiness a real signal for the sibling case, but readiness does not restart anything, which is exactly why the window stayed unbounded.  `/livez` is the same dependency-free shape as `/healthz` — no query, no disk, synchronous — and adds one in-memory test: have `/api` requests been arriving with nothing completing for 180s. That keys on completions rather than latency, so the 13.19s saturation regime above (slow but completing) stays green and only a genuine wedge goes red. The prohibition above is unchanged and still binds.  Rollback, during an incident: `helm upgrade --set workerProbes.liveness.httpGet.path=/healthz`. Nothing else has to move. A committed revert of this file also needs the `/livez` assertion in deploy/helm/paperclip/tests/probes.test.mjs, which pins the path. |
| workerProbes.readiness | object | `{"failureThreshold":3,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/api/health","port":"http"},"initialDelaySeconds":5,"periodSeconds":20,"timeoutSeconds":20}` | Worker readiness probe.  BLO-31945 — why this is no longer tuned "tighter than liveness".  The rationale here used to read: "Keep it tighter than liveness so API callers stop routing to a worker whose event loop is not answering promptly." That holds for a horizontally-scaled tier, where readiness sheds traffic to healthy peers. This StatefulSet runs `replicas: 1`, so there is no peer to shed to: removing the only endpoint does not redirect plugin traffic, it 502s it. Every API-to-worker call then fails in the `catch` at `server/src/routes/worker-tier-proxy.ts` with "Worker tier unreachable", which is how a `/healthz` latency blip became a total plugin-tier outage — Alertmanager webhook delivery included. Alertmanager then retries each delivery 4x into the worker that just failed its probe.  Measured on `paperclip-0` over the 24h to 2026-09-05T20:30Z from the kubelet `prober_probe_*` metrics — same endpoint, same pod, same window, with the per-probe timeout as the only material difference: readiness at a 5s timeout failed 100.2 of 8559 probes (1.171%), while liveness at a 10s timeout failed 13.1 of 2838 (0.462%).  Readiness failed at 2.53x the liveness rate against the identical `/healthz`. The tail latency confirms the cause: p99.9 of *successful* liveness probes is 8.59s, i.e. `/healthz` legitimately takes longer than the old 5s readiness timeout. A timeout set below the endpoint's own tail is a false-positive generator, not a sensitivity knob.  Trap when re-deriving this: `prober_probe_duration_seconds` is a SUCCESS-ONLY histogram — its `_count` matches `prober_probe_total{result="successful"}`, not the total. Timed-out probes are censored out of it, so the bucket distribution on its own reads as "almost nothing exceeds 5s" and will invert this diagnosis if used without the failure counter.  Superseded by BLO-35948 below: the endpoint moved to `/api/health`, and the figures are now a 20s timeout and 20s period, probes at t=0/20/40, and the third consecutive failure at t=60s. The derivation, as first written: timeoutSeconds now matches liveness (10s), above the measured tail, and periodSeconds moves to 15 so a probe cannot outlast its own period. Worst-case endpoint removal, stated derivably rather than as `3 x period`: probes start at t=0/15/30 and each times out 10s in, so the third consecutive failure is only observed at t=40s, and endpoint propagation adds more on top. That is ~40s+ versus ~20s+ under the old 10s/5s settings. The slower detection costs nothing real at `replicas: 1`, because endpoint removal has no upside here in the first place.  Decision, recorded explicitly rather than left implicit: readiness is KEPT, not retired. It still gates the endpoint during rollout, and deleting it would make a genuine wedge hang API callers until TCP timeout instead of failing fast. What is retired is tuning it as though it could shed load. This is mitigation, not a cure: at the liveness failure rate the probe still drops the endpoint occasionally, and the durable fix is a second replica (BLO-29307 / BLO-29004) or a `/healthz` that cannot be blocked by the event loop. Until one of those lands, this probe must be tolerant rather than tight.  `failureThreshold: 3` is load-bearing, not incidental, and it is the knob a future reader will reach for once told not to touch the timeout. At the 0.462% per-probe failure rate this endpoint actually exhibits, requiring three *consecutive* failures puts an endpoint drop at roughly one per several years; `failureThreshold: 1` would drop the only endpoint on any single tail-latency blip, i.e. tens of times a day, reopening exactly the outage this change closes. `tests/probes.test.mjs` enforces both this floor and the timeout relationship while the tier is single-replica.  BLO-35948 (2026-09-24) — why this one probe targets `/api/health` while liveness and startup stay on `/healthz`.  `/healthz` answers "can the event loop service a request", and nothing else. On 2026-09-24 the worker wedged for 2h15m on 9 postgres.js connections stuck in `ClientRead`: the pool was dead, every API-to-worker call returned `Connect Timeout Error (paperclip-workers:3100)` / 502 / 504, and the pod read `1/1 Ready` the entire time because `/healthz` was still answering. There was no Kubernetes signal at all. `/api/health` executes `SELECT 1` through the same pool (plus, in authenticated mode, the bootstrap role count and, while bootstrap is pending, an invite count) and 503s if any of them fails; it is the only probe-reachable route that exercises the path that actually hung. All of those queries sit inside the handler's one guard (`server/src/routes/health.ts`, pinned by `server/src/__tests__/health.test.ts`), and the probe carries no session cookie or tenant token, so `actorMiddleware` adds no query of its own.  The split is the whole point. Liveness and startup must NOT do this: a query on the liveness path imports pool latency into a kill decision and restarts the singleton worker — with every in-flight agent run on it — for what is a saturation problem. See the liveness block above and `server/src/app.ts`, whose own comment already prescribed this placement: "Readiness gating on the database belongs in `/api/health`."  Tolerances, derived rather than inherited. BLO-31945's rule holds and is simply re-applied to the new endpoint: a timeout below the endpoint's own tail is a false-positive generator. `/api/health` has a different, much longer tail than `/healthz` — measured 2026-09-10 under pool saturation it took 13.19s while `/healthz` answered in 6ms in the same second. So the 10s timeout that was correct for `/healthz` would fail on a merely saturated pool. timeoutSeconds is therefore 20s, ~1.5x that worst recorded non-wedge sample, and periodSeconds follows it so a probe cannot outlast its own period. Healthy-pod control, 15 samples through the Service at 2026-09-24T16:2xZ: 11.7ms-69.8ms, i.e. ~300x of headroom. `failureThreshold` stays at BLO-31945's floor of 3 — three *consecutive* failures, so a single blip cannot drop the only endpoint.  Bounded time to NotReady, stated derivably rather than as `3 x period`: probes fire at t=0/20/40 and each times out 20s in, so the third consecutive failure is observed at t=60s, plus endpoint propagation.  The trade-off, recorded as a decision (BLO-35948 AC4) and not left implicit: this tier has exactly ONE endpoint, so readiness failure does not shed load, it removes the Service's only backend and 502s plugin traffic. That cost is accepted here because in the wedge state those calls are ALREADY failing — the change makes them fail immediately instead of after a 10s connect timeout, and it fires the existing `PaperclipWorkerTierNoReadyEndpoints` critical alert, which is the signal the outage lacked. The genuinely new risk is the merely-slow case, and that is what the 20s timeout exists to exclude. Known circularity: while the worker is NotReady, Alertmanager webhook delivery into Paperclip is down too — but during a real wedge it is down anyway, so this changes nothing in the case that matters. The durable fix for all of it remains a second replica (BLO-29307 / BLO-29004). |
| workerProbes.startup | object | `{"failureThreshold":30,"httpGet":{"httpHeaders":[{"name":"Host","value":"127.0.0.1:3100"}],"path":"/healthz","port":"http"},"periodSeconds":10,"timeoutSeconds":5}` | Worker startup probe.  Deliberately left at `timeoutSeconds: 5`, below the 8.59s `/healthz` tail measured above, and that exemption is intentional rather than an oversight: `failureThreshold: 30` at a 10s period gives a ~300s budget, so an individual timed-out probe is absorbed instead of being fatal. The readiness defect was that three false timeouts were *sufficient* to remove the endpoint; here they are not close to sufficient, so tail sensitivity carries no cost. Re-tighten `failureThreshold` here and that stops being true. |
