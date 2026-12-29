# paperclip-plugin-alertmanager

Receives Alertmanager v2 webhook deliveries and turns firing alerts into
Paperclip issues with the right assignee, priority, and observability
drill-in links. Resolves issues when the alert clears.

Designed to ride the existing Slack DM-on-assign chain: the plugin populates
`assigneeUserId` on `ctx.issues.create`, the Slack plugin's existing
`issue.created` listener picks it up and DMs the assignee. No coupling
between Slack and AM in code.

See `docs/specs/2026-04-29-alertmanager-plugin-spec.md` for the full design.

## What it does

- Verifies the `Authorization: Bearer <token>` header on every webhook
  delivery (constant-time compare).
- Parses the AM v2 envelope, drops malformed / unsupported-version payloads
  with a 200 (so AM doesn't retry-storm).
- Drops firing `severity=info` alerts before issue or state mutation and honors
  `paperclip_issue: "false"` at every severity.
- Assigns the configured exact `fallbackAgentName` when owner and issue-route
  resolution find nobody. Missing or ambiguous fallback configuration fails
  closed instead of creating an ownerless issue.
- Deduplicates open issue creation by alertname and optional
  `paperclip_dedupe_domain`. A database unique index makes concurrent first
  deliveries attach to one winner.
- Deduplicates by `alert.fingerprint` per spec §5.3 — re-fires bump the
  state row and refresh the issue body, they don't create a second issue.
- Re-opens issues the plugin auto-cancelled on resolve when the same
  fingerprint re-fires (§8.3 option A). An issue closed by an *operator* while
  its alert was still firing suppresses re-opens instead — but only for
  `operatorSuppressionHours` (default 24h), after which a still-firing alert
  re-opens it with an explanatory comment. See "Operator suppression" below.
- Resolves issues per `autoCloseOnResolve`: either close the issue (status
  → cancelled) or post an `Alert resolved at <ts>` comment.
- Renders observability drill-in links (Grafana / Tempo / Pyroscope / Hubble
  / runbooks / Prometheus) from a fixed annotation-key allowlist, so a bad
  `PrometheusRule` can't smuggle hostile URLs into the issue body.
- Emits `plugin.alertmanager.alert.firing` and
  `plugin.alertmanager.alert.resolved` so sibling plugins (status pages,
  paging integrations) can subscribe.

## The three 502 arms (start here)

A webhook delivery answering 502 at `webhooks/alertmanager` has **three**
distinct causes. They look alike in a 502 rate graph and have nothing else in
common: different mechanisms, different fixes, different owners. PEN-2988 spent
six weeks treating arms 1 and 3 as one family because nothing wrote this down,
so an investigation should start from this table rather than rediscover it.

| arm | log line | mechanism | fixed by |
| --- | --- | --- | --- |
| 1. N-subject contention | `aggregate <key> is held in phase '<phase>' by a delivery in progress` | distinct subjects serialise on one shared fence key | PEN-3013 (bounded wait + FIFO handoff), PEN-4110 (per-subject keys) |
| 2. delivery budget | `delivery budget 90000ms exhausted after N of M alerts` | one batch cannot finish inside the budget | PEN-4100 |
| 3. finalize race | `aggregate <key> finalization is held in phase '<phase>' by a delivery in progress` | a **resolution** delivery is refused by its own aggregate's fence | PEN-4405 (bounded wait on the resolve path too) |

Three things to know before reaching for a fix:

- **Splitting the aggregate key cannot touch arm 3.** Arm 1's fix is "give each
  subject its own fence"; arm 3's contending pair is the firing and the
  resolution of the *same* subject. The 2026-10-18 burst was 139 refusals over
  44m38s on **one** fingerprint under **one** key
  (`alert-aggregate:v1:["PaperclipProductionDeployFailing",null]`, an
  `and on()`-chained alert that emits exactly one series), while arms 1 and 2
  were silent all day — 4.55% of that day's deliveries. Adding a
  `paperclip_dedupe_domain` to such an alert would fabricate a dimension that
  renders constant; its `excluded:` entry in
  `monitoring/paperclip-dedupe-domain-index.yaml` is correct.
- **Arm 3 is bursty with multi-day silences**, so a plain zero over any window
  is not evidence that it is fixed — 2026-10-16 and 10-17 were both zero with
  the fault fully intact, and it fired 139 times on 10-18. Verify it against the
  code path, not against a quiet window.
- **Each arm has its own metric.** Arm 1 is
  `alertmanager.aggregate.fence_blocked{,_age_seconds}`; arm 3 is
  `alertmanager.aggregate.finalization_blocked{,_age_s}`. Arm 3 had no metric at
  all until PEN-4405, which is why it was invisible as a separate cause: there
  was no series that could show it moving while arm 1 sat flat. Both publish
  `tag_aggregate_key` and `tag_alertname`; `phase` stays a `plugin_logs`-only
  tag on both, so read it from the log line.

Counting note: do not grep bare `502` — it matches run UUIDs. The handler
pattern is `webhooks/alertmanager 502`.

## Recovering an interrupted aggregate delivery

The aggregate lifecycle fence intentionally fails closed: if the worker stops
after it claims a fence but before it finishes the delivery, later firings and
final resolution wait until an operator releases that exact fence.

Three phases hold a fence this way, and all three are recoverable here:

| held phase | left behind by | token to release it | blocks |
| --- | --- | --- | --- |
| `firing` | an interrupted firing delivery | `firing_token` | firing **and** resolution claims |
| `finalizing` | a resolver interrupted before its terminal transition | `resolution_token` | resolution claims only |
| `cancelling` | an interrupted terminal transition | `resolution_token` | firing **and** resolution claims |

All three are reported by the listing route as `phase`, with the token to use in
`firingToken` regardless of which column it came from. `active` blocks nothing.

`finalizing` was omitted from this route until PEN-4405 on the reasoning that it
never blocks a *firing* claim — `beginAggregateFiring` admits it outright — which
is true and was the wrong test. It blocks every *resolution* claim absolutely,
and for an aggregate whose alert has stopped firing neither automatic drain
reaches it: the per-claim backstop in `beginAggregateFiring` only runs on a
delivery, and `reconcileAbandonedAggregateFences` only runs from `setup()`, i.e.
at a restart. Between restarts it was reachable by no path at all, operator
included. Measured 2026-10-11: three rows wedged in `finalizing`, the oldest
since 2026-09-14 — 27 days, surviving every restart in between.

### Recognising the wedge

A firing claim refused by a live holder is **not** a wedge, and is no longer
reported as a failure. Contention is routine: the fence is keyed on the creation
identity, so every alert sharing an alertname contends for one fence by design.
A refused claim is retried in-process with jittered backoff for a few seconds
(PEN-3013), and the common case is absorbed silently. A delivery that had to
wait says so, at info:

```
Alertmanager aggregate <key> was held by a concurrent delivery; claimed it
after <n> attempt(s) over <ms>ms instead of failing the delivery.
```

A **resolution** claim takes the same bounded wait since PEN-4405, and logs the
same way at info:

```
Alertmanager aggregate <key> was held by a concurrent delivery; claimed
finalization after <n> attempt(s) over <ms>ms instead of failing the resolution
delivery.
```

Before that it had no wait at all — one attempt, then throw — against a firing
claim that waits, steals from a dead same-slot owner, steals past the 15m
backstop, and admits `finalizing` outright. That asymmetry is what let a
single-subject aggregate 502 itself for 44 minutes: the resolution lost to the
sub-second firing delivery the firing side absorbs silently, Alertmanager
retried the 502, and the retry collided again.

One refusal on the resolve path is **not** contention and is reported
differently, because no amount of waiting can clear it:

```
Alertmanager aggregate <key> re-attached a live member while this resolution
was in flight, so it is no longer last-member-resolved; retrying resolution
delivery.
```

That is a firing delivery landing between the sibling read and the claim. The
retry re-reads the membership and defers to the surviving member.

Only once that budget is spent does the delivery fail, with:

```
Alertmanager aggregate <key> is held in phase '<firing|cancelling>' by a
delivery in progress; retrying firing delivery. A fence abandoned by a dead
process is released automatically by its slot's next worker; if this persists,
the holder is either live or in another slot, and an operator can release it via
the plugin's recover-aggregate-firing route.
```

The failure is per-alert, but one held aggregate fails the whole delivery batch
so Alertmanager retries it — which is why a single wedged key can stall all
webhook alert delivery. The wait budget is spent at most once per aggregate key
per delivery, not once per alert: the first alert to exhaust it marks that key,
and the rest of the batch fails fast rather than each waiting in turn. So a
wedged fence delays a delivery by roughly one budget, not by one per alert — a
batch of 10 costs seconds, not tens of seconds. A fence abandoned by a dead
process now self-clears via its slot's next worker (BLO-31036), so a *sustained*
failure means the holder is live or in another slot.

**Do not diagnose this from
`alertmanager_notifications_failed_total{integration="webhook"}`.** It undercounts
and cannot witness the fault: Alertmanager increments it only when a
notification's retry budget is *exhausted*, not per failed request, so a request
that fails and is later retried successfully leaves no trace at all. Measured on
PEN-2988, 14 HTTP 502s inside 40 seconds produced **zero** counter movement — a
flat counter is fully compatible with a continuously-failing handler. Diagnose at
the HTTP layer (502s at the webhook route) and from the handler logs above. Note
that `paperclip_plugin_error` also stays `0` throughout: the plugin is running and
healthy at the lifecycle level, and is failing per alert.

The fence listing
(`GET /api/plugins/$PLUGIN_ID/api/aggregate-firing-fences?companyId=...`) is
`board-or-agent` and company-scoped. Recovery
(`POST /api/plugins/$PLUGIN_ID/api/aggregate-firing-fences/recover`) stays
board-only. The board examples below use a Paperclip board token in
`PAPERCLIP_BOARD_TOKEN` (a browser session cookie can be used instead). Keep that
token in the environment, never in the command itself.

1. List the currently held fences. The response is sensitive and is
   marked `Cache-Control: no-store`; only an authenticated board user or agent
   of the requested company can read it. A board caller gets each fence with
   `aggregateKey`, `phase`, `updatedAt`, `ownerInstanceId`, `ownerSlot` and
   `firingToken`. An agent caller gets the same fields, but the handler omits
   `firingToken`, so an agent can diagnose a fence but cannot recover it.

   ```sh
   curl --fail --silent --show-error \
     -H "Authorization: Bearer $PAPERCLIP_BOARD_TOKEN" \
     "$PAPERCLIP_URL/api/plugins/$PLUGIN_ID/api/aggregate-firing-fences?companyId=$COMPANY_ID"
   ```

   An agent reads the same route with its own run credentials:

   ```sh
   curl --fail --silent --show-error \
     -H "Authorization: Bearer $PAPERCLIP_API_KEY" \
     "$PAPERCLIP_API_URL/api/plugins/$PLUGIN_ID/api/aggregate-firing-fences?companyId=$PAPERCLIP_COMPANY_ID"
   ```

   An agent that finds a wedged fence escalates to a board operator for step 2,
   because it never receives `firingToken`.

   Board only: copy the `aggregateKey` and its matching `firingToken` from the
   response. The token is bearer-equivalent; do not put it in tickets, chat,
   shell history, or logs.

2. Release that exact token through the board-only recovery route.
   The response contains only whether the compare-and-set matched; it never
   returns the token.

   Keep the token out of shell history by reading it without echo and piping a
   generated JSON body to curl:

   ```sh
   read -r -s FIRING_TOKEN
   printf '\n'
   jq -n \
     --arg companyId "$COMPANY_ID" \
     --arg aggregateKey "$AGGREGATE_KEY" \
     --arg firingToken "$FIRING_TOKEN" \
     '{companyId: $companyId, aggregateKey: $aggregateKey, firingToken: $firingToken}' \
   | curl --fail --silent --show-error \
     -H "Authorization: Bearer $PAPERCLIP_BOARD_TOKEN" \
     -H 'Content-Type: application/json' \
     -X POST \
     "$PAPERCLIP_URL/api/plugins/$PLUGIN_ID/api/aggregate-firing-fences/recover" \
     --data-binary @-
   unset FIRING_TOKEN
   ```

   A result of `{"recovered":true}` means the exact fence was released.
   `{"recovered":false}` means the token was stale, already recovered, or
   replaced by a later firing; obtain a fresh listing before retrying. Recovery
   activity records the company, aggregate key, and result, but never the
   token.

## Configuration

Unresolved alert issues are checked once per minute and escalate through the
assigned agent's `reportsTo` chain, one rung per deadline interval. The first
deadline wakes the current owner; each subsequent full interval reassigns one
level up the chain, and an exhausted chain creates a board-owned
`[user-cover]` issue. Critical alerts default to 30 minutes and warnings to 240
minutes. Override these globally with `escalationDeadlineMinutes` or per route
with `issueRouteMap.<label>.<value>.escalationDeadlineMinutes`. Repeat firing
deliveries preserve ladder state; resolving an alert clears its schedule.

### Every ladder pass leaves a queryable record (PEN-2918)

Each time the sweep reaches a decision about an alert row it appends one row to
`alert_attendance_observations` in this plugin's namespace. The ladder already
made this determination on every pass and then discarded it, so this adds a
record, **not** a decision: rung timing, climb order, who is woken, auto-cancel
withholding and the PEN-4337 monitor deferral are all unchanged.

| `disposition` | the sweep decided | raises a wake |
|---|---|---|
| `attended_monitor` | the owner has armed a monitor (PEN-4337) | no |
| `attended_blocker` | an unresolved `blockedBy` edge (BLO-40673) | no |
| `attended_park` | a live deliberate park, inside the deferral bound (PEN-6486) | no |
| `unattended_rung` | none held; a rung advanced | yes |
| `unattended_cover` | none held; the agent chain was exhausted | no — the `[user-cover]` assignment is the notification |
| `held_alert_clear` | Alertmanager says the alert is not firing (BLO-40739) | no |

`wake_outcome` is `enqueued`, `refused`, `declined`, `deferred`, or
`not_attempted`. **Undelivered means `refused` or `declined` ONLY** — see
`deferred` below, which is the one that looks undelivered and is not.

**Read `enqueued` narrowly: the host accepted the wake.** It is not evidence
that a run started, and it is not acknowledgement. Acknowledgement is recorded
only from the `attended_*` dispositions — an *observation of attendance* — and
never from a dispatch having succeeded. That direction is deliberate. The
measurement behind this table is an alert delivered ~4,900 times over 96h with
zero delivery failures and zero action, so an `acknowledged` derived from
successful delivery would restate the defect rather than expose it.

**`refused` and `declined` are the state a three-state model cannot express.**
A rung whose wake the host dropped reached nobody, however complete every other
surface looks.

⛔ **PEN-6121 — this paragraph used to end "The rung posts `"waking current
owner <name>"` *before* calling `issues.requestWakeup` … the thread is then
asserting a wake that never happened; the comment text is deliberately
unchanged." That is no longer true, and the reason it changed is what this
column was built to find.** The first read of this table measured **23 of 29**
rung wakes undelivered — 79.3%, over 11 alert rows, every one with the alert
still firing, and two rows that ran the full three-rung ladder with not one rung
delivered. The ladder now attempts the wake *first* and the comment *reports its
outcome*; an undelivered wake does not spend the rung, and is retried for up to
`MAX_WAKE_DELIVERY_RETRIES` sweeps before the ladder climbs past the agent it
announced. PEN-6229: when the LAST of those retries also fails, the rung says so
in the thread — once — before the ladder escalates, so the opening comment's
"this rung is NOT spent: the next sweep retries" is retracted rather than left
standing against a `[2/3]` that appears to contradict it. A fully-failing rung
therefore costs exactly one extra comment; a delivered wake costs none, and the
intermediate retries stay silent because the promise still holds while a retry
remains. Rows observed before that change still carry the old `wake_detail`
sentence, which says the comment asserted the wake regardless — read
`wake_detail`, not this README, to tell an old row from a new one.

**`wake_cause` names WHICH gate dropped it** (PEN-6121). `wake_outcome` sizes
the problem; `wake_cause` triages it, because `refused` and `declined` are each
a disjunction rather than a diagnosis. The host stamps one vocabulary on both
halves — the `writeSkippedRequest` tokens, e.g. `agent.not_invokable`,
`budget.blocked`, `heartbeat.cooldown`, `worktree_execution_cutoff`, plus the
plugin host's own pre-wake gates (`issue.no_assignee`, `issue.not_wakeable`,
`issue.blocked`, and `budget.blocked`/`company.inactive` depending on which
question the invocation-budget pre-check answered), which PEN-6229 coded. ⛔ The set is OPEN and will grow; it is
documentation, not a constraint.
⛔ **`NULL` means NOT RECORDED** — a row written before this column, a branch
that attempted no wake, or a host that dropped the wake without naming a cause.

