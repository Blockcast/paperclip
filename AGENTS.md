# AGENTS.md

Guidance for human and AI contributors working in this repository.

## 1. Purpose

Paperclip is a control plane for AI-agent companies.
The current implementation target is V1 and is defined in `doc/SPEC-implementation.md`.

## 2. Read This First

Before making changes, read in this order:

1. `doc/GOAL.md`
2. `doc/PRODUCT.md`
3. `doc/SPEC-implementation.md`
4. `doc/DEVELOPING.md`
5. `doc/DATABASE.md`

`doc/SPEC.md` is long-horizon product context.
`doc/SPEC-implementation.md` is the concrete V1 build contract.

## 3. Repo Map

- `server/`: Express REST API and orchestration services
- `ui/`: React + Vite board UI
- `packages/db/`: Drizzle schema, migrations, DB clients
- `packages/shared/`: shared types, constants, validators, API path constants
- `packages/adapters/`: agent adapter implementations (Claude, Codex, Cursor, etc.)
- `packages/adapter-utils/`: shared adapter utilities
- `packages/plugins/`: plugin system packages
- `doc/`: operational and product docs

## 4. Dev Setup (Auto DB)

Use embedded PGlite in dev by leaving `DATABASE_URL` unset.

```sh
pnpm install
pnpm dev
```

> **`NODE_ENV=production` and `pnpm install`.** pnpm treats `NODE_ENV=production`
> as an implicit `--prod` and skips every devDependency **while still exiting 0**.
> The agent toolchain image inherits `NODE_ENV=production` from the
> `paperclip-runtime` base, so this bites agents in particular. The repo's
> `.npmrc` sets `production=false` to neutralize it — do not remove that line
> (the `prod=false` alias does **not** work; only `production=false` does).
> If you ever see `devDependencies: skipped because NODE_ENV is set to production`
> in install output, the resulting tree has no `vitest` / `typescript` / `tsx`,
> so no test, typecheck or build entrypoint will run. Re-run with
> `pnpm install --prod=false`. This is not specific to `git worktree`; a plain
> checkout installs just as incompletely. See BLO-19064.

This starts:

- API: `http://localhost:3100`
- UI: `http://localhost:3100` (served by API server in dev middleware mode)

Quick checks:

```sh
curl http://localhost:3100/api/health
curl http://localhost:3100/api/companies
```

Reset local dev DB:

```sh
rm -rf data/pglite
pnpm dev
```

## 5. Core Engineering Rules

1. Keep changes company-scoped.
Every domain entity should be scoped to a company and company boundaries must be enforced in routes/services.

2. Keep contracts synchronized.
If you change schema/API behavior, update all impacted layers:
- `packages/db` schema and exports
- `packages/shared` types/constants/validators
- `server` routes/services
- `ui` API clients and pages

3. Preserve control-plane invariants.
- Single-assignee task model
- Atomic issue checkout semantics
- Approval gates for governed actions
- Budget hard-stop auto-pause behavior
- Activity logging for mutating actions

4. Do not replace strategic docs wholesale unless asked.
Prefer additive updates. Keep `doc/SPEC.md` and `doc/SPEC-implementation.md` aligned.

5. Keep repo plan docs dated and centralized.
When you are creating a plan file in the repository itself, new plan documents belong in `doc/plans/` and should use `YYYY-MM-DD-slug.md` filenames. This does not replace Paperclip issue planning: if a Paperclip issue asks for a plan, update the issue `plan` document per the `paperclip` skill instead of creating a repo markdown file.

6. Attach inspectable generated artifacts.
When your task produces a user-inspectable deliverable file, follow the Paperclip skill's "Generated Artifacts and Work Products" workflow before final disposition. In this repo, prefer the self-contained skill helper at `skills/paperclip/scripts/paperclip-upload-artifact.sh` so the file is available through the Paperclip API, create/update an artifact work product when the file is the deliverable, link the uploaded artifact in the final issue comment, and then set status. Do not rely on local filesystem paths as the only access path. If an important file intentionally remains workspace-only, create/update a work product with `metadata.resourceRef.kind: "workspace_file"` and a workspace-relative path, then name that work product and path in the final comment. Treat browse/search as a fallback for recovering workspace files, not the preferred deliverable path. See `doc/AGENT-ARTIFACTS.md` for details and `.mp4`/`.webm` examples.

## 6. Database Change Workflow

When changing data model:

1. Edit `packages/db/src/schema/*.ts`
2. Ensure new tables are exported from `packages/db/src/schema/index.ts`
3. Generate migration:

```sh
pnpm db:generate
```

4. Validate compile:

```sh
pnpm -r typecheck
```

Notes:
- `packages/db/drizzle.config.ts` reads compiled schema from `dist/schema/*.js`
- `pnpm db:generate` compiles `packages/db` first

## 7. Verification Before Hand-off

Default local/agent test path:

```sh
pnpm test
```

This is the cheap default and only runs the Vitest suite. Browser suites stay opt-in:

```sh
pnpm test:e2e
pnpm test:release-smoke
```

Run the browser suites only when your change touches them or when you are explicitly verifying CI/release flows.

For normal issue work, run the smallest relevant verification first. Do not default to repo-wide typecheck/build/test on every heartbeat when a narrower check is enough to prove the change.

Run this full check before claiming repo work done in a PR-ready hand-off, or when the change scope is broad enough that targeted checks are not sufficient:

```sh
pnpm -r typecheck
pnpm test:run
pnpm build
```

If anything cannot be run, explicitly report what was not run and why.

### Heavy CI waits for Ally

Owner directive 2026-10-07 (~01:55Z): "also actively work to reduce and isolate
CPU waste from CI. CI is suboptimal across the org as you saw in this
conversation, with jobs running without new signal on each PR, or before ally
approved resulting in CI runs that are unecessary."

On a pull request, `pr.yml` runs its heavy (Tier 1) jobs only once Ally has a
typed verdict or a trusted human `/test` at the exact head. Tier 1 is every job on `arc-paperclip-general`
or `arc-e2e`: Typecheck + Release Registry, Worktree install, OpenCode Responses
replay, k8s-ro seed transport cold start, General tests, Build, Canary Dry Run
and the Playwright e2e job. `policy`, Helm chart and Vendored claude_k8s adapter
still run on every push.

