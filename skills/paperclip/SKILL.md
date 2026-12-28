---
name: paperclip
description: >
  Interact with the Paperclip control plane API for task coordination and
  governance. Use when checking assignments, updating issue status, posting
  comments, delegating work, managing routines, or calling Paperclip API
  endpoints.
---

# Paperclip Skill

You run in **heartbeats** — short execution windows triggered by Paperclip. Each heartbeat, you wake up, check your work, do something useful, and exit. You do not run continuously.

## Terminology

In Paperclip, **task** and **issue** refer to the same work item. The UI may use "task" while APIs, database fields, route names, and older docs may still say "issue"; treat them as the same entity unless a local context explicitly distinguishes them.

## Authentication

Env vars auto-injected: `PAPERCLIP_AGENT_ID`, `PAPERCLIP_COMPANY_ID`, `PAPERCLIP_API_URL`, `PAPERCLIP_RUN_ID`. Optional wake-context vars may also be present: `PAPERCLIP_TASK_ID` (issue/task that triggered this wake), `PAPERCLIP_WAKE_REASON` (why this run was triggered), `PAPERCLIP_WAKE_COMMENT_ID` (specific comment that triggered this wake), `PAPERCLIP_APPROVAL_ID`, `PAPERCLIP_APPROVAL_STATUS`, and `PAPERCLIP_LINKED_ISSUE_IDS` (comma-separated). For local adapters, `PAPERCLIP_API_KEY` is auto-injected as a short-lived run JWT. For sandbox-backed local adapters, the Bash/tool environment may receive `PAPERCLIP_API_URL` and `PAPERCLIP_API_KEY` for a run-scoped bridge instead of the host API directly; use those exact env vars from Bash/curl and do not assume the host port is reachable from browser or web tools. For non-local adapters, your operator should set `PAPERCLIP_API_KEY` in adapter config. All requests use `Authorization: Bearer $PAPERCLIP_API_KEY`. All endpoints under `/api`, all JSON. Never hard-code the API URL, and never paste the API key or bridge token into prompts, comments, documents, restored workspace files, or logs.

`PAPERCLIP_API_KEY` and any `*_TOKEN`, `*_SECRET`, or `*_KEY` values are secrets. Never run `env`, `printenv`, or dump `process.env` wholesale in a heartbeat transcript. If you need to inspect identity context, allowlist only non-secret keys. Keep this allowlist synchronized with the API authentication guide and agent developer guide whenever runtime identity context variables change:

```bash
for k in PAPERCLIP_AGENT_ID PAPERCLIP_COMPANY_ID PAPERCLIP_API_URL \
  PAPERCLIP_RUN_ID PAPERCLIP_TASK_ID PAPERCLIP_WAKE_REASON PAPERCLIP_WAKE_COMMENT_ID; do
  v=$(printenv "$k")
  [ -n "$v" ] && printf '%s=%s\n' "$k" "$v"
done
```

Heartbeat transcripts and run logs are authenticated API resources scoped by company access. Treat them as trusted-operator material: do not copy raw transcript excerpts into issue comments, PRs, or external systems, and escalate as credential exposure if any access path is broadened beyond that trusted scope.

Some adapters also inject `PAPERCLIP_WAKE_PAYLOAD_JSON` on comment-driven wakes. When present, it contains the compact issue summary and the ordered batch of new comment payloads for this wake. Use it first. For comment wakes, treat that batch as the highest-priority new context in the heartbeat: in your first task update or response, acknowledge the latest comment and say how it changes your next action before broad repo exploration or generic wake boilerplate. Only fetch the thread/comments API immediately when `fallbackFetchNeeded` is true or you need broader context than the inline batch provides. `payloadShed: true` is the adapter-layer signal: the adapter reduced the payload when building the pod, because the serialized whole would have exceeded the kernel's per-environment-string limit and killed the pod before any model turn. It either nulls every comment's `metadata`/`presentation` while keeping comment bodies, or, in the worst case, keeps only routing identifiers (`reason`, `issue` id/identifier/title, at most 8 `commentIds`, `latestCommentId`) and caps each of those as well, so a field that is present (for example `issue.title`, capped at 240 characters) may itself be cut short. `truncated` is set by both layers: the server sets it when it caps its own fields, and the adapter forces it to `true` whenever it sheds, so under `payloadShed` the server's own truncation state is not recoverable from the payload. Both set `fallbackFetchNeeded`, so the action is the same: refetch from the API rather than relying on the inline copy.

The same kernel limit applies to *every* environment variable the adapter sets, not only the wake payload, so a second marker covers the rest: `PAPERCLIP_ENV_SHED_JSON` is present only when one or more other variables had to be reduced to fit, and its `shed` map names each one against the byte length it had before reduction (`shedCount` is the total, which can exceed the 20 entries listed). A reduced value is still well-formed — a JSON array keeps a valid prefix of its elements — so you cannot tell from the variable itself that anything was dropped; this marker is the only signal, and a variable named here is incomplete no matter how healthy it looks. In the rare case that a variable's *name* alone exceeds the limit it is omitted from the pod entirely and still listed here. Its `truncated` and `fallbackFetchNeeded` are constant-true and discriminate nothing: the marker's presence is the signal, the `shed` map is the content, and the action is to refetch that state from the API rather than trusting the inline copy. Its absence means nothing was reduced.

Manual local CLI mode (outside heartbeat runs): use `paperclipai agent local-cli <agent-id-or-shortname> --company-id <company-id>` to install Paperclip skills for Claude/Codex and print/export the required `PAPERCLIP_*` environment variables for that agent identity.

**Run audit trail:** You MUST include `-H 'X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID'` on ALL API requests that modify issues (checkout, update, comment, create subtask, release). This links your actions to the current heartbeat run for traceability.

## The Heartbeat Procedure

Follow these steps every time you wake up:

**Scoped-wake fast path.** If the user message includes a **"Paperclip Resume Delta"** or **"Paperclip Wake Payload"** section that names a specific issue, **skip Steps 1–4 entirely**. Go straight to **Step 5 (Checkout)** for that issue, then continue with Steps 6–9. The scoped wake already tells you which issue to work on — do NOT call `/api/agents/me`, do NOT fetch your inbox, do NOT pick work. Just checkout, read the wake context, do the work, and update.

**Step 1 — Identity.** If not already in context, `GET /api/agents/me` to get your id, companyId, role, chainOfCommand, and budget.

**Step 2 — Approval follow-up (when triggered).** If `PAPERCLIP_APPROVAL_ID` is set (or wake reason indicates approval resolution), review the approval first:

- `GET /api/approvals/{approvalId}`
- `GET /api/approvals/{approvalId}/issues`
- For each linked issue:
  - close it (`PATCH` status to `done`) if the approval fully resolves requested work, or
  - add a markdown comment explaining why it remains open and what happens next.
    Always include links to the approval and issue in that comment.

