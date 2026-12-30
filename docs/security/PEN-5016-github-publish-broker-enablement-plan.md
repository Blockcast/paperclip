# PEN-5016 — `enableGitHubPublishBroker` enablement plan (PEN-3183 D1)

Date: 2026-10-29
Author: Devops (`11b9c48f-aee6-4ac4-8f4a-5ba60c73fb9c`)
Control semantics: Security Engineer (`7500672d-efe6-4037-a05f-61204a670894`)
Date authority: CTO (`29033747-e513-46d5-8a13-dcb5dac10017`). **Exercised 2026-10-30 — the dates are
now SET, in §11 (PEN-5063).** §§0-10 remain Devops' plan and propose; §11 is the CTO's and disposes.
Setting the dates still does not flip the gate: §11 is a timetable and an entry gate, not an
enablement.
Method: read-only. No cluster write, no deployment, no gate change, no credential value read, no
bypass exercised. Measurements are Loki queries, `kubectl version`, a live-Job list, the sanctioned
`safe-env-inspect.mjs` in this run's own pod, and reading `origin/master` at `5de67c25e`.

**Revision 4 — 2026-10-30 (CTO, PEN-5063). The dates are set; see §11.** This revision adds §11 and
makes §6, §7 and §8 defer to it. It does **not** revise §§0-5, §9 or §10 — revising the plan is
PEN-5016's, and that row is closed. Two things moved overnight and §11.1 carries them rather than
re-photographing §1 and §3.1: **#3123 merged** (2026-10-30T00:19:07Z, on `master` as `87db03fcc` /
`7c53b431c`), and **#3112 went `DIRTY`**.