⛔⛔ **On a `refused` row a NULL cause ALSO means the refusal is NOT
ESTABLISHED, and a run may exist** (PEN-6121, 2026-11-13; migration `014`).
Every coded gate refuses before the run is created and attaches `details.code`,
so a rejection *carrying* a cause does prove no run was queued — and an
*uncoded* one proves nothing. `issues.requestWakeup` creates the run first and
writes its `issue.assignment_wakeup_requested` activity row second, so a throw
in between leaves the run alive, the activity row absent, and this column
`NULL`. Measured once on PEN-5911: run `651a67f2` was created at
`05:36:25.568Z` carrying `contextSnapshot.source = alertmanager-escalation` — a
value only this ladder sets — the comment said "no run was queued for Devops" at
`05:36:58Z`, and that run started at `05:37:59Z` and succeeded. Such a row now
carries a `wake_detail` saying so, and the thread says "could NOT be confirmed"
rather than asserting the negative. To settle one, look for a run with that
`contextSnapshot.source` inside the sweep window; **do not** settle it on the
missing activity row, which is missing by construction here.

⛔ **They are two tokens because the host drops a wake in two ways and only one
of them throws.** `requestWakeup` *rejects* on no assignee, a terminal status,
an unresolved blocker or a budget block — and, downstream, on `company.inactive`
or `agent.not_invokable` (`refused`) — but it *resolves* `{ queued: false }`
when `enqueueWakeup` returns `null`, which it does without throwing on
`heartbeat.wakeOnDemand.disabled`, the heartbeat cooldown, `company.inactive`,
`heartbeat.scheduling_suppressed`, `worktree_execution_cutoff` and the
and `worktree_execution_cutoff` (`declined`). That second set is the commoner
one, and a caller that merely awaits the promise files all of it under
`enqueued` — "the host accepted the wake" — leaving the undelivered query
reading clean while wakes are dropped. **Query both tokens; the partial index
covers both.**

⛔ **PEN-6704 — `deferred` is the THIRD way, and it is not a drop. Do not add it
to an undelivered query.** The sixth gate behind `queued: false` is the
provider-capacity deferral, and this README used to list it under `declined`.
It is a POSTPONEMENT: the host commits a `scheduled_retry` run which the
scheduler re-drives when capacity returns, and reports the fact on a separate
`deferredForCapacity` field. Counting it as undelivered put a postponement in
the numerator of "wakes this platform believed it had delivered and had not" —
PEN-6121's own defect with its sign flipped, a drop asserted that never
happened. It now records `deferred`, which is outside
`UNDELIVERED_WAKE_OUTCOMES` and outside the partial index.

Two consequences when you read this table:

- **`wake_cause` on a `deferred` row is minted by the ladder, not forwarded.**
  The host leaves `undeliveredReason` null on that path by design — it is the
  one `enqueueWakeup` return-null that writes no `skipped` row, so
  `durableSkipReason` is never set. The ladder records
  `provider_capacity_deferred`, matching the token
  `resolveHeartbeatTimerSchedulerExclusionReason` uses for the same condition
  in the core server. Every other value in that column is the host's own.
- **Rows written before 2026-11-15 are not separable.** A `declined` row with a
  null cause is consistent with a capacity deferral *and* with a plain decline;
  the field that distinguished them was discarded before the row was written.
  So the historical undelivered count is an upper bound on drops for this
  reason as well as for the `refused`-without-cause reason in migration `014`.
- **PEN-6719 — a `deferred` row is followed by `not_attempted` rows, and those
  are the ladder working.** A deferral HOLDS the rung without re-waking: the
  host has already committed a `scheduled_retry` run, so re-sending the wake on
  the next sweep would stack a second one on top of it — the shape the core
  server calls a *double-wake bug* and excludes from its own quota-recovery
  retry for the same reason. Those held sweeps record
  `wake_outcome = 'not_attempted'` with
  `wake_cause = 'provider_capacity_deferred'` and a `wake_detail` that says so,
  on an `unattended_rung` row. **Do not read them as the ladder having failed
  to wake anyone** — it declined to, on purpose, and the rung is held rather
  than spent. The hold is bounded by the same budget the delivery retries use
  (`MAX_WAKE_DELIVERY_RETRIES` sweeps), after which the ladder posts one
  hold-spent comment and climbs, so a `scheduled_retry` that never fires cannot
  pin the ladder forever.

  ⛔ The header comment of migration `015` says *"the rung is still HELD for a
  delivery retry, unchanged"*. That was true when written and PEN-6719 made it
  false — the rung is held, the delivery is not retried. Plugin migrations are
  sha256-checksummed, so an applied one cannot be edited; migration `016`
  carries the correction, and this is the second place it is recorded because a
  reader of the table arrives here and not there.

```sql
-- Escalation passes whose wake never reached a run: everything this platform
-- believed it had delivered and had not. Both tokens — querying only
-- 'refused' silently omits the larger half (see above).
--
-- PEN-6121 2026-11-13: this is an UPPER BOUND, not a count. A 'refused' row
-- with wake_cause IS NULL is not established as undelivered (migration 014),
-- so add `wake_cause IS NOT NULL OR wake_outcome = 'declined'` when you need
-- the established-undelivered set rather than the suspected one.
--
-- PEN-6704 2026-11-15: a SECOND reason it is an upper bound, and one no filter
-- can remove. Before this date a provider-capacity deferral recorded
-- 'declined' with a null cause, so some of those rows are postponements with a
-- committed run behind them. They are not separable after the fact. From
-- 2026-11-15 such a wake records 'deferred' and is correctly outside this
-- predicate -- do NOT add it here.
SELECT observed_at, alert_issue_id, alertname, escalation_attempt, wake_outcome
  FROM plugin_alertmanager_184163d1ba.alert_attendance_observations
 WHERE company_id = $1 AND wake_outcome IN ('refused', 'declined')
 ORDER BY observed_at DESC;

-- Attended vs unattended over a window.
SELECT disposition, wake_outcome, count(*)
  FROM plugin_alertmanager_184163d1ba.alert_attendance_observations
 WHERE company_id = $1 AND observed_at > now() - interval '7 days'
 GROUP BY 1, 2 ORDER BY 3 DESC;

-- PEN-6121: WHICH gate dropped the undelivered wakes. `unrecorded` counts rows
-- written before the cause was plumbed, so that bucket shrinking over time is
-- the rollout signal.
SELECT coalesce(wake_cause, 'unrecorded') AS cause, count(*)
  FROM plugin_alertmanager_184163d1ba.alert_attendance_observations
 WHERE company_id = $1 AND wake_outcome IN ('refused', 'declined')
 GROUP BY 1 ORDER BY 2 DESC;
```