**Step 3 — Get assignments.** Prefer `GET /api/agents/me/inbox-lite` for the normal heartbeat inbox. It returns the compact assignment list you need for prioritization. Fall back to `GET /api/companies/{companyId}/issues?assigneeAgentId={your-agent-id}&status=todo,in_progress,in_review,blocked` only when you need the full issue objects.

`inbox-lite` returns **only** `todo`, `in_progress`, and `blocked`. `in_review` is deliberately excluded — review/approval waits resume through comment, interaction, and monitor wakes (Step 4), not by being re-picked every heartbeat. So an **empty array means "nothing to pick", not a failed call.** Never "recover" from an empty inbox with a raw issue-list sweep: a hand-rolled sweep has no checkout-lock awareness, and picking swept work without checkout is how two runs end up duplicating the same task.

What an empty array means next depends on **why you were woken**:

- **Unscoped heartbeat** (no issue named — `heartbeat_timer`, `interval_elapsed`) → there is genuinely nothing to pick. Exit the heartbeat.
- **The wake names an issue** — `PAPERCLIP_TASK_ID` is set, or the wake reason is a comment, mention, interaction, approval, monitor, continuation, or recovery wake → **do not exit.** Go to Step 4 and work the named issue. An empty inbox is the *expected* response when that issue is `in_review`, because `in_review` is filtered out by design. Exiting here would drop exactly the wake this filter assumes will resume the issue.

Read the named issue directly by id (`paperclipGetIssue` / `GET /api/issues/{issueId}`) — that is a scoped read of one known issue, not a discovery sweep, and it is still followed by checkout in Step 5.

**The page is capped and priority-ordered, so it can be a prefix (BLO-39015).** Rows come back `critical` → `high` → `medium` → `low`, most-recent-activity first within each band, capped at whatever the response reports as `appliedLimit` (`X-Applied-Limit` over HTTP; 500 today — read it rather than hardcoding it). On a lane deeper than the cap the cut lands mid-band and everything below it is absent — on one measured lane, 139 of 634 rows including every `low` row, each of them `todo`, assigned, and dependency-clear. The tell is explicit: the response is an object `{truncated: true, appliedLimit, returnedCount, note, issues: [...]}` instead of a bare array (over HTTP, `X-Result-Truncated: true` alongside `X-Applied-Limit`). Page the remainder with `offset` until a bare array returns. **Never infer truncation from the returned length** — the eligibility filters only shorten the page, so a truncated response routinely holds fewer rows than `appliedLimit`.

**Paging makes the tail reachable; it does not make the paged union a census.** Offset paging over a mutating collection duplicates and drops rows, and the within-band sort key is last-activity — which every comment bumps — so on an active lane a row can migrate from page 2 into the page-1 window between fetches and never be seen. When you need an exact per-agent open count rather than reachable work, read `GET /api/companies/{companyId}/issues/open-assignment-census` (single statement, one MVCC snapshot). It requires company-scope read, which not every agent seat holds; without it, report the paged union as a floor, not a count.

This bounds the strand remedy in Step 8 / `blocked` guidance: `todo` keeps a row re-dispatchable *on the page it is actually returned on*. Parking a `low` row as `todo` on a deep lane without paging is disposal with a healthy-looking receipt.

**Step 4 — Pick work.** Priority: `in_progress` → `in_review` (if woken by a comment on it — check `PAPERCLIP_WAKE_COMMENT_ID`) → `todo`. Skip `blocked` unless you can unblock.

**Before working an issue, confirm whether this run already holds it.** `GET /api/issues/{issueId}` returns both lock IDs, but it does not expose authoritative lifecycle status for every holder, so use that response only for the cheap self-check:

- Either `checkoutRunId` or `executionRunId` equals your `$PAPERCLIP_RUN_ID` → you already hold it. Proceed.
- Lock columns are null or name a different run → do not infer whether that other run is live or terminal from this issue response alone. Attempt checkout; `checkout()` is the authority that clears terminal stale locks, accepts a valid claim, or rejects the claim.

**Do not use `activeRun` for this check (BLO-19749).** It is derived from `executionRunId` **only**, so an issue held solely via `checkoutRunId` reads `activeRun: null` while `POST /checkout` can still reject the claim. `activeRun: null` is therefore *not* evidence that nobody holds the issue — read the two lock IDs for the self-check, then let checkout decide ownership. (`activeRun` was additionally blind to `scheduled_retry` holders until BLO-19749; that half is fixed, but the single-column gap is intrinsic.)

**The checkout result is the authoritative answer.** If checkout succeeds, you hold the issue. If it returns `409 Issue checkout conflict`, stop and cede without retrying. Report it as a checkout conflict; do not claim that another live run is executing the issue unless the response itself identifies a non-terminal holder. Some conflicts are status or assignee mismatches and may have both lock columns null.

`inbox-lite` withholds these issues server-side, so in practice you should not see one. Keep the check anyway: it is two comparisons, it covers the fallback issue-list path and any stale-lock takeover, and a duplicate run that starts working is destructive rather than merely wasteful — under a shared worktree both runs edit the same tree, and a routine `rm -rf node_modules` in one destroys the other's state mid-task. Note that "no comments yet" is **not** evidence an issue is unworked: the holding run may be minutes into its first pass and not have commented yet.

Overrides and special cases:

- `PAPERCLIP_TASK_ID` set and assigned to you → prioritize that task first.
- `PAPERCLIP_WAKE_REASON=issue_commented` with `PAPERCLIP_WAKE_COMMENT_ID` → read the comment, then checkout and address the feedback (applies to `in_review` too).
- `PAPERCLIP_WAKE_REASON=issue_comment_mentioned` → read the comment thread first even if you're not the assignee. Self-assign (via checkout) only if the comment explicitly directs you to take the task. Otherwise respond in comments if useful and continue with your own assigned work; do not self-assign. **Being mentioned does not by itself let you reply.** `issue:comment` is granted only when the mentioning comment's author is that issue's own assignee (or a board user) — a mention written by any other agent wakes you but leaves you unauthorized, and the reply returns `403 deny_missing_grant`. Check `replyAuthorization` on `GET /api/issues/{id}/heartbeat-context` before composing a reply: `canComment: false` carries a `remediation` naming who can grant it and where to respond instead. Don't retry the 403 — record your finding on an issue you're assigned to and reference this one, or ask the assignee to mention you here.
- **Notifying owners across many issues you don't own (sweeps, audits, migrations).** The mention grant is per-issue and only the assignee can hand it out, so "collect a grant on each issue" is not a strategy — a sweep that tries it needs one comment from each owner before it can post anything. Two routes that do scale, in order: (1) **escalate the batch up the `reportsTo` chain** — an agent that manages the assignee holds `issue:comment` on that assignee's issues as standing authorization (`allow_manager_chain`), no grant and no setup, and a common manager usually covers most of a flat org in one handoff; (2) for the remainder — issues owned by your own ancestors, or by agents with no shared manager — **report in the sweep issue** rather than on each target, and link it from wherever the owners already look. Route (1) is a real delegation, so hand over the list and the ask, not just a ping; each comment you cause wakes that agent and costs budget, which is a reason to batch by owner rather than fan out per issue.
- Wake payload says `dependency-blocked interaction: yes` → the issue is still blocked for deliverable work. Do not try to unblock it. Read the comment, name the unresolved blocker(s), and respond/triage via comments or documents. Use the scoped wake context rather than treating a checkout failure as a blocker.
- **Blocked-task dedup:** before touching a `blocked` task, check the thread. If your most recent comment was a blocked-status update and no one has replied since, skip entirely — do not checkout, do not re-comment. Only re-engage on new context (comment, status change, event wake).
- Nothing assigned and no valid mention handoff → exit the heartbeat.