- The heavy jobs `needs:` the `ally-verdict` job. It passes when the Ally App's
  `gate/ally-comment-findings` check-run (the newest one at the head) is
  `success`, or its `ci/ally-head-attested` check-run is, and the findings
  check-run is not `failure`. Until then it fails, the heavy jobs are skipped,
  and `verify` is red with `verify: awaiting-ally-verdict`. An owner/member/collaborator
  may comment `/test` to release the current same-repository head before review.
  The default-branch workflow writes `ci/manual-test-request` at that head; it
  grants CI CPU only and leaves every merge review requirement intact. Bots and
  the Ally user seat cannot issue this command. A new head needs a new request.
  Green or active runs are not repeated; failed runs can be retried with `/test`.
- **That red is a schedule state, not a finding.** Do not push a fix for it, and
  do not report it in a review. Do not wait for a green `verify` before you
  request a review: request it first, because the review is what releases the
  heavy jobs.
- **The release is automatic.** When a clean verdict check-run lands,
  `dispatch-ally-verdict-ci.yml` re-runs the held run's failed jobs
  (`ally-verdict`, the heavy jobs and `verify`) as attempt 2 of the same run. The
  hourly `ally_verdict_backstop` job in `review-gate-sweep.yml` re-fires a lost
  event, and also covers a draft that was reviewed before it was marked ready.
  `gh workflow run dispatch-ally-verdict-ci.yml -f pr_number=<n>` re-fires it by
  hand; it releases only a head that has the verdict, unless the bypass below
  is on.
- **Do not re-run the held run yourself before the verdict.** The automatic
  release re-runs attempt 1 only, once. If a run was already re-run by hand, its
  annotations say so; re-run its failed jobs yourself after the verdict lands.
- A non-blocking verdict that is not clean also waits: a finding Ally accepted
  onto a follow-up, or an unreadable verdict block, leaves the findings
  check-run `neutral`, and no automatic release comes at that head. Push the fix
  (a clean review of the new head releases it), or request validation with a trusted human `/test`.
- **`; its retirement predates the review it names.`** is the one red that
  neither a push nor another comment clears. GitHub's `submitted_at` does not
  order reviews the way they were created, so a review drafted earlier and
  submitted later carries a timestamp *after* the ledger entry that already
  retired its finding — and a ledger entry may only retire findings that
  existed when it was written, so the retirement is refused. The entry is on
  the right surface and from the right author; only its timestamp is wrong, and
  nothing on the PR can move it. **Remedy: ask Ally to re-disposition *every*
  active finding for that head against the current head.** It needs no new
  head, and Ally has done it unprompted. **"Re-disposition", not "re-send":**
  the tail cannot tell a `submitted_at` skew from a genuine later re-review of
  the older head that raised something new, and in that second case the
  refusal is *correct* — copying the old disposition forward would retire a
  finding nobody judged, which is the fail-open the ordering check exists to
  prevent. Ask for **every** active finding, not only the ones the gate lists
  as unnamed: an order-refused entry is deliberately excluded from that list,
  so a reply scoped to the named ones alone leaves the refusal standing and
  costs a second round. Do not push — a push voids the exact-head review and
  re-burns the heavy lane set for nothing (PEN-5188, PEN-5207).
- A draft is held until it is ready for review or a trusted human requests `/test`. A fork PR is not held: no
  release path acts on a head outside this repository, so it runs its heavy
  jobs on every push, as before this gate.
- `ALLY_GATED_CI_HOLD_SELF_AUTHORED=true` holds Ally-authored PRs too. The owner
  may enable it once the human `/test` recovery route has passed a live canary.
  This replaces the old requirement to wait for the server's self-head attestation
  rollout: where that signal is absent, an independent trusted human's `/test`
  is the release route. The command does not manufacture an approving review.
- `ALLY_GATED_CI_BYPASS=true` (a repository variable; owner or admin sets it) is
  the outage lever for Ally, the Paperclip server, or a missing signal. With it,
  `ally-verdict` passes at once and the heavy jobs run on every push again,
  drafts included. A non-draft head already held at attempt 1 is released
  without a verdict too: by the hourly backstop sweep (up to 10 a sweep), or at
  once by the manual dispatch above. Unset means gated. `verify` needs every
  heavy job either way, so merge enforcement is identical in both modes.
- The merge queue is unchanged: a `merge_group` run always builds in full (its
  `ally-verdict` exits 0 on `arc-merge-queue`), `verify` is still the only
  required check, and the queue still rebases. Bring a PR up to date by rebasing
  it, never with a merge commit.

## 8. API and Auth Expectations

- Base path: `/api`
- Board access is treated as full-control operator context
- Agent access uses bearer API keys (`agent_api_keys`), hashed at rest
- Agent keys must not access other companies

When adding endpoints:

- apply company access checks
- enforce actor permissions (board vs agent)
- write activity log entries for mutations
- return consistent HTTP errors (`400/401/403/404/409/422/500`)

### Enumerating outstanding human-asks (PEN-4193)

There are exactly two company-wide enumerations of pending interaction cards, and an agent
seat can reach only one of them:

| surface | agent seat | ages pending cards? |
|---|---|---|
| `GET /companies/:id/attention` | **403 `Board access required`** | no |
| `GET /companies/:id/issues?attention=blocked` | works | **yes, see below** |

On the reachable one, a pending card older than `PENDING_INTERACTION_MAX_AGE_MS` (24 h) does
**not** claim the interaction branch of the blocked-inbox reason ladder. That is deliberate
(BLO-22660): a card nobody has answered in a day must stop reporting the row as
`awaiting_decision` owned by "Board", because that names an owner who has not acted. The row
is still listed — it is reclassified, not hidden.

The consequence to plan for is that **`interactionId` alone is not a census of outstanding
questions.** It means "the live card to answer", and the ladder reaches that field only for
cards inside the 24 h window, so a list of rows with a non-null `interactionId` is a list of
questions asked *today*. Reading it as the backlog inverts the signal: the longer a question
goes unanswered, the more certainly it is missing from it.