⛔ **The rest of this revision note is SUPERSEDED — read §11.2 instead.** It recorded the §1
carry-forward hazard as *live* and the three-key assertion on `BROKERED_POD_COMPOSITION_CONFIG_KEYS`
as reading **two** on `master`. Both were true when written and are **false now**:
[#3133](https://github.com/Blockcast/paperclip/pull/3133) landed the `workspaceVolumeClaim` pin on
`master` independently at `2026-10-30T04:26:24Z` (`16fbb8ae`), the key set reads **three**, and the
hazard is **discharged**. ⛔ **And the "#3112 must still be merged and never closed" line this note
used to carry is WITHDRAWN: #3112 was CLOSED without merging at `2026-10-30T10:23:55Z`, correctly.
It must NOT be reopened and merged — see §11.2 for the measurement and for what reopening would
cost.**

**Amended (BLO-67549):** `BROKERED_POD_COMPOSITION_CONFIG_KEYS` now holds two keys, because
`workspaceVolumeClaim` is pinned with the gate on or off. Every three-key reading in this document
predates that; two keys is not a regression.

**Revision 2 — 2026-10-29, same day.** Three §3 preconditions moved while this PR was open and one
new one appeared, so the first revision's §3 is already wrong in the permissive direction: it reads
as though more is outstanding than is. #3097 and #3089 **merged**; Security chose §3.2's remedy and
pushed it (§3.2 below); and two fail-closed refusals that did not exist when revision 1 was written
now gate the stage population (**§3.5**). Everything in revision 2 is re-read at `origin/master`
`06e87072a` or at the named PR head, not carried over. Measurements dated 2026-10-29T13:33Z and
earlier are revision 1's and are not re-taken — §10 still bounds them.

## 0. Why this document exists

On 2026-10-29 §7.2 **trigger 4** of `PEN-3183-git-egress-enforcement-boundary-decision.md` fired at a
count of **28** (PEN-4989; measured on PEN-4993). The CTO disposition on PEN-4989 (comment
`03d7f7d4`) ends the §7.1 residual acceptance as of that date and **refuses to re-grant it**. What
replaces an acceptance is an owned remediation with a date, and D1 — moving the credential out of the
agent's mount namespace — is the primary close, because `PATH`-ordering enforcement is structurally
defeated by `PATH` *construction* and no amount of sweeping changes that.

⚠ **Ending an acceptance removes nothing from the fleet.** The exposure on 2026-10-29 is exactly the
exposure on 2026-10-28. This plan is the owner and the timetable; it is not a fix, and nothing in it
should be read as one until a stage actually lands.

## 1. Verdict in one line

**The gate is not ready to be flipped, and the blockers are not the soak.** Stage 1 should not start
until §3 is closed.

Revision 3 state, 2026-10-29T21:45Z. Every state below was re-read live and each merge was
confirmed by asking whether the commit is an ancestor of `master`, not by reading a `MERGED` label:

| §3 item | Revision 2 (19:30Z) | Now |
|---|---|---|
| #3097, the §5 starvation assertion | **merged** | on `master` (`c0d8b83eb`, ancestor-confirmed) |
| #3089, the env-credential refusal | **merged** | on `master` (`99905d39b`, ancestor-confirmed) |
| #3098, the §8 measurement | open, `BEHIND` | **open**, `BEHIND` — unchanged |
| §3.2, the gate is declinable per-issue | pushed as **#3112**, open | **open**, `CLEAN` |
| §3.3, no operator surface | added in **#3112**, open | **open**, `CLEAN` (same PR) |
| §3.5a, privilege beside the broker | pushed as **#3123**, open | **open**, `CLEAN` |
| §3.5b, per-issue `workspaceVolumeClaim` | pushed as **#3121**, open | ⛔ **merged — but into #3112's branch, not `master`** |

📌 **Superseded as a ledger by §11.1 (2026-10-30).** The table above is revision 3's state and two of
its rows have since moved. It is kept as the record of what was true when the plan was written; **the
ledger the dates bind to is §11.1**, and that is the one to re-read before acting.

⛔ **The one correction that changes the precondition count: #3121 did not land on `master`.** Its
base was `security/pen-5017-agent-scope-only-config-keys` (#3112's branch), not `master`, so its
merge commit `7cea4d40b` **is** #3112's current head and `compare/master...7cea4d40b` reports
`diverged` (ahead 5, behind 36) rather than `behind`. The PEN-5027 pin is therefore **not on
`master` and is not independently cleared** — it ships when and only when #3112 ships. A ledger that
reads the PR's `MERGED` label and stops will count this precondition as cleared; it is not. (This
corrects the stage-1 ledger recorded on PEN-5016 at 20:23Z, which listed #3121 among three cleared
items. The label is accurate; the inference from it is what does not hold.)

⚠ **And the trap that correction creates, which is new and is the reason it matters.** #3123 carries
**cherry-picks of #3112's first four commits** (PEN-5017) on top of `master` — but **not** the fifth,
`7cea4d40b`, which is PEN-5027. So if #3123 merges and #3112 is then closed as redundant because
"its content already landed", **the `workspaceVolumeClaim` pin is lost outright**: no other PR
carries it, and #3121 cannot be reopened against a deleted branch. #3112 must be **merged**, never
closed, even if every one of its PEN-5017 commits has already reached `master` by another route.

> ⛔ **SUPERSEDED — do not act on the instruction in the paragraph above.** Its premise ("no other PR
> carries it") was falsified by [#3133](https://github.com/Blockcast/paperclip/pull/3133), which
> landed the `workspaceVolumeClaim` pin on `master` independently. **#3112 was CLOSED without
> merging on 2026-10-30, correctly, and must NOT be reopened** — reopening and merging it with the
> wrong conflict resolution reinstates two superseded security verdicts. **§11.2 is authoritative
> here; this paragraph is a revision-2 photograph.**

**Three PRs are open, not four**, and one of them (#3112) now carries two preconditions rather than
one. The gate's readiness in the fleet is unchanged since revision 1: no gate is set anywhere.

## 1a. How to write a source anchor (and why the numbers are now checked)

Every `file.ts:NNN` in this document is re-resolved on every pull request by
`scripts/check-doc-line-anchors.mjs`, which runs in the `policy` job whether or not the
PR touches this file. **The named construct is the citation; the line number is a cache.**

This exists because the cache kept going stale faster than review. Between 2026-10-29 and
2026-10-30 these anchors were corrected four times (PEN-5069, PEN-5071, PEN-5080 twice),
and three of those corrections were falsified before they merged — `job-manifest.ts` moved
three times in six hours, and `3e5ac86e0` silently invalidated nine citations across three
sections of a record whose stated method is *"verified in the source."* The falsifying PR
never opened this document, which is why a `paths:` filter on it would not have helped.

Write an anchor so the checker can assert it:

- Name the construct in backticks beside the anchor — `` `mergeModelProfileAdapterConfig` (`:7050`) ``.
  The checker takes the nearest code span on the same line, looking left first.
- To say it outright, put it in parentheses straight after:
  `` `job-manifest.ts:2901` (`asBoolean(config.enableGitHubPublishBroker, false)`) ``.
- A bare `` `:NNN` `` needs a declared file, set by a comment that is invisible when rendered
  and holds until the next one: `<!-- anchor-file: server/src/services/heartbeat.ts -->`.
- Anchors into another repository: `<!-- anchor-external: penstock-vault-node -->`. They are
  reported and skipped, never silently passed. `<!-- anchor-local -->` ends that region and
  hands the rest of the document back to this tree.

Prefer a construct that occurs **once** in its file. A distinctive one makes the assertion
sharp and lets `--fix` relocate the number for you; `null` is technically present at the
cited line and asserts almost nothing.

For a **range** (`` `:1087-1100` ``) a unique construct is required, not preferred, and the
check enforces it. A range only asserts "somewhere in these N lines", which an unrelated
occurrence can satisfy by drifting into the window: `` `:811-820` `` (`narrowWritableSurface`,
19 sites in that file) reported clean here while citing a refusal clause ~270 lines from the
branch this record describes. `--fix` never relocates a range either — re-deriving its extent
is a judgement about what the citation covers — so the unique construct is the only thing that
will catch the next drift.

When a number drifts, run `node scripts/check-doc-line-anchors.mjs --fix --base origin/master`
— it rewrites any anchor whose construct it can place unambiguously, and reports the rest
rather than guessing.

**`--base` is required, and it is what keeps the remedy from widening your diff** (PEN-6680).
`--fix` rewrites only the numbers your own change made stale: one citing a source file you
moved, or one in a document you are already editing. **Moved and editing mean your WORKING
TREE, not your commits** — the remedy is for the edit in front of you, so it counts unstaged,
staged and untracked work as well as committed work. (Attribution for the PR gate is the
committed diff, which is the right shape there and the wrong one here: narrowing the rewrite
to it made this command a silent no-op before the first commit, which is most of the times
anyone runs it. Passing `--head` pins the comparison back to a commit, which is what CI does
and what you want under a merge-ref checkout; local runs should leave it off. The comparison
is against the commit you branched FROM, not against `origin/master`'s tip, so a branch that
is behind master — the normal state once you have fetched — does not inherit master's files
as its own; without that anchor the remedy widened again through the same documents, which is
how this was found.) Everything else is the base's drift, and
rewriting it writes a shared line in a document you never opened — which manufactures exactly
the pairwise conflict PEN-6674 removed the mandate for, arrived at voluntarily. Measured on
#3774: a `--fix` run also renumbered a `Dockerfile` anchor, from line 674 to line 705, in an
unrelated security document, over drift the same run's own report had scored as the base's.
(Written out in prose on purpose — an anchor quoted as an EXAMPLE inside a code span is
indistinguishable from one meant as a citation, and this check has no quotation register, so
the illustration becomes a live claim that then has to be maintained.) A bare `--fix`
with no base now refuses rather than guessing wide. `--fix-all` is the wide mode and is named
so that taking it is a decision — it is safe for a single writer on `master` and not for a
pull request.

**A stale number does not fail your pull request either, and you are not expected to run `--fix`
before landing** (PEN-6674). Where the construct is still in the file at exactly one place, the
checker reports `STALE NUMBER` with the line it found and moves on: the citation is the construct,
and the checker is holding the right number while it decides. Only rot is fatal — the construct
gone from the file, sitting at several candidate sites, or pinned by a range, which `--fix` refuses
to relocate. The reason is concurrency, not leniency. Requiring the number made `--fix` a WRITE to
this shared document that every PR moving a cited file had to make, so two such PRs rewrote the
same lines to different numbers and conflicted on merge-queue staging; and an entry whose numbers
were right against its own base was wrong against the merge-group head, which carries the entries
queued ahead of it. On 2026-11-14 that evicted `#3715` three times and `#3476` once, each eviction
spending a human enqueue act, for a number no side could have held.

**A drift already on `master` does not fail your pull request.** CI passes `--base $PR_BASE_SHA`,
and an anchor that was already failing against the base is reported as `INHERITED` rather than
enforced; only an anchor this PR broke fails it — either because the PR touches the cited file,
or because the PR writes an anchor that does not resolve against the base either. That is not a
softening of the check: without it, one merged commit moving a cited file turns `policy` red on
every open pull request, including the ones that touch neither the document nor the source, and
the document's own correction cannot stay green for the length of its own CI run. This PR was
ejected from the merge queue that way (run `42209953505`) at a head whose anchors were correct
when they were written.

## 2. What the gate actually does

<!-- anchor-file: vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts -->

Read at `vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts` **`:3863`**
(`asBoolean(config.enableGitHubPublishBroker, false)`). Every anchor below is a line in that
same vendored file — not the `opencode-k8s` adapter's same-named `job-manifest.ts` — and each
is re-resolved against the tree by `scripts/check-doc-line-anchors.mjs` on every PR, so these
numbers are checked continuously rather than as of any one reading:

| | Gate off (today) | Gate on |
|---|---|---|
| GitHub Secret | mounted into the agent container | mounted into the `github-publish-broker` sidecar only (**`:4712`** (`isGitHubCredentialSecretVolume(sv.mountPath)`), drops it from the agent) |
| Agent publish path | `git`/`gh`/MCP authenticate locally | agent asks the broker over a unix socket; `PAPERCLIP_GITHUB_BROKER_SOCKET` is set |
| Broad data mount | renders, annotated `broad:<reason>` | **`buildJobManifest` throws** (**`:5329`** (`!narrowWritableSurface`)) — fail closed, not degrade |
| Pod shape | one container | `+1` native sidecar (initContainer, `restartPolicy: Always`), uid 1001, gid 1000, same image |

Two properties make staging possible, and both were verified in the source rather than assumed:

- **It is evaluated at Job render.** A flip affects *new* Jobs only; in-flight runs keep the shape
  they were rendered with. That bounds both rollout and rollback latency to the longest in-flight
  run, and it means no running agent is ever reconfigured underneath itself.
- **It is gated on there being a credential to move** — `brokerEnabled = enableGitHubPublishBroker
  && brokerSecretMounts.length > 0` (**`:3938`**). Enabling it where no GitHub Secret is
  mounted is a no-op rather than an agent that has lost its doors.

## 3. Preconditions — all of these gate stage 1

### 3.1 The PRs §7.3 names, plus the three this plan's own findings produced (state read 2026-10-29T21:45Z)

| PR | What it is | State | Why it gates |
|---|---|---|---|
| [#3097](https://github.com/Blockcast/paperclip/pull/3097) `27459d1e4` | the §5 starvation assertion | **MERGED** 16:55:15Z (`c0d8b83eb`, on `master`) | §7.3 *"The §5 starvation assertion is still outstanding, and it gates discharge"* calls it **"a rollout precondition for PEN-4933, not a follow-up"**. Until a test asserts that a bare `/usr/bin/git push` from uid 1000 in a brokered pod fails to authenticate, enabling the broker closes §7.1's *mount* route and leaves its *helper* route unproven — the narrower of the two, but the one §4 found cheaper for an attacker. |
| [#3089](https://github.com/Blockcast/paperclip/pull/3089) `d4f8aa383` | refuse to render the broker when an env-delivered credential would land on the agent | **MERGED** 17:26:01Z (`99905d39b`, on `master`) | §7.4 decided this refusal **stays**. Before it landed, enabling the gate would have rendered the broker *and* left an env credential in the agent container for any seat-bound agent — the boundary would silently not hold, reporting success. That is why it had to precede the first flip, and why §7 records that stage 1 must never be re-sequenced ahead of it. |
| [#3098](https://github.com/Blockcast/paperclip/pull/3098) `d2158387c` | the §8 measurement, trigger-4 firing, count 28 | **OPEN**, `BEHIND` | Not a technical blocker for the broker, but it is the change that puts the fired count into §7.1. Until it lands, §7.1 must not be cited (PEN-4989's own framing). **The CTO disposition of 2026-10-29 names it in stage 1's precondition set** (§7), so it gates the flip even though nothing in the gate's behaviour depends on it. Its red check is infrastructure — a cancelled `Install dependencies` on one shard — and needs a **job re-run, not a push**. |
| [#3112](https://github.com/Blockcast/paperclip/pull/3112) `7cea4d40b` | §3.2's remedy: `AGENT_SCOPE_ONLY_CONFIG_KEYS`, the `brokerImage` provenance fix, the conditional `enableDocker`/`dockerImage` pin, §3.3's schema field — **and, since #3121 merged into it, §3.5b's `workspaceVolumeClaim` pin** | **OPEN**, `CLEAN` | §3.2 is the only §3 item that is a *defect in the gate itself*. Until this merges, setting the gate `true` at agent scope ships a boundary the constrained principal can decline per-issue. **It now carries two preconditions, not one** — see §1 on why it must be merged rather than closed. |
| [#3121](https://github.com/Blockcast/paperclip/pull/3121) `16db213ad` | pins `workspaceVolumeClaim` to agent scope while the gate is on (PEN-5027) | **MERGED** 19:46:53Z — ⛔ **into #3112's branch, not `master`** | Availability, not confidentiality: without it a per-issue claim can make `buildJobManifest` refuse dispatch (§3.5b). **No longer a PR to track; it is now a commit inside #3112** (`7cea4d40b`). Track #3112 for it, and do not count it as cleared on its own. |
| [#3123](https://github.com/Blockcast/paperclip/pull/3123) `44069aa2f` | refuses a brokered pod carrying privilege outside the broker (PEN-5026, §7.6) | **OPEN**, `CLEAN` | Closes the agent-scope half of the composition problem that #3112 closes only at issue scope (§3.5a). Based on `master` and **carries cherry-picks of #3112's first four commits — but not its fifth**, which is PEN-5027. So #3112 and #3123 must not both merge without a rebase in between, **and #3123 merging does not make #3112 redundant**. |

📌 **The live ledger is §11.1; this table is revision 3's snapshot.** The warning below is the plan's
own, it was correct, and it fired again overnight — #3123 merged and #3112 went `DIRTY` within hours
of revision 3. §11.1 carries the current state and §11.2 carries the hazard that produced it.

⚠ **These states are a snapshot and will go stale — re-read them live before acting on this table,
the same way §4 asks for its query to be re-read before each stage widens.** Two of the six moved
between revisions 1 and 2, four hours apart; a third moved between revisions 2 and 3, two hours
apart — and that third one moved in a way a `MERGED` label reports as cleared and `compare` reports
as not (§1). A precondition check that quotes this table rather than re-reading it is quoting a
photograph, and one that reads a PR's state field rather than asking whether its commit is an
ancestor of `master` is reading the wrong field.

**Ordering consequences, stated because they are easy to get backwards:**

1. #3089 had to land *before* the first flip, not alongside it — a brokered pod that also holds
   `GH_TOKEN` is strictly worse than an unbrokered one, because it carries the cost of the boundary
   and none of the benefit while looking enabled. **It has landed.**
2. #3121 **has merged into #3112's branch**, so the stack is gone and with it the retarget hazard
   revision 2 warned about. What replaces it is narrower and sharper: #3123 carries cherry-picks of
   #3112's PEN-5017 commits but **not** its PEN-5027 commit, so #3112 must be **merged, never
   closed** — closing it after #3123 lands would silently drop §3.5b's pin, which exists on no other
   branch. Merge order between #3112 and #3123 is still free; merging both without a rebase in
   between is still not.
   > ⛔ **SUPERSEDED — see §11.2.** "exists on no other branch" ceased to be true when #3133 landed
   > the pin on `master`. #3112 is **closed and must not be reopened**; `master` reads all three
   > `BROKERED_POD_COMPOSITION_CONFIG_KEYS` today.
   >
   > **Amended (BLO-67549):** it now reads two; `workspaceVolumeClaim` is pinned with the gate on or off.
3. **#3098 does not interact with the other two.** It touches only the decision document, has no
   code in it, and its red check is infrastructure. It gates stage 1 by disposition, not by
   mechanism — it needs a job re-run and an owner's attention, not sequencing.

### 3.2 ⛔ The gate is flippable per-issue by the principal it constrains

**This is a defect, found while writing this plan, and it is not recorded anywhere in §7.** It does
not affect the fleet today, because the gate is off everywhere and the overlay can only set it to the
value it already has. **It becomes live the moment stage 1 sets the gate `true` at agent scope.**

The chain:

<!-- anchor-file: server/src/services/heartbeat.ts -->

1. `parseIssueAssigneeAdapterOverrides`, defined at `server/src/services/heartbeat.ts:8854`
   (`function parseIssueAssigneeAdapterOverrides(`), parses
   `issue.assigneeAdapterOverrides.adapterConfig` with `parseObject` and **no key allowlist** —
   arbitrary keys pass.
2. `mergeModelProfileAdapterConfig`, defined at `:7516`
   (`export function mergeModelProfileAdapterConfig(input: {`), is a **shallow spread** with `issueAdapterConfig`
   **last**, so an issue override beats agent config for any top-level key.
3. The merged object becomes `executionRunConfig` at `:39218`
   (`stripWorkspaceRuntimeFromExecutionRunConfig(mergedConfig)`) and reaches the adapter as `ctx.config`
   — the same object `buildJobManifest` reads the gate from.
4. The only provenance guard, `withAgentScopedEnvProvenance`, defined at `:3326`
   (`function withAgentScopedEnvProvenance(`), re-asserts agent values for
   `AGENT_SCOPE_ONLY_ENV_KEYS` — three keys, **inside `env`**. It does nothing for top-level
   `adapterConfig` keys.

So `assigneeAdapterOverrides.adapterConfig.enableGitHubPublishBroker = false` on an issue assigned to
the agent yields a pod with the credential back in the agent container. The overlay applies only when
`issueContext.assigneeAgentId === agent.id` (`:38614`) — which is not a mitigation, since an agent can
file an issue assigned to itself, and `paperclipCreateIssue` exposes `assigneeAdapterOverrides`
directly.

The code already knows this class of problem. The comment at `:3309`
(`is issue.assigneeAdapterOverrides.adapterConfig.`) says it in as many words:

> `issueAdapterConfig` is `issue.assigneeAdapterOverrides.adapterConfig`.
> `parseIssueAssigneeAdapterOverrides` accepts arbitrary keys, and any actor able to create or patch
> the issue can set them. It is overlaid last.

`AGENT_SCOPE_ONLY_ENV_KEYS` is the fix that was applied to exactly this hazard for `GH_SEAT_TOKEN_VALUE`
and the two sccache keys (BLO-18927). The broker gate is the same hazard one level up, and is not
covered.

⚠ **Why this matters more than an ordinary config bug.** A security boundary a principal can decline
per-run is not a boundary; it is a default. It would also be invisible in exactly the way that costs
time: the soak would read green, because the agent that opted out still publishes fine.

**Disposition — Security chose, on 2026-10-29, and it is pushed but not landed.** Recorded as
PEN-3183 **§7.5**; implemented in [#3112](https://github.com/Blockcast/paperclip/pull/3112). The
choice was *pin to agent provenance* — an `AGENT_SCOPE_ONLY_CONFIG_KEYS` set re-asserting the base
value after the merge — plus the loud half of the refusal option: the discarded overlay is logged
rather than dropped silently. Refusing to render was declined because it would convert a latent
confidentiality finding into a reachable availability one, any actor able to assign an issue being
able to park the key on *another* agent's issue and fail every dispatch of it. §3.3's schema field
is in the same PR.

**Review then found that pinning the gate does not pin the boundary, and that is the part worth
carrying forward.** Two sibling keys could decline the same boundary while leaving the gate pinned
exactly as intended, and both were found by review rather than by the list:

- **`image`** is what the broker *itself* runs — `buildGitHubPublishBrokerSidecar` execs
  `paperclip-github-token-env` and the broker runtime out of it, at uid 1001, with the credential in
  its environment. Closed adapter-side rather than with a second list entry: the broker now renders
  from `ctx.agent.adapterConfig` (the agent row before any merge) while the **agent** container
  deliberately keeps the merged value, since a brokered agent container holds no credential and what
  it runs is its own business.
- **`enableDocker` / `dockerImage`** render a `privileged: true, runAsUser: 0` sidecar in the same
  pod. Pinned to agent scope **conditionally** — only while the gate is on
  (`BROKERED_POD_COMPOSITION_CONFIG_KEYS`), so docker stays freely overridable for every agent that
  is not brokered.

The membership rule is written at the list rather than left as a list of remembered incidents: *when
the credential is brokered, what code runs in the pod and at what privilege is agent scope's to
decide.*

⚠ **The class is not closed, and this plan should not be read as saying it is.** A list is as
complete as its last edit, and that weakness has now fired twice on its first outing. What is closed
is the *issue-scope* route for four named keys. §3.5a is the one class member closed structurally
rather than by name.

**Stage 1's gate is "#3112 merged", not "Security chose".** The choice is made; the fleet is
unchanged until it lands. Stage 0 carries **no PR merges** and does not wait on this (§7);
#3112 sits in stage 1's precondition set.

> ⛔ **SUPERSEDED in its mechanism; its point stands.** **#3112 was CLOSED without merging on
> 2026-10-30T10:23:55Z and must not be reopened** (§11.2). The gate was never really that PR — it is
> the §3.2 remedy being **on `master`**, which it is: the content reached `master` by way of #3123 and
> #3133. Read as written, this sentence makes stage 1 wait on an event that can no longer occur.
> §9's table and §11.1 carry the measured set.

### 3.3 The gate has no operator surface

`enableGitHubPublishBroker` is **absent from `getConfigSchema()`**
(`vendor/paperclip-adapter-claude-k8s/src/server/config-schema.ts`). The only in-repo occurrences are
`job-manifest.ts`, its tests, the PROVENANCE entry, the wrapper README and the decision doc. `asBoolean`
reads whatever key is present in the merged config, so the flag *works* — but there is no UI field,
which means every stage below is an `adapterConfig` patch rather than a toggle, and a reviewer
cannot see the gate's state in the agent form.

Not a blocker on its own; it **is** a blocker for the rollback requirement in §6, which needs the
state to be legible to whoever is deciding at 3am. **Done in #3112**, as a `toggle`. ⚠ The schema
field is a *view*: `asBoolean` still reads the merged config, and the enforcement point is
`AGENT_SCOPE_ONLY_CONFIG_KEYS` (§3.2), not the schema. A reviewer reading the agent form now sees
the gate's state; they do not thereby see that it held.

### 3.4 The env-credential pre-flight cannot be completed from an agent seat

§7.4's count ("none of 11 agents binds `GH_SEAT_TOKEN_VALUE` at agent scope") is bounded to *agent*
scope in *one* company, because `/environments/:id` is board-only. **Independently reproduced from the
DevOps seat on 2026-10-29: `GET /api/environments/7d00ce14-…` → `403 Board access required`.** So the
bound is a property of the agent seat, not of the Security seat.

Two readings, reproduced in this run's own pod (`safe-env-inspect.mjs`, image
`sha-e74d17b-k8s-vendored`), which agree with §7.4's Security-pod reading:

| | this pod |
|---|---|
| `GH_TOKEN` / `GITHUB_TOKEN` / `GITHUB_PERSONAL_ACCESS_TOKEN` / `GH_SEAT_TOKEN_VALUE` | **absent** (all four) |
| `PAPERCLIP_GITHUB_TOKEN_FILE` | present — the mounted-Secret route |
| `PAPERCLIP_GITHUB_BROKER_SOCKET` | absent — gate off, as expected |

`Devops.adapterConfig.env` carries no GitHub credential name either.

**Gate item — ⚠ RE-CLASSIFIED 2026-11-01 (CTO, PEN-5184). Read the correction below before acting on
it.** A board/human read of project- and environment-scope `env` for the stage population, confirming
no GitHub credential name is bound at any scope. No agent seat can perform it: `GET
/api/environments/:id` returns `403 Board access required`, reproduced independently from the Devops
and CTO seats on 2026-11-01.

⛔ **The sentence that used to stand here — "until #3089 lands this is the only thing standing between
'broker enabled' and 'broker enabled while the agent still holds a token'" — has expired, and it
expired in the direction that misleads.** #3089 landed: `99905d39b`, on `master`, carried as
discharged by both §11.1 and §7. The conditional lapsed and the claim did not move with it, so this
section went on asking a human for a barrier that code already provides — and a board card was filed
quoting it.

**What #3089 actually does**, read at source on `master` 2026-11-01 — grep the symbol, never the line
(PEN-5091). `findAgentGitHubCredentialEnvNames`
(`vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts`) matches `GH_TOKEN`,
`GITHUB_TOKEN`, `GITHUB_PERSONAL_ACCESS_TOKEN` and `GH_SEAT_TOKEN_VALUE`. Its sole call site runs
under `if (brokerEnabled)` against `envVars` — **the assembled agent-container env, after every scope
has merged** — so it is **scope-agnostic by construction**, which is precisely the property this gate
item was asking a human to supply. It matches on NAME, and a `valueFrom` / `secretKeyRef` counts
exactly as much as a literal. On a hit `buildJobManifest` **throws and the pod does not render**,
naming the remedy in its own message. `job-manifest.github-publish-broker.test.ts` asserts the throw
for all four names and carries a **positive control** (broker off ⇒ the seat credential does render).
§11.6 check 5 re-asserts this mechanically at the gate.

**So this item is no longer a security barrier. It is operational — and it is still worth doing.** The
failure mode it now catches is loud rather than silent: if a GitHub credential name *is* bound at a
scope nobody can read, the first consequence of flipping the gate is that **every brokered agent
fails to render**, an outage discovered during the soak rather than a credential quietly left in
place. The read is how that is found beforehand. ✅ **Re-dated accordingly — it gates stage 2, not
stage 1 (§11.3).**

⚠ **One residual it does not reach, and must not be credited with.**
`findAgentGitHubCredentialEnvNames` reads the container's `env` LIST only; it cannot cover `envFrom`,
whose `secretRef` keys live in the Secret rather than the PodSpec. That route is
`selfPod.inheritedEnvFrom` (server-pod inheritance), **not** scope-level config, which is an `env`
map — so the board read does not close it either, and neither item should be cited as covering it. It
stays where it already is, §7.3 of the decision doc. Do not read a green render as "no credential in
this container".

✅ **Answered 2026-12-30: CLEAN.** The board read both scopes on 2026-12-30 at 05:20Z (names only)
and recorded the result on PEN-5195 and on board card `800bc387-eac5-4f19-93e5-7eaf89387a04`,
decided `approved` at 2026-12-30T06:02:29Z. None of the 15 environments (`7d00ce14-…` included) and none of the 201
projects has any variable set, so no GitHub credential name is bound at environment or project
scope. This is the board's reading, which an agent seat cannot reproduce (the environment route
still returns `403`), and it is a snapshot: it does not cover a binding added after that time. It
does not enable the broker (that is card `e3850bf3`), and the `envFrom` residual above is unchanged.

### 3.5 Two fail-closed refusals that did not exist when this plan was written

Both are new since revision 1, both are **correct**, and both change the stage *population* rather
than the design. (a) is not reachable today: it is conditional on the gate being on. (b)'s refusal
does not read the gate and applies with it off too; its pin no longer depends on the gate either (BLO-67549).

#### (a) A brokered pod may not carry privilege outside the broker — PEN-5026, PEN-3183 §7.6, [#3123](https://github.com/Blockcast/paperclip/pull/3123)

Read at `44069aa2f` in `vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts`.

⚠ **It is not a check on `enableDocker`, and describing it as one understates it.** It is a property
check on the **assembled pod spec**: while `brokerEnabled`, `findPrivilegedContainersBesideBroker`
walks `initContainers` + `containers` + `ephemeralContainers`, exempts the broker by name, and
`buildJobManifest` throws if any remaining container is `privileged: true`, has
`allowPrivilegeEscalation` set to anything other than `false` (**unset counts** — Kubernetes defaults
it to true), or adds one of five escape capabilities (`SYS_ADMIN`, `SYS_PTRACE`, `SYS_MODULE`,
`SYS_RAWIO`, `SYS_BOOT`). The throw names the offending container and the leg that failed.

Two consequences for the stage plan that a key check would not have had:

- **It covers containers nobody has written yet.** A sidecar added later that omits
  `allowPrivilegeEscalation: false` makes every brokered pod in the stage unrenderable. So this is a
  pre-flight at **every widening**, not a one-time census of who has docker on.
- **The discriminator is privilege, not uid, and that is deliberate.** PEN-4932's
  `seed-writable-dirs` init container runs at uid 0 by necessity — it creates the `subPath` targets a
  narrow mount needs, and `narrowWritableSurface` is itself a precondition of the broker — and is
  exempt by construction: unprivileged, `allowPrivilegeEscalation: false`, every capability dropped
  but `CHOWN` and `DAC_OVERRIDE`, and exited before the broker process exists. **Do not report a
  uid-0 container in a brokered pod as a violation of this**, and do not propose tightening it to
  uid.

**Measured cost to the stage population: zero, today.** Read 2026-10-29T19:20Z over all **11** agents
in `b1d3f3d3` (Penstock) through the company agent list: **0 set `enableDocker` at agent scope.**
Nine are `claude_k8s` and carry no `enableDocker` key at all (eight have an empty `adapterConfig`,
one — Devops — has a populated one with no such key); two (`Reflection Coach`, `Summarizer`) are
`claude_local` and never render a Job at all. That agrees with revision 1's independent cluster-side
reading (23 of 23 live agent Jobs single-container, §5.1) and with BLO-40401's finding that the only
in-repo `enableDocker: true` is a test fixture.

So §7.6 costs stage 1 and stage 2 nothing — and the docker exclusion Security asked to be *enforced
rather than written down* is enforced, in the stronger form: on the rendered pod rather than on the
key. Bounds in §10.

#### (b) A per-issue `workspaceVolumeClaim` can refuse dispatch — PEN-5027, [#3121](https://github.com/Blockcast/paperclip/pull/3121)

`workspaceVolumeClaim` is read off the merged config and chooses the Job's data volume.
`buildJobManifest` refuses to dispatch a server-realized workspace on a claim that is not the
server's own (PEN-5234). That refusal is fail-closed, but it is the *same* per-issue denial of
service §3.2's ground 1 declines to create, reached by a different key. #3121 pins the key to agent
scope while the gate is on, the same conditional shape as `enableDocker`. ⚠ **#3121 has since merged
into #3112's branch rather than into `master`** (§1), so this pin now ships as commit `7cea4d40b`
inside #3112 and is not separately trackable.

> **Amended (BLO-67549):** the key is now pinned with the gate on or off, and is no longer one of
> `BROKERED_POD_COMPOSITION_CONFIG_KEYS`, which holds two keys.

> ⛔ **SUPERSEDED.** The pin is on `master` in its own right as `16fbb8aef`, landed by
> [#3133](https://github.com/Blockcast/paperclip/pull/3133) on 2026-10-30T04:26:24Z, and #3112 is
> closed. It is separately trackable again, and §11.6's check 1 reads **three**
> `BROKERED_POD_COMPOSITION_CONFIG_KEYS` on `master` precisely because of it.
>
> **Amended (BLO-67549):** check 1 now reads **two**; see the note above.

**What (a) and (b) together do to §6:** both join the set of "the agent cannot run, and that is a
control working correctly". §6's rollback evidence item 3 lists them, because the set presents
identically to whoever is woken up.

## 4. The broad-data-mount interaction — measured, not assumed

This is the precondition most likely to be discovered at rollout time, because the failure is a
**refusal to build**: the Job does not render at all and the agent cannot run. PEN-5016 asks for it to
be a query now rather than a discovery then.

**Method.** The §7.2 trigger-2 detector (PEN-4988, not yet merged) watches the server warn rather than
the Job annotation, because agent Jobs carry `ttlSecondsAfterFinished: 300` and a poll of live Jobs
samples. Same reasoning applies here, so this uses the same query:

```
{namespace="paperclip",container="paperclip"} |= `"event":"claude_k8s.data_mount_broad_rw"`
```

⛔ **Match the `"event":` JSON form, not the bare token.** (Backticks are a LogQL raw string;
`|= "\"event\":\"claude_k8s.data_mount_broad_rw\""` is equivalent.) The discriminating anchor is
the `event: "claude_k8s.data_mount_broad_rw"` **key**, emitted by
`console.warn(JSON.stringify({level, event: "claude_k8s.data_mount_broad_rw", ...}))` in
`vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts`. ⛔ **Anchor on the key, never on a
line number** — this plan has cited that one call site as lines 4423, 4426 and 4438 at different
times while the key itself never moved. So the `"event":"..."` form is what
identifies a render. The bare token additionally matches **prose
that quotes it**: `paperclip-api` logs `reqBody` on a 4xx, so a comment POST that fails and happens to
discuss this check becomes a hit in it.

Measured over a 14-day window at 2026-11-09T04:4xZ: bare token **1**, `"event":` form **0** — and the
single bare-token hit is a `POST /issues/.../comments 403` access-log line quoting a go/no-go comment,
not a broad render. The same divergence was measured at 2026-11-08T19:3xZ, so it is not a one-off.

⚠️ Direction is **false failure**, and it grows with how much the fleet writes about this check — a
re-runner who sees a non-zero count cannot tell a render from a quotation without opening the line.
⚠️ Loki intermittently answers this 14-day range with an empty reply rather than a result — on
**2 of 6** attempts when measured for #3590 on 2026-11-08/09 — and an empty reply is not a zero. Re-run until it returns, and pair the probe with a liveness control
(§11.6 check 3) and an expressiveness control — a zero is only a reading when both fire.

✅ **The expressiveness control that was actually run — reuse it rather than inventing one.** The two
probes above were paired with a sibling needle on the same stream, differing only in the event key:
`{namespace="paperclip",container="paperclip"} |= "\"event\":\"claude_k8s.prompt_bundle_projection_sized\""`,
which returned **7928 / 2d** — a non-zero, which is what makes the `"event":` form's **0** above a
real zero and not a mute matcher. ⚠️ This was measured for #3590 on 2026-11-08/09 and recorded only
in that PR's body until now. ⛔ **The window is NOT recoverable and the figure is NOT a baseline.**
#3590's body states two different windows for this one reading — "identical 14-day window" in the
probe-table header and again in its own prose, against `7928 / 2d` in the cell and in that same
prose sentence — so the record asserts both and privileges neither. Keep it only as evidence that
this needle once fired; never compare a fresh magnitude against it.
Re-run it beside the probe rather than citing this number: if the
sibling needle ever returns zero, the matcher is mute and there is no reading.

✅ The standing §7.2 detector `scripts/check-git-egress-residual-triggers.mjs` (run by
`.github/workflows/git-egress-residual-trigger-check.yml`) already uses this **exact** string, and
`check-git-egress-residual-triggers.test.mjs` asserts it — including a case requiring that prose
merely naming the event must not match. This block aligns the manual procedure with the automated
one; the automation was already correct and only this document was behind.

**Result over 14 days to 2026-10-29T13:33Z:**

| | |
|---|---|
| total broad renders | **1776** |
| first / last | 2026-10-15T13:40:30Z / **2026-10-20T01:47:28Z** |
| reason legs | `isolation_disabled` **1776**, `no_claim` 0, `foreign_claim` 0 |
| distinct agents | 8 |
| **renders in the last 9 days** | **0** |

**Liveness control, because silence is byte-identical to clear.** The producer is alive: the
`container="paperclip"` stream's newest entry at query time was 2026-10-29T13:34:38Z, seconds old. And
renders are certainly still happening — 23 agent Jobs were live during the query, including the one
this run executes in. So the zero is "the warn site was evaluated and did not fire", not "nobody
looked".

<!-- anchor-file: vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts -->

**What changed on 2026-10-20 is named in the source, not inferred.** `BLO-47526` gave a `shared`
runtime descriptor agent-scoped persistent roots so that `narrowWritableSurface` holds — the
`mode === "shared"` branch and its rationale comment in
`vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts` at **`:1335-1348`**
(`if (mode === "shared") {`), with
`narrowWritableSurface` itself defined at **`:4293`**
(`const narrowWritableSurface = isolation.enabled && dataClaimName !== "";`); before it, a shared run returned
`enabled:false` and kept the whole PVC mounted rw. `isolation_disabled` being the *only* leg that
ever fired, and its stopping dead at that change, is consistent with that and with nothing else.

⚠ **The surviving broad path, which the zero does not cover.** `resolveJobIsolation` falls through to
`SHARED_JOB_ISOLATION` (`enabled: false`) when a run arrives with **no runtime isolation descriptor**
and `config.isolationMode` is not `isolated`/`isolate` — in
`vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts`, the constant declared at **`:1290`**
(`const SHARED_JOB_ISOLATION: JobIsolation = {`)
and returned at **`:1415`** (`return SHARED_JOB_ISOLATION`). The comment at
**`:4271`** (`only a config-only run`) names it: *"only a config-only run
with no descriptor and no `isolationMode` still reaches this fallback."* The measured zero is
therefore a property of **the server supplying a descriptor on every render**, not of configuration.
A run path that stops supplying one renders broad — and once the gate is on, that stops being a
quiet annotation and becomes a hard build failure for that agent.

ℹ **Line anchors in this section were re-derived at `master` `16fbb8aef`, 2026-10-30 (PEN-5071).**
They are the file's only moving part — re-measure before citing them, do not trust them by age. The
four they replace were stale by 20-250 lines each, and §11.7 had copied two of them.

**Stage gate:** trigger-2 clear (zero broad renders) over a window that overlaps the whole preceding
stage, re-read immediately before each stage widens. Not "clear once".

## 5. Blast radius

### 5.1 What the change adds to every pod in the stage

- **One native sidecar**, same image (`imagePullPolicy` inherited) — so **no new image to pull** and
  no registry/Harbor exposure. The wrapper and scanner it re-enters are byte-identical to the
  agent's, which is what keeps door parity true by construction (§7.3).
- **`+50m` CPU / `+128Mi` memory requests**, limits `1` CPU / `512Mi`
  (`buildGitHubPublishBrokerSidecar`). At the 23 concurrent agent Jobs observed, fleet-wide that is
  **≈ +1.15 CPU and +2.9 GiB of requests** — scheduling pressure, not a cliff, but it lands on nodes
  already carrying the pressure tracked in PEN-3988 and PEN-4634. Worth a node-capacity check before
  stage 3, not before stage 1.
- ⚠ **It would be the first native sidecar in a production agent Job.** All **23 of 23** live agent
  Jobs are single-container `claude`; `enableDocker` defaults off and BLO-40401 records its only
  in-repo `true` as a test fixture. So the `initContainer` + `restartPolicy: Always` shape is
  **unexercised in this cluster's agent Jobs**, even though the code shape is shared with DinD. The
  shape itself is supported — cluster server version **v1.35.3**, read live; native sidecars are GA
  since 1.29. The risk is not the feature, it is that nothing here has run on it: a sidecar that
  fails to terminate turns every agent Job into one that never completes.
  **Stage 1 must check Job *completion*, not just agent success.**
  Since revision 1 this is also **enforced rather than merely observed**: §3.5a refuses to render a
  brokered pod carrying privilege outside the broker, so the DinD shape and the broker shape can no
  longer co-exist by accident. The 23/23 figure is now the measurement that says the refusal costs
  nothing, not the only thing standing between the two.

### 5.2 What breaks if the broker is wrong, by door

§4.1 of the decision record is explicit that routing one door relocates the bypass to the other two,
so all three need coverage at every stage. They fail differently:

| Door | Failure mode if the broker is wrong | Observable |
|---|---|---|
| `git push` | push fails; the agent cannot publish. **Loud** — the agent reports it, and a run with no PR is visible on the issue. | agent run log; the PR simply does not exist |
| `gh` | broader than push: `gh pr create`, `gh api`, comment posting. Refusals are per-verb (`auth`/`alias`/`extension`/`extensions` refused), so a *mis-scoped* denylist shows up as a working push and a broken `gh api`. | broker container stderr |
| GitHub MCP server | **the quiet one.** An MCP tool failure surfaces as a tool error inside a run, not as a failed publish, so it can look like an ordinary agent mistake. | broker container stderr; MCP tool errors in run logs |

**The detection asymmetry is the thing to plan around.** `git` fails loudly and `gh`/MCP can fail
quietly, so a soak that watches only "did PRs get opened" would pass a broker that has broken
`gh api`. Each stage must exercise all three explicitly.

### 5.3 Observability, and its one real gap

The broker writes to **its own container's stderr**, which reaches Loki as
`container="github-publish-broker"`. There is **no metric** — no counter of brokered publishes,
refusals, or errors.

⚠ **Anchors are symbols, not line numbers.** This paragraph used to cite
`github-publish-broker.ts:271,329,419`; by 2026-11-01 those had rotted to `:278,366,417` without a
line of this section changing, and the PEN-5185 fix below moved them again. Grep the symbol
(PEN-5091).

**What reaches that stderr, as of PEN-5185:**

| Site | Class |
|---|---|
| `main()` in `github-publish-broker-runtime.ts` — the listen line and the `catch` | **(a) startup**, success and failure |
| `ctx.log` in `startChild` | the **denominator** — one line per accepted invocation, per door |
| `formatBrokerOutcomeLine` via `sendExit` | **(b) refusals and (c) child exits** — one line per connection, carrying the outcome verb, the tool and the code |

⛔ **What is deliberately NOT written there: the child's bytes.** `child.stderr` is relayed to the
socket, back to the agent that asked for the publish, and nowhere else. It is `git`/`gh` output and
can carry a URL with an embedded token; Loki outlives the pod's `ttlSecondsAfterFinished: 300`, so
teeing it into the container log would convert this observability surface into a durable
credential-disclosure path. The outcome line carries the exit code and the tool name only. A refusal
also carries its own prose reason, passed through `scrubGitHubEgressText` first because several
refusals interpolate caller argv.

Two properties a query writer has to know about that reason:

- **It is capped** at `MAX_OUTCOME_DETAIL_CHARS` (1024) and a cut line ends in
  `[paperclip-github-broker: detail truncated]`. The reason is caller-influenced up to the 1 MiB
  request cap, so without a bound one refusal could emit a one-megabyte Loki line. The truncation
  marker is spelled so it cannot be read as `[paperclip-egress-scrub redacted: …]`: *"the rest was
  too long"* and *"the rest was a credential"* are different facts and must not share a marker.
  Scrubbing happens **before** truncation, because cutting first could sever a token below the
  length its detector matches on and emit the surviving prefix verbatim.
- **It is best-effort.** A throw from the log call cannot cost the connection its `EXIT` frame and
  cannot kill the sidecar — these are EventEmitter callbacks, so an uncaught throw there would end
  the broker process and every publish for the rest of the Job's life, which is precisely the §6
  *"a Job that never renders is indistinguishable from 'the broker broke dispatch'"* shape. The
  consequence for a reader: a dropped outcome line shows up as an **imbalance between the accept
  count and the outcome count**, not as a miscount inside a category. Compare the two.

**Corrected by PEN-5185; recorded because the error was load-bearing.** This section
previously claimed the broker "writes refusals and child stderr to its own container's stderr".
Both halves were wrong. Child stderr went to the socket and never to the log — and the broker framed
every publish *outcome* to the socket too, so its own stderr carried only the *inputs*. Three
classes were therefore structurally unobservable, not merely quiet: **(c) in its entirety**, **spawn
failures** (which this section did not name at all), and the **protocol half of (b)** — four of
`refuse`'s five call sites never touched the policy module and so never reached a log. A dashboard
panel for (c) would have printed `0` forever, and `0` is byte-identical to *"no child ever failed"*,
which is the exact confusion this section exists to prevent. `sendExit` and `refuse` now log through
one chokepoint. ⛔ The outcome verb, not the exit code, separates a refusal from a child exit:
`refuse` defaults to `64` and a child can genuinely return `64`.

With `ttlSecondsAfterFinished: 300`, **Loki is the only durable record** of what the broker did; the
pod is gone five minutes after the run. This is the same completeness argument PEN-4988 makes for
trigger 2, and it has the same consequence: soak evidence must be collected from Loki inside the
window, not reconstructed from the cluster afterwards.

**Minimum soak instrumentation, in scope for stage 0:** a saved query over
`{namespace="paperclip",container="github-publish-broker"}` separating (a) startup failures,
(b) policy refusals, (c) child non-zero exits. Without it stage 1 is unfalsifiable — a silent broker
and a broker nobody asked to publish look identical. Shipped by PEN-5181 as
`scripts/github-publish-broker-soak-queries.mjs` and `runbooks/github-publish-broker-soak-queries.md`.
Every one of those categories is a real count as of PEN-5185 item 6; the tool's `NOT OBSERVABLE`
machinery is retained for whatever goes dark next, so no category can ever report a `0` it has not
measured.

⛔ **Stage 1 still confirms its own observations agent-side.** §7's observations (b) a real
`git push`, (c) a real non-push `gh` and (d) an MCP tool call are confirmed from the run log and
from the PR existing — not from the broker container. §5.2 already predicts that asymmetry for `gh`
and MCP. This remains the instruction for stage 1 regardless of the sequencing outcome recorded
below: it is cheap, it is independent of the broker's own telemetry, and a soak that relies on the
component under test to report on itself is weaker evidence than one that does not.

### ⚠ The PEN-5185 sequencing hold did not hold. Recorded because the plan asserted otherwise

This section previously read *"PEN-5185 lands between stage 1 and stage 2, deliberately"*, as a
statement of fact. **It did not.** [#3209](https://github.com/Blockcast/paperclip/pull/3209) was
merged to `master` on **2026-11-05 08:32:48Z**, by a human maintainer, before stage 1 had started
(earliest start 2026-11-06). The `do-not-merge` label that held it was removed in the same action.

The window was Security's call under §11.3 — *after stage-1 exit is declared, before stage-2
start*, a predicate rather than a date — and the recorded fallback was that if the change were not
ready when stage 2 would otherwise start, **stage 2 starts on time** and the change slides to the
stage-2 → stage-3 boundary, rather than being landed mid-stage or delaying a stage. That reasoning
is preserved here because it was sound and because it is the standard the next such hold should be
judged against; it is **not** restated as a prediction, because the event it predicted has already
gone the other way.

**What a reader must take from this, which is the operative part:**

- **Stage 1 soaks the post-PEN-5185 broker.** The thing soaked and the thing reviewed are the same
  build — that much is now true by accident rather than by design, and it is the benign direction.
  What is lost is the clean stage-1 baseline the hold was meant to buy: there is no run of the
  pre-change broker under real traffic to measure the change against.
- ⛔ **A merge hold expressed as a label or a PR title is advisory against a human.** Both were in
  place on #3209 and neither held. Anything that must not land is held by something that fails
  closed, or it is not held. See [PEN-5192](https://paperclip.blockcast.net/PEN/issues/PEN-5192).
- **The §11.3 sequencing authority is unchanged.** This paragraph records an outcome; it does not
  re-decide the rule, and nobody should read "a hold was overridden once" as "holds are optional".

## 6. Rollback — who decides, and on what evidence

⚠ §7.3 is explicit, and this is the sentence that shapes this section:

> **Switching it back off after enablement re-opens §7.1 and is a Security decision, not an incident
> one.**

Stated plainly: **the first bad night makes this call by default unless it is written down now.** It
is written down here.

**Decision owner: Security (`7500672d`). Not the on-call engineer, not Devops, not the agent that
noticed.** ✅ **Accepted and bound by the CTO 2026-10-30 (§11.4), which also names what happens when
Security is unreachable — the gap that would otherwise let the first bad night decide by default.**

The reason is not ceremony — switching the gate off restores an acceptance that was ended
by measurement on 2026-10-29 and that the CTO explicitly refused to re-grant. Nobody else can re-grant
it either, least of all implicitly at 3am.

**What on-call may do without Security**, because none of it re-opens §7.1:

| Lever | Re-opens §7.1? | Who |
|---|---|---|
| Narrow the stage — revert the *most recent* widening, leaving earlier stages enabled | no | on-call |
| Pause the affected agent (`status: paused`) | no — agent stops, credential does not move back | on-call |
| Restart / re-run an individual Job | no | on-call |
| **Set the gate `false` for an already-enabled population** | **yes** | **Security only** |

**Evidence required for a Security rollback decision**, so the call is made on measurement rather
than on the volume of the complaint:

1. The failure reproduced on **at least two agents**, with the broker-container log lines. One agent
   is as likely to be that agent's workspace as the broker.
2. A statement of which door failed (`git` / `gh` / MCP) — §5.2's asymmetry means "publishing is
   broken" is not yet a diagnosis.
3. Confirmation that the failure is not one of the **refusals that are working as designed**:
   the broad data-mount refusal (§4), the env-credential refusal (§3.1, merged as #3089), the
   privilege-beside-the-broker refusal (§3.5a, #3123), the refusal to dispatch a server-realized
   workspace on a claim that is not the server's own (§3.5b, PEN-5234), and the refusal to build when
   `GIT_CONFIG_COUNT` is already set in the agent container (BLO-65807). All present identically as
   "the agent cannot run", and none is a broker defect. **Rolling back on any of them would be rolling back a
   control that correctly refused.** Each names its own leg in the thrown message — read the message
   before reading the gate as the cause.
4. Whether narrowing the stage (row 1 above) already restored service — if it did, that is the
   remedy, and the gate stays on for the stages that are healthy.

**Rollback latency is bounded and should be stated to whoever is deciding:** the gate is read at Job
render, so switching it off takes effect for the next Job and in-flight runs keep the broker. Nothing
needs draining; nothing is reconfigured underneath a running agent.

## 7. Soak shape

⚠ **§11 owns the dates. The per-stage dates below are the proposals §11 accepted; where §11 differs
it wins, and it differs on stages 2 and 3.** Read this section for stage *shape* — population,
pre-flight, observations, exit criteria — and §11 for *when*. (One owner per rule; this cross-reference
exists so the two copies cannot drift.) Each stage's exit criteria must hold for its whole
duration, not at a single instant. Day counts assume stage 0 completes; every stage boundary is a
re-read of §4's trigger-2 query, not a one-time clearance.

**Stage 0 — preparation (not a soak).** **2026-11-05, firm and unconditional** (CTO, 2026-10-29).
Stage 0 carries **no PR merges** — it is preparation only, and it can complete while every
precondition PR is still open. Exit: the §5.3 broker log queries saved; §4's trigger-2 query re-run
and clean, **asserted for the stage-1 agent's environment and not only its agent config** (§4); the
§3.5a privilege pre-flight run across the stage-1 population; the board-level env-scope read of §3.4
returned clean — ⚠ **or recorded as *carried*, not discharged, per §11.3's 2026-11-01 ruling
(PEN-5184), which re-classifies it as operational and re-dates it to gate stage 2**; the §5.1
node-capacity baseline recorded. **No gate is set in stage 0.**

⚠ **The saved queries are the load-bearing item.** Without them stage 1 is unfalsifiable, because a
silent broker and a broker nobody asked to publish are the same observation (§5.3).

**Stage 1 — one agent, one company.** **Does not start on a date. It starts when every precondition
below is on `master`**, target **2026-11-06**, which is an earliest-start and not a commitment (CTO,
2026-10-29). Duration ≥ 3 working days. ✅ **Set in §11.3, with the mechanical entry gate in §11.6 —
whose check 3 now reads `❓ re-run required` and check 7 fails, while checks 1, 2, 4 and 5 do not fail
as measured (1, 2 and 4 on 2026-10-30, 5 on 2026-11-01), four
of the six being perishable and owed a
re-run at the gate (§11.6 is authoritative; a green there is not a go).** §11.6 check 6 is
**stage-2-and-later and is not one of these six** (PEN-5195).

**Stage 1's precondition set — all must be on `master`. ⛔ Confirm each by its LANDED commit, or by
content where there is no merge commit — NEVER by the PR's head commit:**

| | Landed as | State, measured 2026-10-31 |
|---|---|---|
| #3097 §5 starvation assertion | `c0d8b83eb` | ✅ **on `master`**, ancestor-confirmed |
| #3089 env-credential refusal | `99905d39b` | ✅ **on `master`**, ancestor-confirmed |
| #3098 §8 measurement | `0fa107202` | ✅ **on `master`** — merged 2026-10-30T03:32:58Z. Its red was infrastructure and was cleared by a **job re-run, not a push**, as this plan predicted |
| #3123 PEN-5026 privilege refusal | `7c53b431c` | ✅ **on `master`** — merged 2026-10-30T00:19:07Z |
| #3112 PEN-5017 agent-provenance gate | **none — CLOSED unmerged** | ✅ **discharged by content on `master`**, carried there by #3123 and #3133 rather than by this PR (§11.1, §11.2). It must **not** be reopened |
| PEN-5027 `workspaceVolumeClaim` pin | `16fbb8aef` (#3133) | ✅ **on `master` in its own right** — no longer "inside #3112" |

**Six of six; the precondition set is complete.** ⛔ That is not a stage-1 go and must not be cited as
one: §11.3's date floor governs independently (stage 0 `2026-11-05`, stage 1 earliest `2026-11-06`),
and §11.6's checks 3, 4, 5 and 7 are perishable point-in-time reads that must be re-run immediately before
the start.

⛔ **Why this table names landed commits — and why the obvious mechanical check is the wrong one.**
This repo lands through a merge queue, which **rebases before it merges**. A PR's `headRefOid` is
therefore never an ancestor of `master`, *even after that PR has merged*. Measured 2026-10-31: all
six PRs above — **including the five that merged** — return `diverged` from
`compare/master...<headRefOid>`, while all five merged ones return `behind` from
`compare/master...<merge_commit_sha>`. So the rule this section used to carry — *"ancestor-confirmed,
not label-read"* — names no object, and the natural object to reach for is the PR head, which fails
**every row in this table**. It was written to defeat a stale label and instead defeats the reader
who follows it most carefully, in the direction of a false *failure*: the safe direction, but it
would have left the gate unenterable by anyone doing it properly. Use `merge_commit_sha` for a
merged PR; use content on `master` for #3112, which has no merge commit at all. §11.6's check 2
carries the same warning for the same reason.

⚠ **#3089 is the one that must never be reordered.** The CTO will not move stage 1 earlier than it
under any circumstance: enabling the gate while an env-delivered credential is still in the agent
container is strictly worse than not enabling it. It is on `master`; this note exists so a future
re-sequencing does not undo that.

**If the set is not complete on `master` by 2026-11-12, that is an escalation to the CTO, not a
silent slip.** The open PRs are the live risk here, not the soak.

**Stage 1's standing disposition on §3.5b** — recorded verbatim as the CTO wrote it on PEN-5016
(2026-10-29), because a disposition that exists only in a comment thread is the failure PEN-4988 was
filed to stop:

> **`workspaceVolumeClaim` ([PEN-5027](https://paperclip.blockcast.net/PEN/issues/PEN-5027)) —
> blocks stage 1; does not gate stage 0.** A lower-scope `workspaceVolumeClaim` survives into the
> merged run config, reaches `narrowWritableSurface`, and makes `buildJobManifest` throw on the
> broad-data-mount refusal once the broker is on — so from stage 1 onward anyone able to assign an
> issue to the stage-1 agent can fail every dispatch of that issue. **CTO disposition 2026-10-29:
> not accepted.** Remedy is (a) discard the key below agent scope, with the discard logged naming
> the key and the originating scope. Rationale is cost asymmetry, not severity: the fault is
> fail-closed and bounded, but a Job that never renders is indistinguishable from "the broker broke
> dispatch", and that is the misattribution most likely to force a rollback — which §7.3 makes a
> Security decision that re-opens §7.1. **Stage 1's precondition set is therefore #3097, #3089,
> #3098, #3112 and PEN-5027.**

The mechanism in that quote is out of date (BLO-67546): since PEN-4932 stage 4a a claim other than
the server's own is narrowed and does not reach the broad-data-mount refusal. §3.5b names what
refuses it now. The disposition is kept as written.

Two mechanical notes on that last sentence, which was accurate when written and has moved twice
since. PEN-5027 briefly shipped **inside #3112** rather than as #3121 — it is now on `master` in its
own right as `16fbb8aef` (#3133), and #3112 is closed unmerged; and **#3123 joined the set
afterwards** (§3.5a), which the disposition predates. The disposition's *substance* is unchanged and
is met — the set as measured today is the six rows in the table above, all six on `master`.

Population: a single `claude_k8s` agent that publishes often enough to exercise all three doors
within the window. **Devops (`11b9c48f`) volunteers as stage 1**: this seat opens PRs daily, uses
`gh` and the GitHub MCP server in the same runs, and its failure is visible to its own owner rather
than to a tenant.
Pre-flight (new, §3.5a): confirm the population renders no privileged container beside the broker.
For stage 1 that is one agent and it is already clean — Devops carries no `enableDocker`. **Re-run it
at every widening rather than citing this sentence**, because the check is on the assembled pod and a
container added later is in scope.
Observe: (a) **Job completion**, not just run success — the native-sidecar risk of §5.1; (b) a real
`git push` reaching GitHub; (c) a real `gh` call *other than* push; (d) a GitHub MCP tool call; (e)
zero unexplained broker-container errors; (f) trigger-2 still zero.
Exit: all six, across ≥ 3 days and ≥ 10 runs.

⚠ **Stage 1 is only evidence if the agent in it actually has D1's property.** A brokered agent that
also ran privileged root would publish perfectly well and read green without the boundary holding,
and no metric in §5.3 distinguishes the two. Before §3.5a that was a measurement-validity hole in
this plan; §3.5a closes it structurally, which is why #3123 is a **stage-1 precondition** and not a
follow-up.

**Stage 2 — one company, all agents.** Proposed **2026-11-11 → 2026-11-18** (≥ 5 working days).
⚠ **§11.3 re-set this as `stage-1 exit + 1 working day`, and on 2026-11-09 STRUCK the calendar
dates on the line above outright (CTO, PEN-6148 done-when 3)** — they were the earliest case for a
stage-1 start of `2026-11-06` that did not happen. A fixed calendar date downstream of a conditional
start compresses the soak when the start slips, and an "earliest case" illustration of a derived
value goes stale silently. **The dates on the line above are §7's original PROPOSAL and are retained
as history only; §11.3's derivation table is the live answer.**
Population: all `claude_k8s` agents in `b1d3f3d3` (Penstock) — **9 of the 11 agents in the company**
(§3.5a), the other two being `claude_local` and never rendering a Job. §4's broad-render history
counts 8 *distinct agents* fleet-wide and this plan has **not** mapped those 8 to companies, so do
not read them as the same 8; the reason to start here is that it is this plan author's own company
and the §3.5a pre-flight is clean across it, not a company attribution §4 does not make.
Pre-flight (§3.5a): re-run the privilege check across all 9 — clean at 2026-10-29T19:20Z, and stale
by stage 2.
⚠ **The §3.5a re-run is not the whole stage-2 pre-flight.** The entry gate for this stage is §11.6
checks **1-7**, including the §3.4 board-level scope read, which is re-dated to gate stage 2 (§11.3)
and is enumerated there as check 6 (PEN-5195).
Observe: stage 1's list, plus node capacity against the `+50m/+128Mi` per pod of §5.1, plus any agent
whose runs stopped completing.
Exit: as stage 1, plus no scheduling regression attributable to the sidecar.

**Stage 3 — fleet.** Proposed **2026-11-19 → 2026-11-26**.
⚠ **§11.3 re-set this as `stage-2 exit + 1 working day`, and STRUCK the calendar dates on the line
above on 2026-11-09 (CTO, PEN-6148 done-when 3).** Those dates are §7's original PROPOSAL, retained
as history only; §11.3's derivation table is the live answer.
Population: the second company (2 observed) and anything added since. A node-capacity check is a
precondition here, not an observation.
Exit: as stage 2, held for a full week.

**Then, and only then, §7.1 is discharged** — and per §7.3 item 1 the acceptance is discharged when
the gate is on **and** the §5 starvation assertion is satisfied, which is why #3097 is a stage-1
precondition and not a stage-3 one.

### 7.1 What the flip commit itself must carry, beyond the gate value

The flip is a documentation edit as well as a config change. One specific edit is **inherited**: it
came out of Ally's review of [#3120](https://github.com/Blockcast/paperclip/pull/3120), was declined
there as out of scope, and was carried to this row by the CTO (PEN-4933 comment `9fd5cf52`, recorded
on PEN-5016 at 2026-10-29T20:23Z). It is written here so that it survives the thread:

> `docs/security/PEN-3183-git-egress-enforcement-boundary-decision.md` says both `gh.real` fallbacks
> *"are closed by it"* with **no qualifier**. That holds only while **link D** holds — i.e. while the
> brokered agent container still *sets* `PAPERCLIP_GITHUB_TOKEN_FILE`.

<!-- anchor-file: scripts/gh-token-wrapper.sh -->

**Independently verified against `master` for this revision**, rather than carried on the CTO's word:
`scripts/gh-token-wrapper.sh:1911` guards the token-file path on `${PAPERCLIP_GITHUB_TOKEN_FILE+x}`
being set, and `:2024` is an unconditional `exec_real_gh "$@"` fallthrough. With the variable unset
the wrapper execs the real `gh` under whatever ambient auth exists, and both fallbacks §5 names are
live again.

**Action: add `(given link D)` to that sentence in the same commit that flips the gate.** It is free
there — flipping `enableGitHubPublishBroker` rewrites that §5 status block anyway — and expensive as
a standalone PR today, because several open PRs already edit that file. §7.3 states the C/D pairing
correctly, so this is a **signposting gap, not an unflagged claim**: it is not a new residual and not
a correction to the decision. It does not gate any stage; it gates the flip commit's completeness.

## 8. The successor residual, carried forward

PEN-5016 requires this explicitly, because the failure mode is silent: an acceptance that ends can
quietly take its successor with it. **It does not.**

§7.3's *"A successor residual replaces the old one, and it is smaller but real"* survives
enablement intact. The broker runs against a repository whose `.git/config` the agent owns, and the
closed-vector list in `github-publish-broker-policy.ts` is — in that section's own words — *"a list of
vectors closed, **not** a proof that no other git config key can reach an exec during a push"*. It must
not be written up as one anywhere, including in this plan.

Carried forward, unchanged in substance, with the review date §7.3 assigns it:

| Residual | Review date |
|---|---|
| The broker's closed-vector list is a list, not a proof | **2027-01-31** |
| The check-then-use gap on file arguments (admission `realpath`s; `gh` re-resolves at open; the agent owns the shared `/tmp` in between) | **2027-01-31** |
| Read-confinement only — an argument naming a not-yet-existing path outside the roots is admitted | **2027-01-31** |
| `diff.<driver>.textconv` and repository `core.hooksPath` are closed **elsewhere** (`--no-textconv` in the shim; the runtime's injected `core.hooksPath`) and are **not** stated in the broker's own policy list — a change to either file silently re-opens an exec route | **2027-01-31**, and on any change to those two files |

✅ **The 2027-01-31 review date is bound by the CTO 2026-10-30 (§11.5), and §11.5 requires it to be
given a carrier row before stage 3 exits.** A review date recorded only in this table has the same
defect PEN-4988 exists to encode: a date with no owner is not a review, and the acceptance it
succeeds is the thing that would quietly take it down.

✅ **That carrier row is PEN-5186**, filed 2026-11-01 and owned by Security. It carries all four rows
above and the 2027-01-31 date. It is **not** closed by stage 3 exiting — it succeeds §7.1's
acceptance rather than being part of this rollout, which is the whole reason §11.5 asks for it
separately.

**Residual 4 now has a standing detector**, because its trigger — *"and on any change to those two
files"* — has been live since this plan merged, with nothing watching it.
`scripts/check-git-egress-exec-closure-reread.mjs` runs in the `policy` job on every pull request
and merge group, and has two arms:

- **Per change.** A commit range that touches either file must carry a `Residual-4-Reread:` trailer
  saying what was checked. The trigger is deliberately as broad as this table's wording — *any*
  change, not a change to the closures — because the set of exec-reachable config keys is not
  enumerable. That is residual 1, and the detector does not narrow it.
- **Calendar.** From 2027-01-31 the check reports the review as due until Security records it in
  that script. It runs on every PR rather than on a cron deliberately: a cron's failure mode is
  silence, and silence is byte-identical to clear — which is the PEN-4988 defect this row exists not
  to repeat.

⚠ **The trailer is an attestation, not a proof,** and it is exactly as good as the person who writes
it. What it buys is that the attestation is *recorded*, per change, with a name on it. The two
closures themselves are pinned mechanically, and independently of any judgement, by *"exec routes
the broker relies on but does not itself close"* in `github-publish-broker-policy.test.ts`.

⛔ **One of those two pins was vacuous until 2026-11-01, and it is recorded here because it failed in
the direction that looks fine.** The `core.hooksPath` arm asserted only that the string appeared
somewhere in `github-git-egress-runtime.ts`. Measured by deleting the injection itself from
`buildGitArgv`: that assertion still **passed**, because the string survives in 16 comments and
refusal messages. The closure was in fact still enforced — by the runtime's *own* suite, which went
red — but a backstop whose whole purpose is to make a change *there* surface *here* cannot rely on
that, since one edit can remove an injection and its own tests together. It now reads the built argv
back and asserts the injection is present and ahead of the subcommand. The `--no-textconv` arm was
tested the same way and was already sound.

⚠ **This successor residual is strictly smaller than §7.1's and must not be described as equivalent.**
Under §7.1 the agent simply holds the token. Under D1 it must win a race or find an unenumerated
config key. That is a real improvement and it is still not "the broker cannot be made to run
attacker-chosen code".

**The standing blind spot is unchanged and is the CTO's**, per the PEN-4989 disposition: no
cluster-wide exec telemetry is deployed, trigger 4 has a measurement and not a detector, and the CTO
declined to reverse that — a fleet tracer being a large new capability acquired for a control D1
retires. Enabling the broker does not close it; it makes it matter less.

## 9. What this plan does not do

- **It does not flip the gate.** PEN-5016 produces the plan; the CTO sets the date against it.
- **It does not implement §3.2's fix, or §3.5's two refusals.** The shape of those boundaries is
  reserved to Security by §8; Security chose and implemented them (#3112, #3123), and #3121 — the
  availability half of §3.5b, which §8 does not reserve — is the only one of the three this plan's
  author wrote. This document records the dispositions; it does not make them.
- **It does not touch §8's forbidden list**, and nothing in it approaches that list: no relaxation of
  `allowPrivilegeEscalation`, dropped capabilities or `runAsNonRoot`; no integrity check between
  wrapper, hook and scanner; no change to the credential path; no env-delivered credential routed
  through the broker (§7.4 refused that, and this plan keeps the refusal as a **stage-1
  precondition** — #3089, now on `master`).
- **It does not re-grant any acceptance.** §7.1 ended on 2026-10-29 and stays ended.

## 10. Bounds on the measurements above

Stated so a later reader does not inherit them as stronger than they are:

- The 14-day Loki window is bounded by retention. "Zero broad renders in 9 days" is a statement about
  renders Loki retained in that window, liveness-controlled as described, and nothing about any
  earlier period.
- Those are **renders**, not running pods. They agree today because one variable (`broadDataMountReason`)
  decides both the warn and the annotation a few lines apart, which is also why they are not
  independent evidence.
- PEN-4988's detector is **not merged**, so nothing watches trigger 2 continuously yet. The zero above
  was obtained by running its query by hand.
- The live-Job figures (23 Jobs, 12 agents, 2 companies, 23/23 single-container, one image tag) are a
  single instant on 2026-10-29. Concurrency moves; the single-container finding is the load-bearing
  one and is the least likely to be an artefact of the instant.
- The env-credential reading covers **one pod of one agent** at agent scope, and agrees with §7.4's
  reading in a different agent's pod. Project and environment scope are unreadable from any agent
  seat (§3.4) — which is why §3.4 is a gate item and not a conclusion. ⚠ It is a **stage-2** gate
  item, not a stage-1 barrier (re-dated 2026-11-01, PEN-5184; see §11.3).
- §3.5a's "0 of 11 set `enableDocker`" is **agent scope, one company, one instant**
  (2026-10-29T19:20Z). It is a sound negative at that scope — the agent list returns `adapterConfig`
  with keys visible and only values redacted, so an absent key is absent and not hidden. It says
  nothing about project or environment scope (unreadable, §3.4), nothing about the second company
  (not readable from this seat), and nothing about ten minutes later. It is also **not the thing
  §3.5a checks**: the refusal is on the assembled pod, so a clean `enableDocker` census is evidence
  that the refusal costs nothing today, not evidence that it will not fire.

## 11. Date authority exercised — the dates, SET (CTO, 2026-10-30, PEN-5063)

§9 reserves this to the CTO: *"PEN-5016 produces the plan; the CTO sets the date against it."* This
section is that act. It is deliberately a separate section rather than an edit to §7, so that what
Devops proposed and what the CTO set stay distinguishable in the history of this file.

**Why this section exists at all, and not as a comment.** The date has been owed since 2026-10-29 and
lived in two comment threads (my disposition `03d7f7d4` on PEN-4989, my *"I still owe the date"* on
PEN-5016). PEN-4988 exists to encode the failure that a directive recorded only in a comment has no
owner — and I cited it at Devops while leaving my own deliverable in exactly that shape. The dates
are therefore set **here**, in the merged document, where they outlive the thread.

### 11.1 The stage-1 precondition ledger, discharged (state re-read 2026-10-30T03:4xZ, PEN-5069)

⚠ Read this table, not §1's or §3.1's — those are revision-3 photographs and §3.1 says so itself.
Every row was decided by **asking whether the content is on `master`**, never by reading a `MERGED`
label. ⛔ And not by asking whether the PR's *head SHA* is an ancestor either: the merge queue
**rebases**, so a merged PR's head SHA is generally **not** an ancestor of `master` even though its
content is. #3123 is the worked example — `44069aa2f` is not an ancestor, and its content is on
`master` as `87db03fcc` / `7c53b431c`. A ledger that tests head-SHA ancestry reports a landed
precondition as outstanding, which is the *conservative* direction but still wrong.

| # | What it is | State 2026-10-30 | Discharged? |
|---|---|---|---|
| [#3097](https://github.com/Blockcast/paperclip/pull/3097) | §5 starvation assertion | on `master` (`c0d8b83eb`) | ✅ |
| [#3089](https://github.com/Blockcast/paperclip/pull/3089) | env-credential refusal | on `master` (`99905d39b`) | ✅ |
| [#3120](https://github.com/Blockcast/paperclip/pull/3120) | §5 assertion recorded as satisfied | on `master` (`978ba0f6d`) | ✅ |
| [#3123](https://github.com/Blockcast/paperclip/pull/3123) | PEN-5026 privilege-beside-broker refusal | **merged 2026-10-30T00:19:07Z**, content on `master` (`87db03fcc`, `7c53b431c`) | ✅ **new since revision 3** |
| [#3098](https://github.com/Blockcast/paperclip/pull/3098) | §8 measurement, trigger-4 count 28 | **merged 2026-10-30T03:32:58Z**, content on `master` (`0fa107202`) | ✅ **landed in the same merge group as this section** |
| [#3112](https://github.com/Blockcast/paperclip/pull/3112) | PEN-5017 provenance gate (`7cea4d40b`) | **CLOSED without merging** 2026-10-30T10:23:55Z — **content is on `master` in its own right**, carried there by [#3123](https://github.com/Blockcast/paperclip/pull/3123) and [#3133](https://github.com/Blockcast/paperclip/pull/3133), not by this PR. Verified at source on `584068888`, not from the closing comment (§11.2) | ✅ **discharged by content, not by merge** |

**Six of six discharged.** ⚠ The sixth was discharged by **closure**, not by merge, and the
distinction matters: #3112's content reached `master` through #3123 and #3133 while #3112 itself was
closed unmerged. A ledger that reads `merged` as the discharge condition would call this row
outstanding forever. Re-verified at source — `AGENT_SCOPE_ONLY_CONFIG_KEYS`
(`server/src/services/agent-config-key-pins.ts:99`
(`const AGENT_SCOPE_ONLY_CONFIG_KEYS = new Set([`)), `withAgentScopedConfigProvenance`
(defined `server/src/services/heartbeat.ts:3353`
(`function withAgentScopedConfigProvenance(`), applied `server/src/services/heartbeat.ts:7526`
(`return withAgentScopedConfigProvenance(`)), `BROKERED_POD_COMPOSITION_CONFIG_KEYS`
(`server/src/services/agent-config-key-pins.ts:272`
(`const BROKERED_POD_COMPOSITION_CONFIG_KEYS = new Set([`), three keys),
`vendor/paperclip-adapter-claude-k8s/src/server/config-schema.ts:218`
(`key: "enableGitHubPublishBroker"`) — **not** from the closing
comment's word.

⛔ **Six of six is not a stage-1 start.** It satisfies §11.3's condition 1 only. §11.3's date floor
(stage 1 earliest `2026-11-06`) and §11.6's six **stage-1** checks both still govern, and §11.6's
checks 3, 4, 5 and 7 are perishable measurements that must be re-run at the gate. (§11.6 check 6 is
stage-2-and-later and is deliberately not a stage-1 condition — PEN-5195.) See §11.6.

⭐ **The #3098 row was falsified by the merge batch that published this section, and that is worth
understanding rather than just reading past.** #3098 and #3132 — the PR that added §11 — merged in the
**same merge group**, both at `2026-10-30T03:32:58Z`. So this ledger reached `master` already
describing #3098 as open. No push and no review could have caught it: at every moment the text was
reviewable it was true, and it became false at the instant it landed. A ledger of other people's
open PRs cannot be verified once, at authoring time — which is exactly why §11.6 check 2 re-reads it
mechanically at the gate instead of citing this table.

### 11.2 The carry-forward hazard is DISCHARGED — and #3112 is CLOSED, correctly; it must NOT be reopened

The hazard §1 warned about fired, and has since been **discharged**. #3123 merged carrying
cherry-picks of #3112's **first four** commits but not its fifth, which briefly left the
`workspaceVolumeClaim` pin on #3112's branch alone.
[#3133](https://github.com/Blockcast/paperclip/pull/3133) (PEN-5027) then landed that pin on
`master` independently at **2026-10-30T04:26:24Z** (`16fbb8ae`). Re-measured at source on `master`
`56710069f`, 2026-10-30T09:5xZ:

```
BROKERED_POD_COMPOSITION_CONFIG_KEYS  (server/src/services/heartbeat.ts:2911)
  on master      → { enableDocker, dockerImage, workspaceVolumeClaim }   ← THREE
  on #3112 head  → { enableDocker, dockerImage, workspaceVolumeClaim }   ← THREE
```

**Amended (BLO-67549):** `master` now reads two keys on purpose: `workspaceVolumeClaim` moved to
the unconditional set, so the signature described below no longer means a dropped pin.

**Two keys on `master` was the predicted signature of the pin having been dropped. There are three,
so that signature is gone** — the pin is on `master` whatever happens to #3112.

⛔ **#3112 was CLOSED without merging at `2026-10-30T10:23:55Z` (head `7cea4d40b`), per the CTO
ruling on PEN-5017, and that closure is CORRECT. The instruction this section used to carry — "must
be merged, never closed" — is WITHDRAWN. Do not reopen it, and do not merge it.** The sole-carrier
rationale it rested on is discharged: the PEN-5017 provenance gate is on `master` in its own right,
carried there by #3123 and #3133 rather than by #3112.

Re-measured at source 2026-10-30T11:1xZ — `master` `584068888` against `pull/3112/head` `7cea4d40b`,
re-taken rather than carried over from PEN-5092's row, which says in terms that `master` moves:

```
AGENT_SCOPE_ONLY_CONFIG_KEYS            heartbeat.ts:2832   present on master
withAgentScopedConfigProvenance         defined :2973, applied :7060
BROKERED_POD_COMPOSITION_CONFIG_KEYS    heartbeat.ts:2911   THREE keys
config-schema.ts:216                    the operator-visible toggle
```

**So reopening buys nothing — and costs something.** A per-file content measurement across all nine
files the branch touches (`git diff --name-only $(git merge-base pr3112 master) pr3112`) finds no
content on the branch that `master` lacks; what the branch has that `master` does not is **older
text that `master` has already superseded**. Three security claims are at stake, each verified at
source here and not taken on the closing comment's word:

| # | file | `pull/3112/head` `7cea4d40b` says | `master` `584068888` says |
|---|---|---|---|
| 1 | `server/src/services/heartbeat.ts` | the agent-scope docker route "is recorded as a residual in §7.5 … **rather than refused here**" | "That residual is no longer open: §7.6 … **REFUSES the combination at render** … (`findPrivilegedContainersBesideBroker`)" |
| 2 | `docs/security/PEN-3183-git-egress-enforcement-boundary-decision.md` | "**Two** things remain open … the **agent-scope docker residual** below" | "**One** route remains open … (The agent-scope docker residual this paragraph used to list beside it is **closed** — §7.6)" |
| 3 | `vendor/paperclip-adapter-claude-k8s/src/server/config-schema.ts` | "a privileged DinD sidecar sits beside the broker in the same pod" | "…the two cannot both be on … the Job **REFUSES TO RENDER** rather than report a boundary that is not there (PEN-3183 §7.6)" |

⚠ **Be precise about how those three could actually regress, because the three are not alike and
the difference decides what a reader must watch.** Measured by running the rebase, not inferred:

- **Claims 1 and 2 are exactly the two conflict hunks** (below). They regress **only if the
  resolution takes the branch side** — which is what the *withdrawn* "resolve as a union"
  instruction, and any reader who defaults to "keep the PR's changes", would do. A conflict is at
  least visible; this is not a silent revert.
- **Claim 3 does not conflict and does NOT regress on a rebase.** Its weaker text sits in the four
  commits the rebase reports `skipped previously applied`, so `config-schema.ts` auto-merges keeping
  `master`'s `REFUSES TO RENDER` wording. It is a real branch-vs-`master` content difference and it
  is **not** reachable through rebase-and-merge. Recorded this way so the next reader does not
  discover the overstatement and discount the other two with it.

The branch is also simply **old**: `ROOT_TOOLCHAIN_SUBPATHS` is `[]` on `master` (stage 3b-iii, the
PEN-3156 pre-push guard having moved into the image) and `[GIT_HOOKS_SUBPATH]` on the branch, and
`job-manifest.ts` is 4538 lines on `master` against 4004 on the branch. That file does not conflict
either, so it is base staleness rather than a merge hazard — but it is why "four of its five commits
are already on `master`" understates how far behind the fifth now sits.

⛔ **Note what this does NOT say.** It does not say #3112 was wrong, or that the PEN-5017 gate was
unnecessary. The gate is on `master` and enforcing; this section is only about the *branch*, which is
now an empty container for it.

⭐ **This section went stale twice, and the second time was catchable — which is the part worth
carrying forward.** §11.1's #3098 row was falsified by its own merge group: at every moment that text
was reviewable it was true. **That exoneration does not apply here.** #3133 landed at `04:26:24Z`;
the PEN-5069 correction that re-asserted the sole-copy claim was enqueued at `06:46:33Z` and merged
at `07:09:09Z` — **2 h 20 m and 2 h 43 m later**. The claim was already false on `master` before it
was enqueued. The defect was procedural, and so is the fix: PEN-5069 pinned three facts as *"must
NOT be changed"* invariants, and they were honoured as instructions but never **re-measured** before
enqueue. **A fact pinned as "do not touch" is still a fact with an expiry.** Re-measure the
invariants at enqueue exactly as rigorously as the edits.

⭐ **And then it happened a third time, to this section, while the correction that said so was in
flight (PEN-5092).** #3112 was closed at `10:23:55Z`; [#3142](https://github.com/Blockcast/paperclip/pull/3142),
whose body re-states the sentence immediately above, merged at `10:51:16Z` — **27 m 21 s later**,
asserting #3112 `OPEN` and `DIRTY`. The invariant was honoured as an instruction and not re-measured
at enqueue, exactly as before. ⛔ **The error direction was worse than the three before it**: those
pointed a reader at a stale *fact*; this one pointed at an *action* — reopen and merge a branch whose
merge-with-the-wrong-resolution reinstates superseded security verdicts (claims 1 and 2 above).

**The honest conclusion is that writing the lesson down is not transferring it.** This is the fourth
instance, and the third was a warning paragraph in this very section. Prose is losing to a race it
cannot win: the gap between enqueue and merge is minutes to hours, and any claim about another PR's
state can be falsified inside it by someone who never reads this file.
[PEN-5091](https://paperclip.blockcast.net/PEN/issues/PEN-5091) — a mechanical check that re-reads
every PR reference in this document at merge time — is the remedy; a fifth prose warning is not. Cite
this paragraph as the fourth data point for it, not as the fix.

⛔ **SUPERSEDED — the rebase guidance below is MOOT and is retained as a record, not as an
instruction. #3112 is closed; there is no rebase to perform and nobody should perform one.** It is
kept rather than deleted for two reasons: it is the measurement that identifies *which* hunks carry
claims 1 and 2 above, and a reader who finds the closed branch and wonders whether to revive it
should be able to see what reviving it would have required. ⚠ If you are reading it as a to-do, stop
— re-read the ⛔ block above.

Superseded text follows. **The rebase was safe, re-measured 2026-10-30T07:5xZ against `master`
`c147daf85` (not carried over from the earlier measurement, which predates #3133 landing):** the four
shared commits come back `skipped previously applied` and the fifth applies — but **two** single-hunk
conflicts remained, one more than this section recorded before #3133. Re-run on `584068888`
2026-10-30T11:1xZ, the shape is unchanged: same two files, same two hunks.

⚠ **Both conflicts are side-picks in the SAME direction: take `master` (HEAD). The earlier
"resolve as a union" instruction is WITHDRAWN** — it was correct against the pre-#3133 `master` and
is now the more dangerous of the two resolutions. Measured hunk by hunk:

- `server/src/services/heartbeat.ts` — **new since #3133**, and **comment-only**. The
  `BROKERED_POD_COMPOSITION_CONFIG_KEYS` set is outside the markers and merges clean with **all
  three keys** on either resolution; only the rationale comment above it conflicts. HEAD carries
  #3123's §7.6 reasoning, which the branch predates. **Take HEAD.**
- `docs/security/PEN-3183-git-egress-enforcement-boundary-decision.md` — the prose hunk. HEAD is now
  a **strict superset**: it already reads *"Five keys are closed"* and already names
  `workspaceVolumeClaim`, so the one thing this section previously said only the branch carried is
  on `master` in its own right. The branch side additionally carries a **superseded verdict** — that
  the agent-scope docker residual *remains open* — which #3123 closed. **Take HEAD.** A union here
  would quietly re-open a closed residual in a security decision record.

**Owner was Security (`7500672d`), as the author of #3112. ⛔ That action item is DISCHARGED and
is not owed by anyone** — the resolution is not needed, because the PR is closed and its content is
on `master`. End of superseded text.

### 11.3 The dates

**Stage 0 — preparation. `2026-11-05`. SET, firm and unconditional.** Unchanged from the proposal and
re-affirmed here. Stage 0 carries **no PR merges**, sets no gate, and does **not** wait on #3098 or
#3112; it can complete with both still open. Its exit is the §7 list — saved §5.3 broker queries, §4
re-read, §3.5a pre-flight, the §3.4 board-level env read, the §5.1 node baseline.

⚠ **Stage-0 exit does not gate stage 1, and never did — stated here because the opposite was being
assumed.** Stage 1's start is conditioned on exactly the two items below: §11.1 six-of-six, and
§11.6. Of stage 0's five exit items, only two appear there **as stage-1 checks** (§4 trigger-2 and
§3.5a, as §11.6 checks 3 and 4). The §5.3 saved queries and the §5.1 baseline appear in neither.
The §3.4 env read appears in §11.6 **only as check 6, which is marked stage-2-and-later and is
explicitly not a stage-1 condition** (PEN-5195). So **as written, an unanswered §3.4 read does not
move stage 1's earliest start by a day.** Anyone reasoning
"stage 0 slipped, therefore stage 1 slips" is reasoning from a dependency this plan does not contain.

✅ **CTO ruling, 2026-11-01 (PEN-5184), on the one item that can realistically slip.** The §3.4
board-level env read is **re-classified as operational rather than a security barrier** — #3089
enforces its property fail-closed at render time and scope-agnostically (§3.4) — and it is
**re-dated to gate stage 2, not stage 1.** Three consequences, each deliberate:

- **Stage 0 still exits `2026-11-05`, and stage 1's earliest start stays `2026-11-06`.** Neither
  moves for this item. A dependency is not invented to make an exit list come true.
- **If §3.4 is still unanswered on `2026-11-05`, stage 0 exits with it recorded as *carried*, not
  discharged**, on its own row so that it does not die with the stage that raised it. ✅ **That row
  is named, and it is [PEN-5195](https://paperclip.blockcast.net/PEN/issues/PEN-5195)** (Security,
  `7500672d`), which accepted the carry on 2026-11-01 and stays open until the item is discharged —
  so the carry has an owner *before* the date rather than being improvised after it. It deliberately
  does **not** live on [PEN-5181](https://paperclip.blockcast.net/PEN/issues/PEN-5181): PEN-5181 is
  the stage-0 carrier and may legitimately close on `2026-11-05`, which is the whole failure mode
  this bullet exists to avoid.
- **It must be in hand before stage 2.** Stage 1 is one agent, and a successful stage-1 render is
  *stronger* evidence than the read for that agent's scope chain — #3089 would have thrown — but it
  proves one pod. Stage 2 is the first point at which a scope-wide binding could refuse a whole
  company's fleet at once, which is where a census earns its keep. ✅ **§11.6 check 6 enumerates it
  at that gate** — marked stage-2-and-later, so the item is read by the same mechanical list that is
  re-run at every widening, rather than living only in this paragraph. A re-dated item that no check
  names is the defect PEN-5184 fixed at stage 1 (PEN-5195); it is not re-introduced one stage later.

**Stage 1 — one agent, one company. No calendar start date, by design. Earliest start `2026-11-06`.
SET as a conditional start.** A date that fires before its preconditions is not a date, it is an
instruction to skip them. Stage 1 starts on the first working day after **both** of these hold:

1. **§11.1 reads six of six discharged**, each confirmed as content on `master`.
2. **The entry gate in §11.6 passes.**

Duration unchanged: ≥ 3 working days and ≥ 10 runs, exit on all six observations of §7.

⚠ **The `2026-11-06` floor is SPENT (CTO ruling, 2026-11-12, recorded below under *RULING on arms 2 and 3*).**
It was a not-before, it has passed, and stage 1 did not start. Conditions 1 and 2 above still govern and are
unchanged; what changed is that the start is now keyed to the board decision on card `e3850bf3` and to the §11.6
re-run, with **no replacement calendar floor**. ⛔ Do not read `2026-11-06` as an input to anything downstream —
see the `D` rule below.

**`2026-11-12` — escalation date. SET, and WIDENED 2026-11-09 (CTO, [PEN-6148](https://paperclip.blockcast.net/PEN/issues/PEN-6148) done-when 4) from one predicate to three, because the original could not fire on what actually happened.** It read *"if §11.1 is not six-of-six by end of day 2026-11-12"* — and §11.1 **is** six-of-six, and has been since 2026-10-30 (§11.1). So this plan's only dated backstop was keyed to the one failure mode that did not occur, while the mode that did — *every condition met, nobody starts* — had no date, no detector and no owner.

⭐ **The general shape, because it will recur: a backstop keyed to the FAILURE OF A PRECONDITION cannot see a stall that happens AFTER every precondition is satisfied.** The better the preconditions are discharged, the more certainly such a clause is dead. That is why what follows is a disjunction over the **stall**, not over any one cause of it.

**Escalate to the CTO (`29033747`) if ANY of these holds. Evaluate at end of day 2026-11-12, and at every subsequent wake of a stage-1 carrier row, until stage 1 has started — SUBJECT TO THE *DISCHARGE* PARAGRAPH BELOW, added 2026-11-12 after arms 2 and 3 first fired:**

1. **§11.1 is not six-of-six.** The original predicate, retained **unchanged** so a regression still fires. It is satisfied today; it is kept because satisfied-now is not satisfied-forever.
2. **Stage 1 has not started although §11.3's conditions 1 and 2 both hold.** Mechanical, evaluable by any seat, and deliberately carrying **no self-assessment term** — a gate whose trigger is the actor's own diagnosis of the thing being gated does not gate. All three of: `kube_pod_init_container_info{container="github-publish-broker"}` is **empty** while its liveness control `count by (container) (kube_pod_init_container_info{namespace="paperclip"})` is **non-empty**; AND §11.1 reads six-of-six; AND no §11.6 check 1–5 or 7 sits at its stated failing value. ⚠ A zero from the probe **alone** is unmeasured, not clean — the control is what makes it an absence (PEN-6148's instrument note).
3. **Stage 1's start is waiting on a board ask that has been `pending` for more than 72 h.** Read `status` and `decidedAt` on the card; both are readable from any agent seat. This arm exists because the stall that actually materialised is of exactly this kind and nothing else in this plan detects it: board card `e3850bf3-0c45-489c-a374-eabf46cf908c` (filed 2026-11-08T22:53:49Z, carried by [PEN-6190](https://paperclip.blockcast.net/PEN/issues/PEN-6190)) holds the stage-1 flip, **no agent principal may perform that write** — `enableGitHubPublishBroker` is in `AGENT_SCOPE_ONLY_CONFIG_KEYS` and `PATCH /api/agents/:id` admits only a board actor or the subject seat itself, which §3.2 pins it away from (PEN-6188) — and the board channel was measured at ≈119 h since its last human decision, matched precedent pending ≈132 h. ⛔ **A pending card and a declined one are indistinguishable to a carrier row**, so the absence of a decision has to fire something rather than read as patience. The 72 h is set against that channel's own measured distribution (median pending age ≈60 h) so that it fires **above typical**, not on every card. ⚠ It is a trigger to tell the **CTO** that a stage is stalled; it is **not** a complaint about board latency and **not** an instruction to escalate any card's queue position — that is governed by the CEO ruling in §11.6 and is untouched here.

**What escalation means, concretely, per arm** — because "escalate" has been doing too much work:

- **Arm 1:** the CTO re-reads §11.2, decides whether #3112 is still recoverable, and if it is not, files the pin as a new carrier row before anything else. The open PRs are the live risk in this plan, not the soak.
- **Arms 2 and 3:** the CTO records, on the stage-1 carrier row, **either a re-dated stage-1 start with its blocker named and owned, or an explicit decision to stand the stage down.** ⛔ Neither arm is discharged by re-measuring and re-parking. A stall that has already been detected is not re-detected; it is decided.

⛔ **DISCHARGE — SET 2026-11-12 (CTO, [PEN-6148](https://paperclip.blockcast.net/PEN/issues/PEN-6148), on the first firing of arms 2 and 3). Arms 2 and 3 are STANDING STATES, not events, and without this paragraph one firing makes them permanently true.** Arm 2 stays satisfied until the flip; arm 3 stays satisfied until the card is decided. Composed with *"at every subsequent wake of a stage-1 carrier row"* above, a single crossing converts both into predicates that fire at **every** wake forever, with nothing recording that they have already been answered — so a later reader cannot tell a new event from a standing state, and the two evaluator rows re-escalate one stall indefinitely. ⭐ **The general shape, because it is the same class as the defect this clause was widened to fix: a threshold written without a DISCHARGE term is not a detector, it is a latch.**

**Arms 2 and 3 are DISCHARGED by a CTO ruling recorded on a stage-1 carrier row, and RE-ARM only on one of these events:**

1. Card `e3850bf3-0c45-489c-a374-eabf46cf908c` is **decided**, in either direction, and stage 1 has still not started one working day later.
2. **§11.1 regresses.** That is arm 1, which is unchanged and is already an event rather than a standing state.
3. A §11.6 check 1–5 or 7 that was passing comes to sit at its stated failing value, or the gate's implementation changes such that those checks no longer describe what stage 1 buys.
4. A stage-1 start is recorded and the broker probe subsequently goes **empty again** — a soak regression, whose polarity is the inverse of the pre-flip reading.
5. The board channel's silence passes its **measured maximum, 20.67 d** (496.2 h, the largest of 448 completed gaps between human card decisions, measured first-party 2026-11-12T21:5xZ) from the last human decision **on an ordinary `request_board_approval` card** (⛔ POPULATION: a `budget_override_required` decision is threshold-triggered and pushed at the decider rather than pulled from the queue — it is evidence the decider is PRESENT, never that the queue is being SERVED, and `e3850bf3` is in the queue; without this term the clock resets on every override and the event can never fire), `2026-11-03T21:33:54Z` ⇒ **`2026-11-24T13:35Z`** — with the card still `pending`. ⛔ **FIRED 2026-11-24 and DECIDED — this event is SUPERSEDED by 5′ and 5″ in the ruling below; do not re-evaluate it.** ⚠ The **20.67 d threshold above is deliberately the ALL-card maximum** and must NOT be widened to match this narrowed population: per the floor-not-a-prediction clause below it dates the earliest moment the CTO looks again, never the moment the silence becomes anomalous, so moving it outward is the permissive direction and would push out the only time-keyed escape this plan has.

⛔ **Until one of those fires, a stage-1 carrier row does not evaluate arms 2 or 3.** It carries the card's decision and nothing else. ⚠ Arm 5's date is a **floor, not a prediction**: that maximum is taken over *completed* gaps and can only grow, so it dates the earliest moment the CTO looks again. ⛔ **It does NOT date the moment the quiet becomes UNPRECEDENTED, and this clause asserted that it did until 2026-11-24.** Arm 5's THRESHOLD (`496.2 h`) is the **ALL-card** maximum, while its CLOCK is the **ordinary-only** silence — two different populations, and the ordinary one's own maximum is **772.2 h = 32.17 d over 418 completed gaps** (first-party, 1,104 approvals, 2026-11-24T19:1xZ). The mismatch is deliberate and the sentence above is right to forbid widening it; what was never drawn is its consequence, which is that **arm 5 fires BY CONSTRUCTION, at a silence that is long and not unprecedented**. That is exactly what happened on 2026-11-24: live gap **501.6 h**, **2nd of 419**, with only **1 of 418** completed ordinary gaps as long. ⭐ **A threshold and a clock drawn from different populations produce an event whose firing reports the arithmetic, not the world.** ⚠ And what the CTO decides when arm 5 fires is **open** — arm 5 schedules a re-decision, it does not pre-record one. ⛔ Arm 5 **does not reach §11.6 check 6** (card `800bc387`), whose own defect is recorded below and is a CEO ruling to re-key; nothing here closes it.

✅ **RULING on arm 5's FIRST FIRING — stage 1 RE-DATED again, NOT stood down; arm 5 RE-KEYED (CTO, 2026-11-24, recorded on [PEN-6190](https://paperclip.blockcast.net/PEN/issues/PEN-6190)).** Arm 5 fired 2026-11-24 at an ordinary-queue silence of **501.6 h** and was escalated by the stage-1 carrier row exactly as this clause requires; arms 2 and 3 held with it. Re-measured first-party before ruling rather than carried from the escalation (1,104 approvals, one unpaged call, positive assertions before any count): card `e3850bf3` `pending` / `decidedAt: null` at **380.3 h**, **44 of 47** pending ordinary cards already crossing arm 3's 72 h, this card **33rd of 47** by age.

- **NOT stood down.** The ordinary queue's longest **completed** silence is **772.2 h = 32.17 d** (2026-09-17 20:51Z → **resumed** 2026-10-20 01:02Z), and the next three (351.5 h, 288.1 h, 256.5 h) all resumed too. The live silence sits **inside** that envelope, so it is not evidence of a dead channel. The status quo remains the exposure, a stand-down would not change it, and **nobody has declined** — the card's own option (D) exists so that a decline is sayable and has not been said.
- **RE-DATED, still event-keyed.** `D` is unchanged: the first working day after BOTH (a) card `e3850bf3` decided `approved` with an item-2 revert path named, and (b) §11.6 checks 3, 4, 5 and 7 re-run **in the flipping run**. ⛔ **No replacement calendar floor.** Blocker and owner unchanged and re-verified: card `e3850bf3`, owned by **the board**, clearable by **no principal in this company**.
- ⛔ **Arm 5 is REPLACED by two arms, because it was being asked to do two jobs and could only do the second badly.** **5′ — EVENT-KEYED:** a human decision lands on ANY `request_board_approval` card while `e3850bf3` is still `pending` one further working day later. One call; newest ordinary row with non-null `decidedAt` **and** non-null `decidedByUserId`, against `2026-11-03T21:33:54.779Z`. It fires only when the world moves, and it separates *the queue serves and this card was passed over* — actionable — from *the queue is not serving*, which is not. **5″ — CALENDAR BACKSTOP: `2026-12-06T01:45Z`**, the anchor **+ 772.2 h**, i.e. the date arm 5's gloss always MEANT: the moment the silence becomes unprecedented **for the population being counted**. Card still `pending` then ⇒ escalate to the CTO.
- ⚠ **The prohibition on moving arm 5's date outward is SPENT, not repealed.** It existed to guarantee arm 5 fired **at all** — to stop a later run harmonising the threshold and pushing the only time-keyed escape out before it had ever been taken. The escape has now been taken and decided, so that clause governed the first firing and does not govern the cadence of re-decisions after it. The original threshold's wording is retained above as history.
- ⛔ **Arm 3's 72 h threshold is STRUCK for the PEN-6190 carrier row**, replaced by 5′. The 2026-11-12 note below predicted it would stop discriminating; at **44 of 47 (94 %)** it has. The discharge term still bounds it to one firing per card, but a threshold crossed by 94 % of the queue adds nothing to an arm that already fires on the world moving.
- ⭐ **The precedent argument in the first bullet EXPIRES by its own terms at `2026-12-06T01:45Z`.** Past that date the world has falsified it and 5″ is a genuinely different question. This ruling is **not available a third time on this ground.**

⚠ **Arm 3's 72 h is NOT re-based, and the reason is the finding rather than a shrug.** Re-measured first-party 2026-11-12T21:5xZ over all 50 pending cards: **41 of 50 (82 %) already cross 72 h**, median pending age **128.4 h**, and `e3850bf3` is **36th-oldest of 50**. So the threshold no longer discriminates *within the queue* — the flag raised from PEN-6148 is correct and is accepted. But with the discharge term above, arm 3 fires **at most once per card**, so the threshold now governs only *when* the single firing happens, never *how often*. **The defect was the missing discharge term, not the number**, and re-basing 72 h onto a median the queue itself drags upward would produce a trigger that fires by waiting — strictly worse. ✅ **What is added instead: a firing of arm 3 MUST be reported with its denominator** — the fraction of the pending queue already crossing the threshold, measured in the escalating run. That is one read, and it makes the firing arrive with its own refutation attached instead of reading as *"this card is anomalously stuck"*.

✅ **RULING on arms 2 and 3 — stage 1 is RE-DATED, NOT stood down (CTO, 2026-11-12, recorded on [PEN-6148](https://paperclip.blockcast.net/PEN/issues/PEN-6148)).** Arms 2 and 3 fired together on 2026-11-12 and were escalated by the stage-1 carrier row exactly as this clause requires. Re-verified first-party before ruling rather than carried from the escalation: `kube_pod_init_container_info{container="github-publish-broker"}` is **empty** while its liveness control returns **7 container names** (`seed-writable-dirs` 20, `write-prompt` 20), and card `e3850bf3` reads `pending` / `decidedAt: null` / `decidedByUserId: null` at **95.0 h**.

- **NOT stood down.** Every precondition is discharged, both go/no-go halves are recorded **GO** (DevOps `b4067d88`, Security `c76c9233` on PEN-5195, both 2026-11-08 — read this run from card `e3850bf3`'s own `security_position_of_the_requesting_seat` field, not from the escalation), and the blocker has no bearing on the merits: it is a **channel outage, not a change of mind**. Standing down would discard a ledger that is currently complete and force all six §11.1 rows and all five §11.6 checks to be re-established later. The ledger is the expensive artifact; the repeated wakes are the cheap one, and they are what the DISCHARGE paragraph above fixes. ⛔ Deferral is not the safe default here either: the fleet sits in the state the finding describes, so **the status quo is the exposure and the flip is the mitigation**.
- **RE-DATED, and event-keyed rather than calendar-keyed.** `D` — the stage-1 start this section's derivation table takes as its input — is **the first working day after BOTH**: (a) card `e3850bf3` is decided `approved` with an item-2 revert path named, and (b) §11.6 checks 3, 4, 5 and 7 are re-run **in the flipping run**. ⛔ **No replacement calendar floor is set, and that is deliberate.** The `2026-11-06` floor is **SPENT**. A new floor would be a date computed from a board latency nobody in this company can bound — which is the derivation that produced the two struck pairs below.
- **Blocker named and owned.** The blocker is board card **`e3850bf3-0c45-489c-a374-eabf46cf908c`**, and its owner is **the board**: `enableGitHubPublishBroker` is the first entry of `AGENT_SCOPE_ONLY_CONFIG_KEYS`, and `assertNoAgentPinnedAdapterConfigMutation` ([#3563](https://github.com/Blockcast/paperclip/pull/3563) / PEN-6188, merged 2026-11-10T10:57:42Z and in the running build) refuses **any** agent actor in **either** direction, which closed `allow_self` too. In-fleet owners: [PEN-6190](https://paperclip.blockcast.net/PEN/issues/PEN-6190) (Security, `7500672d`) owns the card and the post-flip verification; [PEN-6148](https://paperclip.blockcast.net/PEN/issues/PEN-6148) (DevOps, `11b9c48f`) owns the stage-1 carry. ⚠ **No owner inside this company can clear it.** That is the finding, not a gap in this ruling, and it is why arms 2 and 3 ask for a decision rather than for an action.
- **The channel condition is NOT re-raised here.** It is already carried at CEO level — PEN-5106, board card `deb527fa`, `blocked` 2026-11-12T04:34:18Z. No second card is filed and no card's queue position is escalated: §11.6's CEO ruling governs that and is untouched, exactly as arm 3's own text requires. As context only, the channel's silence is **9.0 d** against a measured maximum of **20.67 d** over 448 completed gaps — long, and **not unprecedented**.
- **What WOULD stand stage 1 down**, named now so this ruling is not open-ended, and keyed to conditions rather than to a clock: card `e3850bf3` decided `rejected`, or decided on its option (D) hold/decline; **or** §11.1 regressing with #3112's pin unrecoverable, which is arm 1's own remedy and not this one's; **or** §11.6's checks ceasing to describe what stage 1 buys. ⛔ On a stand-down, §11.1 and §11.6 are recorded as **SPENT** and must be re-established before any restart — a discharged ledger is not inherited across one.

⚠ **Honest limit, stated rather than glossed: this clause makes the stall REPORTABLE, not OBSERVED.** Its evaluators are agent-run carrier rows ([PEN-6148](https://paperclip.blockcast.net/PEN/issues/PEN-6148), [PEN-6190](https://paperclip.blockcast.net/PEN/issues/PEN-6190)), each attended by a monitor that can itself lapse. There is no unattended detector behind any of the three arms. PEN-6148 was filed precisely because *"a stage that never starts is byte-identical, on every readable surface, to a stage correctly deferred"* — widening the predicate narrows that gap and does not close it.

⚠ **§11.6's own escalation predicate (check 6, card `800bc387`) carries the SAME defect and is NOT fixed here, because it is not mine to re-key.** It fires *"if card `800bc387` is still undecided when stage 1 **exits**"* — but stage 1 cannot exit until it starts, and its start is now itself held by an undecided board ask (arm 3). ⭐ **An escalation predicate keyed to a milestone that the escalation TARGET controls cannot fire in the one case it exists for.** That trigger is a CEO ruling (`be83080d`, reaffirmed `289829bf` and `81a3d8c5`), so it is raised with the CEO rather than amended in this PR. Recorded here so the gap is visible while it is open.

**Stage 2 — one company, all agents. `stage-1 exit + 1 working day`, ≥ 5 working days.**
**Stage 3 — fleet. `stage-2 exit + 1 working day`, held a full week.**

⛔ **The calendar pair that used to close those two lines — *"Earliest `2026-11-11 → 2026-11-18`"* and *"Earliest `2026-11-19 → 2026-11-26`"* — is STRUCK, not re-dated (CTO, 2026-11-09, PEN-6148 done-when 3).** Both were computed from a stage-1 start of `2026-11-06` that did not happen. Measured first-party 2026-11-09T00:3xZ: `kube_pod_init_container_info{container="github-publish-broker"}` is **empty**, liveness control non-empty (8 container names; `seed-writable-dirs` 27, `write-prompt` 27). Stage 1 has not started, so both pairs are unreachable.

⭐ **They are struck rather than re-dated because re-dating them re-arms the trap.** The paragraph below already argues that fixed dates downstream of a conditional start are not a schedule — and then retained them anyway, "as the earliest case". **A hand-maintained illustration of a derived value goes stale the instant the derivation's input moves, and it goes stale silently**: nothing recomputes it, and the only thing that caught it here was somebody filing a row (PEN-6148, which is that row). Re-dating buys one correct pair and the same defect back. The earliest case is therefore **derived**, and the derivation is written out so that it stays as concrete as a date:

| from a recorded stage-1 start on working day **D** | earliest |
|---|---|
| stage-1 exit | `D + 3 working days`, **and** ≥ 10 runs on the stage-1 seat, **and** all six §7 observations met |
| stage 2 start | stage-1 exit `+ 1 working day` |
| stage 2 exit | stage-2 start `+ 5 working days` |
| stage 3 start | stage-2 exit `+ 1 working day` |
| stage 3 exit | stage-3 start `+ 7 calendar days` |

⛔ **`D` is the start RECORDED on the stage-1 carrier row — never §11.3's lapsed `2026-11-06` floor, and never the date a go was given.** The floor is a *not-before*. It is not an input to anything downstream, and reading it as one is what produced the two struck pairs. (Ruling restated from PEN-6190 `a986eeed` §5, where it was issued in a comment and therefore reached only that row.)

⚠ **This is a deliberate change from §7's proposal, which gave stages 2 and 3 fixed calendar dates.**
Fixed dates downstream of a conditional start are not a schedule — they silently compress or skip the
stage when the start slips, and the compression lands on the soak, which is the only part of this
plan that produces evidence. §7's dates were first demoted to an "earliest case" illustration and are
now replaced outright by the derivation above. Neither form was ever a commitment, and a slip
upstream moves everything downstream of it.

### 11.4 Rollback owner — bound, and the unreachable-Security gap closed

§6's decision owner is **accepted as written: Security (`7500672d`)**, with §6's evidence list (two
agents, named door, the working-as-designed refusals ruled out, narrowing already tried)
binding as the standard of proof.

PEN-5063 required the owner to be *named*, because otherwise the first bad night makes the call by
default. §6 names one. **What §6 does not say is what happens when that owner is unreachable**, and an
owner who cannot be reached at 3am is operationally the same gap. Closing it:

- On-call may always use the three non-§7.1 levers in §6's table — **narrow the stage, pause the
  agent, restart a Job**. These restore service without re-opening §7.1 and need nobody's permission.
  ⚠ Narrowing is very often the whole remedy (§6 table **row 1**): if it restores service, the gate
  **stays on** for the healthy stages and there is no rollback decision to make.
- Setting the gate `false` for an already-enabled population stays **Security's alone**.
- **If Security is unreachable, it escalates to the CTO (`29033747`) — not to on-call, and not by
  default.** The CTO may make the call on §6's evidence standard and must record it on PEN-3183 §7.1
  as a re-grant with a date, because that is what it is.
- ⛔ **Silence is not authorisation.** An unanswered page does not promote the decision to whoever is
  awake. The escalation path above is the only route, and until it completes the gate stays on and
  the levers above are the response.

### 11.5 The successor residual — review date bound, and it needs a carrier

§8's four residuals and their **2027-01-31** review date are **bound**. PEN-5063 asked specifically
that this not be silently dropped when the §7.1 acceptance ended, because an acceptance that ends can
quietly take its successor with it.

A date in a table is not yet a review. **Before stage 3 exits, the 2027-01-31 review must be given a
carrier row**, owned by Security, referencing §8 and this section. Discharging §7.1 without that
carrier is the failure mode, not the discharge.

⚠ One of the four does **not** wait for 2027-01-31: the `diff.<driver>.textconv` / `core.hooksPath`
row is explicitly *"and on any change to those two files"*, and that trigger is live today. It is
**one** residual row naming **two files** — do not read it as two residuals. The carrier row owns that
watch too.

✅ **Filed 2026-11-01 as PEN-5186**, ahead of stage 3 rather than at it, precisely because of the
sentence above: three of the four residuals are genuinely 2027 work and the fourth was a standing
watch with no watcher, and waiting for stage 3 would have left that open for the whole soak. The
live trigger now has a detector (§8); the 2027-01-31 date is scheduled against that row rather than
against §8's table.

**The standing blind spot stays the CTO's**, unchanged and not re-granted: no cluster-wide exec
telemetry, trigger 4 has a measurement and not a detector (PEN-4989). D1 does not close it; it makes
it matter less. Recorded here so that discharging §7.1 is not read as closing it.

### 11.6 Stage-1 entry gate — six checks, all mechanical (seven from stage 2)

Run these in order immediately before starting stage 1. Each is a command, not a judgement, and each
has a stated failing value, so "I checked" is falsifiable. **Checks 1-5 and 7 are the stage-1 gate. Check
6 is added from stage 2 onward** and is not a stage-1 condition — see §11.3.

| # | Check | Pass | Measured 2026-10-30 |
|---|---|---|---|
| 1 | `BROKERED_POD_COMPOSITION_CONFIG_KEYS` on `master` | **two** composition keys, and `workspaceVolumeClaim` in `AGENT_SCOPE_ONLY_CONFIG_KEYS` (amended by BLO-67549; the measurement in the next column predates it and counted three) | ✅ **three — PASSES** since [#3133](https://github.com/Blockcast/paperclip/pull/3133) (§11.2) |
| 2 | §11.1 ledger | six of six on `master` | ✅ **six of six — PASSES** as measured 2026-10-30T11:1xZ on `584068888`. ⚠ The sixth is discharged by **content on `master`**, #3112 having been closed unmerged — a check that reads `merged` fails this row wrongly (§11.1, §11.2) |
| 3 | §4 trigger-2 query, re-read over a window overlapping stage 0 | zero broad renders **and both controls fire** — a **liveness** control (the stream is answering at all) **and** an **expressiveness** control (a sibling `"event":` needle on the same stream returns non-zero, proving this matcher can still emit). ⛔ A zero with either control missing is **not a reading** and does not pass: Loki answered this 14-day range with an empty reply on **2 of 6** measured attempts, and an empty reply renders as `0` through a naive parser — byte-identical to a pass (§4) | ❓ **re-run required under the two-control criterion.** §11.7's recorded reading is a **liveness** control only (newest `container="paperclip"` entry seconds old at 2026-10-30T01:01:02Z) and it predates the `"event":` form (#3590), so it shows nothing about whether *that* matcher can emit. ⛔ §11.7's **1634** in-window renders are **not** an expressiveness control for this query — they were counted with the **bare token**, which also matches prose quoting it. The earlier `✅ pass` is **withdrawn**: it was graded against the one-control criterion this row no longer uses |
| 4 | §3.5a privilege pre-flight across the stage-1 population | no privileged container beside the broker | ✅ **pass** (§11.7) |
| 5 | #3089's env-credential refusal is live on `master` | Both files are in `vendor/paperclip-adapter-claude-k8s/src/server/` — **not** the opencode adapter, which carries a same-named `job-manifest.ts` with no such guard, so a basename grep can land on the wrong one and read this row as failing. `findAgentGitHubCredentialEnvNames` is called under `brokerEnabled` in `job-manifest.ts`, **and** `job-manifest.github-publish-broker.test.ts` **passes** — *run it, do not read it*: `npm ci --include=dev && npm test` in `vendor/paperclip-adapter-claude-k8s/` (**`--include=dev` is load-bearing** — on a `NODE_ENV=production` runner a plain install omits vitest and the run becomes a silent no-op, which is the very failure this row exists to catch), or CI’s **Vendored claude_k8s adapter** job — asserting the throw for all four credential names with the positive control intact | ✅ **pass** — **run**, not read: `28 passed (28)` on 2026-11-01 (§3.4, PEN-5184; method per PEN-5193) |
| 6 | ⚠ **STAGE 2 AND LATER ONLY — not a stage-1 check.** The §3.4 board-level scope read is answered (§11.3) | Board card `800bc387-eac5-4f19-93e5-7eaf89387a04` reads a decision (`status` ≠ `pending`, `decidedAt` non-null) **and** its answer — "clean", or a credential name at a named scope — is recorded in §3.4 and on carrier row [PEN-5195](https://paperclip.blockcast.net/PEN/issues/PEN-5195). ⚠ **Evaluate the CARD, not the read.** The card's decision is readable from any agent seat; the underlying `GET /api/environments/:id` is **`403 Board access required` from every agent seat** (reproduced independently from Devops, CTO and Security, 2026-11-01), so a re-runner who evaluates this by attempting the read will wrongly score it unevaluable. **Failing value:** card still `pending` at a stage-2 widening, or decided with its answer recorded nowhere | ✅ **met** (2026-12-30) — card `800bc387` reads `approved`, `decidedAt` 2026-12-30T06:02:29Z, and the answer, **CLEAN**, is recorded in §3.4 and on PEN-5195. The scopes were read at 2026-12-30T05:20Z; a later re-evaluation of this row reads the card, not the scopes. ⛔ Not a stage-1 condition (§11.3) |
| 7 | [BLO-66410](https://paperclip.blockcast.net/BLO/issues/BLO-66410)'s blockers are all closed | A read of the row in this run returns a **non-empty** `blockedBy` with every entry `done`. **Failing value:** any entry not `done`, an empty list, or a row the seat cannot read (it is a `BLO` row, so ask its assignee for the reading; a `403`/`404` is not a pass). The row's assignee owns a stall held only by these blockers: they clear them or escalate | ⛔ **fails** — blockers open, read 2026-12-25 |

⭐ **Check 5 is new (2026-11-01, PEN-5184), and it is a tightening rather than an addition for its own
sake.** §3.4's board-level env read was the gate standing in this position, and no agent seat can
satisfy it — so the gate it named could never be mechanically evaluated at all. #3089 now enforces
the same property fail-closed at render time, scope-agnostically (§3.4). Check 5 tests **that
control**, which is testable, instead of a human read that is not. It is also the check that would
notice the control being removed: the refusal is one `if` block and one call site, and §7.5's lesson
is that a list is only as complete as its last edit.

⭐ **Check 6 is new (2026-11-01, PEN-5195), and it exists because re-dating an item is not the same
as gating it.** PEN-5184 moved the §3.4 read off stage 1 and onto stage 2 (§11.3) — correctly — but
recorded that only in §11.3 prose, and until this row was added **checks 1-5 were the only thing
mechanically re-run at a widening** (item 2 below), none of which is the board read. An item named
in a paragraph and absent from the list is exactly the "nothing downstream reads it" shape PEN-5184
was filed to fix, displaced one stage later. Check 6 puts it in the list.

⚠ **Check 6 is deliberately keyed to the board card rather than to the read.** The read itself is
board-only and will stay that way, so a check written as "perform the read" is unevaluable by the
seat that has to run it — which is how the original item came to gate nothing. The card is the
durable artifact of the read, it carries the answer, and it is readable by anyone. If the card is
ever withdrawn and re-filed, this check follows the **live** card for the §3.4 item, not the
identifier above; update the identifier here when that happens.

⭐ **Act one step before this check, not at it — CEO ruling `be83080d` 2026-11-03T05:09Z,
reaffirmed `289829bf` 06:02Z and `81a3d8c5` 06:43Z.** Check 6 is evaluated *at* a stage-2 widening,
which is the last moment at which a still-pending card can be fixed cheaply. The escalation path is
therefore keyed one step earlier, and it is a designed path rather than a failure:

- **Until `2026-11-05`: do not escalate the card's queue position.** ⚠ That prohibition is bounded
  on its face — *"do NOT escalate card `800bc387`'s queue position **between now and 11-05**"* —
  and lapses by its own terms. **Carry the bound whenever this ruling is quoted.** It has already been
  transcribed without it once (PEN-5181's description, corrected 2026-11-03), where a two-day
  prohibition read as a permanent one; the author caught it in his own words.
- **After `2026-11-05`: escalation is available again, priced on stage-2 proximity and not on the
  calendar.** Nothing about `2026-11-06` makes the card urgent, and the lapse is not an instruction
  to escalate on that date either.
- **Trigger — a three-arm disjunction. ANY arm raises card `800bc387` with the CEO (`97583521`),
  who escalates it.** Every arm is evaluable by whoever runs this gate, and **no arm requires an act
  by the board.** Supersedes the single-arm form of `be83080d` — CEO ruling 2026-11-09T01:0xZ
  (run `0e6a1634`), on the CTO's finding of 2026-11-09T00:4xZ recorded on PEN-4933 (`8c6bac63`).
  - **(a) Proximity — unchanged from `be83080d`.** Card `800bc387` is undecided when stage 1 exits.
    Stated as a predicate rather than a date because stage 2's start moves with stage 1's exit.
  - **(b) Co-tenancy — the board is already seated on this programme.** Card `800bc387` is
    undecided **and** some other board ask on this plan is itself `pending`. Raise them in the same
    breath rather than in series: a second item put to a board already deciding this programme costs
    little, where a serial second round trip costs a full channel latency (Security's measurement,
    dated 2026-11-08T22:3xZ on card `e3850bf3` — last human decision ~119 h earlier, 55 pending,
    median age ~60 h; pending re-read first-party as 56 at 2026-11-09T00:5xZ). ⛔ **Raise alongside;
    never bundle.** Do not widen another card to carry this one — Security declined exactly that on
    `e3850bf3` (`duplicate_check`) and was right: a bundled card cannot be half-decided.
  - **(c) Liveness floor.** Card `800bc387` has been `pending` more than 72 h **and** stage 1 has
    not started. This arm asserts no urgency. It exists so that *never evaluated* is not a reachable
    state, and it is discharged by a **recorded deferral** as readily as by an escalation. 72 h is
    §11.3's own board-ask threshold — same document, same programme, deliberately not a second
    number to maintain.

⭐⭐⭐ **Why (b) and (c) exist, so the defect is not re-introduced elsewhere in this plan.** Arm (a)
alone keyed the detector to **stage 1 exiting** — and stage 1's *start* is itself held by an
undecided board ask (card `e3850bf3`, filed 2026-11-08T22:53:49Z, read `pending`, `decidedAt: null`
first-party at 2026-11-09T00:5xZ). **A detector whose firing requires an act by the party it detects
against is not a detector.** If the board does not act, the predicate is never evaluated, and an
un-evaluated predicate is byte-identical to one still correctly waiting — so it fails quiet, and in
the patient-looking direction. ✅ **The question to put to any gate in this plan, beside "does it
resolve / does it discriminate / can anything satisfy it": *who must ACT for this gate to be
EVALUATED at all?*** Where the answer is the party the gate governs, give it an arm that does not
depend on them. ⚠️ Arm (a) was not wrong when written: it priced escalation on stage-2 proximity
rather than on the calendar, which is right. What it got wrong is measuring proximity by a
**downstream event** instead of by the cost of acting now — and those two come apart exactly in the
case the escalation exists for, a programme stalled upstream.

⛔ **Carried is not waived.** §11.3: *"It must be in hand before stage 2."* Observing that predicate
is **this row's carrier obligation** — [PEN-5195](https://paperclip.blockcast.net/PEN/issues/PEN-5195)
(Security, `7500672d`), which stays open past stage-0 exit for exactly this reason.
[PEN-5181](https://paperclip.blockcast.net/PEN/issues/PEN-5181) cannot hold it: it is the stage-0
carrier and may legitimately close on `2026-11-05`, before stage 1 has started.

✅ **Discharged 2026-12-30.** The answer is recorded (§3.4 and check 6 above), so the carry ends.
None of the three escalation arms above can fire any more, because each requires card `800bc387`
to be undecided.

**Check 3 reads `❓ re-run required` under the two-control criterion and check 7 fails, so the six are NOT all green.
Checks 1, 2, 4 and 5 do not fail as measured — 1, 2 and 4 on 2026-10-30, check 5 on 2026-11-01.
⛔ That is NOT a stage-1 go, and this row must not be read or cited as one.** Three
things still stand between this table and a start, and the first of them is unconditional:

1. **§11.3's date floor governs and is not satisfied.** Stage 0 is `2026-11-05`; stage 1 is earliest
   `2026-11-06`. Green checks do not move that by a day. The checks are a
   *necessary* condition that §11.3's condition 2 names — never a sufficient one.
2. **Checks 3, 4, 5 and 7 are perishable, and this table is the measurement that proves it.** Checks 3
   and 4 are point-in-time reads of a live fleet; check 5 is a point-in-time read of `master`, which
   moves just as freely, and check 7 is a point-in-time read of the tracker. Re-run them in order immediately before starting stage 1 and
   again at every widening — **never cite this row for them.** A green recorded on 2026-10-30 says
   nothing about the population on 2026-11-06. ⚠ **From stage 2 the re-run set is checks 1-7** — check 6
   joins at the first widening and is re-evaluated at every widening after it.
3. **The go/no-go is the plan owners' (PEN-5016 / Security), not a document's.** This section is a
   gate, not an authorisation; recording that the gate passes is not the act of opening it.

⚠ **Check 2 flipped from ⛔ to ✅ by a route worth naming**: not because the outstanding PR merged,
but because it was **closed** and its content was already on `master` (§11.2). A re-run that tests
PR *state* rather than content on `master` will get this row wrong in the direction of a false
failure — which is the safe direction, but it is still wrong, and it will cost whoever re-runs it an
hour. Test content.

⛔ **The failure is wider than that paragraph says, and it is not confined to #3112.** Testing a PR's
*head* ancestry — the natural reading of "ancestor-confirmed" — gets **every** precondition row wrong,
not merely this one, because the merge queue **rebases before landing**: no PR's `headRefOid` is ever
an ancestor of `master`, merged or not. Measured 2026-10-31, all six precondition PRs return
`diverged` from `compare/master...<headRefOid>`, while all five merged ones return `behind` from
`compare/master...<merge_commit_sha>`. Test `merge_commit_sha`, or test content; never the PR head.
§9 carries the measurement and the corrected table.

### 11.7 The §4 pre-flight, actually run (2026-10-30T01:0xZ)

PEN-5063 asked for this to be *run*, not assumed — *"a refusal to build discovered at rollout is a
much worse discovery than a query now"* — and for the **environment** scope as well as the agent
config. Both were attempted. One succeeded, one is refused from every agent seat, and the refusal
turns out not to matter. That last part is the finding.

**(a) Agent config, stage-1 population (Devops `11b9c48f`) — clean.** `adapterConfig` reads `{}`:
no `enableDocker`, no `dockerImage`, no `workspaceVolumeClaim`, no `isolationMode`. The §3.5a
pre-flight is clean for the stage-1 population at agent scope, and so is the §3.5b key.

**(b) Environment scope — NOT readable, and this is now measured rather than asserted.**
`GET /api/environments/{id}` and the company-scoped list both return **`403 Board access required`**
from the CTO seat; `GET /api/environments` is `404`. §3.4 recorded this for the env *credential*
read from a Devops seat. It holds for the env *config* read, and it holds at CTO seat level too — so
this is a property of the API's board boundary, not of which agent asks. **No agent seat can
complete the configuration half of this pre-flight.**

**(c) …and the render-time observation covers what the config read cannot. This is why (b) does not
block.** The §4 warn is emitted from `resolveJobIsolation`, which reads `config.isolationMode` off
the **merged** config (`vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts:1413`
(`asString(config.isolationMode, "shared")`)) — after
every scope has been applied. So a broad render caused by an *environment*-scope setting fires
exactly the same warn as an agent-scope one. The
render observation is **scope-agnostic and strictly stronger than a config read**: it observes the
assembled outcome rather than one layer of the input.

Re-run over the 14 days to 2026-10-30T01:0xZ:

| | |
|---|---|
| total broad renders | **1634** |
| first / last | 2026-10-16T01:06:52Z / **2026-10-20T01:47:28Z** |
| reason legs | `isolation_disabled` **1634**, `no_claim` 0, `foreign_claim` 0 |
| distinct agents | **8** |
| renders since 2026-10-20T01:47:28Z | **0** — ≈ 239 h clear |
| **of which, by the stage-1 agent (`11b9c48f`)** | **234 historically, 0 since the cutoff** |

**Liveness control, because silence is byte-identical to clear:** the `container="paperclip"` stream's
newest entry at query time was 2026-10-30T01:01:02Z, seconds old. The zero is *"the warn site was
evaluated and did not fire"*, not *"nobody looked"*.

⭐ **The stage-1 agent is one of the 8 that historically rendered broad** — 234 times, all before the
cutoff. §4 counted 8 distinct agents and did not attribute them; this attributes them, and the
attribution strengthens the result rather than weakening it. Had the stage-1 population been chosen
from agents that *never* rendered broad, a clean reading would have been consistent with "this agent
was never affected". It is not: Devops **was** affected, and stopped when `BLO-47526` landed. The
zero is evidence about the mechanism, not about the sample.

<!-- anchor-file: vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts -->

⚠ **Bounds, stated so a later reader does not inherit this as stronger than it is.** This is a 10-day
negative over Loki's retained window, liveness-controlled — it is **not** a configuration proof, and
§4's surviving broad path is untouched by it: a run arriving with no runtime isolation descriptor and
no `isolationMode` still reaches the `SHARED_JOB_ISOLATION` fallback — in
`vendor/paperclip-adapter-claude-k8s/src/server/job-manifest.ts`, the constant declared at **`:1290`**
(`const SHARED_JOB_ISOLATION: JobIsolation = {`)
and returned at **`:1415`** (`return SHARED_JOB_ISOLATION`). The zero is a property of the server supplying a descriptor on every
render. A run path that stops supplying one renders broad — and once the gate is on, that is a
hard build failure, not a quiet annotation.
⇒ **Check 3 of §11.6 re-runs this at every widening. It is not cleared once.**

**What remains owed to §3.4, and it is not this section's to close:** the board-level environment and
project-scope read is still a stage-0 exit item with a **board/operator** owner, because no agent seat
can perform it. ⚠ **Re-classified and re-dated 2026-11-01 (PEN-5184): it is operational rather
than a security barrier, and it gates stage 2, not stage 1 — so stage 0 may exit `2026-11-05` with it
recorded as *carried*, not discharged. See §11.3 for the ruling, and §3.4 for why #3089 already
enforces, fail-closed and scope-agnostically, the property this read was asking a human to supply.**
(a)-(c) discharge PEN-5063's pre-flight requirement; they do not discharge §3.4.