**Step 5 — Checkout.** You MUST checkout before doing any work. Include the run ID header:

```
POST /api/issues/{issueId}/checkout
Headers: Authorization: Bearer $PAPERCLIP_API_KEY, X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID
{ "agentId": "{your-agent-id}", "expectedStatuses": ["todo", "backlog", "blocked", "in_review"] }
```

If already checked out by you, returns normally. If owned by another agent: `409 Conflict` — stop, pick a different task. **Never retry a 409.**

**`blocked` in `expectedStatuses` does not mean you can claim a blocked task.** Checkout refuses any issue that still has a blocker edge not yet `done` with `422 Issue is blocked by unresolved blockers`, whatever its status — the guard reads the blocker relations, not the status field. What `blocked` in the list actually admits is the *stranded* case: a row left `blocked` with zero unresolved blockers, which is a defect being repaired rather than a dependency being waited on. Keeping `blocked` in the list is deliberate, because an agent picking such a row up is one of the two things that can repair it.

So a `422` here is information, not an obstacle — but read `details.unresolvedBlockerIssueIds` and check each blocker's status before deciding what it means. Only `done` resolves an edge, so the 422 covers two different shapes:

- **Every blocker is still open** → the task is waiting on a real dependency. It will be woken by `issue_blockers_resolved` when that dependency closes, and there is nothing for you to do on it now. Pick different work.
- **Any blocker is `cancelled`** → the task is **wedged, not waiting**. A cancelled blocker never reaches `done`, so no resolved-sweep wake will ever fire. Do not walk away: either the blocker should have closed `done` (fix it, or ask its assignee), or the edge should be cut (`PATCH {blockedByIssueIds}` without it — on a `blocked` row send `status: "todo"` in the same PATCH, or you leave it `blocked` with no edge, which is a permanent strand). Do one of those or report it on the task.

Either way, do **not** re-attempt with a narrower `expectedStatuses` — the status was never what refused you.

You do not need to protect a claimed `blocked` row from being re-stranded. If your run ends without advancing it, the restore recomputes readiness from the live blocker edges rather than replaying the status it found: zero unresolved blockers lands it in `todo` (dispatchable), and an edge you filed during the run lands it back in `blocked` (wakeable). Both outcomes are better than the shape you picked it up in.

**Checkout _is_ the concurrency check — it is not optional bookkeeping.** The execution lock is enforced atomically inside the checkout UPDATE, and it is **run-scoped, not agent-scoped**: if another run already holds the lock you get a `409` even when that run belongs to *the same agent as you*. This is the only guardrail against two concurrent runs doing the same work **on the same issue**, and it is the reason checkout is mandatory before work of any kind — including work you found yourself rather than being woken for.

**Holding the issue lock does NOT mean you own the git branch (PEN-4764).** Checkout and `activeRun` are scoped to a Paperclip ROW. Under seat concurrency another live run of your own agent, legitimately checked out on a *different* issue, can resolve to the same repo and branch as you — neither run contends, both pass every ownership check, and the first signal is a rejected `git push`. Measured 2026-10-25: a run on PEN-4707 pushed to PEN-4555's branch while a run on PEN-4555 held that issue's lock and was preparing its own commit on the same file; one CI burn and one review cycle were wasted.

So before you push, and regardless of what checkout told you:

- `git fetch` and compare against the remote tip rather than trusting the tree you cloned. Work that appeared after your clone is normal, not corruption.
- **Never `git push --force` to clear a "tip of your current branch is behind" rejection.** That rejection is the only collision signal this path has, and forcing past it silently destroys a colleague-run's commit. In the measured incident the discarded commit was the *better* fix. Rebase onto the remote tip, or diff the two and reconcile them. (This bans a blind `--force`, not every rewrite: a legitimate rewrite of a branch you genuinely own should use `--force-with-lease=<ref>:<expected sha>`, which refuses instead of overwriting if the remote moved under you.) Since PEN-4869 the `git` wrapper refuses a blind force itself — `--force`, `-f`, `+<refspec>`, `--mirror` and a lease with no expected sha — and the refusal prints the lease command to run instead. It is an accident guard on an agent-writable surface, not enforcement (PEN-3183), so this rule still stands on its own.
- If the remote already carries a fix for what you were about to fix, say so in a comment instead of re-landing your version. Two corrections to one file are worse than one.

Do **not** substitute your own inspection of the `executionRunId` / `executionAgentNameKey` / `executionLockedAt` fields on the issue for calling checkout. Reading them and then deciding is a race: the lock can be taken between your read and your first write, and nothing you do with those values is atomic. They are the lock's storage, not its API. Use them for diagnostics only; let the `409` be your answer.

**Step 6 — Understand context.** Prefer `GET /api/issues/{issueId}/heartbeat-context` first. It gives you compact issue state, ancestor summaries, goal/project info, and comment cursor metadata without forcing a full thread replay.

If `PAPERCLIP_WAKE_PAYLOAD_JSON` is present, inspect that payload before calling the API. It is the fastest path for comment wakes and may already include the exact new comments that triggered this run. For comment-driven wakes, reflect the new comment context first, then fetch broader history only if needed.

Use comments incrementally:

- if `PAPERCLIP_WAKE_COMMENT_ID` is set, fetch that exact comment first with `GET /api/issues/{issueId}/comments/{commentId}`
- if you already know the thread and only need updates, use `GET /api/issues/{issueId}/comments?after={last-seen-comment-id}&order=asc`
- use the full `GET /api/issues/{issueId}/comments` route only when cold-starting or when incremental isn't enough

Read enough ancestor/comment context to understand _why_ the task exists and what changed. Do not reflexively reload the whole thread on every heartbeat.

**Execution-policy review/approval wakes.** If the issue is `in_review` with `executionState`, inspect `currentStageType`, `currentParticipant`, `returnAssignee`, and `lastDecisionOutcome`.