⛔ **What this does not do.** It makes non-acknowledgement *visible and
queryable*. It does not make non-acknowledgement *oblige anybody*, and it does
not record whether the resulting work was **executed** — that is a different
question with a different source. A query over this table is not an on-call
rota. It is also not a second place to look: the record adds no channel and no
notification, and nothing is obliged to poll it.

> ⛔ **Amended 2026-11-07 (PEN-2918 (D)).** This paragraph used to end: *"(There
> is deliberately no route or SDK read for this table — 'queryable in the plugin
> namespace' is the whole claim.)"* **That is no longer true**, and the two
> read-only routes below are a deliberate **overturn** of that decision rather
> than a bugfix against an oversight — see *Reading the record* immediately
> below for the argument the overturn rests on.
>
> ⚠️ **The identical claim also sits in
> `migrations/007_attendance_observations.sql`, and it CANNOT BE CORRECTED
> THERE.** Applied plugin migrations are sha256-checksummed by the host
> (`Plugin migration checksum mismatch`), so editing that file would throw at
> worker startup for every company that has already applied it. It is recorded
> here as a known-stale carrier rather than silently left: a reader who opens
> `007` alone will read a sentence this package has since made false.
> `migrations/008_attendance_read_path_note.sql` attaches the correction to the
> table itself with `COMMENT ON`, which is the one adjacent channel that file
> has — `\d+` and `obj_description()` reach it, a reader of the raw `.sql` does
> not.
>
> ⚠️ **`008` is now itself a known-stale carrier, for the same structural
> reason (PEN-6486).** Its `COMMENT ON TABLE` ends *"CAVEAT: the ladder tests
> attendance as an armed monitor or a live blockedBy edge ONLY -- parkedUntil is
> not consulted"*, which has been false since 2026-11-11, and `008` is frozen by
> the same checksum. `migrations/012_attendance_park_disposition.sql` supersedes
> it on the table and on the `disposition` column. **The generalisation worth
> keeping: a `--` header comment in an applied plugin migration is write-once
> and has no successor channel, so put any falsifiable claim in `COMMENT ON`,
> which does.**
>
> ⚠️ **`012` is now a known-stale carrier too, and it is the one that
> qualifies the generalisation above (PEN-6486).** Its `COMMENT ON COLUMN
> ...disposition` claims `attended_park` is written *"if and only if the ladder
> would otherwise have ADVANCED A RUNG"* and that its count is therefore *"a
> direct before/after measure rather than a reshuffle between buckets"*. The
> ordering half is true and the rest is false: the park deferral returns ahead
> of the Alertmanager liveness read, so `attended_park` absorbs some
> `held_alert_clear`. `migrations/013_attended_park_absorbs_held_alert_clear.sql`
> supersedes it on the column, and deliberately leaves the `012` table comment
> alone because that one is accurate.
>
> **Four corrections on one table have now been needed, and the fourth landed
> in a `COMMENT ON` rather than in a frozen header** — so a correctable channel
> is what makes a correction cheap, and it is not what makes a claim true. The
> sharper rule, which `012` needed and did not have: a claim about what a
> determination MEASURES is a claim about every branch that can reach it, so
> enumerate the branches before writing it down. The branch that falsified
> `012` is the `return` a few lines above the one its comment describes.
>
> ⚠️ **Authoring constraint for the next migration in this directory: do not
> put an APOSTROPHE in a `--` header comment.** `stripSqlForKeywordScan` in
> `server/src/services/plugin-database.ts` strips single-quoted STRING LITERALS
> before it strips `--` COMMENTS, so a header apostrophe is parsed as a SQL
> quote. An ODD number across the header shifts the quote parity, swallows the
> real statement, and `normaliseSql` returns the empty string — at which point
> the host refuses the migration at worker startup for every company. Every
> applied file in this directory happens to carry an EVEN count, so the
> landmine has never gone off and nothing else in the repo warns of it; the
> first draft of `013` carried three and was refused.

### Reading the record (PEN-2918 (D))

Two **read-only** routes expose the table, under
`/api/plugins/<pluginId>/api`. Both are `GET`, both are `board-or-agent`, and
both are company-scoped by the host from the `companyId` query parameter.

| route | answers |
|---|---|
| `GET /attendance-observations/summary` | how many observations exist, by `disposition` and `wake_outcome`, over a window — plus `byWakeCause`, the undelivered wakes grouped by the gate that dropped them (PEN-6121) |
| `GET /attendance-observations/undelivered` | every pass whose wake never reached a run (`wake_outcome IN ('refused', 'declined')` — `deferred` is deliberately excluded, PEN-6704: it is a postponement with a committed `scheduled_retry` run, not a drop) |

Both accept `since` (ISO-8601) **or** `sinceHours`; the undelivered listing also
accepts `limit` (default 100, max 500). An unparseable window is a `400`, never
a silent fall back to the default — a window that quietly answered a different
question than the one asked would be this row's own defect, in this row's own
instrument.

```sh
# (a) What has the ladder determined since the 2026-11-06 roll?
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/plugins/$PLUGIN_ID/api/attendance-observations/summary?companyId=$CO&since=2026-11-06T00:00:00Z"

# (b) Which escalations did this platform believe it delivered and did not?
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$BASE/api/plugins/$PLUGIN_ID/api/attendance-observations/undelivered?companyId=$CO&sinceHours=168"
```

⛔ **Why this is not the thing PEN-2918 excludes.** That row refuses *delivery*,
*durability* and *volume* as remedies **by measurement** — its founding datum is
an alert delivered ~4,900 times over 96h with zero delivery failures and zero
action — and the 2026-10-03 ruling on PEN-3315 separately refused a second audit
surface beside Paperclip. The original "no read path" sentence applied that
reasoning to this table. It is **sound about notification and does not transfer
to audit**: a read path nobody is obliged to poll creates no obligation surface.
PEN-2918's second criterion had already required this in its own words — it
closes when a determination is written *and readable*.

It was also overturned on evidence. On 2026-11-07 the question *"is this table
being written at all?"* was asked with the source open and **could not be
answered**, which produced a confident, false *"zero observations can exist"* —
an inference from the wrong population, since rows are appended per ladder
**determination over an already-open alert row**, not per alert row created. An
instrument nobody can read cannot be caught being wrong.

⛔ **Amended 2026-11-11 (PEN-6486). This paragraph used to read: *"Expect the
first summary to look like mass neglect, and do not report it as such. The
ladder's attendance test is `hasArmedMonitor(issue, now) || hasLiveBlocker(...)`
and nothing else — `parkedUntil` appears nowhere in it … Measured 2026-11-07: of
the six open alertmanager-origin rows, five were attended solely by a park. So a
high `unattended_*` count is first evidence that the instrument is miscalibrated
against how this company works."* It was accurate, and it was a caveat about the
wrong path.** The ladder consumed that same predicate when it DECIDED, not only
when it reported: a park-only row satisfied neither term, fell through the
deferral, climbed rungs, and at the top of the chain minted a founder-assigned
`[user-cover]` over a row that was deliberately parked and being worked.
Measured on PEN-6294 — parked 2026-11-10T16:18:51Z to 2026-11-16T10:00Z, rung 2
answered and recorded in its own park reason — whose cover PEN-6464 was minted
7h53m inside that park and sat `todo` with zero comments. 3 of the 13 open
alertmanager-origin rows were park-only that day, and 2 of the 2 open covers
stood over exactly those rows.

**What makes this worth writing down twice:** a blindness documented as a
REPORTING caveat on a read path is silently also a BEHAVIOURAL defect on the
write path whenever both consume the same predicate — and the caveat's own
accuracy and prominence are what stop anyone asking the second question. Three
separate sites (this one, the module header in `src/attendance-read.ts`, and the
`COMMENT ON` in migration `008`) described the quirk correctly and none asked
what the ladder DID with it.

⚠️ **`unattended_*` still does not mean nobody is attending, and the window
matters.** The test is now `hasArmedMonitor || hasLiveBlocker || hasLivePark`,
and a park holds until `parkedUntil` (BLO-68340; the host caps it at 90 days).
Until that change it held for only 6 rung intervals from `parkedAt` — 3h for a
`critical`, 24h for a `warning` — so older `unattended_*` rows include parked
rows that had outlasted the bound. Rows are append-only and never rewritten, so
**any window reaching before 2026-11-11 is a mixture** too: some `unattended_*`
rows in it were written by the two-term test, which could not see a park at all.
`attended_park` cannot appear before the change, so the earliest one dates the
boundary from the table itself. That caveat is returned **inside the summary
response body**, not only here, because a qualification a reader has to go and
find is precisely the failure PEN-2918 measures.

⚠️ **What breaks through a park.** The webhook wakes the owner once, and the
ladder stays held, when:

- a new instance, or one that had resolved, fires at a higher priority than the
  row's (the row's priority is raised); or
- the alert returns to a row that had closed more than one escalation interval
  ago (a quicker flap stays quiet). Moving to a different live row, or a
  hand-closed row whose alert never resolved, does not count.

Nothing else wakes the owner, so an owner who parks and goes quiet holds a
firing alert until the park lapses.

⛔ **Still true, and unchanged by these routes:** nothing polls them, nothing
alerts on them, nothing pages, and no schedule or dashboard depends on them.
Making non-acknowledgement *readable* is not making it *bind*. PEN-2918's
criterion that non-acknowledgement must oblige a named person is **untouched**,
and this estate has no on-call owner **by board decision** (card `b94c4d7d`,
Option B) rather than by omission.

### Liveness is pulled, not assumed (BLO-40739)

Before a rung posts or reassigns anything, the sweep reads
`GET <alertmanagerApiUrl>/api/v2/alerts?active=true&silenced=true&inhibited=true`
for the alertname and branches on the answer:

| read | ladder |
|---|---|
| at least one instance (including **suppressed** — inhibited or silenced is firing, merely not paging) | climbs, and the comment cites the read and its timestamp |
| no instance | **holds**: one informational notice, no reassignment, no close, and the same rung re-armed one interval out |
| unreachable, non-2xx, unparseable, or `alertmanagerApiUrl` unset | climbs (fail-open), and the comment says liveness was **not** verified instead of asserting it |

The ladder's only other resolution signal is `state.resolvedAt`, which is
written solely when Alertmanager *delivers* a resolve webhook. That delivery is
at-most-once — Alertmanager retries bounded by `group_interval`, then gives up,
and a resolved alert is never re-sent — so a webhook outage loses the
resolution permanently and `resolvedAt: null` degrades from "still firing" to
"we never heard". The two are correlated: alerts *about* the Paperclip API are
delivered *to* the Paperclip API. Measured on BLO-40579 (2026-10-05): the
alert's last sample was 23:08Z, Alertmanager logged ~339 failed webhook
notifications between 22:50Z and 23:30Z, and the ladder then claimed "Alert is
still firing" at 23:42Z and reassigned a `critical` to the CTO at 00:12Z.