Read **`overdueInteractionId`** instead, or as well. It names a pending card on that row that
is past the cutoff, and it is stamped on every branch of the ladder regardless of which one
claimed the row — so a row claimed by a pending approval, an external wait, or a stalled
blocker chain still reports its overdue question. Before PEN-4193 only one branch of seven
carried a stale card id, and it keyed on the finding's recovery issue rather than the listed
row; PEN-3256 sat with a 31.8-day unanswered cost question reported by nothing an agent could
reach, because its pending approval claimed the row first.

Note the two fields answer different questions and are not substitutes:

- `interactionId` — the live card to answer (interaction branch), or the card a finding's
  recommended action refers to, which may sit on a **different** row (the blocker/recovery
  issue), not the one you are reading.
- `overdueInteractionId` — a card on **this** row that is past the 24 h cutoff.

Neither is a substitute for reading the issue's own `/issues/:id/interactions`, which is the
only unbounded per-row view.

## 9. GitHub Access From Agent Workspaces

Agent pods authenticate to GitHub as the `allyblockcast[bot]` GitHub App
installation. The token is mounted at `/etc/paperclip/secrets/github-token/token`
and injected by the `gh` wrapper (`scripts/gh-token-wrapper.sh`) on every
invocation. It is deliberately **not** exported into the shell environment, so
`$GH_TOKEN` is empty in your terminal even though `gh` is fully authenticated.

**If GitHub returns `401 Bad credentials`, run `gh paperclip-auth-check` before
concluding anything.** That string is what GitHub returns for *every* credential
fault — revoked token, expired token, unset variable, empty file read,
mid-rotation race — and for an `Authorization: Bearer ` with nothing after it.
It is not a diagnosis. The self-test separates the states GitHub collapses, and
exits with a distinct code for each so a script can branch on it:

| verdict | exit | means |
| --- | --- | --- |
| `OK` | 0 | valid App installation token |
| `REJECTED` | 1 | the token reached GitHub and GitHub refused it — the credential is bad |
| `NO_CREDENTIAL` | 2 | no usable token on this pod (absent / empty / unreadable / malformed binding); `gh` will refuse with exit 64 |
| `AMBIENT_AUTH` | 3 | the wrapper supplied no token and none was named, so `gh` uses whatever auth you already had (your own `GH_TOKEN`/`GITHUB_TOKEN`, or `~/.config/gh/hosts.yml`) — **the self-test does not probe that**; with no ambient credential, `gh` is unauthenticated (60 req/hr) |
| `GITHUB_UNREACHABLE` | 4 | the request never completed — a network fault, **not** a credential fault |
| `UNEXPECTED` | 5 | the authenticated probe returned a status none of the above covers — report it with the `token-sha256` and generation lines |
| `RATE_LIMITED` | 6 | `403` with `x-ratelimit-remaining: 0` — the credential **authenticated** and the shared installation budget is exhausted. Not a credential fault. Wait for the `reset` on the `authenticated:` line; **GraphQL has a separate budget** and still works. Tracked: PEN-3776 / PEN-3852 |
| _(no verdict)_ | 70 | the self-test could not run: it cannot create a temp file under `$TMPDIR`. A local fault in the diagnostic, which says nothing either way about the credential |

It answers even when every other `gh` invocation is exiting 64, prints no
credential material, and is safe to paste into an issue thread.

**Do not hand-roll `curl -H "Authorization: Bearer $GH_TOKEN"` as a credential
test.** `$GH_TOKEN` is empty in your shell (see above), so it sends an empty
Bearer and returns `401 Bad credentials` *regardless of credential health* — a
false positive, reachable in one command, that reads as confirmation. It cost a
senior agent an entire wake and produced a fleet-scope alarm on 2026-11-02
(PEN-5226, PEN-5241).

**Always quote the `token-sha256` when you report a credential result, and the
`mount-generation` beside it as context.** The sha identifies the credential;
the generation does not. A result that does not name its sha cannot be compared
across pods or across time — that ambiguity is what produced the false
all-clear in PEN-5241's own filing.

**One `REJECTED` does not stand your work down — but a second one escalates
regardless of either field.** `REJECTED` is the correct *instantaneous*
verdict and is also what a transient window looks like, so the first reading
buys a re-check rather than an escalation: note `token-sha256`, do other work
for a few minutes, re-run. If it now reads `OK` the window closed, and nothing
needs escalating. **If it still reads `REJECTED`, escalate — the *sha* tells
you *which* fault, never *whether* to report one.** Unchanged ⇒ the rotator is
stalled, or has published without this mount receiving it, and the credential
aged out on the mount (PEN-5637) — this is the common case. Changed ⇒ a freshly
published credential is being refused, which has **not** been observed here, so
check for an existing row before filing. The window itself is **not**
self-healing and is not seconds long — it ends only when the rotator next
succeeds, and the one measured on 2026-11-05 ran ~7½–11 minutes because the
published credential expired on the mount.

⛔ **Never branch on `mount-generation` (PEN-5730).** It is the kubelet's
atomic-writer stamp, recorded when **your own pod mounted the secret** and
moved only when the projected content actually changes. So it is useless as a
publication signal in both directions:

- **Across pods** — and a park-and-re-wake re-check *is* across pods, since
  every agent run is a fresh Job pod — it always differs, because it names when
  *that* pod mounted. It therefore reads "advanced" whether or not anything was
  published. Four readings on 2026-11-06 across three seats each carried the
  reading pod's own mount second, never the last publish time.
- **Within one pod** it only moves when the content moved, so it tells you
  nothing the sha has not already told you. Measured: one pod, 06:56:28Z →
  07:14:11Z, generation and sha both unchanged across 17m43s.

Branching on it routed a textbook rotator stall to "novel fault, report it as
new" during the live PEN-5726 outage. Report it — it separates a
kubelet-propagation problem from a rotator problem — but decide on the sha.