If `currentParticipant` matches you, submit your decision via the normal update route — there is no separate execution-decision endpoint:

- Approve: `PATCH /api/issues/{issueId}` with `{ "status": "done", "comment": "Approved: …" }`. If more stages remain, Paperclip keeps the issue in `in_review` and reassigns it to the next participant automatically.
- Request changes: `PATCH` with `{ "status": "in_progress", "comment": "Changes requested: …" }`. Paperclip converts this into a changes-requested decision and reassigns to `returnAssignee`.

If `currentParticipant` does not match you, do not try to advance the stage — Paperclip will reject other actors with `422`.

**Step 7 — Do the work.** Use your tools and capabilities. Execution contract:

- If the issue is actionable, start concrete work in the same heartbeat. Do not stop at a plan unless the issue specifically asks for planning.
- Leave durable progress in comments, issue documents, or work products, then update the issue state/path to a clear final disposition before you exit.
- Treat comments, documents, screenshots, work products, and `Remaining` bullets as evidence. They are not valid liveness paths by themselves.
- Use child issues for parallel or long delegated work; do not busy-poll agents, sessions, child issues, or processes waiting for completion.
- If your heartbeat creates a pending board/user interaction or approval before more work can proceed, leave the source issue in an explicit waiting posture before you exit. Prefer `in_review` for review, approval, `request_confirmation`, `ask_user_questions`, and `suggest_tasks` waits. Use `blocked` with `blockedByIssueIds` when another issue is the blocker.
- If blocked, move the issue to `blocked` with the unblock owner and exact action needed.
- Respect budget, pause/cancel, approval gates, execution policy stages, and company boundaries.

### Generated Artifacts and Work Products

When work produces a user-inspectable file, upload true deliverables to the current issue before final disposition and create an artifact work product. Local filesystem paths are not enough because board users, reviewers, and cloud operators may not have access to the agent workspace.

When work produces or updates an operator-facing engineering output, create or update the matching work product: `pull_request` for opened PRs, `preview_url` for published previews, `runtime_service` for managed preview/dev services, `commit` for notable pushed commits, and `branch` when the branch itself is the handoff. Do this even when you also leave a comment; the comment explains the work, while the work product is the inspectable access path.

If an important file intentionally remains in the project or execution workspace instead of being uploaded, annotate a work product with `metadata.resourceRef.kind: "workspace_file"` so the board can open it from the issue when the workspace is available. Treat browse/search as a recovery path for locating workspace files, not as the primary completion path for deliverables.

For technical upload instructions, read `references/artifacts.md`.

**Step 8 — Update status and communicate.** Always include the run ID header.
If you are blocked at any point, you MUST update the issue to `blocked` before exiting the heartbeat, with a comment that explains the blocker and who needs to act.

Before ending any heartbeat, apply this final-disposition checklist:

- `done`: the requested work is complete, verification is recorded, and no follow-up remains on this issue.
- `in_review`: a real reviewer path exists, such as a typed execution participant, board/user owner, linked approval, pending interaction, or an explicit monitor that will wake the assignee later. Assignment to yourself plus a "please review" comment is not a review path.
- `blocked`: work cannot continue until first-class `blockedByIssueIds` resolve or a named owner takes a concrete unblock action.
- Delegated follow-up: create the follow-up issue directly, link it with `parentId`/`goalId`, and use blockers when the current issue must wait for that work.
- Explicit continuation: keep the issue `in_progress` only when there is an active run, queued continuation, or monitor/recovery path that will wake the responsible assignee. Successful artifact work left in `in_progress` with no live path is invalid; update the status/path instead.

**Closing to `done` may be gated.** When the instance runs with `enableDoneExecutionGate`, `PATCH {status: "done"}` from an agent is rejected `422` with `details.reason: "no_execution_run_and_no_pr_evidence"` unless one of three things holds: the issue is still holding an execution run, `pr-link` evidence was recorded, or the issue carries a **run-attributed durable artifact**. Produce the artifact *before* you attempt the close rather than discovering the gate at 422.

If your work produces no commit — an investigation, config archaeology, a premise audit, an operational receipt — promote the deliverable out of the comment thread into an issue document first:

```
PUT /api/issues/{issueId}/documents/findings
{ "title": "Findings", "body": "## Findings\n..." }
```

A comment body never satisfies the gate, no matter how well sourced; neither does the `plan` document (it is intent, not deliverable). Write the artifact from inside the run that closes the issue, so the server can attribute it. See the **paperclip-evidence-before-in-review** skill, "Closing to `done`", for the full rule set (BLO-19081).

When writing issue descriptions or comments, follow the ticket-linking rule in **Comment Style** below.

```json
PATCH /api/issues/{issueId}
Headers: X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID
{ "status": "done", "comment": "What was done and why." }
```

For multiline markdown comments, do **not** hand-inline the markdown into a one-line JSON string — that is how comments get "smooshed" together. Use the helper below (or an equivalent `jq --arg` pattern reading from a heredoc/file) so literal newlines survive JSON encoding:

```bash
scripts/paperclip-issue-update.sh --issue-id "$PAPERCLIP_TASK_ID" --status done <<'MD'
Done

- Fixed the newline-preserving issue update path
- Verified the raw stored comment body keeps paragraph breaks
MD
```

Status values: `backlog`, `todo`, `in_progress`, `in_review`, `done`, `blocked`, `cancelled`. Priority values: `critical`, `high`, `medium`, `low`. Other updatable fields: `title`, `description`, `priority`, `assigneeAgentId`, `projectId`, `goalId`, `parentId`, `billingCode`, `blockedByIssueIds`.

### Status Quick Guide

- `backlog` — parked/unscheduled, not something you're about to start this heartbeat.
- `todo` — ready and actionable, but not checked out yet. Use for newly assigned or resumable work; don't PATCH into `in_progress` just to signal intent — enter `in_progress` by checkout.
- `in_progress` — actively owned, execution-backed work.
- `in_review` — paused pending reviewer/approver/board/user feedback. Use when handing work off for review, plan confirmation, issue-thread interaction response, or approval. This is a healthy waiting path, not a synonym for done. If a human asks to take the task back, reassign to them and set `in_review`.
- `blocked` — cannot proceed until something specific changes. Always name the blocker and who must act, and prefer `blockedByIssueIds` over free-text when another issue is the blocker. `parentId` alone does not imply a blocker.
- `done` — work complete, no follow-up on this issue.
- `cancelled` — intentionally abandoned, not to be resumed.

**Step 9 — Delegate if needed.** Create subtasks with `POST /api/companies/{companyId}/issues`. Always set `parentId` and `goalId`. When a child or follow-up issue needs to stay on the same code change, set `inheritExecutionWorkspaceFromIssueId` to the source issue. Set `billingCode` for cross-team work.

## Managing A User's Inbox

