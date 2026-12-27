# Terminal-failed agent wakeups (a PR review that will never run)

Source: `server/src/services/heartbeat.ts` (`publishAgentWakeupTerminalFailedGauge`), `server/src/services/metrics.ts` (`AGENT_WAKEUP_TERMINAL_FAILED_UNRESOLVED_METRIC`, `AGENT_WAKEUP_TERMINAL_FAILED_OLDEST_AGE_METRIC`)
Trigger: alert `PaperclipPrReviewWakeTerminalFailed` — `max(paperclip_agent_wakeup_terminal_failed_oldest_age_seconds{scope="pr_review"}) > 1800` for 5m
Owner: Platform / SRE (gstack)

Two series back this alert, and it matters which one you read:

- `paperclip_agent_wakeup_terminal_failed_oldest_age_seconds{scope}` — **what the
  alert thresholds.** Age in seconds of the oldest unresolved terminal-`failed`
  row in that scope; 0 when there are none. The ageing lives here rather than in
  a Prometheus `for:` clause because `for:` measures how long the *expression*
  has been continuously true, not how long any one row has been failed — two
  short failures overlapping by a single scrape would keep a summed count true
  across the window and page for a row seconds old.
- `paperclip_agent_wakeup_terminal_failed_unresolved{error_code,scope}` — the
  **count**, broken down by `error_code`. This is what you triage with; it does
  not decide whether the alert fires.

## The invariant

Every PR-review wake either runs, gets retried, or pages somebody. A wake that
is terminal and unretried must be visible.

## What this alert means

An `agent_wakeup_requests` row is sitting at `status='failed'`, it is scoped to
a PR review, and no successor wake for the same `taskKey` has appeared in 30
minutes.

`status='failed'` is **terminal**. `reconcileFailedWakeDispatches` only ever
selects `dispatch_failed`, so nothing re-drives a `failed` row. This is a
different state from the one `PaperclipGithubReviewRequestDeadLettered` covers:

| state | meaning | who retries it |
|---|---|---|
| `dispatch_failed` | dispatch attempt failed, budget remains | `reconcileFailedWakeDispatches` |
| `dispatch_failed_exhausted` | dispatch chain burned its budget | nobody — `PaperclipGithubReviewRequestDeadLettered` |
| `failed` | wake dispatched, the **run** died | nobody — **this alert** |