The read uses Node's own `fetch`, not the host's `ctx.http`: the host's plugin
fetch refuses any target that resolves only to private addresses (an SSRF
guard), and the Alertmanager it must reach is a cluster-internal ClusterIP, so
through `ctx.http` every read failed and the ladder silently fell back to
"not verified". Each read is capped at 5s for the whole exchange — headers
*and* body, so a proxy that answers `200` and then stalls is bounded too —
memoised per alertname within one sweep pass, and the first transport failure
(refused, timed out, body stalled) is reused for the rest of that pass — so a
hanging Alertmanager costs a sweep one timeout, not one per due issue.

Bypassing `ctx.http` also bypasses its `http:`/`https:` scheme allowlist, so
the read applies its own: any other scheme (e.g. `data:`, which would answer
with a body of the configurer's choosing) is not read, and the ladder fails
open with "liveness NOT verified". The comment carries a fixed reason sentence
only; the raw transport or parse error — which can include resolved addresses,
ports, and response bytes — goes to the plugin log, never into the issue. The
manifest declares `http.outbound` for this reach even though the host does not
enforce it on a direct `fetch`, so it shows up where capabilities are reviewed.

The Paperclip pods must also be allowed to reach that address. As read on
2026-10-09 they are not: `monitoring` runs `default-deny-all` and admits
ingress only from `gateway-system` and from inside the namespace, so a
NetworkPolicy admitting the Paperclip namespace to `alertmanager:9093` is a
deploy prerequisite (onprem-k8s). Without it the read times out and the ladder
fails open as described above, at the cost of one 5s timeout per sweep.

Leaving `alertmanagerApiUrl` unset is supported; the ladder then never claims
liveness it did not read. The hold branch deliberately does **not** close or
cancel the issue — an alert row is often the work ticket for the underlying fix
and legitimately outlives its alert.

This uses a plugin job rather than core `executionPolicy.monitor`: the plugin SDK
does not expose monitor policy writes or a callback that can perform `reportsTo`
reassignment and user-cover creation.

Configured per-instance via the host's plugin settings UI. Schema lives in
`src/manifest.ts` (`instanceConfigSchema`).

| Key                  | Type    | Required | Notes |
|----------------------|---------|----------|-------|
| `defaultCompanyId`   | string  | no       | Company that receives alerts when no routing label is set. Defaults to the delivering company; must match it when set. |
| `webhookToken`       | string  | no       | Inline static bearer token for development. AM sends `Authorization: Bearer <token>`. |
| `webhookTokenRef`    | secret-ref | for production deliveries | Preferred production credential. The host verifies it without returning the value to the worker or consuming secret-resolution quota. Must point at a secret Paperclip wrote itself — see Security below. |
| `acceptOnlyLabels`   | object  | no       | Accept-only label filter, e.g. `{ paperclip: "true" }`. |
| `severityToPriority` | object  | no       | Override the default severity map. |
| `autoCloseOnResolve` | boolean | no       | Defaults to true (status → cancelled). Set false for comment-only. |
| `operatorSuppressionHours` | number | no  | How long an operator-closed issue mutes re-fires before the plugin re-opens it anyway. Defaults to 24, clamped to a 720h (30-day) ceiling. `0` = suppress indefinitely (pre-BLO-24234 behaviour). |
| `ownerMap`           | object  | no       | `{ <labelKey>: { <labelValue>: <email> } }`. |
| `fallbackAgentName`  | string  | conditionally | Exact agent name used when no mapped owner or issue route resolves. Ownerless creation is refused if this is missing or ambiguous. |
| `issueRouteMap`      | object  | no       | `{ <labelKey>: { <labelValue>: { projectId, goalId, assigneeAgentId, status } } }`. |
| `alertmanagerApiUrl` | string  | no       | Base URL of the Alertmanager these webhooks come from, e.g. `http://alertmanager.monitoring.svc.cluster.local:9093`. Enables the escalation liveness read above. If unset here, falls back to the host env var `PAPERCLIP_ALERTMANAGER_API_URL` (forwarded to plugin workers); a value set here always wins. Neither set = the ladder still runs but never claims liveness. |
| `prometheusApiUrl` | string | no | Base URL of the Prometheus behind that Alertmanager, e.g. `http://prometheus.monitoring.svc.cluster.local:9090`. Read by the cover CLOSE path only (PEN-6236), to ask whether a source alertname still has any `ALERTS` series (`pending` **or** `firing`). Falls back to `PAPERCLIP_PROMETHEUS_API_URL`. Unset = the close records `liveness_check_unconfigured` and behaves exactly as it did before PEN-6236. |
| `prometheusReadTimeoutMs` | number | no | Per-call cap on that read, headers and body. Defaults to 5000. |
| `coverLivenessRecheckLimitMinutes` | number | no | How long past the close hold a live or unreadable answer may keep deferring a cover's close, measured from the newest member `resolved_at`. Defaults to 240. Past it the cover closes with the verdict recorded. |
| `coverCloseHoldMinutes` | number | no | Minutes every source alert must stay resolved before the cover closes (BLO-42259). Defaults to 15. ⚠ Raising this is NOT the remedy for a cover closing mid-incident — see below. |
| `coverDedupWindowMinutes` | number | no | Width of the board-cover dedup window. Defaults to 120. |

### Cover close: why the source is checked against Prometheus, not Alertmanager (PEN-6236)

The close hold exists so a resolve-then-re-fire does not lose its cover: a
re-fire inside the hold reopens membership. **A re-fire cannot arrive before
`for:` has re-accumulated.** A Prometheus config reload replaces the rule
group, which discards `activeAt`; the alert drops back to `pending` and the
earliest it may fire again is `activeAt + for`. So the reopen branch is
reachable only when `resolve_delivery_lag + hold > for`.

Measured on the Blockcast estate 2026-11-09 over 1199 loaded alerting rules:

| | |
|---|---|
| `for:` median | **900 s — exactly the default hold** |
| `for: > 900 s` | **347 / 1199 = 28.9 %** |
| `for:` max | **259,200 s = 72 h** |
| `keep_firing_for > 0` | 24 / 1199 |

⛔ **Do not fix this by raising `coverCloseHoldMinutes`.** To work by waiting,
the hold would have to exceed the longest source `for:` — unbounded at 72 h
here — and a 72-hour hold re-creates BLO-42259's precursor defect in the
opposite direction: a genuinely resolved cover that never closes.

⛔ **And do not fix it on the alert rules.** Lengthening `for:` makes it
strictly worse (the gap the hold must cover *is* `for:`). `keep_firing_for`
would work but is per-rule across 1199 rules, where the hold is one config
value.

The fix is a CHECK with a deadline. **Alertmanager has no representation of
`pending`** — an alert enters it only once it fires — so the question is
unanswerable with the instrument the plugin already had. Prometheus answers it
as `ALERTS{alertstate="pending"}`.

| Prometheus says | inside `coverCloseHoldMinutes + coverLivenessRecheckLimitMinutes` | past it |
|---|---|---|
| an `ALERTS` series exists (`pending` **or** `firing`) | close deferred, `close_deferral_count` incremented | closes, `close_verdict = source_live_recheck_expired` |
| no `ALERTS` series for the alertname | closes, `close_verdict = source_cleared` | same |
| unreadable / unparseable / non-2xx | close deferred | closes, `close_verdict = liveness_check_unavailable` |
| not configured | closes immediately, `close_verdict = liveness_check_unconfigured` (no extra query is issued) | same |

**The selector deliberately carries no `alertstate` matcher.** An `ALERTS`
series exists only while an alert is pending *or* firing, so its mere presence
answers the question — has the condition cleared? — and both states answer no.
Asking only for `alertstate="pending"` is a fail-open: a rule that has already
re-fired in Prometheus, whose firing webhook Alertmanager has not yet delivered,
has no *pending* series, so the close would read "not pending" and stamp
`source_cleared` over a live alert. `reopenOpenCoverMembership` cannot undo
that — it only touches covers with `cancelled_at IS NULL AND closing_claimed_at
IS NULL` — so the late webhook mints a *new* cover instead, which is defect A's
fix causing defect B. (Caught in review on head `90aeb9d2`.)

`unknown` is never folded into `cleared`. Every way the read can break produces
the same empty-vector *shape* as the good news, so the three states are kept
distinct and only an actual completed, well-formed read that found no series at
all permits a `source_cleared`.

⚠️ **The check is keyed on `alertname` only, so it is coarser than the cover.**
A different series of the same alertname — another namespace, another
`company_id` — being live defers this cover's close. That errs conservatively
and is bounded by the recheck window, but it means `source_live_recheck_expired`
and `close_deferral_count` can over-attribute: they say *some* series of that
alertname was live, not necessarily this cover's. Read them that way in a
census.

⚠ **Only `source_cleared` is positive evidence.** A census over
`close_verdict` that counts the other four as clears is making exactly the
error the column exists to expose.

### A re-minted cover carries its predecessor's content (PEN-6236)

On a ladder restart `escalationAttempt` resets and the rung-3 branch mints a
**new** cover from the fixed template. Measured 2026-11-09: 14 covers against
7 distinct source alerts, so half of all covers ever minted are re-mints of a
source that already had one — and each arrived carrying nothing its
predecessor had been told.

A cover minted for an alertname that already had one now carries a `Previous
cover for <alertname>` section naming the predecessor row, its close verdict,
and a bounded excerpt of its most recent furnished comments. Plugin-authored
(`[alert-escalation]`), system and deleted comments are excluded — carrying
those forward would fill the section with the machine's own sentences, which
is precisely the content that is *not* furnished.

Two details that are easy to get wrong and are both load-bearing:

- **The comments are sorted by `createdAt` before slicing.**
  `ctx.issues.listComments` reaches `issues.listComments(issueId)` with no
  options, and that defaults to `order: "desc"` — so the page arrives
  newest-first and a naive `.slice(-N)` takes the N *oldest*, shipping the
  predecessor's opening remarks and dropping the later executable dispositions
  this whole section exists to carry. Sorting rather than reversing makes it
  independent of that default.
- **Agent mentions in the carried text are defused**, `[@Name](agent://…)` →
  `@Name`. There is one mention syntax on this platform and it carries no
  courtesy register, so copying a predecessor's comment verbatim would
  re-assert every wake it contained, onto a new row, about a cover that has
  already closed. The lookup is fail-safe in
the direction that keeps the cover: any error degrades the section and is
logged, never blocks the mint.

### Example `AlertmanagerConfig` YAML

```yaml
# Alertmanager-side — points AM at this plugin's webhook endpoint.
receivers:
  - name: paperclip
    webhook_configs:
      - url: https://paperclip.example.com/api/plugins/<instance>/webhooks/alertmanager
        send_resolved: true
        http_config:
          authorization:
            type: Bearer
            credentials_file: /etc/alertmanager/secrets/paperclip-token
route:
  receiver: paperclip
  # Group by alertname ALONE for a route whose receiver is this plugin.
  #
  # This plugin fences aggregate creation on `[alertname, paperclip_dedupe_domain]`
  # (`src/aggregate-key.ts`), and most rules set no dedupe domain, so for those the
  # fence key is alertname-only. Every label you add here splits one fence's worth
  # of alerts across several Alertmanager groups, which are dispatched
  # CONCURRENTLY — they then race that one fence, the losers exhaust the 3s
  # fence-wait budget, and the webhook answers 502. Alertmanager retries and no
  # alert is lost, but the delivery-error rate is permanently red.
  #
  # Measured on Blockcast's cluster with `group_by: [alertname, namespace]`:
  # ~115 such responses in a 6h window (BLO-41683). An earlier revision of this
  # example recommended `[alertname, severity]`, which has the same defect for any
  # alert whose rule emits more than one severity.
  #
  # This example has a single receiver, so `group_by` sits on the root route. If
  # you have other receivers, move it onto a child route that matches this plugin
  # (and match the other receivers off first), so they keep whatever grouping
  # suits them — a Slack receiver generally wants `namespace` so the message can
  # name it.
  group_by: [alertname]
  repeat_interval: 4h
```

### Example plugin-side instance config (UI form values)

```yaml
defaultCompanyId: 11111111-1111-1111-1111-111111111111
webhookTokenRef: "<secret reference for the bearer token Alertmanager sends>"
acceptOnlyLabels:
  paperclip: "true"
autoCloseOnResolve: true
ownerMap:
  class:
    paperclip_claude_k8s: support@blockcast.net
    paperclip_data_volume: support@blockcast.net
    physical_infra_proxmox: support@blockcast.net
    physical_infra_ceph: support@blockcast.net
    physical_infra_bmc: support@blockcast.net
    physical_infra_disk: support@blockcast.net
  team:
    platform:   alice@blockcast.net
    networking: ned@blockcast.net
fallbackAgentName: Alert Triage
issueRouteMap:
  class:
    physical_infra_proxmox:
      projectId: 9a6f627e-0f16-4b46-acc1-811acd1f548e
      goalId: 94c9f942-7067-4fde-a313-b3ee30d72f70
      assigneeAgentId: d2ade02d-112c-4da2-b61f-2301254a154c
      status: todo
    physical_infra_ceph:
      projectId: 9a6f627e-0f16-4b46-acc1-811acd1f548e
      goalId: 94c9f942-7067-4fde-a313-b3ee30d72f70
      assigneeAgentId: d2ade02d-112c-4da2-b61f-2301254a154c
      status: todo
    physical_infra_bmc:
      projectId: 9a6f627e-0f16-4b46-acc1-811acd1f548e
      goalId: 94c9f942-7067-4fde-a313-b3ee30d72f70
      assigneeAgentId: d2ade02d-112c-4da2-b61f-2301254a154c
      status: todo
    physical_infra_disk:
      projectId: 9a6f627e-0f16-4b46-acc1-811acd1f548e
      goalId: 94c9f942-7067-4fde-a313-b3ee30d72f70
      assigneeAgentId: d2ade02d-112c-4da2-b61f-2301254a154c
      status: todo
```

The bundled Blockcast plugin ships these `class` routes as defaults so fresh
deploys and plugin reinstalls keep alerts owned instead of unassigned. The
physical infrastructure routes were added for BLO-12202:

| Class | Default owner | Escalation policy |
|-------|---------------|-------------------|
| `paperclip_claude_k8s` | `support@blockcast.net` | Paperclip platform incident support queue. |
| `paperclip_data_volume` | `support@blockcast.net` | Paperclip shared storage support queue. |
| `physical_infra_proxmox` | `support@blockcast.net` | Physical infrastructure operations support queue for Proxmox node/API/cluster alerts. |
| `physical_infra_ceph` | `support@blockcast.net` | Physical infrastructure operations support queue for Ceph health/quorum/OSD alerts. |
| `physical_infra_bmc` | `support@blockcast.net` | Physical infrastructure operations support queue for iDRAC/BMC sensor and reachability alerts. |
| `physical_infra_disk` | `support@blockcast.net` | Physical infrastructure operations support queue for SMART/NVMe/RAID/disk-wear alerts. |

Alert rules must set `labels.class` to one of these exact values for the
shipped map to match. Instance config is merged on top, so operators can
override any shipped route or add more routes in the settings UI without
losing the default map for other classes. Use that override path when a site
has a narrower physical-infra owner than the broad support queue.

The plugin also ships default `issueRouteMap` entries for the four
`physical_infra_*` classes. Those entries create issues in the Blockcast
Physical Infrastructure Telemetry & Alerting project, link the CDN+ goal,
assign the Staff Engineer agent queue, and set the initial status to `todo`.
Owner-map email routes still exist for notification ownership, but the issue
route decides the project/goal queue when both maps match. A label
`paperclip_assignee_email` override still wins for one-off assignment
overrides; annotation overrides follow the existing owner-resolution chain
below.

### Owner resolution chain (§7.7)

First hit wins:

1. `alert.labels.paperclip_assignee_email`
2. `ownerMap[<label>][<value>]` matched against `alert.labels`
3. `alert.annotations.paperclip_assignee_email`
4. the exact configured `fallbackAgentName`

If no mapped user, issue-route assignee, or unique fallback agent resolves, the
delivery emits `alertmanager.owner.fallback_failed` and creates no issue.

Resolved emails are looked up against `ctx.users.findByEmail` and cached
per email in plugin state (`owner-by-email:<email>`). Negative results are
cached too (empty string) so a missing user doesn't cause repeated lookups.

#### Retrofitting an owner onto an alertname that is already firing (BLO-40764)

**An open issue with no agent can be re-routed without closing it.** Add the
annotation (or the `ownerMap` entry) and the next delivery applies it. An open
issue that already holds an agent cannot — and that includes every row the
plugin itself assigned from `fallbackAgentName` (or an `issueRouteMap` agent)
at creation, which is most rows created since ownerless creation was refused.
Reassign those in Paperclip.

Until BLO-40764 the chain above ran on the **creation** path only. One alertname
owns one aggregate issue for as long as that issue is open — and "open" includes
`backlog`, so a row parked for alert fatigue counts — which meant a correct,
deployed `paperclip_assignee_email` was silently inert for the life of that row.
Nothing surfaced it from either side: the rule read as configured, and the row
read as merely stale. `RelayAtsProbeBRed`/`CRed` spent 6 days that way.

Every delivery now re-reads the chain and applies the result, on **two** narrow
conditions:

- **Only an explicitly configured owner retrofits** — the label override, the
  `ownerMap`, and the annotation override. The `issueRouteMap` and the
  `fallbackAgentName` legs are deliberately *not* consulted on re-fire: those
  resolve for nearly every alert, so including them would mass-reassign every
  legacy ownerless row on its next delivery.
- **An existing `assigneeAgentId` is never overwritten**, and a resolved *user*
  is applied only to a row with no assignee at all. A row that is user-assigned
  but agent-null can still gain an agent — it has no wake path, which is the
  defect being fixed — but a deliberate reassignment, by a human or an agent, is
  left alone. To hand a row to a different agent, reassign it in Paperclip; the
  plugin will not fight you for it.

A row an operator closed is also left alone while its close is still suppressing
re-opens (see *Operator suppression* below) — assigning an owner there would be
the same resurrection by a side door.

Each applied retrofit logs (naming the agent or user it applied) and emits
`alertmanager.owner.retrofitted`, labelled by `alertname` only. If you add an
annotation and that counter never moves for its alertname, check, in order:

- the row already holds an agent — most often the `fallbackAgentName` agent the
  plugin stamped at creation — which a retrofit never overwrites (see above);
- an earlier link in the chain (a `paperclip_assignee_email` *label*, or an
  `ownerMap` entry matching one of the alert's labels) is shadowing your value.

### Issue creation floor and rule-level opt-out

Two gates keep low-value alerts from becoming issues at all:

- **`severity: info` creates no issue.** The gate is *creation-only* and runs
  after the re-fire branch, so an `info` issue that already exists (filed
  before this floor) still gets refreshed and still closes on resolve.
  Emits `alertmanager.webhook.below_issue_floor`.
- **`paperclip_issue: "false"`** — as a label *or* an annotation — suppresses
  the alert at **any** severity. Like the floor, the gate is *creation-only*: it
  suppresses the **firing** path entirely (no issue created, no existing one
  refreshed, no state written, no suppression anchor banked) but deliberately
  lets the **resolved** path through. Emits
  `alertmanager.webhook.issue_opt_out`.

A third gate suppresses *actionability* rather than creation:

- **`severity: none` is filed terminal and unowned.** This is the heartbeat
  band — Prometheus' `Watchdog` (`vector(1)`) is its only member and fires
  forever by design. The row is kept because it is the only live evidence the
  in-cluster delivery leg accepts POSTs, but an alert that can never resolve
  must not carry an owner: an assigned row that can never legitimately close
  recirculates through agent assignment and `stranded_assigned_issue` recovery
  forever. So the issue is created — and on every re-fire kept — `done` with no
  assignee, and owner-map / `issueRouteMap` resolution is skipped entirely. No
  escalation-ladder exemption is needed: `none` maps to no
  `escalationDeadlineMinutes`, so `nextEscalationAt` is already `null`.

  `done` rather than unowned-`todo` on purpose. Heartbeat selection is by
  assignee, so both are inert — but an ownerless `todo` row is
  indistinguishable from a stranded issue on every triage surface, and this one
  would be re-minted on every fire, forever. A terminal row is honestly
  terminal.

  Unlike the two gates above, this one is **not** creation-only: every re-fire
  re-clears the assignee on the issue, the state record, *and* the emitted
  firing event. A creation-only guard would leave rows filed before the policy
  — and any row something later assigns — stuck in the loop, which is the same
  one-shot patch as unassigning by hand. The re-fire also bypasses
  `decideRefire`: that helper reads any `done` row as an *operator* close
  (BLO-24234) and would mute the fingerprint for the suppression window, then
  re-open it as `todo` when the window expired — re-manufacturing exactly the
  actionable row this gate exists to prevent. A terminal close is the plugin's
  own doing, so there is no operator intent to honour.

  The terminal set is a constant (`TERMINAL_SEVERITIES`), deliberately not a
  config key: a configurable list is what would make a plugin-closed `done` row
  ambiguous with an operator close, and `none` has exactly one member here.

Letting resolve through is what keeps the opt-out from wedging the issues it was
added to silence. Gating it too would mean `handleResolved` never runs for an
opted-out rule, so `state.resolvedAt` would stay `null` and the issue would
never reach a terminal status — and `advanceIssueLadder` returns early only on
`resolvedAt`, `escalationComplete`, or a terminal issue status. The escalation
sweep would keep climbing the ladder, waking agents, and eventually file a
`[user-cover]` board escalation for a rule that was explicitly opted out and
whose alert had already resolved. That is the normal adoption path, not an edge
case: operators opt a rule out *because* it has already been filing noisy
issues, so a tracked issue usually exists at that moment.

This does not weaken the guarantee for a rule opted out from the start: with no
issue ever filed there is no state row, and a resolved delivery for an unknown
fingerprint is dropped without touching anything.

Both are permanent policy decisions, so a failure to write their telemetry is
logged but does not fail the delivery — otherwise Alertmanager would redeliver
an alert that will be dropped identically every time. A non-string
`paperclip_issue` is refused rather than coerced
(`alertmanager.alert.malformed` with `label: paperclip_issue`). The same metric
also counts an ignored `paperclip_priority` under `label: paperclip_priority`,
which drops nothing — filter on `label` before reading the series as lost
alerts.

### Severity → priority defaults

| Severity | Priority |
|----------|----------|
| critical | critical |
| page     | critical |
| warning  | medium   |
| info     | medium   |
| ticket   | low      |
| (other)  | medium   |

`info` remains explicit for compatibility, but the firing creation floor runs
first, so it creates no new issue. Accepted `critical`, `warning`, and custom
severities continue through this mapping.

`warning → medium` is deliberate and is the BLO-20576 change. `warning` is the
fleet's dominant severity — 698 of 993 post-ship issues — and 84.6% of its
aged cohort auto-cancelled when the alert cleared on its own, against 76.0%
for `critical`. A band that is mostly self-resolving and accounts for 70% of
volume cannot also be the second-highest priority without debasing the scale
for every other source: at the time BLO-20576 was filed this one plugin held
51 open `critical` and zero `medium`/`low`. `medium` keeps the issue
dispatchable and inbox-visible; `low` would not, because a `low` row falls off
the 500-row inbox page on a deep lane (BLO-39015).

Two overrides, in precedence order:

1. **`paperclip_priority` alert label or annotation** — per-rule escape
   hatch, read from the same surfaces as `paperclip_issue` and
   `paperclip_dedupe_domain` (the label wins when both are set). A rule whose
   warnings genuinely are not self-resolving declares that on itself, next to
   its own `severity`, instead of dragging the whole band up:

   ```yaml
   - alert: CephFsCapacityCritical
     labels:
       severity: warning
       paperclip_priority: high
   ```

   The value is validated against `critical`/`high`/`medium`/`low`
   (case-insensitive, trimmed). Anything else is ignored and the severity map
   applies — an unrecognised value must not reach `issues.create` and fail the
   whole delivery, and a `PrometheusRule` is not a trusted enough surface to
   pass straight through to the API. A non-string value (an unquoted YAML
   number or bool) is ignored on the same path rather than thrown on; the
   envelope type-guard deliberately does not validate label entries, so
   calling a string method on one would fail the whole batch and make
   Alertmanager redeliver into the same crash.

   An ignored value is **not silent**: it logs a `warn` naming the value and
   the resolved fallback, and counts `alertmanager.alert.malformed` with
   `label: paperclip_priority`. A typo
   like `paperclip_priority: hgih` would otherwise be indistinguishable from
   an absent label, on the one surface whose entire purpose is overriding a
   default. The alert is still filed — unlike a malformed `paperclip_issue`,
   which drops it, because that label decides whether an issue exists at all.

   The value prices a **newly created** issue only. An alert that joins an
   already-open aggregate issue for its alertname leaves that issue's priority
   alone — rewriting it would also overwrite an operator's manual
   re-prioritization. Adding the label to a rule that is firing right now
   therefore takes effect on the next issue filed for that alertname, once the
   open one closes; re-prioritize the open issue by hand if it cannot wait.

   An alert with **no** `severity` label resolves under the key `unknown`, so
   an operator's `severityToPriority: { unknown: … }` entry applies to it.
2. **`config.severityToPriority`** — operator-wide remap of a severity.

### Aggregate creation identity

The canonical creation key is
`alert-aggregate:v1:[<alertname>,<paperclip_dedupe_domain-or-null>]` and is
stored in `originFingerprint`. Without an explicit domain, distinct label sets
for one alertname converge on one open issue. Set `paperclip_dedupe_domain` as a
label or annotation when a rule intentionally needs separate resource domains.

The host enforces one open row per company and aggregate key with
`issues_active_alertmanager_aggregate_creation_uq`. The plugin also takes a
short-lived aggregate creation claim before calling issue creation so concurrent
losers re-check for the winner instead of reaching external identifier
allocation. Each attached fingerprint is tracked in
`alertmanager_aggregate_members`; resolving one member closes the shared issue
only after the last unresolved sibling clears. Same-fingerprint re-fires that
point at an older terminal issue rebind to the current active aggregate winner.

### What an aggregate row's description means (BLO-42850)

**An aggregate row is not a single-subject row, and its body says so.** Do not
read the `**Summary**` / `**Severity**` / `### Labels` block at the top as *the*
alert this row is about — it describes **one representative member**. When the
row has more than one active member, an `### Active members (N)` table lists
every one of them, by fingerprint, with its own `started`, `severity`, and the
labels that differ across the aggregate.

This matters for triage specifically. The protocol is to falsify the alert
against Alertmanager before closing; on an aggregate row you must falsify
**every fingerprint in that table**, not just the one named at the top.
Falsifying only the representative is what reopened
[BLO-41538](https://paperclip.blockcast.net/BLO/issues/BLO-41538): the body
named a member that had already cleared while its siblings were still firing, so
correct protocol produced a wrong close.

Three properties the bridge now guarantees, and which a reader may rely on:

| property | why |
|---|---|
| The representative is always an **active** member, and on an untouched row is the fingerprint in `originId` | the body and `originId` cannot name different alerts. A re-firing member is rendered **in place**, at its join position, so the founder re-firing behind a later joiner (Alertmanager re-sends every member each `repeat_interval`) does not hand the representative to that joiner |
| `**Started**` is **non-decreasing** for the life of the row | it is the oldest-joined member's `first_seen_starts_at`, which the member upsert writes through a `COALESCE(existing, EXCLUDED)` so a value already present is never rewritten (migration 006). It is the **aggregate's** start, not the current episode's — the current firing is rendered separately as `**Latest firing**` when the two differ, and that field *may* move backwards. Only members on a **live** row count — one with an active member, or the row being written, which covers an open row whose members have all resolved (`autoCloseOnResolve: false`, or a withheld resolve-cancel). Member rows are never deleted, so a member that resolved with an earlier, finished row is ignored, and if it fires again onto a different row the upsert restarts its join order and anchor there — a newly filed row is never dated from a previous incident |
| A resolve that leaves siblings firing **re-renders** the body | the resolve path refreshes the description, so the representative swaps to a survivor instead of the body being pinned to a cleared alert |

Route (b) from the ticket — refusing any body write from a member other than
`originId` — was **not** taken. It is ~3 lines and needs no migration, but it
cannot satisfy the third property: once the creating member resolves, the body
is pinned to a cleared alert permanently, which makes the wrong-close failure
permanent rather than removing it.

Members written before migration 006 carry neither a snapshot nor an anchor.
They render as a fingerprint-only line, and the row's `**Started**` falls back
to the current firing until an anchor exists — i.e. a pre-006 aggregate keeps
the old defect for exactly that long. Both columns are re-populated by that
member's next firing delivery, which Alertmanager sends every
`repeat_interval`, so **there is no backfill job** — the data self-heals within
one interval. The anchor it then records is that delivery's `startsAt`, not the
episode the row was really opened for; the original is not recoverable, and an
anchor that is stable from here beats one that keeps moving. A row whose
members are *all* unsnapshotted keeps the description it already has rather
than being rewritten into a bare fingerprint list.

Note the issue **title** is still built from one alert and is not revised on
re-fire. That is deliberate — a title that churned with every member would make
the row unrecognisable between heartbeats — so the title is a label, not an
inventory. The body is the inventory.

### Writing on an alert row — what survives a sync (PEN-6218)

**The top of an alert row's `description` is plugin-owned. Anything you write
there is overwritten, silently, within one `repeat_interval`.** Every firing,
join, rebind and resolve path publishes a WHOLESALE `description` PATCH
carrying the freshly rendered body — that is the point, and it is what the
three guarantees above rest on: a body that drifted from the alert is the
wrong-close mechanism BLO-41538 was reopened for.

What makes it expensive is that the loss is invisible from the writing side.
Measured first-party on
[PEN-4835](https://paperclip.blockcast.net/PEN/issues/PEN-4835): **69**
description rewrites on one row, at a ~65-minute cadence, and an agent's
append-only write survived **11 minutes**. The write returns 200, a same-run
read-back verifies byte-exact, and the revert lands minutes later in another
actor's transaction with no comment and no event the writer would think to
watch.

So the row now carries a split point:

```
<rendered body — re-rendered on every sync, your edits here are discarded>

---

⚠️ Everything above this line is re-rendered ... Notes written below the line
are preserved across syncs ...
<!-- paperclip-plugin-alertmanager:notes-below -->
<everything here is carried forward verbatim, forever>
```

| | |
|---|---|
| **Writing durable state on an alert row** | put it **below** the marker, or in a **comment**. The plugin writes `description`, `status` and the assignee pair, and never touches comments |
| **The marker string** | `<!-- paperclip-plugin-alertmanager:notes-below -->`. It is a contract with rows already on disk — renaming it orphans every one of them and their notes are lost on the next sync |
| **The banner wording** | rendered *above* the marker, i.e. in the half the plugin rewrites, so an edit to it reaches every live row on its next sync rather than only rows filed afterwards |
| **A row written before this shipped** | has no marker. An append made on a body this render still reproduces byte-for-byte is rescued on the first sync (the shape measured on PEN-4835); anything else falls through to the pre-PEN-6218 behaviour and is lost, which is no worse than before |
| **A render that SHRANK** | the rescue is refused. A prefix match alone does not mean "notes were appended": a smaller render of the same alert is a prefix of a bigger one, so a two-member aggregate losing a member would otherwise read its own `### Active members (2)` table — naming the alert that just cleared — as notes and carry it forward forever. `looksSelfRendered` in `description-notes.ts` refuses any tail that opens with a section this plugin renders, or with a table row. It errs toward refusing, because losing a note costs one sync on a legacy row and keeping stale rendered content is permanent |
| **Notes that quote the marker** | safe. The split is on the **first** occurrence, so a copy inside someone's notes costs a duplicated marker, never their text |
| **Composing onto a row you looked up** | pass the **ROW**, never `row.description`. `issues.list` clips `description` to its first 1200 code points and flags the clip as `descriptionTruncated`; `issues.get` returns the column whole. `composeDescription` takes the row so that flag travels with the body, and refuses a known prefix rather than reading the missing marker as "no notes" (PEN-6796) |

⚠️ **PEN-6796 — the durability claim above was FALSE on the aggregate-attach
path until 2026-11-17, and the loss is silent.** `findActiveAggregateIssue`
resolves its row through `issues.list`, so it was handed the 1200-code-point
PREFIX. On any row whose rendered half is longer than that the marker is
itself past the clip, so the split point is missing, the legacy prefix rescue
cannot match a stored prefix shorter than the render, and `preservedNotes`
returns `"\n"` — every byte of notes dropped. Measured on PEN-5068: marker at
code point 1485, a 9,709-byte standing block destroyed in one write, by the
delivery that attached a second provider's fingerprint to the aggregate. It
fires on an ATTACH or a REBIND and not on the ordinary same-fingerprint sync,
which reads its row with `issues.get` — which is why the row survived 15
consecutive re-renders and died on the 16th.

The quieter half of the same defect: when the rendered head is SHORT the
marker survives the clip, so the notes are found and returned — truncated at
1200. Nothing is reported and the note simply comes back shorter.

`findActiveAggregateIssue` now re-reads the full column before returning, so
every caller composes onto a complete body. If that re-read fails there is no
complete body to compose onto, and the **aggregate attach or rebind is deferred
for that sync** rather than publishing the prefix: no description or state
mutation is applied, and the retry does the operation in full. That trade is
deliberate — a stale projection is visible and self-correcting, while a note
destroyed in another actor's transaction is neither.

⚠️ **Rows written before the #3854 deploy.** Nothing is permanently lost: the
destroyed text is intact in `GET /api/issues/:id/field-revisions`, which is
why this was `high` and not `critical`. A row that lost its notes shows a
below-marker region of exactly one byte (`"\n"`) — that signature, with a
machine-authored revision (`createdByAgentId: null`), is the fingerprint of
this defect rather than of a hand edit. The aggregate attach and rebind paths
now re-read the full body in the deployed build; keep the revision-recovery
procedure for historical victims only.


The rescue is best-effort and one-shot by construction — it runs only while a
row has no marker, and the row acquires one on its first sync. The two ways it
can be wrong are deliberately asymmetric: dropping a note that quotes one of
our own headings costs that one sync, while mistaking a dropped render for
notes is permanent and re-asserts a cleared alert. `looksSelfRendered` is the
guard, and it must be kept in step with `issue-mapping.ts` — a section added to
the renderers and not listed there is not a crash, it is a silent return to the
permanent failure.

**Not taken: suppressing the write when the body is unchanged.** The churn is
real — those 69 rewrites re-sent one byte-identical 3,182-char body — and it is
*not* what was fixed here. Two things to know before anyone does fix it.

On its own it would not have reached this defect at all. The comparison it
implies is *rendered vs. stored*, and a row carrying agent text is by
definition not equal to the render, so the write lands and the text is still
destroyed. It suppresses writes on exactly the rows that have nothing to lose.

With the preservation above in place it becomes exact — `composeDescription`
is a fixed point, so *composed vs. stored* is byte-equality including the notes
half — and a steady alert would then write nothing at all. What stops it being
a free win is that it retires an observable: the terminal-severity branch
touches the row on **every** re-fire *on purpose*, so `updatedAt` keeps proving
the in-cluster delivery leg accepts POSTs (`webhook-handler.ts`, the
`terminal && issue` branch), and the test helpers in
`aggregate-description.test.ts` assert an issue write per delivery for the same
reason. Someone has to price that trade and re-home that evidence; it is not a
prerequisite for anything above.

### Channel precision policy

**Cancellation rate is not the precision metric. Do not use it.** The resolve
path writes `status: "cancelled"` whenever `autoCloseOnResolve` is left at its
default `true` (`webhook-handler.ts`, `constants.ts`), so *every alert that
fires and then clears normally produces a cancelled issue*. "Cancellation
rate" is approximately "fraction of alerts that self-resolved", and no healthy
channel drives it below the 73.6% baseline BLO-20576 was filed against —
measured over the 14 days to 2026-10-08 it was **96.5% of terminal rows while
the channel demonstrably improved**. The threshold originally written here was
unfalsifiable; this replaces it.

**Intended precision, and the three measures that can actually move:**

1. **Ownership — target 100%, currently met.** Zero issues created with no
   agent and no user owner. Last ownerless row was 2026-09-11; the fail-closed
   fallback in `owner-resolver.ts` is what holds this. A regression here is a
   defect, not noise: an unassigned `todo` has no wake path at all.
2. **Priority distribution — target: `critical` + `high` below 50% of created
   rows.** Was 100% at filing, 90.1% in September. This is the measure the
   `warning → medium` change targets; on the September mix it moves ~70% of
   volume out of `high`. `critical` stays reserved for `severity: critical`
   and `severity: page`.
3. **Creation volume per continuously-firing series — target: flat.** An alert
   firing for a week should hold one issue, not seven. Dedupe by aggregate key
   and fingerprint is what holds this; a rise means dedupe is leaking, which
   is a plugin bug.

**What we do when precision is missed.** Each measure has a different owner
and a different remedy, and conflating them is what produced two years of
"the alerting is too noisy" with nothing actionable attached:

- Ownership regressions and volume-per-series regressions are **plugin bugs**.
  File against this package.
- A priority distribution that stays top-heavy after this change is an
  **alert-rule labelling problem**, not a plugin problem — the plugin files
  what the rule declares. The remedy is re-labelling the offending rules at
  source, or opting them out with `paperclip_issue: "false"`. The eight rules
  that produced 156 of the 302 cancelled `warning → high` rows in the
  2026-10-04 cohort (`AlloyWedgeHealerJobFailed`, `PodPodInitializingStuck`,
  `HeadscaleRouteStateDrift`, `HarborPinGuardJobFailed`,
  `PodContainerCreatingStuck`, `CephFsMountUnhealthy`,
  `PaperclipControlPlaneContainerRestarted`,
  `PaperclipApiOldestMissingCommitAge`) are self-healing conditions; a
  `*JobFailed` alert for a healer that retries and succeeds should not file an
  issue at all.
- **A self-resolving condition should auto-resolve and never become an
  issue.** BLO-20576 named this as "legitimate and probably better" and the
  data supports it for exactly that class. The mechanism already exists
  (`paperclip_issue: "false"` plus the `info` floor); what is missing is its
  application to those rules, which is rule config and lives with the owning
  team, not here.

### Observability drill-in links

The plugin renders these annotation keys (and the alert's `generatorURL`)
as a `### Drill in` markdown section in the issue body. Anything else
ending in `_url` is ignored.

| Annotation key   | Renders as |
|------------------|------------|
| `dashboard_url`  | Dashboard |
| `trace_url`      | Tempo trace |
| `profile_url`    | Pyroscope flamegraph |
| `logs_url`       | Loki / journal logs |
| `flow_query_url` | Hubble flow query |
| `runbook_url`    | Runbook |
| (alert.generatorURL) | Source query in Prometheus |

### Operator suppression, and what a re-fire does (BLO-24234)

Every re-fire of a known fingerprint takes exactly one of four branches. The
branch is decided by `decideRefire()` in `webhook-handler.ts` and each one emits
a distinct metric, so "the alert delivered but I see no issue" is answerable
from telemetry rather than by reading the issue body's `Started:` timestamp.

| Issue status at re-fire | Closed by the plugin? | Outcome | Metric |
|---|---|---|---|
| open (any non-terminal) | — | refresh description | `alertmanager.firing.deduped` |
| `cancelled` | yes — `pluginClosedAt` set | re-open → `todo` | `alertmanager.firing.reopened` |
| `cancelled` with `pluginClosedAt` **absent** | unknown — legacy row, or an aggregate member whose close a sibling landed; falls back to `resolvedAt` | re-open → `todo` | `alertmanager.firing.reopened` |
| `done` or `cancelled`, closed at or after the alert cleared | no, but nothing was firing (PEN-7554) | re-open → `todo` | `alertmanager.firing.reopened` |
| `done`, or `cancelled` with `pluginClosedAt: null`, closed while firing | no (**operator** closed it) — inside window | stay closed, stay quiet | `alertmanager.firing.suppressed` |
| as above — window expired | no | re-open → `todo` + comment | `alertmanager.firing.suppression_expired` |
| issue unreadable / deleted | — | leave state intact | `alertmanager.firing.issue_missing` |

**Authorship is recorded, not inferred (BLO-31736).** That middle column used to
read `resolvedAt in state`, and the code matched it. It was wrong: `resolvedAt`
says only *"the alert last cleared"*, which is also true when the resolve path's
terminal guard **declined** to close an issue an agent had already closed by
hand. So a deliberate `done` was read as "the plugin closed this", re-opened to
`todo` on the next re-fire, and cancelled by the resolve after it — once per
fire/clear cycle, indefinitely, ending in a plugin-authored `cancelled` that
looks like a normal auto-close on every triage surface. It also made the
suppression row above unreachable for any alert that had *ever* resolved, i.e.
every flapping alert — precisely the ones operators close by hand.

`pluginClosedAt` is now written only on the branch where the plugin's own
`cancelled` patch actually landed, and cleared by any firing delivery that
observed the issue's status. Two details worth knowing when reading the table:

- **`done` is never a close of ours.** The plugin's only status writes are
  `todo` and `cancelled`, so a `done` row was always dispositioned by someone
  else — true even for state rows written before this field existed.
- **An absent `pluginClosedAt` means authorship is unknown**, and falls back to
  `resolvedAt`. Two rows land there: one written before the field existed, and
  one belonging to an **aggregate** whose close this member deferred to a
  sibling. The second case is why the record cannot simply be `null` when our
  own cancel did not land here: `pluginClosedAt` is per-fingerprint, but the
  close it records happens to the aggregate's *shared* issue, and only the last
  member to resolve lands it. A non-last member that kept asserting `null` read
  its own aggregate's close as an operator close and muted the next genuine
  recurrence.
  The fallback is asymmetric on purpose: reading our close as an operator's
  would *mute a live recurring alert* for a whole window, while the reverse
  costs one unwanted re-open. Legacy rows drain on their first firing — even
  one whose issue read fails: that write records what the fallback would have
  concluded and still clears `resolvedAt`, which is also the escalation sweep's
  bail-out and must not stay set against a firing alert.

`alertmanager.firing.deduped` is still emitted on **every** re-fire, so existing
dashboards keep working; the metrics above narrate what the re-fire actually did.

**Why the window exists.** Closing an alert issue by hand means "stop nagging
me", and the plugin honours that. But an unbounded mute is a footgun: a
fingerprint is `hash(sorted(labels))`, so a provider-agnostic alert such as
`LLMProxyHighErrorRate` re-uses **one** fingerprint across every future root
cause. Before this change, one operator closing a noisy issue muted that alert
permanently — the webhook kept delivering 200s, the state row kept updating, and
nothing was visible in any open-status view. That is the failure mode behind the
2026-08-08 investigation in BLO-23405/BLO-24234.

"The alert cleared" means every member sharing the row had resolved: the
latest member `resolved_at` is compared with the issue's `completedAt` /
`cancelledAt`. A close made while any member was still firing is an operator
close as before. This is the close the withheld-cancel comment asks for.

A member whose resolve was never delivered still counts as firing, so a close
stays muted for the window. The lost-resolve sweep resolves such a member once
Alertmanager no longer holds the alert, but it runs only when
`reconcileReceivers` is set.

Suppression is anchored on the issue's own close time when the row has one
(BLO-57636), else on the **first re-fire observed against the closed issue**,
and the anchor is not refreshed by later re-fires — otherwise the window would slide
forever and never expire. Closing the issue again after a re-open starts a fresh
window. Set `operatorSuppressionHours: 0` to restore the old unbounded mute.

Any other value is clamped to `MAX_OPERATOR_SUPPRESSION_HOURS` (720h / 30 days)
before it is converted to milliseconds. Rejecting only non-finite input is not
enough: the conversion multiplies by 3.6e6, so anything above ~5e301 overflows
to `Infinity` and `now - anchor >= Infinity` is never true — and a merely large
finite value (1e15 hours is ~1e11 years) never expires either. Both re-create
the unbounded mute this section exists to prevent, reachable through a config
typo rather than a code path. `0` stays the one explicit, documented way to ask
for indefinite suppression on purpose.

**Known asymmetry, deliberate:** if the state row is lost *and* the issue is
terminal, `recoverStateFromIssue()` declines to adopt it and a fresh issue is
filed instead. After a state loss the plugin cannot tell whether the close was
its own or an operator's, and for a paging system a visible duplicate is a safer
failure than an inherited mute.

## Security

- **Always set `webhookTokenRef` in production** (or `webhookToken` for local
  development). Without a token the
  webhook endpoint rejects every request — there is no "open" mode.
- **`webhookTokenRef` must point at a secret Paperclip wrote itself.**
  Authentication compares digests host-side, so it needs a digest of the secret
  VALUE. Paperclip stores one for secrets it created (`local_encrypted`, and
  provider-managed versions). A secret IMPORTED as an external provider
  reference — for example an existing AWS Secrets Manager ARN registered by
  reference — stores a fingerprint of the *reference* instead, and cannot be
  verified. Configure one of those and every delivery fails permanently:
  `onHealth()` reports `degraded` naming the company, and the worker logs
  `points at an external provider reference, which cannot be verified
  host-side`. Create the token as a Paperclip secret rather than importing it.
- **Anonymous floods are free, wrong-token floods are cheap.** A request with no
  `Authorization: Bearer` header is rejected before any host call, and
  verification is metered on its own budget rather than the secret-resolution
  budget — so neither can starve genuine deliveries of the resolution quota they
  need (BLO-20706, BLO-20738).
- **IP allowlist at ingress** as defense in depth. Alertmanager pods reschedule on
  restart and their pod IP changes; allowlist the namespace's pod CIDR
  rather than per-pod IPs.
- **mTLS is the V2 upgrade path** for stronger mutual auth (spec §11 Q4).
  Static bearer is V1 because it's the lowest-friction way to get rolling.
- The bearer credential config is read for the delivering company **per
  delivery** and is never written to plugin state or logs. Secret-ref values
  remain in the host process; the worker receives only the comparison result.
  A config update takes effect on the next request, and a restart can never leave
  the worker holding a stale (or absent) token.

### Config is resolved per delivery, per company

Plugin config is company-scoped, and `setup()` has no company context — so the
host hands every worker an **empty** bootstrap config, on single- and
multi-company instances alike (`plugin-loader.ts`: "Workers receive an empty
bootstrap config and must use `ctx.config.get(companyId)` at runtime"). On a
multi-company instance you will also see:

```
plugin-loader: multiple company configs; legacy bootstrap scope disabled  {configuredCompanyCount: 3}
```

`ctx.config.get()` with no argument therefore returns `{}`. Webhook deliveries
carry the host-selected `companyId`, and this plugin resolves both config and
bearer token from it per request (`src/config-scope.ts`).

There is deliberately **no fallback** to the `setup()` snapshot. The module
globals are only ever populated by `onConfigChanged`, which the host fires per
company without telling the worker which company it was — so they hold
"whichever company saved config last". Serving that to a different company's
delivery would check the request against the wrong tenant's bearer token and
then file the resulting issues under the wrong tenant's `defaultCompanyId`.

A company whose config cannot be read, or which has none stored, gets its
delivery **failed** (502), not dropped. Returning normally would make the host
record the delivery `success` and answer 200, which tells Alertmanager the alert
was accepted and stops it retrying — so a transient config-RPC blip would
destroy the alert rather than delay it. The one case that is still dropped is a
delivery carrying no `companyId` at all, because no retry can supply one.

The delivering company is also **authoritative over `defaultCompanyId`**. The
host chose that tenant by matching the endpoint key, so it is an authenticated
fact; the stored `defaultCompanyId` is an operator-typed string inside that
tenant's own row. When the row omits it, it is filled in from the delivering
company. When it names a *different* company, the delivery is failed rather
than honoured — otherwise the issue calls target a tenant outside this
invocation's scope, the host denies them, and `handleWebhook`'s per-alert catch
swallows the denial, producing a 200 with no issue filed anywhere.

### Alert state is scoped per company

The per-fingerprint dedup row lives in **company** scope
(`{scopeKind: "company", scopeId, stateKey: "alert:<fingerprint>"}` — see
`alertStateRef` in `src/constants.ts`), keyed on the company the tracked issue is
filed into.

It used to live in `instance` scope, shared by every tenant. Alertmanager
fingerprints are derived from alert labels, so two tenants running the same alert
rules routinely produce the *same* fingerprint: company B's firing delivery would
find company A's row and update/re-open A's issue instead of creating B's, and a
B resolution would close A's issue.

Rows written by an older build are read through and migrated into their owning
company's scope on first sight, gated on the row's own `paperclipCompanyId` — so
a row is only ever adopted by the company whose issue it actually tracks.

**If you are writing another plugin, do not resolve credentials in `setup()`.**
Doing so fails in a way that hides itself: saving config fires
`onConfigChanged` and re-hydrates the cached value, so the fault disappears the
moment you touch config and returns at the next worker restart with no config
change to blame. Diagnosed in BLO-20049, where it rejected 100% of alert
deliveries with `502 unauthorized` while the stored config was perfectly valid;
it then recurred twice more (BLO-20467) for a combined ~3h15m of dead alerting.

Known limitation: the `check-alert-escalations` sweep still reads those module
globals, so it sweeps exactly one company — whichever saved config last — and
stays idle after a restart until an `onConfigChanged` supplies a scope. Both are
logged when they happen rather than failing silently. Fixing it properly needs a
host API to enumerate a plugin's configured companies, which `PluginConfigClient`
does not expose today (BLO-20595). Delivery is unaffected.


### Concurrent writers of one alert-state record (BLO-20650)

Two independent paths mutate the same `alert:<fingerprint>` row, and both are
read-modify-writes: the **inbound webhook** (firing, re-fire, resolve) and the
**`check-alert-escalations` sweep** (hold, rung advance, chain exhausted).

They are not symmetric, and the fix follows that asymmetry:

- The **webhook is authoritative.** It is reporting what Alertmanager says is
  true right now, so it writes unconditionally and always wins.
- The **sweep is speculative.** It reads the record, then spends several awaits
  — `listComments`, `agents.get`, and on the cover rung an entire issue
  creation — before writing `{ ...state, ... }` back. Every field it did not
  intend to change rides along stale.

The field that made this expensive is `resolvedAt`. A resolve landing inside
the sweep's window was silently reverted to `null`, so the ladder advanced a
rung on an alert that had already cleared — and *stayed* wrong, because nothing
re-derives a resolution once it has been overwritten. The observable cost is a
page, a reassignment, and eventually a `[user-cover]` row for an incident that
is over.

Every sweep-side write now passes `ifMatch` to `ctx.state.set`, a
compare-and-swap added to the plugin SDK for this
(`PluginStateClient.set(..., { ifMatch })`). The host applies the write only
while the stored value is still exactly the one the sweep read, and performs
the comparison and the write in **one** `UPDATE` statement — so unlike a
re-read immediately before the write, there is no window left for the webhook
to land in. `value_json` is `jsonb`, so the comparison is structural equality
on the normalized document and needed no schema change.

A refused swap is a **normal outcome, not an error**: the webhook won, and the
sweep abandons the rung and re-decides on the next tick against fresh state.
Rejection is raised with `code: "state_precondition_failed"` (distinct from
`fencing_generation_lost`, which answers "am I still the owner?" rather than
"is my read still current?"), and the sweep logs it at `info`. Crucially the
swap sits **ahead of** the rung's user-visible effects, so losing it aborts
before anyone is paged rather than after.

The chain-exhausted rung is the one exception to that ordering, and it is
compensated rather than reordered. Its cover issue is deliberately created
*before* the swap: claiming the state first would write
`escalationComplete: true`, which the guard at the top of every later sweep
short-circuits — so a `createCover` that then failed would leave the alert
never covered at all, silence exactly where a board escalation belongs. A
resolve winning the swap at that point would otherwise leave the cover open
with an unresolved member, since the resolve's own cascade ran before the cover
existed. The sweep therefore re-reads the winning record and, if it resolved
the alert, runs the cover cascade itself
(`recordSourceResolvedAndCloseCovers`). That is idempotent by construction and
only cancels a cover whose every member has resolved, so a storm-batched
sibling that is still firing keeps the cover open. The "chain exhausted"
comment sits behind the swap, so a **refused** swap posts no announcement for
an alert that has already cleared. A swap that **succeeds** in that same window
still can: the resolve is mid-delivery and has not stored `resolvedAt` yet, so
the rung posts "Agent chain exhausted with this issue still open" on the source
issue. Since BLO-40739 that announcement asserts nothing about the alert: it
carries the liveness line — a timestamped live read, or an explicit "liveness
NOT verified". And with `alertmanagerApiUrl` set, the liveness read runs before
the cover is created, so an alert Alertmanager already reports clear *holds*
the ladder instead of reaching this rung at all; what is left is a resolve that
clears between that read and the swap, or an instance with no URL configured.
The cover is still closed by the resolve's post-commit cascade below, so the
announcement is the only residue.

That compensation only fires when the swap is **refused**, which left one more
interleaving open (BLO-33497). The webhook's cover cascade ran *before* it
stored `resolvedAt`, so a resolve could cascade while the cover did not yet
exist — nothing to mark — and then store `resolvedAt` only *after* the sweep's
swap had already succeeded. The swap succeeding means no compensation runs, and
no later resolve will ever cascade into that cover again: an open
`[user-cover]` with an unresolved member, for an alert that has cleared,
permanently.

The obvious repair — move the cascade behind the state write — is wrong, and
the existing tests say so. `ctx.state.set` is the delivery's **commit point**,
and every side effect is deliberately sequenced ahead of it so that a failure
leaves `resolvedAt` unwritten and the retry redoes the lot. Moving the cascade
past it swaps a concurrency orphan for a failure orphan: a cascade that throws
would leave a record asserting the alert is over with its cover uncleaned.

So `handleResolved` cascades **twice**, and the two calls answer different
failures:

- **ahead of the commit point** — makes cover cleanup a precondition of
  recording the resolution. A throwing cascade aborts the delivery with nothing
  recorded.
- **behind the commit point** — catches a cover that did not exist yet when the
  first call ran. A swap that *succeeds* means the sweep read, created its cover
  and claimed all before the commit, so by the time the second call runs the
  cover is there to be closed.

Between them there is no window: the sweep compensates the refused-swap half,
and the post-commit cascade covers the succeeded-swap half. The second call is
close to free — `recordSourceResolvedAndCloseCovers` early-returns when the
alert never joined a cover (the common case), re-marking is
`COALESCE(resolved_at, now())`, and the close is a single-UPDATE claim only one
caller can win. If it throws, the delivery still fails and the retry's
pre-commit cascade closes the cover, which by then exists.

### Bearer rotation in a Kubernetes deployment

In a typical onprem-k8s deployment the bearer value lives in three places
that all have to move together. Skipping any one of them strands a stale
copy that either fails auth or drifts silently. Use this order to avoid a
gap where Alertmanager presents the new value but the plugin still verifies
the old one (or vice versa):

1. Generate the new bearer (`openssl rand -base64 32`).
2. Patch the K8s `Secret` Alertmanager mounts as `credentials_file`. In
   the Blockcast/onprem-k8s layout this is
   `monitoring/alertmanager-receivers` key `bearer-token`. AM picks up the
   change automatically on its next config reload (`POST /-/reload` if
   you want to force it).
3. Update the plugin instance config `webhookToken` to the same new value.
   The worker reads company config on each webhook delivery, so no worker
   restart is required.
4. (Defense in depth) Patch the second K8s `Secret`
   `paperclip/paperclip-alertmanager-webhook-token` so the env-driven
   `autoConfigureAlertmanagerFromEnv` bootstrap helper can re-seed a
   fresh deploy. Holds the same value as step 2; keep them in lockstep.
5. Verify with a synthetic AM webhook delivery:
   ```sh
   kubectl -n paperclip exec paperclip-0 -- wget -qS -O- \
     --header="Authorization: Bearer $NEW_TOKEN" \
     --header="Content-Type: application/json" \
     --post-data='{"version":"4","status":"firing","alerts":[{"status":"firing","labels":{"alertname":"BearerRotationProbe","severity":"info"},"annotations":{},"startsAt":"...","endsAt":"0001-01-01T00:00:00Z","fingerprint":"rotation-probe-1"}]}' \
     http://127.0.0.1:3100/api/plugins/paperclip-plugin-alertmanager/webhooks/alertmanager
   ```
   Expect `HTTP 200` with `{"status":"success"}`.

## Build and test

```sh
pnpm --filter paperclip-plugin-alertmanager typecheck
pnpm --filter paperclip-plugin-alertmanager test
pnpm --filter paperclip-plugin-alertmanager build
```