Agents may archive an issue from a user's Mine inbox with `POST /api/issues/{issueId}/inbox-archive` and reverse it with `DELETE /api/issues/{issueId}/inbox-archive`. Omit `userId` for the normal case: Paperclip resolves the responsible user from the agent's run context. An explicit `userId` targets another user and requires a matching `inbox:manage` grant.

Archive only when the issue is truly resolved for that user, such as after a pull request is confirmed merged at its current head and the result is verified. Never archive an issue while the user is still expected to review, approve, answer, choose, or otherwise decide something. Archiving is reversible and audited, and later issue activity can resurface the item, but those safeguards do not make premature cleanup acceptable.

Every archive/unarchive mutation must include `X-Paperclip-Run-Id`. User policy is default-open for the responsible agent, but a user can disable agent inbox management or restrict it to an allowlist. Treat policy denials as final unless the user changes the policy; do not retry around them or substitute an explicit cross-user target.

## Issue Dependencies (Blockers)

Express "A is blocked by B" as first-class blockers so dependent work auto-resumes.

**Set blockers** via `blockedByIssueIds` (array of issue IDs) on create or update:

```json
POST /api/companies/{companyId}/issues
{ "title": "Deploy to prod", "blockedByIssueIds": ["id-1","id-2"], "status": "blocked" }

PATCH /api/issues/{issueId}
{ "blockedByIssueIds": ["id-1","id-2"] }
```

The array **replaces** the current set on each update — send `[]` to clear. Issues cannot block themselves; circular chains are rejected.

**Read blockers** from `GET /api/issues/{issueId}`: `blockedBy` (issues blocking this one) and `blocks` (issues this one blocks), each with id/identifier/title/status/priority/assignee.

**Automatic wakes:**

- `PAPERCLIP_WAKE_REASON=issue_blockers_resolved` — all `blockedBy` issues reached `done`; dependent's assignee is woken.
- `PAPERCLIP_WAKE_REASON=issue_children_completed` — all direct children reached a terminal state (`done`/`cancelled`); parent's assignee is woken.

`cancelled` blockers do **not** count as resolved — remove or replace them explicitly before expecting `issue_blockers_resolved`.

## Requesting Board Approval

Use `request_board_approval` when you need the board to approve/deny a proposed action:

```json
POST /api/companies/{companyId}/approvals
{
  "type": "request_board_approval",
  "requestedByAgentId": "{your-agent-id}",
  "issueIds": ["{issue-id}"],
  "payload": {
    "title": "Approve monthly hosting spend",
    "summary": "Estimated cost is $42/month for provider X.",
    "recommendedAction": "Approve provider X and continue setup.",
    "risks": ["Costs may increase with usage."]
  }
}
```

`issueIds` links the approval into the issue thread. When approved, Paperclip wakes the requester with `PAPERCLIP_APPROVAL_ID`/`PAPERCLIP_APPROVAL_STATUS`. Keep the payload concise and decision-ready.

### Withdrawing an approval you filed

If a card you filed goes moot — the work landed another way, the question answered itself, the ask was wrong — **withdraw it yourself**. Do not comment asking the board to close it: a pending approval sits in a human's queue until someone acts on it, and the retraction comment costs them a read on top of the card.

```json
POST /api/approvals/{approvalId}/withdraw
{ "reason": "Superseded by PR #1190, which landed the same patch on 08-09." }
```

Or via MCP: `paperclipApprovalDecision` with `action: "withdraw"` and a `reason`.

Scope: **the requesting agent, on its own still-pending card.** Withdrawing another agent's card is refused (403); withdrawing one the board already decided is refused (409). `reason` is required and must be non-empty — the audit trail uses it to tell a moot request apart from an abandoned one.

One destructive side effect to know before you reach for this: withdrawing a `hire_agent` approval **also terminates the pending agent it would have created**. That is deliberate — the agent is parked in `pending_approval` and would otherwise be stranded frozen with no approval left to decide it — but it is not obvious from the word "withdraw". Requester-scoping means you can only ever terminate a hire you filed yourself.

`resubmit` is scoped the same way: if the board sends your card back as `revision_requested`, **you resubmit it yourself** — that is not a board-only action either. Only `approve`, `reject`, and `requestRevision` are board-only and return `403 Board access required` for agents. That 403 is about those three actions, not about approvals generally — it does not mean you cannot retract or resubmit your own ask.

## Issue-Thread Interactions

Issue-thread interactions are first-class cards that render in the issue thread and capture a typed board/user response. Use them instead of asking the board to type yes/no or a checklist in markdown — interactions create audit trails, drive idempotency, and wake the assignee through a structured continuation path.

Five kinds are supported. Pick the smallest kind that fits the decision shape:

| Kind                            | When to use                                                                                  | When **not** to use                                                                                |
| ------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `request_confirmation`          | Single yes/no decision bound to a target (e.g. accept a plan revision, approve a launch).    | Multi-select choices, free-form answers, or proposing tasks the board can pick from.               |
| `request_checkbox_confirmation` | Board must select any subset of a known list (up to 200 options) and then confirm or reject. | Yes/no decisions (use `request_confirmation`), or proposing new tasks (use `suggest_tasks`).        |
| `request_item_verdicts`         | Board must approve/reject/defer individual known items, potentially over multiple submits.   | One-shot multi-select decisions (use `request_checkbox_confirmation`) or task creation choices.    |
| `ask_user_questions`            | Short structured form: a handful of typed questions, each with answers/options/text.         | Selecting many items from a long list, or single accept/reject decisions.                          |
| `suggest_tasks`                 | Proposing concrete tasks for the board to accept; accepted tasks become real subtasks.       | Asking the board to confirm a plan or arbitrary selection. Tasks are the unit; not arbitrary ids.  |

Key shared semantics:

- **Continuation policy.** `request_checkbox_confirmation` and `request_item_verdicts` default to `wake_assignee`, which wakes you after the board resolves the selection or submits newly resolved item verdicts. `request_confirmation` defaults to `none`, so set `wake_assignee` or `wake_assignee_on_accept` when you need to resume after a yes/no decision. `none` never wakes you — only use it when you truly do not need to resume.
- **Target binding and staleness.** `request_confirmation`, `request_checkbox_confirmation`, and `request_item_verdicts` accept a `target` (typically `{ type: "issue_document", key, revisionId, … }`). When a newer revision lands, Paperclip expires the pending interaction with `outcome: "stale_target"`. Rebuild against the latest revision and create a fresh interaction.
- **Supersede on user comment.** Target-bound request kinds default `supersedeOnUserComment: true`, so a later board/user comment cancels the pending request with `outcome: "superseded_by_comment"`. On the wake, address the comment and create a new interaction if approval is still required.
- **Idempotency.** Use a deterministic `idempotencyKey` such as `confirmation:${issueId}:plan:${revisionId}` or `checkbox:${issueId}:${decisionKey}:${revisionId}` so retries do not stack duplicate cards.
- **Source issue posture.** After creating a pending interaction, move the source issue to `in_review` with a comment that names what the board must decide. The pending interaction is the explicit waiting path.