BLO-18030 / [PR #900](https://github.com/Blockcast/paperclip/pull/900) added a
bounded retry for the one slice that is provably safe to re-run: a stale-killed
`pr_review` run whose GitHub probe proved no review landed. Three cases stay
terminal on purpose, so we never double-post a review:

- the probe found an existing review (`reviewEvidenceFound: true`),
- the probe threw, or there was no PR context (flag absent),
- the run was not a `pr_review` context at all.

Those are correct decisions. This alert exists because they were also silent.

**A retried row does not reach this alert.** The gauge drops any row with a
successor wake for the same `taskKey`, and a scheduled retry writes both of its
successor rows inside the *scheduling* transaction — an `agent_wakeup_requests`
row at `status='queued'` and a `heartbeat_runs` row at
`status='scheduled_retry'` — rather than when the retry fires. So a row that is
going to be retried leaves the gauge the moment the retry is scheduled, at every
step of `BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS` (`[2m, 10m, 30m, 2h]`),
including the two steps longer than this alert's 30m `for`.

A successor that *itself* ended terminal `failed` is deliberately **not** counted
as coverage: that is a second failure, not a re-drive. A review chain failing
repeatedly on one `taskKey` therefore shows a count above 1 rather than
suppressing itself to 0 — that shape is the most page-worthy one here.

## What to do when paged

### Step 1 — find the rows

This query mirrors the gauge's own predicates, so it returns **exactly the
population that fired the alert** and nothing else. The earlier version of this
step selected every `status='failed'` wake in the last 24 hours, which also
returns non-PR wakes and PR wakes the successor exclusion deliberately covers —
mid-incident that sends you to unrelated or already-retried rows while the page
asserts the selected PR has no review.

```sql
select w.id,
       w.agent_id,
       w.reason,
       w.error,
       w.run_id,
       w.payload ->> 'taskKey' as task_key,
       w.finished_at,
       now() - w.finished_at as age,
       r.error_code
from agent_wakeup_requests w
left join heartbeat_runs r on r.id = w.run_id
where w.status = 'failed'
  and w.finished_at > now() - interval '24 hours'
  -- scope="pr_review": the webhook writes this prefix literally.
  and coalesce(w.payload ->> 'taskKey' like 'pr\_review:%', false)
  -- No successor WAKE proving the taskKey was picked back up. Positive
  -- allowlist, not `!= 'failed'`: skipped / cancelled /
  -- dispatch_failed_exhausted / dispatch_superseded never ran a review.
  and not exists (
    select 1
    from agent_wakeup_requests s
    where s.payload ->> 'taskKey' = w.payload ->> 'taskKey'
      and s.id <> w.id
      and s.requested_at > w.finished_at
      and s.status in ('queued', 'claimed', 'running',
                       'scheduled', 'deferred_issue_execution', 'completed')
  )
  -- No successor RUN either (this is what the BLO-18030 bounded retry writes).
  and not exists (
    select 1
    from heartbeat_runs sr
    where sr.context_task_key = w.payload ->> 'taskKey'
      and sr.created_at > w.finished_at
      and sr.status in ('queued', 'running', 'scheduled_retry', 'succeeded')
  )
order by w.finished_at asc;
```

Ordered oldest-first: the alert thresholds the **oldest** unresolved row, so the
first row returned is the one whose age tripped it.

To sanity-check the count series instead, drop the two `not exists` blocks and
`group by` the scope — but never triage from that wider set, because it includes
rows that are already covered.

`task_key` has the shape `pr_review:<owner>/<repo>:<prNumber>` — that is the PR
to look at.

Note the `error_code` comes from `heartbeat_runs`, not from the wake row: the
wake table has no `error_code` column, only free-text `error`.

### Step 2 — read `error_code` and decide

| `error_code` | what happened | usual action |
|---|---|---|
| `external_lifecycle_stale_killed` | the reviewer Job went silent past the 45m hard-stale window and was force-terminated | check the PR for an existing review; if none, re-request (Step 3) |
| `job_failed` | the Job exited non-zero | read the run log first — a re-request will hit the same failure if the cause is deterministic |
| `oom_killed` | the reviewer container was OOM-killed | retried only if the adapter never started, so check for a successor; otherwise read the run log for what used the memory before re-requesting, as the same run can be killed again |
| `exit_137` | the reviewer container exited 137 (SIGKILL) and was not reported as `OOMKilled` | retried only if the adapter never started, so check for a successor; otherwise find what killed the pod (events, node pressure, deletion) before re-requesting ([BLO-68317](https://paperclip.blockcast.net/BLO/issues/BLO-68317)) |
| `job_missing` | the Job vanished before completing | re-request |
| `caveman_proxy_not_ready` | the Caveman proxy missed its readiness budget before the agent process started | infra fault; re-request once proxy startup is healthy ([BLO-33279](https://paperclip.blockcast.net/BLO/issues/BLO-33279)) |
| `adapter_failed` / `process_lost` | infrastructure fault below the agent | re-request once infra is healthy |
| `run_log_unwritable` | the run's log file could not be opened (`EACCES`/`EPERM`/`EROFS`), which happens before the adapter is spawned — typically the run-log root is not writable by the run's uid | storage-permission fault, NOT a scheduling or adapter fault; the run log names the path, the uid and the active root. Re-requesting repeats the identical mkdir, so fix write permissions on the root (or set `RUN_LOG_BASE_PATH`) first ([PEN-5424](https://paperclip.blockcast.net/PEN/issues/PEN-5424)) |
| `skill_materialization_pending` | the agent's skill catalog source was unreachable, so the run was refused before any Job was created | transient infra fault; the run is bounded-retried, so check for a successor before re-requesting ([BLO-35668](https://paperclip.blockcast.net/BLO/issues/BLO-35668)) |
| `k8s_pod_schedule_failed` | the reviewer pod never started (e.g. stuck `PodInitializing` until its budget expired, typically one node's container runtime stalling) | node/infra fault; find the node, and re-request only once pods schedule and start there again ([BLO-49060](https://paperclip.blockcast.net/BLO/issues/BLO-49060)) |
| `pr_review_output_missing` | the reviewer exited but left no review or skip marker, and the GitHub rescue read found no review at the run's head | check the PR first: closed/merged, or a review at the **current** head, means accept. Otherwise re-request once; a repeat on the same PR is a reviewer-output bug, not infra ([BLO-51129](https://paperclip.blockcast.net/BLO/issues/BLO-51129)) |
| `pr_review_verification_unavailable` | the reviewer ran, but the GitHub read that verifies its output failed (token, rate limit, API error) | GitHub/credential fault; check the PR for a review at the current head before re-requesting ([BLO-51129](https://paperclip.blockcast.net/BLO/issues/BLO-51129)) |
| `setup_failed` | the run failed in heartbeat setup, usually before any Job started (e.g. a DB lock timeout during a deploy migration, [BLO-51377](https://paperclip.blockcast.net/BLO/issues/BLO-51377)); can also be a DB write failure after the adapter ran | check the PR for a review at the current head, and if none, re-request once the setup fault has cleared ([BLO-51129](https://paperclip.blockcast.net/BLO/issues/BLO-51129)) |
| `k8s_job_identity_unacknowledged` | the server did not record the reviewer Job's identity (e.g. a failed DB query, a Job with no UID, or no acknowledgment callback); the adapter tries to delete a Job it created, but the Job can survive | wait at least 5 minutes, confirm no Job labelled `paperclip.io/run-id=<run_id>` is still active, then check the PR for a review at the current head before re-requesting; `error` on the run gives the reason ([BLO-35067](https://paperclip.blockcast.net/BLO/issues/BLO-35067)) |
| `k8s_concurrent_run_blocked` | another Job for this agent or isolation slot was still active, so no new Job was created | the run is bounded-retried, so check for a successor; otherwise re-request once the blocking Job has finished |
| `k8s_concurrency_guard_unreachable` / `k8s_agent_workspace_pvc_failed` | a pre-Job Kubernetes call failed (listing Jobs, or reading or creating the per-agent workspace claim), so no new Job was created | transient cluster API or storage fault; the run is bounded-retried, so check for a successor before re-requesting; a Job from an earlier attempt of this run can still be active (check the `paperclip.io/run-id=<run_id>` label) |
| `k8s_pod_log_unlink_pending` | an earlier attempt's pod log was still being removed, so no new Job was created | stalled shared volume; the run is bounded-retried, so check for a successor before re-requesting; a Job from an earlier attempt of this run can still be active (check the `paperclip.io/run-id=<run_id>` label) |
| `k8s_orphan_task_unknown` | a running Job for this agent has no run-id label, so the guard refused to start another | find the unlabelled Job named in the run's `error`; re-requesting is blocked until it finishes or an operator removes it |
| `k8s_isolation_key_invalid` / `k8s_agent_id_invalid` / `k8s_prompt_bundle_projection_refused` | the run's isolation settings, agent id or skill bundle cannot be turned into a Job | configuration fault that a re-request repeats; fix what the run's `error` names first |
| `k8s_prompt_secret_create_failed` / `k8s_env_secret_create_failed` / `k8s_mcp_config_secret_create_failed` / `k8s_shared_docs_secret_create_failed` / `k8s_prompt_bundle_secret_create_failed` | a Secret the Job needs could not be created, so no new Job was created | the run is bounded-retried, so check for a successor first; if the retries are exhausted, read the run's `error` (RBAC, quota, API fault, or a leftover Secret that `claude_k8s` could not overwrite), clear the cause, then re-request; a Job from an earlier attempt of this run can still be active (check the `paperclip.io/run-id=<run_id>` label) |
| `k8s_job_create_failed` | the Job could not be prepared or created; both k8s adapters also report under this code a Secret the API rejected as invalid (HTTP 400, 413 or 422), and `opencode_k8s` an oversized prompt | read the run's `error` and clear the cause; a timed-out create can still have landed, so confirm no Job labelled `paperclip.io/run-id=<run_id>` is active before re-requesting |
| `k8s_job_state_mismatch` | the log stream ended but the Job was not confirmed successful; the Job may be left in place | confirm no Job labelled `paperclip.io/run-id=<run_id>` is active, then check the PR for a review at the current head before re-requesting |
| `k8s_job_deleted_externally` | the Job disappeared before a result was read (deleted, or cleaned up after finishing) | check the PR for a review at the current head; if none, re-request once you know what removed the Job |
| `agent_not_found` | the wake targeted an agent that no longer resolves | do **not** re-request; fix the routing |
| `none` | no run row, or no code recorded (e.g. the "deferred wake could not be promoted" path) | inspect `w.error` prose |
| `other` | a code missing from `KNOWN_TERMINAL_FAILED_WAKE_ERROR_CODES` | triage it into that list in `server/src/services/metrics.ts` |

### Step 3 — re-review, or accept

**Always check the PR for an existing review first.** The whole reason these
rows stay terminal is that a stale-killed run may already have posted one, and
a duplicate review is worse than a late one.

```bash
gh api repos/<owner>/<repo>/pulls/<n>/reviews \
  --jq '.[]|"\(.submitted_at) \(.state) on \(.commit_id[0:8])"'
```

- **A review exists at the current head** → accept. Nothing to do; the row is
  correctly terminal and will age out of the 24h window on its own.
- **No review, or the review is against a stale head** → re-request, by posting
  a PR comment whose **literal first byte** is the marker:

  ```
  <!-- paperclip:review-request -->
  @ally re-review at head <sha> — previous reviewer run was lost to <error_code>
  ```

  A bare `@ally` from an agent does **not** route (the webhook drops
  bot-authored markerless mentions). Ally takes roughly 50 minutes; do not
  re-poll at 5.

### Step 4 — if it keeps firing

Repeated `external_lifecycle_stale_killed` on the same repo is a capacity
signal, not a per-PR one: reviewer Jobs are going silent under load. Check
agent-pod scheduling (`PaperclipAgentPodUnschedulable`) and the ccrotate
capacity gate before re-requesting review by hand each time.

## Silencing

The alert is `severity: warning` and is scoped to `scope="pr_review"`. If you
are deliberately accepting a batch of terminal rows (e.g. after a known
infra incident where every PR was re-reviewed by hand), silence on the alert
name for a bounded window rather than editing the threshold — the rows age out
of the gauge's 24h recency window by themselves.

## Verifying the signal is live

```
max(paperclip_agent_wakeup_terminal_failed_oldest_age_seconds{scope="pr_review"})
sum(max by (error_code, scope) (paperclip_agent_wakeup_terminal_failed_unresolved{scope="pr_review"}))
```

Both are aggregated the replica-invariant way on purpose. Since BLO-31335 every
replica publishes both gauges from its own heartbeat scheduler tick, as a full
rewrite of global DB-derived state, so all replicas carry the **same** number —
a bare `sum` multiplies by the replica count. The first query is the alert's own
`expr` without the threshold comparison, so what you read here is what the rule
evaluates; the second is the breakdown the alert description tells you to run
(`max by (scope)` and `max by (error_code, scope)` respectively in the metric
help strings — with `scope` pinned by the selector, `max(...)` is the same
thing). For the "0 vs No data" decision below the multiplier would have been
harmless, but a runbook that prints a bare `sum` one screen from an alert
description warning against one is how the guidance rots.

Both series are zero-initialized at process start — the count across the full
`(error_code, scope)` grid, the age across both scopes — so a healthy fleet
renders **0**, not "No data". If you see "No data", the scrape is broken or the
**heartbeat scheduler tick** is not running — that is a different and worse
problem than the alert firing.

Check the tick, not `reconcileFailedWakeDispatches`. Since BLO-31335 both gauges
publish from the scheduler tick above the suppression and startup-recovery gates,
so a stalled or never-reached `reconcileFailedWakeDispatches` no longer suppresses
either series. (Before BLO-31335 it did, and a suppressed replica emitted
neither.) That pass still decides which *rows* exist — see the status table above
— it just no longer decides whether the gauges are emitted.

The age series is also explicitly rewritten to 0 for a scope with no unresolved
rows on every heartbeat scheduler tick. That is what lets the alert resolve: a
gauge left untouched when the last failure clears would freeze above the
threshold and page forever.

### Where the rule actually runs

The chart copy at `deploy/helm/paperclip/templates/prometheusrule.yaml` **does
not deploy on Blockcast** (`prometheusRule.enabled: false` in
`values.blockcast.yaml` — `paperclip-ci-deploy` has no RBAC on
`prometheusrules.monitoring.coreos.com`). The rule that fires in production
lives in `Blockcast/onprem-k8s`, in both lockstep-enforced files:
`monitoring/prometheus-rules-2-configmap.yaml` (key `paperclip-runtime-alerts.rules.yml`,
authoritative) and `paperclip/paperclip-runtime-alerts-prometheusrule.yaml`
(CRD documentation copy). Added by Blockcast/onprem-k8s#1946.

Merging that is **not** deploying it: the `monitoring-rules` Argo app syncs
manually, a gate that once stranded 15 merged alerts for 8 days (BLO-19095).
Confirm the rule is in the live ConfigMap and in Prometheus `/api/v1/rules`
before treating this alert as production observability.

## References

- `runbooks/README.md` — index
- BLO-20255 (this alert), BLO-18030 / PR #900 (the bounded retry), BLO-18859
  (the sibling dead-letter alert and the zero-initialization lesson)
- Blockcast/onprem-k8s#1946 — the production rule
- BLO-19095 — the manual Argo sync gate that stands between merge and deploy