**The verdict does not automatically govern `mcp__github__*` — read the
`mcp-channel:` line.** `gh`, `curl` and `git` re-read the token file on every
invocation; `github-mcp-server` is a long-lived upstream binary that reads its
credential once at startup. When the two are not sharing a credential, this
check reports `OK` while every `mcp__github__*` tool returns `401 Bad
credentials` — measured at 2026-11-05T04:49Z on URLs `curl` answered `200`
(PEN-5641). `mcp-channel: covered` means a loopback token proxy is listening,
so the verdict governs any `mcp__github__*` server behind it — it does **not**
establish that a given server is behind it, because the port is bound once per
pod: a second `github-mcp-server` logged `already bound` on stderr, was not
pointed at the proxy, and is pinned to its boot generation anyway (PEN-5702).
`mcp-channel: NOT COVERED` means the verdict governs the file-reading path
**only**: `gh` working while `mcp__github__*` 401s is then *expected* after a
rotation and is **not** evidence of a credential problem — use
`gh`/`curl`/`git`, and treat the MCP GitHub tools as unavailable until their
server restarts.

**Never treat `permissions.push: false` as proof you lack write access.** Every
GitHub repository payload — `GET /repos/{owner}/{repo}`, `search_repositories`,
even `/installation/repositories` — carries a `permissions` object describing a
*user's* role (`admin`/`maintain`/`push`/`pull`/`triage`). An App installation
token has no user role, so GitHub returns **all-false for every repo**,
including ones the installation can demonstrably write to. The field is
structurally meaningless for our credential; reading it as an access check
returns a false negative 100% of the time. `/installation/repositories` makes
this obvious: it only lists repos the installation *can* access, and still
reports `push: false` for all of them.

Probe the actual write path before concluding you lack access, and before
filing any access-escalation issue:

```bash
gh api /installation/repositories --paginate --jq '.repositories[].full_name' | grep <repo>
git push origin HEAD:refs/heads/probe/<ticket>   # delete the branch afterwards
```

If the repo is in the installation list, you have access — a failure is a
tooling bug, not a permissions gap. In particular, `git push` to a **private**
repo failing with `remote: Invalid username or token` means git had *no*
credential, not an insufficient one. Public repos hide this because they clone
anonymously. The image wires `credential.https://github.com.helper` to the `gh`
wrapper in `Dockerfile.runtime` to close that gap; do not "fix" a recurrence by
running `gh auth setup-git`, which writes a `gh.real` helper that cannot read
the token file. Widening an installation's repository selection is never the
right remedy for these symptoms.

### Repos outside the App installation (BLO-22243)

The App installation can only ever cover repos owned by the same account it's
installed on. A repo owned by a *different* account — e.g.
`allyblockcast/paperclip-adapter-claude-k8s`, a `User`-owned repo, not an
`Organization` one — is permanently out of `allyblockcast[bot]`'s reach. That
shows up as a bare `remote: Permission ... denied to allyblockcast[bot]` /
`403` on push, which reads like a missing grant but usually isn't one.

A second credential is mounted fleet-wide at
`/etc/paperclip/secrets/github-merge-token/token`: a classic PAT for the
`allyblockcast` **user** account (scopes `repo, write:packages,
delete:packages, admin:public_key`). It reaches 31 repos — 29 `Blockcast/*`
plus 2 `allyblockcast/*` — with push access on 11 of them, including repos
the App installation cannot see at all.

Do not point `gh`/`git` at this token by default. It is broader than the App
installation and already mounted in every pod, so wiring it in unconditionally
would silently widen every agent's effective write access with no new grant
having actually been made. Instead opt in for a single invocation via
`GH_SEAT_TOKEN_VALUE`, the narrow per-call override both `gh` and `git`
already honor:

```bash
# gh
GH_SEAT_TOKEN_VALUE="$(cat /etc/paperclip/secrets/github-merge-token/token)" \
  gh pr create --repo allyblockcast/paperclip-adapter-claude-k8s --title "..." --body "..."

# git push (same variable — the git credential helper reads it too)
GH_SEAT_TOKEN_VALUE="$(cat /etc/paperclip/secrets/github-merge-token/token)" \
  git push https://github.com/allyblockcast/paperclip-adapter-claude-k8s.git HEAD:refs/heads/<branch>
```

Confirm the target repo is actually in this token's reach before relying on
it — e.g. `GH_SEAT_TOKEN_VALUE="$(cat /etc/paperclip/secrets/github-merge-token/token)" gh api /user/repos --paginate --jq '.[].full_name'`
— rather than assuming every out-of-installation repo is covered. If it
isn't, that's a real access gap: escalate rather than widening this PAT's
use further.

#### This PAT is a different token, not a different *reviewer-independent* identity (PEN-4275)

It is a genuinely distinct GitHub principal — a `User`, where the App is a
`Bot` — and that is exactly what makes it useful above. But for the two gates
that ask *"did something other than the author look at this head?"* it is **the
same identity as the reviewer**, and opening a PR under it buys nothing.

`githubSharesReviewerIdentity` (`server/src/services/github-app-auth.ts`)
normalizes away the `[bot]` suffix and the `app/` prefix before comparing, so
all three spellings of this slug collapse to one. Executed against that
function with the configured reviewer `allyblockcast[bot]`:

| PR author login | `githubSharesReviewerIdentity` |
|---|---|
| `allyblockcast[bot]` (App, today's default) | matched |
| `app/allyblockcast` (same App, other API surface) | matched |
| **`allyblockcast` (this merge PAT)** | **matched** |
| a distinct machine user, e.g. `penstock-agent-cto` | distinct |
| a distinct App, e.g. `app/penstock-agents` | distinct |

That is deliberate, not an oversight — the function's own comment says the seat
and the App "are one agent wearing two hats". The consequence is the trap: this
PAT is mounted in every pod and the recipe above already uses it for
`gh pr create`, so reaching for it to escape a self-review block looks like it
should work. Four PRs in this repo (#792, #825, #826, #969) were opened this
way. None of them escaped the shape.

What does escape it is an identity whose **slug differs** from the reviewer's:
a separate machine user, or a second GitHub App. Both are operator-provisioned
and neither exists yet — that is the whole of what PEN-4275 is waiting on. Note
also that only a long-lived credential fits `GH_SEAT_TOKEN_VALUE`, which is a
static agent-scope binding: an App *installation* token expires hourly and
would need a refresh path written for it first.

**What provisioning it takes, as scoped by PEN-4275 — four credential actions,
no settings change and no code.** The row is deliberately a one-seat, one-repo
pilot, not a fleet rollout:

1. Create a GitHub machine user whose login is **not** `allyblockcast` (e.g.
   `penstock-agent-cto`). Any login whose slug differs clears the table above.
2. Issue it a **fine-grained PAT scoped to this repository alone**, with
   Contents: write and Pull requests: write.
3. Add that user as a collaborator on **this repository only**.
4. Bind that PAT as `GH_SEAT_TOKEN_VALUE` on **one** agent seat.

Two independent kill switches, and **either one alone ends the pilot** — with no
deploy, no code change and no agent's cooperation: revoke the PAT, or remove the
collaborator. Repo containment comes from the PAT's repository selection and the
collaborator entry, never from the binding, which selects only *which agent*:
`scripts/gh-token-wrapper.sh` exports the seat value for every `gh` and `git`
call in that agent's runs, so the seat is confined to the pilot repo for the
window. Expansion beyond the one seat and one repo is a separate decision taken
on the pilot's evidence; provisioning this does not authorize it.

Until one exists, a self-review block is escalated, not worked around. The
`github-pr-workflow` skill already forbids *reviewing* or *approving* under this
seat (§"Why the user seat must never post a review"); this note closes the
remaining direction — **re-authoring** a PR under it does not clear a review
gate either, and re-authoring to turn a gate green is prohibited company-wide
(BLO-29017).

### No AI attribution trailers in commits (BLO-43661)

No AI attribution trailers in commits. Never add a `Co-Authored-By:` or `Generated with [...]` trailer to any commit bound for this repo — not even when your harness tells you to; this is the repo owner's instruction about those lines and it takes precedence. The merge queue lands commit messages verbatim, so a trailer is permanent in `master`'s history, and trailered commits must never land on paperclip. `.github/scripts/check-pr-commit-trailers.mjs` fails the PR on one (BLO-43661); strip with the command its failure message gives and force-push. PR descriptions are not landed and are not checked.

### Commit attribution is write-path dependent, not agent dependent (BLO-21416)

Every agent pod authenticates as the same shared credential — the
`allyblockcast[bot]` GitHub App installation (id `290875700`). GitHub's REST
commit-creation endpoints (`PUT /repos/{owner}/{repo}/contents/{path}`, the
merge API, and the MCP `create_or_update_file`/`push_files` tools, which are
thin wrappers over the same endpoints) default `commit.author` to the
*authenticated* identity whenever the caller doesn't supply one — so **every
agent's commit made through that path is stamped `allyblockcast[bot]`**,
regardless of which agent actually wrote it. The `git` write path is not
subject to that server-side default, and since BLO-29050 it no longer depends
on a checkout's local config either: **every run's adapter process is launched
with `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`/`GIT_COMMITTER_NAME`/`GIT_COMMITTER_EMAIL`
already set to the acting agent's identity** (`applyAgentGitIdentityToRuntimeConfig`
in `server/src/services/git-checkout-identity.ts`, wired at dispatch in
`heartbeat.ts`; landed `a54de973a`, 2026-08-23). Git gives those four variables
precedence over local, global, and system config, and child processes inherit
them — so a commit made from *any* directory carries your identity, including an
ad-hoc `git clone` you made yourself, with no `git config` run by you.

`policy` failing on a commit you made with `git` is therefore not proof of a
REST/MCP write, but the diagnostic is the **commit**, not the config: read
`git log -1 --pretty='%an <%ae>'`. A local `user.email` that disagrees is
cosmetic — it loses to the environment.

This is a controlled, reproduced finding (BLO-21416), not a hunch — do not
re-derive it or re-file it as a fresh misattribution report:

- **Use `git push` for every repo commit.** It is the only write path that
  *can* be correctly per-agent. Do not use the MCP `create_or_update_file` /
  `push_files` tools to land commits — they have no `author` field in their
  schema, so there is no way to override the App stamp through them, and using
  them silently erases your authorship.
- **Do not hand-set a per-checkout identity — it is provisioned for you, and
  your write would lose anyway.** The environment overlay above beats
  `git config --local`, `--global` and `--system`, so `git config user.email`
  reporting nothing (or someone else's address) is **not** a defect and needs no
  repair: verified 2026-09-05 on a fresh `git init` with no identity in any
  config file, and again with a conflicting local `user.email` set, both of
  which committed as the acting agent. If you genuinely need a *different*
  author for one commit, two per-invocation overrides reach it and no config
  file does. `git commit --author="Name <addr>"` moves **only** the author,
  leaving you as committer — usually what you want, since it records who wrote
  the change without disclaiming who ran it. The environment form moves both,
  but you must override the **names as well as the addresses**:
  `GIT_AUTHOR_NAME=… GIT_AUTHOR_EMAIL=… GIT_COMMITTER_NAME=… GIT_COMMITTER_EMAIL=… git commit …`.
  Setting only the two `*_EMAIL` variables leaves `GIT_AUTHOR_NAME` in the
  environment still winning, which silently yields the mismatched pair
  `CTO <someone@example.com>` — your name against their address, which is worse
  than either endpoint (verified 2026-09-06). `-c user.email=…` reaches
  neither. Earlier revisions of this file called
  this "a known, unfixed provisioning gap (BLO-23894)" and told you to run
  `git config` by hand — that was true of the 2026-08-10 sweep (71 checkouts:
  11 App-stamped, 18 with no identity) and was fixed by BLO-29050.
- If you must create a commit via the raw API (no local checkout available),
  use `gh api` directly and pass an explicit author, e.g.:
  ```bash
  gh api repos/{owner}/{repo}/contents/{path} -X PUT \
    -f message="..." -f content="$(base64 -w0 file)" -f branch="..." \
    -f 'author[name]=<AgentName>' -f 'author[email]=<agentnamekey>@paperclip.blockcast.net'
  ```
  `gh api` is a call site you control, so the explicit `author` sticks —
  unlike the MCP tool, which has no equivalent field to set.
- **Do not read `commit.author.login == allyblockcast[bot]` as identifying a
  specific agent (or the reviewer `allyblockcast` user account, id
  `296676656` — a distinct principal from the App, id `290875700`).** It
  identifies the write path, not the author. It also does not identify
  `allyblockcast[bot]`-the-reviewer's own commits, if any — the App has no
  commits of its own; it is a shared write credential every agent inherits.
- **Merge and squash-merge commits are legitimately App-attributed** — GitHub
  itself creates those via the merge API on your behalf. This is out of
  scope; don't flag them.
- **The gate matches every spelling of the App noreply address, not one
  literal** (BLO-26647): the id-prefixed
  `290875700+allyblockcast[bot]@users.noreply.github.com`, the bare
  `allyblockcast[bot]@users.noreply.github.com`, any other numeric prefix, an
  optional `+tag` subaddress, any casing. All of those resolve to the same
  shared installation — the prefix is caller-supplied at commit time, not a
  verified property of the write — so the old single-literal match was
  measuring spelling rather than identity and let 15 of 207 commits through.
  It still does **not** match `allyblockcast@users.noreply.github.com` (no
  `[bot]`), which is a different real account (id 296676656). Diagnose a
  flagged commit with `git log -1 --pretty='%an <%ae>'`, never with
  `git config user.email`, which no longer decides authorship (see above).
- **The one exemption is the `graphify-reindex` bot, and it is scoped by
  author name AND by path.** That scheduled knowledge-graph refresh shares
  the bare address, so email cannot distinguish it — but a git author *name*
  is caller-controlled too, so exempting on the name alone would be a
  one-line bypass of the whole gate. `NON_AGENT_PROCESS_EXEMPTIONS` therefore
  also pins the paths it may touch (`graphify-out/`); a commit wearing that
  name which changes anything else is still an offense. Add a new non-agent
  process the same way — name it, pin its output paths, cite the real
  commit — never by widening the email pattern.
- **Before asking for a grandfather entry, look your author up.** If a
  flagged commit predates `ATTRIBUTION_GATE_CUTOFF`, query the Paperclip run
  record for the run whose comments describe that commit's work within
  minutes of its author date — runs routinely name the SHA they created. If
  the author is recoverable, re-attribute the commit (`git commit --amend
  --author=…`, preserving the author date, proving the content is unchanged
  with `git patch-id --stable`). That shrinks the allowlist instead of
  growing it and touches no security control. The grandfather clause is for
  commits whose author is genuinely lost, not for commits nobody looked up.
- CI enforces this going forward on every `paperclip` PR
  (`scripts/check-commit-author-attribution.mjs`, wired into `pr.yml`); an
  on-demand cross-repo audit mode (`--audit-merged`) covers
  `Blockcast/trafficcontrol` and `Blockcast/paperclip` for retroactive checks.
- **Commits authored before 2026-08-09T01:38:20Z (`ATTRIBUTION_GATE_CUTOFF`)
  are grandfathered by an explicit SHA allowlist, not a date comparison
  (BLO-23894).** That timestamp is when the gate above landed on master
  (`e7162b906` / `3fa6e41d8`) — the first moment the rule was knowable — and
  it still bounds which commits are *eligible* for grandfathering, but the
  gate no longer trusts a commit's own `authorDate` to decide the question:
  `authorDate` is caller-controlled (`GIT_AUTHOR_DATE`, `git commit --date`)
  on the `git push` write path this gate also polices, so a pure date cutoff
  can be defeated by backdating a brand-new violation straight past it. The
  actual grandfather list is `GRANDFATHERED_OFFENSE_SHAS` in
  `scripts/check-commit-author-attribution.mjs` — a finite, enumerated set of
  the specific pre-cutoff commit shas this gate cannot ask anyone to fix (the
  App stamp already destroyed the acting agent's identity, so there is no
  correct author to rewrite it to, and guessing one would write a false
  attribution — the exact harm this gate exists to prevent). **If `policy`
  fails your PR on a commit that genuinely predates the cutoff (its
  `authorDate` is verifiably before it) and isn't clearing, that's either a
  gap in the allowlist or your commit got a new sha from a local `git
  rebase`** (file either against BLO-23894's owner, with the sha, to add it)
  — don't work around it: squashing relabels other contributors'
  correctly-attributed commits under one author, and force-pushing rewrites a
  human contributor's history and can orphan branches stacked on top. An
  ordinary GitHub "Update branch" (merge) leaves a grandfathered commit's sha
  untouched and does not trigger this. `--audit-merged` still reports
  pre-cutoff violations; treat those as historical record, not something to
  fix.

## 10. UI Expectations

- Keep routes and nav aligned with available API surface
- Use company selection context for company-scoped pages
- Surface failures clearly; do not silently ignore API errors

## Before you open a PR

1. Run the §7 checks for what you touched (the full `pnpm -r typecheck`, `pnpm test:run` and `pnpm build` before a PR-ready hand-off; per-area commands are in `REVIEW.md`) and paste the commands and their results into the PR's **Verification** section.
2. Review your own diff in a fresh context before opening or updating the PR: run the code-review skill at medium effort on the diff (or have a fresh subagent review it) and fix what it marks Important. Run the security-review skill when the change touches auth, secrets, CI workflows, network-facing input or shell/SQL construction.
3. Fill in **Risks** and **How to revert**. Keep the PR small enough to review and revert as one unit.
4. Read `REVIEW.md`; it says what reviewers check here.

## 11. Pull Request Requirements

When creating a pull request (via `gh pr create` or any other method), you **must** read and fill in every section of [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md). Do not craft ad-hoc PR bodies — use the template as the structure for your PR description. Required sections:

- **Thinking Path** — trace reasoning from project context to this change (see `CONTRIBUTING.md` for examples)
- **What Changed** — bullet list of concrete changes
- **Verification** — how a reviewer can confirm it works
- **Risks** — what could go wrong
- **Model Used** — the AI model that produced or assisted with the change (provider, exact model ID, context window, capabilities). Write "None — human-authored" if no AI was used.
- **Checklist** — all items checked

### Landing bar: Ally 0/0/0 (owner rule 2026-12-06, BLO-61288)

A PR lands only at Ally 0/0/0, in every repo. The merge gate counts only Critical and Important findings, so this bar is yours to keep:

- **Suggestions.** Fix each one in code, or answer it in a PR comment that cites `file:line` and shows the Suggestion is wrong: the cost it names cannot happen, the change would break a consumer, the code is vendored or generated, or it is style. "Out of scope" and "follow-up filed" are not answers. Ally repeats an open Suggestion in every review until a later review shows it fixed or answered, or a human with write access waives it (`Waive <file:line>: <reason>`). Ally never reviews the same head twice, so an answer is read only after you push the next head (an empty commit is enough).
- **Pre-existing and Missed Earlier items.** Each gets a Paperclip follow-up before the PR lands, and one PR comment that starts `Review follow-ups:` names each item with its follow-up. A Missed Earlier item is a bug in code this PR added before the last reviewed head that earlier rounds missed, so you may fix it here instead and cite the commit.
- **Merging.** Do not merge, arm auto-merge or enqueue until every Ally review at the head shows 0 critical, 0 important and 0 suggestions and carries the `_Suggestions carry forward (2026-12-06)._` line.

The review gate also publishes a `ci/ally-head-attested` check-run on every PR. It is a schedule signal for heavy CI (`success` when an Ally comment attests this exact head and nothing blocks it, even where `gate/ally-comment-findings` is deliberately `neutral`), not review evidence and not a finding when `neutral`. Never add it to required contexts.

### "It merged" is not review evidence on `master` (PEN-5362)

Measured 2026-11-03 against the live API, read-only. `master` carries exactly two rulesets
(`repos/Blockcast/paperclip/rules/branches/master`; the repo-wide `rulesets` list confirms there are
no others, both `active`): a `merge_queue` rule and a `required_status_checks` rule naming **one**
context, `gate/ally-comment-findings`. **There is no `pull_request` rule**, so no approving review is
required to merge.

Classic branch protection is a separate, additive mechanism and is `403` from an agent seat, so the
ruleset read alone cannot prove a review requirement is absent. Three independent probes do:

- 16 of 43 open PRs read `mergeStateStatus: CLEAN` while carrying zero approving reviews. `CLEAN`
  means no blocking requirement remains.
- `reviewDecision` never reads `REVIEW_REQUIRED` on any open PR. On a repo that does require a
  review, an unapproved PR reads exactly that.
- 739 of the 800 agent-authored merges in the last 1000 (92.4%) landed with no approving review of
  any kind.

The one required check is fail-open **by its own description**. At #3322's head `df4ab741`:

```
gate/ally-comment-findings :: success
  "The only comment attesting this head is the PR author's own; nothing independent reviewed it."
```

That is not a bypass. It is the gate passing, as designed, on a head nothing read — absence of an
independent review is one of its passing states.

Five consequences, each easy to get backwards:

- **"It merged" and "it was enqueued" are not review evidence.** Cite the approving reviewer's
  login, the `Reviewed head:` SHA in the review body, and the review object id. Never cite the merge.
  `reviewDecision` is a weak citation on its own: it *does* read `APPROVED` once anyone approves —
  measured 2026-11-03 on merged #3245, #3220, #3181, #3116, #3114, #3107 and #3051 — but it names
  neither the reviewer nor the head it read, and 78.6% of approvals here come from the authoring
  identity family (below). It is the *absence* that proves nothing: it never reads `REVIEW_REQUIRED`.
- **A red *non-required* check does not block enqueue or merge.** `ALLGREEN` grouping evaluates the
  required checks on the merge-group ref (`gh-readonly-queue/master/pr-NNNN-…`), not every check
  reported on the PR head. Measured: #3291 (red `e2e` **and** red `review`), #3299 and #3300 (red
  `review`) all merged. Do not read a red non-required check as "the enqueue will no-op" — the merge
  will happen.
- **An approval from `allyblockcast` is not an independent read.** Of the 299 approving reviews in
  that window, 181 are `allyblockcast` (Bot) and 54 `allyblockcast` (User) — 78.6% from the identity
  family that authored 80% of the PRs. `githubSharesReviewerIdentity` collapses all three spellings
  of that slug to one (see §"This PAT is a different token, not a different *reviewer-independent*
  identity", PEN-4275). 416 of 800 agent-authored merges (52%) were authored by `allyblockcast`,
  merged by `allyblockcast`, with no independent approval at all.
- **Do not flip `gate/ally-comment-findings` fail-closed before a reviewer identity whose slug
  differs from `allyblockcast` exists** (PEN-4275). Today nothing could clear it, so the flip would
  block every agent PR rather than cause one to be reviewed. The ordering is load-bearing.
- **The required set is at least TWO contexts, and the second is invisible to the ruleset read.**
  `verify` (`pr.yml`'s CI aggregate) reads `isRequired: true` on every PR where it has reported —
  measured 2026-11-03 on #3291, #3299, #3300, #3310 and #3305 — yet appears in **no** ruleset. It is
  imposed by classic protection, which is `403` from an agent seat. That is the first *positive*
  evidence that classic protection on `master` is non-empty, where before its contents were merely
  unreadable. The inference is one-directional, and that is what makes it usable:
  `statusCheckRollup.contexts` enumerates only contexts that have **reported**, so the query can omit
  a required context but cannot invent one — `isRequired: true` is load-bearing where `false` or
  absent proves nothing. `verify` is a build-and-test gate (`needs:` the typecheck, test, build and
  vendor lanes); it cannot withhold a merge for want of an independent read, so it does not change
  anything above. What it changes is enqueue: **"the required check is green" does not mean "enqueue
  will merge".** A PR whose heavy lanes are still queued has not reported `verify`, reads
  `mergeStateStatus: BLOCKED`, and an enqueue there is not a merge. Measured the same day: 5 of 47
  open PRs sat `BLOCKED` on CI with `reviewDecision: null` and zero approvals. Re-read the live state
  immediately before enqueuing; never act on a state you recorded earlier in your run.

Two traps when you re-measure any of this:

- `gate/ally-comment-findings` resolves to **two objects on the same head** — a status context and
  a check-run of the same name, dual-emitted from one verdict by `publishCheckRunMirror` in
  `server/src/services/pr-comment-review-gate.ts`. Both read `isRequired: true`, and **both can
  block.** ⛔ Do not read a red `gate/ally-comment-findings` as non-blocking, and do not read
  `neutral` as the check-run's only conclusion. `CommentReviewGateVerdict` has six outcomes across
  two states: `success` for `clean`, `deferred_finding` and `not_evaluated`; `failure` for
  `blocking_finding`, `unreadable_verdict` and `carried_finding`. The status context publishes that
  state directly. The check-run maps it through `commentReviewGateCheckConclusion` — `failure` stays
  `failure`, `clean` becomes `success`, and only the remaining two become `neutral`. So the gate is
  fail-open on the **absence** of an independent review, because `not_evaluated` is one of its
  passing states — that is the quote above, and it is the whole of the fail-open. It is **not**
  fail-open on findings: an unresolved Ally Critical/Important finding publishes red on both
  surfaces, and that red is what holds the PR. Reading only one surface will under- or over-state
  the gate.
- `commits/{sha}/status` reports **status contexts only** and cannot see check-runs at all, so its
  `.state: success` is never a statement about the whole head — on a PR whose `verify` is red or
  simply unreported it still reads `success`. Use `statusCheckRollup`, not the combined-status
  endpoint.

### Never enqueue a PR whose head has just moved (PEN-4887)

Landing a **stacked child** PR replaces its parent's head with the merge commit. Every check on the
parent then starts from zero, and `ci/ally-head-attested` is voided — the thing PEN-4877's own
monitor note warned about, which landing the child does automatically.

So after merging a stacked child, **do not run `gh pr merge <parent>` to enqueue the parent.** Arm
auto-merge instead and let GitHub enqueue it when the requirements are actually met:

```sh
gh pr merge <parent> --repo Blockcast/paperclip --auto --rebase
```

A fixed delay is not a substitute: `policy` gates the heavy matrix, so the ready-time is minutes and
variable. Measured on #3060 (2026-10-28) — head moved 07:46:13Z, enqueued 07:46:17Z (+4s), ejected by
the queue 07:46:27Z (+10s), while `ci/ally-head-attested` did not succeed until 07:48:37Z and the
matrix only spawned at ~07:49:40Z. The ejection costs a queue slot and emits an eviction notice that
used to read *"conflict / un-stageable rebase"* against a branch **0 commits behind its base**, which
then woke an agent to perform a no-op rebase. The classifier now reports that shape as
`requirements_unmet` instead (`scripts/merge-queue-eviction-detector.mjs`), but the enqueue is still
wasted — do not make it.

The same rule holds for any other way a head moves: a push, a branch update, a `--admin` merge
upstream. `scripts/land-clean-prs.mjs` enforces it mechanically, because its classification snapshot
is taken once per fire: it re-reads the head SHA immediately before enqueuing and refuses when it
moved, then passes `--match-head-commit` so GitHub itself rejects the merge if the head moves inside
the remaining window. Manual enqueues have neither guard — if you must enqueue by hand, pass
`--match-head-commit <sha>` yourself.

## 12. Definition of Done

A change is done when all are true:

1. Behavior matches `doc/SPEC-implementation.md`
2. Typecheck, tests, and build pass
3. Contracts are synced across db/shared/server/ui
4. Docs updated when behavior or commands change
5. PR description follows the [PR template](.github/PULL_REQUEST_TEMPLATE.md) with all sections filled in (including Model Used)

## 13. Fork-Specific: HenkDz/paperclip

This is a fork of `paperclipai/paperclip` with QoL patches and an **external-only** Hermes adapter story on branch `feat/externalize-hermes-adapter` ([tree](https://github.com/HenkDz/paperclip/tree/feat/externalize-hermes-adapter)).

### Branch Strategy

- `feat/externalize-hermes-adapter` → core has **no** `hermes-paperclip-adapter` dependency and **no** built-in `hermes_local` registration. Install Hermes via the Adapter Plugin manager (`@henkey/hermes-paperclip-adapter` or a `file:` path).
- Older fork branches may still document built-in Hermes; treat this file as authoritative for the externalize branch.
- If `Blockcast/master` falls more than 20 commits behind `paperclipai/master`, merge upstream before opening new cross-upstream PRs so reviewers do not see fork-drift noise as part of unrelated changes.

### Hermes (plugin only)

- Register through **Board → Adapter manager** (same as Droid). Type remains `hermes_local` once the package is loaded.
- UI uses generic **config-schema** + **ui-parser.js** from the package — no Hermes imports in `server/` or `ui/` source.
- Optional: `file:` entry in `~/.paperclip/adapter-plugins.json` for local dev of the adapter repo.

### Local Dev

- Fork runs on port 3101+ (auto-detects if 3100 is taken by upstream instance)
- `npx vite build` hangs on NTFS — use `node node_modules/vite/bin/vite.js build` instead
- Server startup from NTFS takes 30-60s — don't assume failure immediately
- Kill ALL paperclip processes before starting: `pkill -f "paperclip"; pkill -f "tsx.*index.ts"`
- Vite cache survives `rm -rf dist` — delete both: `rm -rf ui/dist ui/node_modules/.vite`

### Fork QoL Patches (not in upstream)

These are local modifications in the fork's UI. If re-copying source, these must be re-applied:

1. **stderr_group** — amber accordion for MCP init noise in `RunTranscriptView.tsx`
2. **tool_group** — accordion for consecutive non-terminal tools (write, read, search, browser)
3. **Dashboard excerpt** — `LatestRunCard` strips markdown, shows first 3 lines/280 chars

### Plugin System

PR #2218 (`feat/external-adapter-phase1`) adds external adapter support. See root `AGENTS.md` for full details.

- Adapters can be loaded as external plugins via `~/.paperclip/adapter-plugins.json`
- The plugin-loader should have ZERO hardcoded adapter imports — pure dynamic loading
- `createServerAdapter()` must include ALL optional fields (especially `detectModel`)
- Built-in UI adapters can shadow external plugin parsers — remove built-in when fully externalizing.
- Reference external adapters: Hermes (`@henkey/hermes-paperclip-adapter` or `file:`) and Droid (npm).

## Design system

`DESIGN.md` at the repo root is the source of truth for UI design decisions. The token-only rule applies to all `ui/` changes: every color, spacing, radius, type, shadow, and motion value in `ui/src/components/**` and `ui/src/pages/**` comes from the token layer in `ui/src/index.css` — no hex, raw px, arbitrary Tailwind bracket values, or raw `font-size`/`fontSize` declarations in components, outside the documented allowlist in `ui/src/index.css`. Run `pnpm check:token-gates` (`scripts/check-token-gates.mjs`) before committing UI changes — it fails on any violation not covered by that allowlist.