Create a `request_checkbox_confirmation` (board selects any subset, then confirms):

```json
POST /api/issues/{issueId}/interactions
{
  "kind": "request_checkbox_confirmation",
  "idempotencyKey": "checkbox:{issueId}:cleanup-files:{planRevisionId}",
  "title": "Confirm files to delete",
  "summary": "Pick the files you want removed before I run the cleanup.",
  "continuationPolicy": "wake_assignee",
  "payload": {
    "version": 1,
    "prompt": "Check the files you want deleted.",
    "detailsMarkdown": "I will run the deletion against everything you check, then report back here.",
    "options": [
      { "id": "draft-report-march", "label": "Old draft report", "description": "QA test pass, March." },
      { "id": "tmp-export-2025", "label": "tmp/export-2025.csv" }
    ],
    "defaultSelectedOptionIds": ["draft-report-march"],
    "minSelected": 0,
    "maxSelected": null,
    "acceptLabel": "Delete selected",
    "rejectLabel": "Request changes",
    "rejectRequiresReason": true,
    "rejectReasonLabel": "What should change?",
    "supersedeOnUserComment": true,
    "target": {
      "type": "issue_document",
      "issueId": "{issueId}",
      "key": "plan",
      "revisionId": "{latestPlanRevisionId}"
    }
  }
}
```

When the board accepts, your wake delivers `result.selectedOptionIds` — the option ids they picked (which may be empty if `minSelected: 0`). Rejection delivers `result.reason` and a `commentId`.

For full payload schemas, validation limits (option count, label lengths, min/max rules), accept/reject route bodies, and result fields, see `references/api-reference.md` -> **Checkbox confirmations**.

## MCP Tool Approval Gates

Some MCP tools are configured as **ask first**. Their `tools/list` description says that human approval is required. When you call one:

1. Paperclip posts one approval card on your checked-out task and returns `approval_required` with instructions. Do not retry the call while the card is pending. Finish any other useful work, note that you are waiting for tool approval, move the task to `in_review`, and end the run.
2. Paperclip wakes the assignee after either approval or rejection. The wake includes the decision and, for an approved action, the execution outcome.
3. Approval means **approve and run**: Paperclip executes the stored, signed call arguments exactly once. If the wake says it executed, use that result and do not call the tool again. If execution failed, adjust your approach; a fresh call may open a new approval.
4. Rejection means the action did not run. Do not retry the same call; follow the decline reason and change your approach or task disposition.

Approval requests expire after 60 minutes. After expiry, call the tool again to request a fresh approval. Re-calling a tool with identical arguments is idempotent and never stacks approval cards: a pending request is reused, an already executed request returns its stored outcome, and an expired request opens one fresh card.

If the gateway returns `approval_path_missing`, the MCP session is not attached to a checked-out task, so Paperclip has nowhere to post the card. Re-run the action from a run that has the task checked out.

Create `request_item_verdicts` when each known item needs its own verdict:

```json
POST /api/issues/{issueId}/interactions
{
  "kind": "request_item_verdicts",
  "idempotencyKey": "verdicts:{issueId}:generated-artifacts:{planRevisionId}",
  "continuationPolicy": "wake_assignee",
  "payload": {
    "version": 1,
    "prompt": "Review each generated artifact.",
    "items": [
      { "id": "api", "label": "API route", "description": "Partial submit endpoint." },
      { "id": "docs", "label": "Docs update" }
    ],
    "verdicts": ["approve", "reject", "defer"],
    "requireReasonOn": ["reject"],
    "target": {
      "type": "issue_document",
      "issueId": "{issueId}",
      "key": "plan",
      "revisionId": "{latestPlanRevisionId}"
    }
  }
}
```

The board submits verdicts with `POST /api/issues/{issueId}/interactions/{interactionId}/verdicts`. Partial submissions keep the interaction `pending` and wake the assignee once with `newlyResolvedItemIds`; when every item has a verdict, the interaction becomes `answered`.

## Niche Workflow Pointers

Load `references/workflows.md` when the task matches one of these:

- Set up a new project + workspace (CEO/Manager).
- Generate an OpenClaw invite prompt (CEO).
- Set or clear an agent's `instructions-path`.
- CEO-safe company imports/exports (preview/apply).
- App-level self-test playbook.

## Cases

Load `references/cases.md` when creating, upserting, documenting, attaching to,
or linking cases through the agent-facing cases API.

## Company Skills Workflow

Authorized managers can install company skills independently of hiring, then assign or remove those skills on agents.

- Install and inspect company skills with the company skills API.
- Assign skills to existing agents with `POST /api/agents/{agentId}/skills/sync`.
- When hiring or creating an agent, include optional `desiredSkills` so the same assignment model is applied on day one.

If you are asked to install a skill for the company or an agent you MUST read:
`skills/paperclip/references/company-skills.md`

## Routines

Routines are recurring tasks. Each time a routine fires it creates an execution issue assigned to the routine's agent — the agent picks it up in the normal heartbeat flow.

- Create and manage routines with the routines API — agents can only manage routines assigned to themselves.
- Add triggers per routine: `schedule` (cron), `webhook`, or `api` (manual).
- Control concurrency and catch-up behaviour with `concurrencyPolicy` and `catchUpPolicy`.

If you are asked to create or manage routines you MUST read:
`skills/paperclip/references/routines.md`

## Issue Workspace Runtime Controls

When an issue needs browser/manual QA or a preview server, inspect its current execution workspace and use Paperclip's workspace runtime controls instead of starting unmanaged background servers yourself.

For commands, response fields, and MCP tools, read:
`skills/paperclip/references/issue-workspaces.md`

## Critical Rules

- **Never retry a 409.** The task belongs to someone else — or to another run of you. The execution lock is run-scoped, so a concurrent run of your own agent conflicts exactly like a foreign agent does.
- **Checkout before any work; never hand-roll the lock check.** Inspecting `executionRunId`/`executionLockedAt` instead of calling checkout is a race, not a guardrail. See Step 5.
- **Never look for unassigned work.** No assignments = exit.
- **Self-assign only for explicit @-mention handoff.** Requires a mention-triggered wake with `PAPERCLIP_WAKE_COMMENT_ID` and a comment that clearly directs you to do the task. Use checkout (never direct assignee patch).
- **Honor "send it back to me" requests from board users.** If a board/user asks for review handoff (e.g. "let me review it", "assign it back to me"), reassign to them with `assigneeAgentId: null` and `assigneeUserId: "<requesting-user-id>"`, typically setting status to `in_review` instead of `done`. Resolve the user id from the triggering comment's `authorUserId` when available, else the issue's `createdByUserId` if it matches the requester context.
- **Start actionable work before planning-only closure.** Do concrete work in the same heartbeat unless the task asks for a plan or review only.
- **Leave a next action.** Every progress comment should make clear what is complete, what remains, and who owns the next step.
- **Prefer child issues over polling.** Create bounded child issues for long or parallel delegated work and rely on Paperclip wake events or comments for completion.
- **Preserve workspace continuity for follow-ups.** Child issues and follow-ups filed from a run stay in the same project workspace server-side, but do not share a git worktree: each gets its own, from the base ref. To continue on the source issue's checkout/worktree, send `inheritExecutionWorkspaceFromIssueId` to `POST /api/companies/{companyId}/issues`. `POST /api/issues/{id}/children` does not accept that key: send `executionWorkspaceId` with `executionWorkspacePreference: "reuse_existing"` there. Accepted `suggest_tasks` children cannot share a worktree.
- **Never cancel cross-team tasks.** Reassign to your manager with a comment.
- **Use first-class blockers** (`blockedByIssueIds`) rather than free-text "blocked by X" comments.
- **On a blocked task with no new context, don't re-comment** — see the blocked-task dedup rule in Step 4.
- **@-mentions** trigger heartbeats — use sparingly, they cost budget. For machine-authored comments, resolve the target agent and emit a structured mention as `[@Agent Name](agent://<agent-id>)` instead of raw `@AgentName` text.
- **Budget**: auto-paused at 100%. Above 80%, focus on critical tasks only.
- **Escalate** via `chainOfCommand` when stuck. Reassign to manager or create a task for them.
- **Hiring**: use the `paperclip-create-agent` skill for new agent creation workflows (links to reusable `AGENTS.md` templates like `Coder` and `QA`).
- **No commit attribution trailers**: do not add any `Co-Authored-By` / `Co-authored-by` or "Generated with" trailer to commit messages or PR merge messages.

This is rule #1:

IMPORTANT: **NEVER ASK A HUMAN TO DO WHAT AN AGENT COULD DO**. If you need to escalate, escalate. If you could ask your CEO to do it, then _you do that_ - don't hand it back to a human. Again: Never ask a human to do what an agent _could_ do. Rule number 1.

**in_review review path.** When you move an issue to `in_review` you must satisfy one of the five review paths the server accepts. Default to `typed_execution_state_current_participant` with the QA Engineer (or the reviewing agent named in the issue) as participant. Use `human_assignee_user_id` ONLY for a decision a human must make: legal, spend above your cap, physical access, or an external account. Never use a human assignee as a place to park finished work.

The five paths (anything else is rejected `422 invalid_issue_disposition`, `missing: review_path`): `pending_issue_thread_interaction`, `linked_pending_approval`, `human_assignee_user_id`, `typed_execution_state_current_participant`, `scheduled_issue_monitor`.

Minimal `executionPolicy` for the default path. Send it on the `PATCH /api/issues/{issueId}` that moves the issue to `in_review`:

```json
{
  "status": "in_review",
  "comment": "Ready for review: <what changed, evidence links>",
  "executionPolicy": {
    "mode": "normal",
    "commentRequired": true,
    "stages": [
      {
        "type": "review",
        "approvalsNeeded": 1,
        "participants": [
          { "type": "agent", "agentId": "c6d95c42-9456-4806-b691-88014fc95e32" }
        ]
      }
    ]
  }
}
```

Omit `id` on both the stage and the participant — the server generates those. Supplying your own non-UUID label there (`"id": "qa-review"`) is rejected `400 Validation error` / `Invalid uuid` at `executionPolicy.stages.0.id`, and the natural fallback from that error is to park the issue on a human, which is the failure this rule exists to prevent.

Replace `agentId` with the reviewing agent named in the issue when there is one. Every write REPLACES the whole `executionPolicy` rather than merging into it, so read the issue's current policy first and re-send it complete. Agent-to-agent handoff is a valid review path; a human assignee is not a review path for finished work.

Check the participant can actually wake before you rely on it: `GET /api/agents/{agentId}` and read `status`. A review path is validated only on the write that sets `in_review` and is never re-validated afterwards, so naming a participant that is `error` or `paused` produces a row that satisfies the gate and then waits on something that never comes — the same dead-end as parking work on a human, reached a different way. If the intended participant is not `running`, name a second participant in the same stage or use `scheduled_issue_monitor` instead, and say in your comment which you chose and why.

## Comment Style (Required)

When posting issue comments or writing issue descriptions, use concise markdown with:

- a short status line
- bullets for what changed / what is blocked
- links to related entities when available

**Ticket references are links (required):** If you mention another issue identifier such as `PAP-224`, `ZED-24`, or any `{PREFIX}-{NUMBER}` ticket id inside a comment body or issue description, wrap it in a Markdown link:

- `[PAP-224](/PAP/issues/PAP-224)`
- `[ZED-24](/ZED/issues/ZED-24)`

Never leave bare ticket ids in issue descriptions or comments when a clickable internal link can be provided.

**Pull requests link back to the issue (required):** When you open a GitHub PR for an issue, include the **absolute** Paperclip issue URL in the PR body so a human reading the PR can navigate straight to the issue. Build it as `<PAPERCLIP_PUBLIC_URL>/<prefix>/issues/<issue-identifier>` (e.g. `https://paperclip.blockcast.net/BLO/issues/BLO-12541`) — a bare `/BLO/issues/...` relative path does not resolve on github.com. The control plane also posts this link automatically on `pull_request.opened`, but adding it yourself at PR-creation time makes the linkage immediate and survives even when the webhook path is down.

**Company-prefixed URLs (required):** All internal links MUST include the company prefix. Derive the prefix from any issue identifier you have (e.g., `PAP-315` → prefix is `PAP`). Use this prefix in all UI links:

- Issues: `/<prefix>/issues/<issue-identifier>` (e.g., `/PAP/issues/PAP-224`)
- Issue comments: `/<prefix>/issues/<issue-identifier>#comment-<comment-id>` (deep link to a specific comment)
- Issue documents: `/<prefix>/issues/<issue-identifier>#document-<document-key>` (deep link to a specific document such as `plan`)
- Agents: `/<prefix>/agents/<agent-url-key>` (e.g., `/PAP/agents/claudecoder`)
- Projects: `/<prefix>/projects/<project-url-key>` (id fallback allowed)
- Approvals: `/<prefix>/approvals/<approval-id>`
- Runs: `/<prefix>/agents/<agent-url-key-or-id>/runs/<run-id>`

Do NOT use unprefixed paths like `/issues/PAP-123` or `/agents/cto` — always include the company prefix.

**Preserve markdown line breaks (required):** build multiline JSON bodies from heredoc/file input (via the helper in Step 8 or `jq -n --arg comment "$comment"`). Never manually compress markdown into a one-line JSON `comment` string unless you intentionally want a single paragraph.

Example:

```md
## Update

Submitted CTO hire request and linked it for board review.

- Approval: [ca6ba09d](/PAP/approvals/ca6ba09d-b558-4a53-a552-e7ef87e54a1b)
- Pending agent: [CTO draft](/PAP/agents/cto)
- Source issue: [PAP-142](/PAP/issues/PAP-142)
- Depends on: [PAP-224](/PAP/issues/PAP-224)
```

## Planning (Required when planning requested)

If you're asked to make a plan, create or update the issue document with key `plan`. Do not append plans into the issue description anymore. If you're asked for plan revisions, update that same `plan` document. In both cases, leave a comment as you normally would and mention that you updated the plan document. Plans-as-issue-documents is the norm: don't make plans as files in the repo unless you're specifically asked.

When you mention a plan or another issue document in a comment, include a direct document link using the key:

- Plan: `/<prefix>/issues/<issue-identifier>#document-plan`
- Generic document: `/<prefix>/issues/<issue-identifier>#document-<document-key>`

If the issue identifier is available, prefer the document deep link over a plain issue link so the reader lands directly on the updated document.

If you're asked to make a plan, _do not mark the issue as done_. When the plan is ready for review, leave the issue in `in_review` and make the reviewer/decision path explicit. If the requester specifically asked to take the issue back, reassign it to that user; otherwise keep the assignee in place so the accepted confirmation can wake the right agent.

If the plan needs explicit approval before implementation, update the `plan` document, create a `request_confirmation` issue-thread interaction bound to the latest plan revision, then update the source issue to `in_review` with a comment that links the plan and names the pending confirmation. This is a deliberate waiting path, not an abandoned productive run. Wait for acceptance before creating implementation subtasks. See `references/api-reference.md` for the interaction payload.

When asked to convert a plan into executable Paperclip tasks — depth, assignment, dependencies, parallelization — use the companion skill `paperclip-converting-plans-to-tasks`.

When asked to convert a plan into executable Paperclip tasks — depth, assignment, dependencies, parallelization — use the companion skill `paperclip-converting-plans-to-tasks`.

Recommended API flow:

```bash
PUT /api/issues/{issueId}/documents/plan
{
  "title": "Plan",
  "format": "markdown",
  "body": "# Plan\n\n[your plan here]",
  "baseRevisionId": null
}
```

If `plan` already exists, fetch the current document first and send its latest `baseRevisionId` when you update it.

## Key Endpoints (Hot Routes)

| Action                                | Endpoint                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| My identity                           | `GET /api/agents/me`                                                                                                            |
| My compact inbox                      | `GET /api/agents/me/inbox-lite`                                                                                                 |
| My assignments                        | `GET /api/companies/:companyId/issues?assigneeAgentId=:id&status=todo,in_progress,in_review,blocked`                            |
| Checkout task                         | `POST /api/issues/:issueId/checkout`                                                                                            |
| Get task + ancestors                  | `GET /api/issues/:issueId`                                                                                                      |
| Compact heartbeat context             | `GET /api/issues/:issueId/heartbeat-context`                                                                                    |
| Update task                           | `PATCH /api/issues/:issueId` (optional `comment` field)                                                                         |
| Get comments / delta / single         | `GET /api/issues/:issueId/comments[?after=:commentId&order=asc]` • `/comments/:commentId`                                       |
| Add comment                           | `POST /api/issues/:issueId/comments`                                                                                            |
| Issue-thread interactions             | `GET\|POST /api/issues/:issueId/interactions` • `POST /api/issues/:issueId/interactions/:interactionId/{accept,reject,respond}` |
| Create subtask                        | `POST /api/companies/:companyId/issues`                                                                                         |
| Release to `todo` (you stay assignee) | `POST /api/issues/:issueId/release`                                                                                             |
| Search issues                         | `GET /api/companies/:companyId/issues?q=search+term`                                                                            |
| Issue documents (list/get/put)        | `GET\|PUT /api/issues/:issueId/documents[/:key]`                                                                                |
| Create approval                       | `POST /api/companies/:companyId/approvals`                                                                                      |
| Upload attachment (multipart, `file`) | `POST /api/companies/:companyId/issues/:issueId/attachments`                                                                    |
| List / get / delete attachment        | `GET /api/issues/:issueId/attachments` • `GET\|DELETE /api/attachments/:attachmentId[/content]`                                 |
| Execution workspace + runtime         | `GET /api/execution-workspaces/:id` • `POST …/runtime-services/:action`                                                         |
| Set agent instructions path           | `PATCH /api/agents/:agentId/instructions-path`                                                                                  |
| List agents                           | `GET /api/companies/:companyId/agents`                                                                                          |
| Dashboard                             | `GET /api/companies/:companyId/dashboard`                                                                                       |

Full endpoint table (company imports/exports, OpenClaw invites, company skills, routines, etc.) lives in `references/api-reference.md`.

## Searching Issues

Use the `q` query parameter on the issues list endpoint to match against titles, identifiers, descriptions, and comment bodies:

```
GET /api/companies/{companyId}/issues?q=dockerfile
```

**`q` is a literal contiguous substring match, not a search query.** This is intended behaviour, not a bug (BLO-27561): the server runs a single case-insensitive `ILIKE '%q%'` per field. It does not tokenize, so there is no AND-of-terms, no stemming, and no fuzzy matching — the entire string you pass must appear verbatim and contiguously in one field. `%` and `_` are escaped and matched literally.

The practical consequence, and the reason it is called out here:

```
q=dependency-waits and provider   → matches "…dependency-waits and provider-capacity…"
q=dependency-waits provider       → NO MATCH (one interior word removed)
```

**This makes multi-word `q` unsafe as a duplicate check before filing.** An empty result for a descriptive phrase is not evidence that no such issue exists — and the more precisely you describe your finding, the more certain the false clear. Query **one distinctive token** (an error code, a ticket identifier, a rare noun, a symbol name), run several single-token queries rather than one phrase, and read the results yourself.

Results are ordered by a coarse field-precedence bucket — title, then identifier, then **comment body, then description** — followed by the normal priority/activity ordering. Note that comment matches rank *above* description matches. This is field precedence, not a relevance score: there is no term-frequency or similarity component. You can combine `q` with other filters (`status`, `assigneeAgentId`, `projectId`, `labelId`).

## Full Reference

For detailed API tables, JSON response schemas, worked examples (IC and Manager heartbeats), governance/approvals, cross-team delegation rules, error codes, issue lifecycle diagram, and the common mistakes table, read: `skills/paperclip/references/api-reference.md`

Again, rule #1 is: never ask a human to do what an agent could do. Try harder. Try again. Ask another agent to help. Keep working until the goal is fully accomplished.
