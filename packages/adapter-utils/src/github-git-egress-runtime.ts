// PEN-3156: process wrapper for the `git` egress door.
//
// SCOPE — this is an ACCIDENTAL-DISCLOSURE guard. It is not a tamper-resistant
// boundary and must not be described as one. Wrapper, hook and scanner are now
// root-owned or read-only to the agent (PEN-3713, BLO-32734), so the guard is
// no longer trivially rewritable — but it still stops a mistake and does not
// stop a decision, because the account it guards may run the real `git` and may
// read the credential that authenticates the push. Enforcement that holds
// against a deliberate bypass does not exist yet; it is tracked as PEN-3183 and
// that, not this file, is the control to cite when asking whether an agent can
// publish a credential on purpose. The decision on where that enforcement will
// live is recorded in `docs/security/PEN-3183-git-egress-enforcement-boundary-decision.md`.
// The reasoning is under THREAT MODEL below. Read it before extending,
// renaming, or relying on any of this.
//
// Two modes, one module, because they must agree about what a push is:
//
//   wrapper   node github-git-egress-runtime.js <git> <argv...>
//             Classifies argv. On a push it closes the hook bypass and points
//             git at the hooks directory below, then execs the real git.
//
//   hook      node github-git-egress-runtime.js --pre-push-hook <remote> <url>
//             Runs as git's pre-push hook. Reads the ref updates git computes on
//             stdin, scans what they would publish, and exits non-zero — which
//             is what aborts the push — naming the commit to amend.
//
// Why a hook rather than scanning in the wrapper: git already resolves
// refspecs, `push.default`, and tracking config to decide what it is about to
// send, and hands that result to the hook as exact `<local sha> <remote sha>`
// pairs. Re-deriving it in the wrapper would mean a second implementation of
// those rules that could disagree with the push actually taking place, and
// disagreeing in the permissive direction is a silent hole.
//
// Why the wrapper is still needed: a hook alone is bypassable with
// `--no-verify`, and `core.hooksPath` has to be injected by something. The
// wrapper is what `git` resolves to on PATH, so it is on the path every
// ordinary invocation takes.
//
// THREAT MODEL — read this before extending the guard, because it bounds what
// any change here can achieve.
//
// What this defends against is an agent that discloses WITHOUT INTENDING TO.
// That is the exposure this control descends from: PEN-2526 was an environment
// dump interpolated into prose by an agent doing its job. Against that, a guard
// on the path the agent actually takes is effective, and every refusal above
// earns its place.
//
// What it does NOT defend against is an agent that sets out to defeat it.
// PEN-3183 enumerated four bypasses measured 2026-09-11. Three have since been
// closed; re-measured in a live agent pod 2026-10-28:
//
//   - CLOSED (PEN-3713) `/opt/paperclip-bundled-adapters`, which holds THIS
//     FILE as compiled JavaScript, is now `root root` and the scanner is 0644
//     root-owned. The scanner is no longer writable by the account it scans.
//   - CLOSED (PEN-3713) The wrappers moved to `/usr/local/libexec/paperclip/bin`,
//     root-owned and FIRST on PATH, ahead of both `/usr/bin` and the PVC
//     directories. `deploy/helm/paperclip/tests/agent-egress-path.test.mjs`
//     holds that ordering.
//   - CLOSED (PEN-4932) This module runs the hook baked into the image at
//     `BAKED_HOOKS_DIR`, `root:root` 0755, so uid 1000 cannot rewrite it
//     whatever the data mount scope. The copy the Helm chart seeds on the data
//     volume is owned by uid 1000, but nothing here runs it. An agent image
//     from before this repoint (`adapterConfig.image` can pin one) still looks
//     on that path, where uid 1000 can rewrite the copy (broad mount) or supply
//     its own hook (narrowed Job, writable emptyDir).
//   - OPEN `/usr/bin/git` is mode 0755 and directly executable. Nothing routes
//     it through this wrapper; the wrapper is reached via PATH, which the
//     caller chooses. No file needs to be written to take that path — and the
//     real git AUTHENTICATES ITSELF: `Dockerfile.runtime:82-83` writes a system
//     credential helper into /etc/gitconfig
//     (`credential.https://github.com.helper = !/usr/bin/gh auth git-credential`),
//     which every git in the pod loads, and which resolves the token by way of
//     the `gh` wrapper. The push credential is also mounted 0444 and readable
//     here, but that is the harder of the two routes and not the one that
//     matters: a bare `/usr/bin/git push` from uid 1000 publishes unscanned and
//     authenticated with no credential handling by the caller at all. That is
//     what makes this one a publish path rather than a nuisance.
//
//     Note the consequence for the ACCIDENTAL case above, which is this file's
//     actual threat: because no intent is required, any caller that execs git
//     by ABSOLUTE PATH rather than resolving it on PATH is outside this guard
//     while still being authenticated. How much of that exists was measured on
//     2026-10-29 (PEN-4986), and it is NOT zero. The sixth window -- an
//     Engineer pod running the repository's own test suite -- counted 28
//     invocations that reached a real git binary without transiting this
//     wrapper. ⛔ That is PEN-3183 §7.2 trigger 4, so the residual acceptance
//     is ENDED as of 2026-10-29 rather than running to 2027-01-31. The five
//     earlier windows returned zero; the sixth was the first to run a
//     build/test workload, which is the axis that mattered.
//
//     The mechanism is a CLASS, not a site: first-party test code spawns a
//     child with PATH narrowed to `${bin}:/usr/bin:/bin` so a stub binary is
//     the only candidate, which leaves this wrapper's directory out BY
//     CONSTRUCTION -- so every `git` that child runs reaches the real binary
//     directly. Any test or tool that builds its own PATH gets an unwrapped
//     git for free. The known site is cross-repo (penstock-llm-proxy-core),
//     so a paperclip-only sweep reports it clean. Tracked as PEN-5012. The 28
//     invocations were themselves harmless -- `rev-parse` and `maintenance`
//     against remoteless scratch repos -- but trigger 4 is a count test, not a
//     harm test, and the mechanism is the finding. An image- and harness-wide
//     census separately found no such exec site in the first-party image,
//     which is exactly why this class was invisible to the static half.
//
//     "A real git binary" is TWO of them. The image ships /usr/bin/git and
//     /usr/lib/git-core/git as separate inodes holding byte-identical copies;
//     neither is a symlink to the other, so an exec of either skips this
//     wrapper and is authenticated the same way. The measurement watches both,
//     by content identity rather than by path. Note that git PREPENDS its
//     exec-path (/usr/lib/git-core) to PATH for every process it spawns, so
//     inside a hook or an alias expansion a bare `git` resolves to the second
//     copy, not to this wrapper -- such a child still inherits the helper via
//     GIT_CONFIG_PARAMETERS, so it escapes the GUARD rather than the
//     credential. github-git-egress-shim.ts refuses `!`-shell aliases for
//     exactly that reason.
//
//     None of that narrows the bypass above, which stays OPEN for a deliberate
//     caller. What the 28 establish is the ACCIDENTAL case: it is now measured
//     as uncovered rather than assumed rare. The evidence is six windows across
//     four agents, five pods and four image tags -- point measurements, not a
//     standing detector; nothing reports it if the surface changes, so re-take
//     it when the egress-relevant surface changes. See §7.1 of the decision
//     record and docs/security/PEN-4986-absolute-path-git-runtime-measurement.md.
//
// The surviving bypass is not a file-ownership problem and cannot be closed by
// one. The agent and this wrapper are the SAME principal: one container, uid
// 1000, `allowPrivilegeEscalation: false`, all capabilities dropped. Any binary
// this wrapper may execute, the agent may execute directly. So do not add
// integrity checks between wrapper, hook and scanner — that is one principal
// verifying itself; it asserts a boundary that does not exist and reads to the
// next person as though tamper-resistance had been established. Do not reach
// for a setuid helper either: the controls that forbid it are correct, and
// relaxing them to buy a guard is a strictly negative trade.
//
// Making this door hold against a deliberate bypass is a different change in a
// different place, and PEN-3183 has now decided where: enforcement moves
// CREDENTIAL-SIDE. The credential is the one choke point common to all three
// doors (git, `gh`, MCP), which are otherwise each reached through caller-chosen
// PATH and each carry this same bypass. Held in a separate container at a uid
// that is not 1000, performing the publish rather than emitting the token, it
// turns this bypass from "publishes unscanned" into "fails to authenticate".
// ⛔ A credential helper that scans and then hands the token to uid 1000 is NOT
// that boundary — the agent can call the helper itself and skip the scan.
// The decision, the declined alternatives, and the dated acceptance of the
// residual until it ships are in
// `docs/security/PEN-3183-git-egress-enforcement-boundary-decision.md`. It is
// named rather than gestured at on purpose: "filed separately" is a promise a
// reader cannot check, and an uncheckable promise is how a documented limit
// quietly becomes a forgotten one. A control that looks tamper-proof and is not
// is worse than one whose limits are written down and tracked.

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BAKED_HOOKS_DIR, DEFAULT_HOOKS_DIR } from "./github-git-hooks-path.js";

import { brokerSocketPath, runPublishBrokerClient } from "./github-publish-broker-client.js";

import {
  ALIAS_HOP_LIMIT,
  classifyGitInvocation,
  formatRefusal,
  formatScanFailure,
  gitGlobalOptions,
  parsePrePushInput,
  scanPrePushUpdates,
  type GitAliasBypass,
  type GitForcePush,
  type GitPublishVerb,
  type GitReader,
} from "./github-git-egress-shim.js";
import { scrubGitHubEgressText } from "./github-egress-scrub.js";

/**
 * Where the Helm seed writes the pre-push hook.
 *
 * Re-exported from `github-git-hooks-path.ts` rather than declared here: the
 * Job manifest and the per-Job preflight need the same path, and that module
 * is importable from the server (this one is not — see its header, and the
 * entry block at the bottom of this file).
 */
export { BAKED_HOOKS_DIR, DEFAULT_HOOKS_DIR };

/** The real git, for the hook's own read-only queries. */
export const DEFAULT_GIT_BINARY = "/usr/bin/git";

/**
 * The hooks directory the deployed entrypoint uses.
 *
 * `BAKED_HOOKS_DIR`, not `DEFAULT_HOOKS_DIR`, as of PEN-4932: the image copy,
 * not the seeded copy on the data volume. This module re-exports both, which
 * makes them easy to confuse at a call site; they are different paths, and
 * only this one travels with this file. Repointing here is atomic — the
 * hook and this code are copied in the same Docker build — whereas the volume
 * and the image roll on independent cadences, which is what made the old
 * arrangement a join between two planes rather than a property of one artifact.
 *
 * Takes no arguments, and reads no environment, on purpose. These were once
 * `env`-backed overrides defaulting to the constants, which is an escape hatch
 * in a boundary whose whole job is to be unavoidable: the environment here is
 * agent-controlled, so a publish run with
 * `PAPERCLIP_GIT_EGRESS_HOOKS_DIR=/tmp/empty` aimed `core.hooksPath` at a
 * directory with no hook and proceeded unscanned. The sibling
 * `PAPERCLIP_GIT_EGRESS_GIT` was worse: it aimed the hook's own reader at a
 * binary of the caller's choosing, so a fake git reporting clean output
 * cleared the scan.
 *
 * The test seam that justified them is still there and is strictly better —
 * `runGitEgressRuntime` takes `hooksDir` and `runPrePushHook` takes `runGit` as
 * parameters, so tests inject directly instead of through ambient state.
 */
export function hooksDirectory(): string {
  return BAKED_HOOKS_DIR;
}

/** The git binary the deployed entrypoint reads with. See `hooksDirectory`. */
export function gitBinary(): string {
  return DEFAULT_GIT_BINARY;
}

export class GitEgressRuntimeError extends Error {
  constructor(
    message: string,
    readonly exitCode = 64,
  ) {
    super(message);
    this.name = "GitEgressRuntimeError";
  }
}

/**
 * Is SOME executable `pre-push` present at `hooksDir`?
 *
 * Named for what it can observe, not for what the caller wishes it meant. It
 * was `prePushHookInstalled`, and "installed" read at the call site as "the
 * guard is in place" — which is precisely the claim this cannot support and
 * the misreading the threat model exists to prevent. An executable
 * pass-through named `pre-push` satisfies it exactly as well as this scanner
 * does.
 *
 * Pointing `core.hooksPath` at a directory that holds no executable `pre-push`
 * is not an error to git — it runs no hook and the push proceeds. That is the
 * one failure mode this whole door cannot tolerate, and it is silent: nothing
 * in the output distinguishes "scanned and clean" from "never scanned".
 *
 * The hazard it covers changed shape in PEN-4932 and did not go away. It used
 * to be a DIVERGENCE: the runtime hardcoded `/paperclip` while the seed wrote
 * to `{{ .Values.persistence.mountPath }}`, equal in every values file today,
 * so a deployment that relocated the PVC would publish unscanned. The runtime
 * now reads `BAKED_HOOKS_DIR`, which is not on the data volume and not
 * operator-configurable, so that particular divergence is gone. What replaces
 * it is an ARTIFACT hazard: an agent image built before the hook was baked, or
 * one whose `COPY --from=server` silently produced an empty directory, has a
 * runtime pointed at a path with nothing in it. Checking turns either into a
 * refusal that names the missing file.
 *
 * This is a DEPLOYMENT check, not a tamper check, and the distinction is worth
 * keeping straight: it establishes that a hook is present and executable, not
 * that the hook is this scanner. It cannot establish the latter, and a content
 * or ownership check bolted on beside it would not either.
 *
 * What PEN-4932 did change is the premise that used to make that limit total.
 * The SEEDED copy is written by a `runAsNonRoot: true, runAsUser: 1000` init
 * container, so it is owned by the uid the agent runs as and the seed has no
 * way to write a file the agent could not rewrite. The BAKED copy this now
 * reads is `root:root 0755` in the image. Measured in a live agent pod on
 * 2026-10-29, the rest of that chain is root-owned too: the wrapper at
 * `/usr/local/libexec/paperclip/bin/git`, that directory sitting FIRST on
 * PATH (PEN-4682), and this file under `/opt/paperclip-bundled-adapters`.
 *
 * That is a real improvement and it is still not a tamper check. It bounds
 * one route — rewriting the file the guard runs — and says nothing about the
 * others. Do not promote this function's verdict on the strength of it; see
 * the threat model at the top of this file.
 */
function prePushHookPresent(hooksDir: string): boolean {
  try {
    accessSync(path.join(hooksDir, "pre-push"), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the argv the real git is invoked with.
 *
 * `core.hooksPath` is injected on every command (BLO-69925), so a push run by
 * a program git starts is checked too. The baked hooks directory holds a hook for
 * each client-side hook name that hands over to the repository's own hook, so the
 * repository's pre-commit and commit-msg still run. Every git process started
 * inherits the setting, including ones in unrelated repositories, which reach their
 * own hooks through the same handover.
 *
 * Placement is a security property, not a style choice. Git takes the LAST `-c`
 * given for a key, so injecting at the FRONT lets a caller-supplied
 * `git -c core.hooksPath=/tmp/empty push` override the guard and skip the
 * scanner entirely. The guard therefore goes immediately before the subcommand,
 * after every global option the caller passed, where it is the last value git
 * sees. Measured against git 2.47.3: from that position it also beats
 * `--config-env=core.hooksPath=...`, the case-folded `CORE.HOOKSPATH` spelling,
 * a repository's own `core.hooksPath` config, and `GIT_CONFIG_KEY_*` in the
 * environment.
 */
/**
 * The refusal for an alias-carried bypass.
 *
 * Extracted because it is thrown from two places in {@link buildGitArgv} — once
 * ahead of the not-a-push early return and once after it — and the two must not
 * drift into saying different things about the same finding.
 */
function aliasBypassRefusal(bypass: GitAliasBypass): GitEgressRuntimeError {
  const { alias, expansion, reason, chain } = bypass;

  // Worded separately because this one asserts no bypass: the chain outran the
  // resolver, so what it reaches is simply unknown. Telling the author it
  // "expands to a push that ..." would be a claim the guard cannot make.
  if (reason === "alias-depth") {
    const shown = (chain ?? [alias]).join("` → `");
    return new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to run \`${alias}\` — it is an alias chain deeper than ${ALIAS_HOP_LIMIT} hops (\`${shown}\` → \`${expansion}\`), so this guard stopped resolving before reaching the command git would actually run, and cannot tell whether it publishes. Resolution is bounded on purpose: the config defining the chain is writable from here, so an unbounded walk would be a denial of service. Invoke the underlying command directly, or flatten the alias so it resolves within ${ALIAS_HOP_LIMIT} hops.`,
    );
  }

  if (reason === "subsection") {
    return new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to run \`${alias}\` — it is defined with a subsection spelling, \`[alias "${alias}"] command\` or \`[alias ""] ${alias}\` (\`${expansion}\`), which this guard does not resolve. Run the underlying command directly, or define it only as \`alias.${alias}\`.`,
    );
  }

  const what =
    reason === "no-verify"
      ? "skips the pre-push hook with --no-verify"
      : reason === "hooks-path"
        ? "points core.hooksPath somewhere else, or includes a config file that could"
        : "cannot be parsed the way git parses an alias (unterminated quote), so it cannot be checked for a bypass";
  return new GitEgressRuntimeError(
    `paperclip-github-egress: refusing to publish — the alias \`${alias}\` expands to a push that ${what} (\`${expansion}\`), which would bypass the check for credential-shaped material. Invoke the push directly instead of through the alias, or redefine the alias without it.`,
  );
}

/**
 * The refusal for a verb that is not `push` and not cleared as non-publishing.
 *
 * The two wordings differ because the remedies differ. For a verb known to
 * publish there is nothing to add to an allowlist and the author needs to hear
 * that the `push` subcommand is the guarded way. For an unrecognised one the
 * refusal is a conservative default that an operator may legitimately want to
 * relax, so it names the constant to edit — otherwise the natural fix is to
 * reach around the wrapper, which is strictly worse than widening the list on
 * purpose.
 */
function publishVerbRefusal(publishVerb: GitPublishVerb): GitEgressRuntimeError {
  const { verb, known, alias, chain } = publishVerb;
  const via = alias
    ? ` It was reached through the alias \`${alias}\` (\`${(chain ?? [alias]).join("` → `")}\`), so the definition is where the fix goes.`
    : "";

  // Partially admitted, so neither generic wording fits: "add it to
  // NON_PUBLISHING_GIT_VERBS" is the widening that reopens the `subtree` hole,
  // and "use \`push\`" is no advice for \`submodule update\`.
  if (verb === "submodule") {
    return new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to run \`git submodule\` — only \`git submodule status\` passes this guard (isReadOnlySubmoduleInvocation in github-git-egress-shim.ts). Its other forms can publish without the pre-push hook: \`foreach\` runs an arbitrary command and \`update\` runs a configured \`!\` update command, both with git's exec-path ahead of PATH, so a push run inside them reaches the real binary instead of this wrapper. Do NOT add \`submodule\` to NON_PUBLISHING_GIT_VERBS — that reopens the hole \`subtree\` is held back for. Initialising or updating submodules is an attended operator step: run it with /usr/bin/git directly.${via}`,
    );
  }

  if (known) {
    return new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to run \`git ${verb}\` — it publishes to a remote but does NOT run the pre-push hook, so the check for credential-shaped material would never see the objects it sends. Measured against git 2.47.3: \`send-pack\` landed a new ref on the remote with the hook silent, and with this guard's own \`core.hooksPath\` present — injecting the hook does not help, because the command never reads it. Publish with the \`push\` subcommand, which is guarded.${via}`,
    );
  }

  return new GitEgressRuntimeError(
    `paperclip-github-egress: refusing to run \`git ${verb}\` — this guard passes through only verbs it knows cannot publish to a remote, and \`${verb}\` is not one of them. Unrecognised is refused rather than allowed because the plumbing verbs that publish (\`send-pack\`, \`http-push\`) do so WITHOUT running the pre-push hook, so letting an unknown verb through is a silent hole rather than a noisy one. If \`${verb}\` cannot publish, add it to NON_PUBLISHING_GIT_VERBS in github-git-egress-shim.ts; if it can, use the \`push\` subcommand instead.${via}`,
  );
}

/**
 * Add `--signoff` to a `git commit`, so every agent commit carries a DCO
 * `Signed-off-by:` trailer (BLO-42063).
 *
 * `magma` and `frr` gate merges on a DCO check that reads each commit's own
 * message and requires a `Signed-off-by:` matching that commit's author or
 * committer. There is no remediation-commit path: one unsigned commit blocks the
 * PR until the branch is rewritten and force-pushed, which is why a trailer the
 * agent has to remember is the wrong mechanism. Measured on `magma#2289`, 14 of
 * 15 commits by one agent carried it and one did not.
 *
 * `--signoff` takes its identity from the COMMITTER, which for an agent run is
 * the `GIT_COMMITTER_NAME`/`GIT_COMMITTER_EMAIL` overlay
 * (`git-checkout-identity.ts`) — the same values git stamps on the commit. The
 * match the gate asks for is therefore structural rather than something that can
 * drift.
 *
 * Injected ONLY in a repository that ships its own DCO gate — a workflow under
 * `.github/workflows/` whose file name contains `dco` (magma's `dco-check.yml`).
 * Global injection (paperclip#2461) certified the DCO on code headed for
 * third-party upstreams, which agents must not do: `Blockcast/moqtail`, a fork
 * of `moqtail/moqtail`, received two sign-offs the agent never typed
 * (BLO-40682). Reading the gate from the checkout rather than from a repo-name
 * allowlist means a repo that adds a DCO workflow is covered with no change
 * here, and the decision is made by the same file the gate runs from.
 *
 * Placement is AFTER the subcommand, unlike the `core.hooksPath` injection
 * below: `--signoff` is a `commit` option, not a global one. It goes first among
 * the caller's own `commit` arguments so an explicit `--no-signoff` later in
 * argv still wins, and ahead of any `--` so it cannot be read as a pathspec.
 *
 * Duplicates are git's problem and it handles them: measured against git 2.47.3,
 * `--signoff` is a no-op when the same trailer is already last, so an agent that
 * also writes the line by hand gets one. A non-final identical trailer is
 * repeated, which is cosmetic — the gate passes on any matching sign-off.
 *
 * Scoped to `commit`. `revert` and `cherry-pick` also create commits and also
 * take `--signoff`; neither has been measured failing the gate, so neither is
 * swept in here.
 *
 * An aliased commit is signed by handing git the expanded command: after the
 * typed `cm` of `alias.cm=commit -m`, the flag would become the message.
 */
/** Does the checkout at `toplevel` carry a DCO gate workflow? See {@link withSignoff}. */
export function repoGatesOnDco(toplevel: string): boolean {
  try {
    return readdirSync(path.join(toplevel, ".github", "workflows")).some((name) => /dco/i.test(name));
  } catch {
    return false;
  }
}

function withSignoff(argv: readonly string[], verbIndex: number): string[] {
  const at = verbIndex + 1;
  return [...argv.slice(0, at), "--signoff", ...argv.slice(at)];
}

/**
 * The refusal for a blind force push (PEN-4869).
 *
 * Worded per shape because the remedies genuinely differ — `--mirror` has no
 * lease form at all — and every wording carries the exact commands, including
 * how to obtain the expected sha. An author who has just been refused mid-push
 * should not have to go and read the lease syntax; that is the gap prose at
 * `skills/paperclip/SKILL.md` already failed to close.
 *
 * Read `classifyForcePush` in github-git-egress-shim.ts before changing any
 * of this. Two things there
 * are easy to misread from here: this does NOT prevent two runs pushing to one
 * branch (it prevents the destructive recovery, which was the unbounded half of
 * PEN-4764), and it is an accident guard rather than enforcement, because the
 * agent can go around it like the rest of this door — PEN-3183
 * is the row that moves enforcement off the agent's machine.
 */
function forcePushRefusal(forcePush: GitForcePush): GitEgressRuntimeError {
  const { reason, token } = forcePush;

  // The expectation has to be the sha this clone last PUBLISHED, and the
  // remote-tracking ref's REFLOG is the only source that means exactly that: a
  // push writes an `update by push` entry, a fetch writes a different one, so
  // the newest `update by push` is our own publication and nothing else.
  //
  // What this replaced was `git fetch origin` then `git rev-parse
  // origin/<branch>` — the tracking ref's CURRENT value, which is the very
  // thing the lease is checked against, read one command earlier. It therefore
  // equalled that ref by construction and the lease could never refuse. That is
  // the `bare-lease` hazard described below wearing the accepted shape, and the
  // same defect PEN-5807 removed from the two CI remedy texts; `ls-remote` and
  // `@{u}` are that current value too, so neither is a way out. `@{u}` also
  // dies with `fatal: no upstream configured` on a worktree that pushed via
  // `git push origin HEAD:<branch>`, the common agent shape, whereas the reflog
  // needs no upstream — hence the rendered fallback on the second line rather
  // than a comment nobody reading a refusal would see.
  //
  // The no-reflog fallback is the branch that actually gets read (PEN-5947).
  // `git clone` writes no `update by push` entry, agent runs get fresh per-run
  // clones, and the previous run's terminal output is long gone — so on this
  // fleet the fallback is the COMMON case, not the edge one, and whatever it
  // names is what most refused authors will actually do. It used to say only
  // "use the sha your last push printed", which names nothing reachable once
  // that output is gone; the easiest thing left to reach for is a live read of
  // the branch, i.e. the defect above, arrived at by following the remedy.
  //
  // So the fallback names the axis rather than a tool: a source is safe when it
  // was RECORDED AT PUSH TIME, and that is the whole of it. A sha captured then
  // — by the push's own output, by the PR/issue the push updated, by a review
  // of that push — predates any later push and so can disagree with the branch,
  // which is exactly what a lease needs. A richer API is not the property:
  // `gh pr view --json headRefOid` returns the branch's current head, the same
  // value as `ls-remote`, and naming it here would reintroduce the defect in a
  // shape that LOOKS fixed — worse than weak wording, because it reads as
  // authoritative. No live-read spelling appears in the rendered text for that
  // reason; the test pins their absence, where a refused author will not meet
  // them.
  //
  // Two of those sources — the head the PR or issue captured, and a review's
  // `Reviewed head:` — record A push, not necessarily YOURS (PEN-6014). If a
  // co-author pushed after you, the newest such record is THEIR sha, and the
  // comparison on the next line cannot catch it: their sha IS the branch head,
  // so the compare agrees, the STOP never fires, and the lease passes and
  // destroys their commit — the exact contention the lease exists to stop,
  // walked through with every check passing. Note the failure DIRECTION,
  // because it is why both axes are stated and neither replaces the other: a
  // stale source fails INERT (a lease that can never refuse), someone else's
  // fails WRONG (a lease that refuses in the safe cases and passes in the
  // dangerous one). PEN-5807 removed this same hazard from the sibling
  // `PUSH_REMEDY` text by saying what to look for; this says whose.
  //
  // `ls-remote` stays on the far side of the comparison: disagreeing with the
  // reflog means a co-author pushed, which is the one case worth stopping for,
  // and is exactly the case the `contention` paragraph below is written for.
  const lease = [
    "    git reflog show origin/<branch>   # newest `update by push` = <expected-sha>, the sha YOU last pushed",
    "                                      #   no entry? a fresh clone has none — the usual agent case. Then",
    "                                      #   <expected-sha> is a sha RECORDED WHEN YOU PUSHED: what the push",
    "                                      #   printed, the head the PR or issue captured from it, a review's",
    "                                      #   `Reviewed head:`. Take the newest such record OF YOUR OWN PUSH:",
    "                                      #   a later record may be a CO-AUTHOR's, and theirs already matches",
    "                                      #   the branch, so the compare below agrees and the lease destroys",
    "                                      #   their commit. The axis is WHEN the value was captured and WHOSE",
    "                                      #   push it records — not which tool read it; anything read off the",
    "                                      #   branch now is the head the lease is compared against, so it can",
    "                                      #   never refuse.",
    "    git ls-remote origin refs/heads/<branch>   # still <expected-sha>? if not, a co-author pushed — STOP",
    // paperclip:allow-git-push: remediation text shown to the author, not an invocation
    "    git push --force-with-lease=refs/heads/<branch>:<expected-sha> origin <branch>",
  ].join("\n");

  // Not "the remote may have moved" — on the measured incident it HAD, and the
  // commit the force would have destroyed was the better fix. The author needs
  // to know the rejection is information, not an obstacle.
  const contention =
    "If that is refused, the remote moved under you: another run pushed to this branch. That is contention, not something to force past — `git fetch origin && git log origin/<branch>` names the commit that would have been destroyed. Compare it with yours before deciding which survives.";

  if (reason === "mirror") {
    return new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to publish — \`${token}\` mirrors the local refs onto the remote, which force-updates EVERY ref and deletes any the local repository does not have. There is no lease form of it, so there is nothing to narrow: push the refs you mean, one refspec at a time, with an explicit lease.\n\n${lease}\n\nA genuine whole-repository mirror — seeding a new remote from an old one, say — is an attended operator step, not agent work: run it with /usr/bin/git directly, the way an uninitialised submodule is repaired.\n\n${contention}`,
    );
  }

  if (reason === "bare-lease") {
    return new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to publish — \`${token}\` is a lease with no expected sha, which does not protect what it looks like it protects. The expectation is taken from the remote-tracking ref, and any \`git fetch\` in this run advances that ref to whatever another run just pushed; the lease then passes and overwrites the commit it was meant to guard. Name the sha you actually compared against.\n\n${lease}\n\n${contention}`,
    );
  }

  const what =
    reason === "plus-refspec"
      ? `the refspec \`${token}\` is force-prefixed — a leading \`+\` force-updates the ref exactly as \`--force\` does, with no \`--force\` token in the command`
      : `\`${token}\` is a blind force push`;

  return new GitEgressRuntimeError(
    `paperclip-github-egress: refusing to publish — ${what}, which overwrites the remote branch whatever is on it and can permanently destroy commits that are not in this checkout. PEN-4764 measured two runs of one seat racing a push to one branch; the force was the obvious unsticking move and would have destroyed the better of the two fixes, unrecoverably. Re-run with an explicit lease, which refuses instead of overwriting when the remote has moved:\n\n${lease}\n\n${contention}`,
  );
}

export function buildGitArgv(
  argv: readonly string[],
  options: {
    hooksDir: string;
    resolveAlias?: (name: string) => string | null;
    gitCommandKind?: (name: string) => "builtin" | "program" | null;
    env?: NodeJS.ProcessEnv;
    /** Seam for the fs check; the default is the real one. */
    hookPresent?: (hooksDir: string) => boolean;
    /** Does the target repository gate merges on DCO? Absent means no. */
    requiresSignoff?: () => boolean;
  },
): string[] {
  const classification = classifyGitInvocation(
    argv,
    options.resolveAlias,
    options.env ?? {},
    options.gitCommandKind,
  );

  // Checked ahead of the not-a-push early return, deliberately. A shell alias
  // cannot be classified as a push or not — its expansion is arbitrary shell —
  // and it is the one form that escapes this guard entirely, because git
  // prepends its exec-path (which ships a complete `git`) to PATH for the shell
  // it spawns. So a bare `git push` inside the expansion reaches the real git
  // without passing through this wrapper or the hook.
  if (classification.shellAlias) {
    const { alias, expansion } = classification.shellAlias;
    throw new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to run the shell alias \`${alias}\` (\`${expansion}\`). A \`!\` alias runs arbitrary shell, and git puts its own exec-path ahead of PATH for it, so a \`push\` inside the expansion would reach git directly and skip the check for credential-shaped material. Run the underlying commands directly instead of through the alias.`,
    );
  }

  // Checked ahead of the not-a-push early return, for the same reason the shell
  // alias above is. `classifyGitInvocation` keeps a bypass with no push attached
  // ONLY for the two reasons that exist because "is this a push?" is itself the
  // question that went unanswered — `unquotable` and `alias-depth` — and it
  // documents at length why neither may be gated on `isPush`. Letting the early
  // return below discard them defeats that one layer up, silently: the shim
  // reports the refusal and the wrapper drops it.
  //
  // Measured against git 2.47.3 with `alias.a1=a2 … alias.a5=push`: the early
  // return handed argv straight to git, which expanded the whole chain and
  // pushed `refs/heads/deep5` to the remote with no hook. The unit test on
  // `classifyGitInvocation` passed throughout — it asserts the bypass is
  // REPORTED, which it was. Only driving the wrapper end to end showed it being
  // thrown away.
  //
  // The push-carried reasons are deliberately NOT handled here; they fall
  // through to the block below so the argv-level `--no-verify` and
  // `core.hooksPath` refusals keep winning the message on a real push.
  if (
    classification.aliasBypass &&
    (classification.aliasBypass.reason === "unquotable" ||
      classification.aliasBypass.reason === "alias-depth" ||
      classification.aliasBypass.reason === "subsection")
  ) {
    throw aliasBypassRefusal(classification.aliasBypass);
  }

  // Ahead of the not-a-push early return, for the same reason as the two
  // blocks above: this is set precisely WHEN the invocation is not a `push`,
  // so letting the early return run first would discard every one of them.
  //
  // Refusal, not guarding. Adding these verbs to the push classification so
  // `core.hooksPath` is injected does nothing — `send-pack` does not consult
  // the pre-push hook at all, measured against git 2.47.3 with this guard's
  // own `-c` present: the ref landed and the hook never ran. There is no hook
  // to make fire, so the only enforcement available is to not run the command.
  if (classification.publishVerb) {
    throw publishVerbRefusal(classification.publishVerb);
  }

  // BLO-51647: `git worktree prune` is repo-global and decides "stale" by
  // whether each worktree directory exists. An isolation pod mounts only the
  // shared `.git` and its own worktree, so every other run's live worktree reads
  // as missing and the prune deregisters it (locked entries survive, the rest
  // do not). That cannot be made safe from inside the pod, so refuse it; a
  // dry run deletes nothing and stays allowed.
  const { expandedArgv, verbIndex } = classification;
  const verb = expandedArgv[verbIndex];
  if (verb === "worktree" && expandedArgv[verbIndex + 1] === "prune") {
    // `--dry-run` is a negatable bool and the last value wins, so
    // `-n --no-dry-run` really prunes; scan in order rather than test membership.
    let dryRun = false;
    for (const arg of expandedArgv.slice(verbIndex + 2)) {
      if (arg === "-n" || arg === "--dry-run") dryRun = true;
      else if (arg === "--no-dry-run") dryRun = false;
    }
    if (!dryRun) {
      throw new GitEgressRuntimeError(
        "paperclip-github-egress: refusing to run `git worktree prune`. It deregisters every worktree whose directory this container cannot see, and an isolated run sees only its own -- so it removes other runs' live worktrees from the shared repository. Use `git worktree remove <path>` for a specific worktree you own; `git worktree prune --dry-run` is allowed.",
      );
    }
  }

  // Ahead of the command-running verbs: git ignores an alias named `commit`, so
  // one pointing at such a verb must not cost the signoff or the commit hooks.
  // The other way round, an alias named like such a verb keeps the guard hooks:
  // git may run the verb itself, whatever the alias says.
  const typedCommit = classification.subcommand === "commit";
  if (typedCommit || (verb === "commit" && !classification.runsCommands)) {
    // An alias's own `-c core.hooksPath` comes after the injected one and would win.
    const aliasHooks = classification.aliasBypass;
    if (!typedCommit && aliasHooks?.reason === "hooks-path") {
      throw new GitEgressRuntimeError(
        `paperclip-github-egress: refusing to run the alias \`${aliasHooks.alias}\` — it sets core.hooksPath or includes a config file that could (\`${aliasHooks.expansion}\`), which would replace the hook that checks publishes made by the commands git runs here. Run the underlying command directly, or redefine the alias without it.`,
      );
    }
    const signed = !options.requiresSignoff?.()
      ? [...argv]
      : typedCommit
        ? withSignoff(argv, classification.subcommandIndex)
        : withSignoff(expandedArgv, verbIndex);
    return withDelegatingHooks(signed, classification.subcommandIndex, options);
  }

  // Every other verb that publishes nothing gets the hooks directory too (BLO-69925):
  // git starts programs that config, attributes or the environment name (editors,
  // filters, textconv, ssh), and a `git push` inside one would otherwise run from git's
  // own exec-path with no wrapper. `core.hooksPath` is inherited by those children. The
  // directory's other hooks hand over to the repository's own, so nothing stops running.
  if (!classification.isPush) {
    const bypass = classification.aliasBypass;
    if (bypass?.reason === "hooks-path") {
      throw new GitEgressRuntimeError(
        `paperclip-github-egress: refusing to run the alias \`${bypass.alias}\` — it sets core.hooksPath or includes a config file that could (\`${bypass.expansion}\`), which would replace the hook that checks publishes made by the commands git runs here. Run the underlying command directly, or redefine the alias without it.`,
      );
    }
    // Help and version run no child, and have no subcommand to put the option before.
    if (!classification.subcommand || HELP_OR_VERSION.has(classification.subcommand)) return [...argv];
    return withDelegatingHooks([...argv], classification.subcommandIndex, options);
  }

  if (classification.hasNoVerify) {
    throw new GitEgressRuntimeError(
      "paperclip-github-egress: --no-verify is disabled on publish, because it skips the hook that checks whether the commits carry credential-shaped material. Re-run without it.",
    );
  }

  // Injecting last already wins over this, so the refusal is not what makes the
  // guard hold — it is here so a caller who asked for a different hooks
  // directory is told their request was rejected rather than silently dropped,
  // and so the control does not rest on ordering alone.
  if (classification.hooksPathOverride) {
    throw new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to publish — this invocation sets core.hooksPath itself (\`${classification.hooksPathOverride}\`), which would replace the hook that checks whether these commits carry credential-shaped material. Re-run the push without it.`,
    );
  }

  // An alias is the one case injection cannot win: git expands it AFTER the
  // command line, so a `-c core.hooksPath=` or `--no-verify` inside the
  // expansion is the last thing git sees no matter where the guard is placed.
  // Refusal is the only enforcement available here.
  if (classification.aliasBypass) {
    throw aliasBypassRefusal(classification.aliasBypass);
  }

  // After the bypass refusals, which are a different and more urgent family:
  // those say "you are trying to evade the scan", this says "this push
  // destroys work". Before the hook-presence check below, because this is a
  // caller error and that one is a deployment fault.
  //
  // Set only on a push, by construction — `classifyGitInvocation` does not even
  // ask otherwise. That is what keeps a wrong answer here to refusing a FORCE
  // push rather than any push, which is the bound PEN-4869 put on this change
  // after PEN-4518 took the whole fleet's egress down from this same door.
  if (classification.forcePush) {
    throw forcePushRefusal(classification.forcePush);
  }

  // Last, so the specific caller-error refusals above win the message. Placed
  // before the injection because injecting a hooks path with no hook in it is
  // indistinguishable, from the outside, from a push that was scanned.
  const hookPresent = options.hookPresent ?? prePushHookPresent;
  if (!hookPresent(options.hooksDir)) {
    throw new GitEgressRuntimeError(
      `paperclip-github-egress: refusing to publish — no executable pre-push hook at \`${path.join(options.hooksDir, "pre-push")}\`, so this push could not be checked for credential-shaped material. This is a deployment fault, not something to work around: the hook is baked into the agent image, so this pod is running an image that predates the bake or one whose copy of it is empty. Report it rather than pushing past it.`,
    );
  }

  return withGuardHooks(argv, classification.subcommandIndex, options.hooksDir);
}

/**
 * {@link withGuardHooks} for a command that is not a push. With no hook installed the
 * directory would only switch the repository's own hooks off, so it is left out; a push
 * refuses in that case, and the preflight reports the missing hook.
 */
const HELP_OR_VERSION: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-v"]);

function withDelegatingHooks(
  argv: string[],
  at: number,
  options: { hooksDir: string; hookPresent?: (hooksDir: string) => boolean },
): string[] {
  return (options.hookPresent ?? prePushHookPresent)(options.hooksDir)
    ? withGuardHooks(argv, at, options.hooksDir)
    : argv;
}

/**
 * Immediately before the subcommand: after the caller's global options, so this
 * is the last `core.hooksPath` git reads, and still ahead of the subcommand,
 * which is where git requires global options to sit.
 */
function withGuardHooks(argv: readonly string[], at: number, hooksDir: string): string[] {
  return [...argv.slice(0, at), "-c", `core.hooksPath=${hooksDir}`, ...argv.slice(at)];
}

// Covers these settings and replace refs, not a partial clone's lazy fetch.
const READ_CONFIG = [
  "log.showSignature=false",
  "core.fsmonitor=false",
  "diff.submodule=short",
  "log.showRoot=true",
].flatMap((assignment) => ["-c", assignment]);

/**
 * Environment for the reader: an allowlist, so no agent-set `GIT_*` variable
 * (GIT_DIR, GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_CONFIG_*,
 * GIT_NAMESPACE, ...) can change which objects `log`/`show` read. Grafts rewrite
 * parents the way replace refs do, and push sends the originals, so pin them off.
 */
export function readerEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(PATH|HOME|USERPROFILE|TMPDIR|TEMP|TMP|SYSTEMROOT|LANG|LC_[A-Z_]+)$/.test(key)) env[key] = value;
  }
  env.GIT_GRAFT_FILE = "/dev/null";
  return env;
}

/**
 * `gitDir` is the hook's own `GIT_DIR` (set for `git --git-dir=X push`), made absolute and
 * passed as an argument: `push` reads that repository, so the scan must too, and the env
 * allowlist above still keeps every other `GIT_*` variable out.
 */
export function makeGitReader(gitPath: string, cwd?: string, gitDir?: string): GitReader {
  const dirArgs = gitDir ? [`--git-dir=${path.resolve(cwd ?? process.cwd(), gitDir)}`] : [];
  return (args: string[]) => {
    // Push sends the original objects, so never read their replacements.
    const result = spawnSync(gitPath, [...dirArgs, "--no-replace-objects", ...READ_CONFIG, ...args], {
      cwd,
      env: readerEnv(process.env),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) return null;
    return result.stdout;
  };
}

/**
 * The part of `process.stdin` the hook reads, narrowed so a test can supply a
 * stand-in. `isTTY` is the field the refusal in {@link readStdin} turns on.
 */
export interface HookStdin {
  isTTY?: boolean;
  setEncoding(encoding: "utf8"): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
}

/**
 * Read the ref-update list git pipes to the pre-push hook.
 *
 * Takes the stream so the refusal below is reachable from a test without
 * allocating a pty; production passes `process.stdin`.
 */
export function readStdin(stream: HookStdin = process.stdin): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    // A TTY on stdin means git did not invoke this. Git always hands the
    // pre-push hook a pipe — measured against git 2.47.3, `isTTY` is false and
    // fd 0 is a FIFO on both a real push and an "Everything up-to-date" one.
    //
    // Resolving "" here was the fail-open: it is indistinguishable from the
    // empty ref list git legitimately sends for a no-op push, so
    // `runPrePushHook` returned 0 and the caller read "scanned and clean" from
    // a run that never had input to scan. Refuse instead — the guard cannot see
    // its input, and an unread ref update is an unscanned ref update.
    //
    // Note this rejects rather than waiting for `end`: a TTY never ends, so
    // waiting would hang the push instead of refusing it.
    if (stream.isTTY) {
      reject(new Error("pre-push hook stdin is a TTY; expected the ref-update pipe git supplies"));
      return;
    }
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buffer += chunk;
    });
    stream.on("end", () => resolve(buffer));
    // Reject rather than resolving the partial buffer. A truncation that lands
    // mid-line throws in `parsePrePushInput` and refuses, but one landing
    // exactly on a newline yields a SHORTER, well-formed update list — and
    // `runPrePushHook` reads a short list as "that is all this push contains"
    // and returns 0 for the ref updates that were dropped. The rejection
    // reaches `reportRuntimeError`, which sets a non-zero exit code, so the
    // push aborts: an unread ref update is an unscanned ref update, exactly as
    // an unreadable commit is an unscanned commit.
    stream.on("error", reject);
  });
}

/**
 * The pre-push hook. Exit 0 lets the push proceed; non-zero aborts it.
 *
 * Every remote is guarded, not only github.com. The material this refuses is
 * credential-shaped wherever it lands, and scoping the check by remote URL would
 * turn `git remote add` into the bypass.
 *
 * The scan is wrapped so that ANY failure aborts the push. A guard whose error
 * path is "allow" is not a guard: a git read that fails, a buffer that
 * overflows on a large diff, or an unanticipated throw would each otherwise
 * publish the commits unscanned, and the larger the push the likelier that gets.
 */
export async function runPrePushHook(options: {
  input: string;
  runGit: GitReader;
  stderr?: (message: string) => void;
}): Promise<number> {
  const write = options.stderr ?? ((message: string) => process.stderr.write(`${message}\n`));

  let findings;
  try {
    // Inside the try: parsing the hook's stdin is part of deciding what this
    // push publishes, so a throw from it must refuse like any other unknown
    // verdict rather than escaping the guard's own error path.
    const updates = parsePrePushInput(options.input);
    // An empty update list is a PASS, and must stay one. Git runs the pre-push
    // hook with genuinely empty stdin on an "Everything up-to-date" push —
    // measured against git 2.47.3, hook invoked, zero bytes on the pipe — so
    // refusing here would fail every no-op push.
    //
    // What makes that safe is that the one way to arrive here WITHOUT git
    // having said "nothing to push" is now closed upstream: `readStdin` refuses
    // a TTY rather than resolving "", so "git sent an empty list" and "this was
    // never invoked by git" are no longer the same value.
    if (updates.length === 0) return 0;
    findings = scanPrePushUpdates(updates, options.runGit);
  } catch (error) {
    // Deliberately catching everything, not just GitEgressScanError. An
    // unexpected throw is exactly the case where the scanner's verdict is
    // unknown, which must refuse rather than pass.
    write(formatScanFailure(error));
    return 1;
  }

  if (findings.length === 0) return 0;

  write(formatRefusal(findings));
  return 1;
}

/**
 * After the scan passes, the repository's own pre-push hook, through the baked
 * `paperclip-delegate` (it resolves the repository's hooks directory). Git gave the
 * hook its stdin once and the scan has read it, so it is handed on from here.
 */
export function runRepositoryPrePush(input: string, args: string[], hooksDir = hooksDirectory()): number {
  const delegate = path.join(hooksDir, "paperclip-delegate");
  // Absent only where the hooks directory is not the baked one (an older image); the scan has passed.
  if (!existsSync(delegate)) {
    process.stderr.write("paperclip-github-egress: paperclip-delegate is missing; the repository's own pre-push hook was not run.\n");
    return 0;
  }
  const result = spawnSync(delegate, ["pre-push", ...args], {
    input,
    stdio: ["pipe", "inherit", "inherit"],
  });
  // A hook that cannot be started must refuse, as an unknown verdict does.
  return result.error ? 1 : (result.status ?? 1);
}

export function runGitEgressRuntime(options: {
  target: string;
  argv: string[];
  hooksDir: string;
  env?: NodeJS.ProcessEnv;
  hookPresent?: (hooksDir: string) => boolean;
}): Promise<number> {
  const env = options.env ?? process.env;

  // Resolve aliases under the same effective configuration git itself will use.
  // A bare `git config --get` reads whichever config files the WRAPPER's cwd
  // selects, which is not necessarily the set the invocation selects: `-C`,
  // `--git-dir` and `--work-tree` all change it, so `git -C /elsewhere yolo`
  // would be looked up against the wrong repository. Forwarding the caller's
  // own global options puts the lookup in the same place as the push.
  //
  // `--no-pager` goes last so it beats a caller's `-p`, which would otherwise
  // hand this read to a pager. Nothing here can run a hook: `config` is a read.
  //
  // This does NOT cover `-c alias.x=...`; a definition on the command line is
  // unreachable from a second process no matter what it is passed. That case is
  // closed in `classifyGitInvocation`, which reads such definitions straight out
  // of argv and consults them before this callback.
  const globals = gitGlobalOptions(options.argv);
  const resolveAlias = (name: string): string | null => {
    const result = spawnSync(
      options.target,
      [...globals, "--no-pager", "config", "--get", `alias.${name}`],
      { encoding: "utf8", env, timeout: 10_000 },
    );
    if (result.error || result.status !== 0) return null;
    // Strip only the newline `config` appends; a blank value still counts as no alias.
    const value = result.stdout.replace(/\n$/, "");
    return value.trim().length > 0 ? value : null;
  };

  // Asked of the git that will run, since its exec-path and PATH decide the answer.
  // A failed query leaves a set empty and the shim's static list still applies.
  const listCommands = (groups: string): Set<string> => {
    const result = spawnSync(options.target, [...globals, "--no-pager", `--list-cmds=${groups}`], {
      encoding: "utf8",
      env,
      timeout: 10_000,
    });
    return new Set(result.error || result.status !== 0 ? [] : result.stdout.split("\n"));
  };
  let builtins: Set<string> | undefined;
  let programs: Set<string> | undefined;
  const gitCommandKind = (name: string): "builtin" | "program" | null => {
    builtins ??= listCommands("builtins");
    if (builtins.has(name)) return "builtin";
    programs ??= listCommands("main,others");
    return programs.has(name) ? "program" : null;
  };

  // Same reasoning as the alias lookup: the caller's globals pick the repository.
  const requiresSignoff = (): boolean => {
    const result = spawnSync(options.target, [...globals, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      env,
      timeout: 10_000,
    });
    if (result.error || result.status !== 0) return false;
    return repoGatesOnDco(result.stdout.trim());
  };

  // PEN-4933: a push needs a credential, and in a brokered deployment this
  // container does not have one. Hand the publish to the broker instead.
  //
  // `buildGitArgv` runs FIRST, for its refusals. Those are caller errors
  // (`--no-verify`, a `core.hooksPath` of your own, a publishing verb that no
  // hook can guard) and they are better answered here, with the caller's own
  // repository and config in reach, than as a line relayed back over a socket.
  // Its RESULT is discarded: the broker re-derives it from the original argv,
  // because a guard that trusted the argv the agent handed it would be a guard
  // the agent writes.
  //
  // Nothing about this branch is a control. An agent that deletes it reaches
  // `/usr/bin/git` with no token — see `github-publish-broker-client.ts`.
  const brokerSocket = brokerSocketPath(env);
  if (brokerSocket) {
    const classification = classifyGitInvocation(options.argv, resolveAlias, env, gitCommandKind);
    if (classification.isPush) {
      buildGitArgv(options.argv, {
        hooksDir: options.hooksDir,
        resolveAlias,
        gitCommandKind,
        env,
        hookPresent: options.hookPresent,
        requiresSignoff,
      });
      return runPublishBrokerClient({
        socketPath: brokerSocket,
        tool: "git",
        argv: [...options.argv],
        cwd: process.cwd(),
      });
    }
  }

  const argv = buildGitArgv(options.argv, {
    hooksDir: options.hooksDir,
    resolveAlias,
    gitCommandKind,
    env,
    hookPresent: options.hookPresent,
    requiresSignoff,
  });

  return new Promise((resolve, reject) => {
    const child = spawn(options.target, argv, { stdio: "inherit" });
    let forwardedSignal = false;
    let settled = false;
    const forwardSignal = (signal: NodeJS.Signals) => {
      forwardedSignal = true;
      child.kill(signal);
    };
    process.on("SIGINT", forwardSignal);
    process.on("SIGTERM", forwardSignal);
    const cleanup = () => {
      process.off("SIGINT", forwardSignal);
      process.off("SIGTERM", forwardSignal);
    };

    child.once("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new GitEgressRuntimeError(`unable to start git (${error.code ?? "unknown error"})`, 1));
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== null) {
        resolve(code);
        return;
      }
      resolve(forwardedSignal ? 128 : signal ? 128 + (signal === "SIGINT" ? 2 : 15) : 1);
    });
  });
}

function reportRuntimeError(error: unknown): void {
  const message = error instanceof Error ? error.message : "unexpected preparation failure";
  const exitCode = error instanceof GitEgressRuntimeError ? error.exitCode : 1;
  // Refusals quote arguments and alias expansions as typed, which can be secret-shaped.
  const shown = scrubGitHubEgressText(message).text;
  console.error(shown.startsWith("paperclip-github-egress") ? shown : `paperclip-github-egress: ${shown}`);
  process.exitCode = exitCode;
}

/**
 * Is this module the process entrypoint?
 *
 * Tolerates a symlinked install. `process.argv[1]` is the literal path the
 * caller named; `import.meta.url` is what Node resolved, which is the REALPATH
 * unless `--preserve-symlinks` is set. A plain string compare of the two is
 * false whenever any parent directory is a link — measured on Node 24.16: with
 * the package reached through a symlinked directory, `path.resolve(argv[1])`
 * and `fileURLToPath(import.meta.url)` differ, and `realpathSync` agrees again.
 *
 * This is used ONLY for the wrapper leg. The hook leg must not depend on it —
 * see the entry block below for why.
 */
function invokedAsEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const here = fileURLToPath(import.meta.url);
  if (path.resolve(argv1) === here) return true;
  try {
    return realpathSync(argv1) === realpathSync(here);
  } catch {
    // An unresolvable argv[1] is not this module. The hook leg does not reach
    // here, so returning false cannot open the publish boundary.
    return false;
  }
}

// Hook mode is selected by argv ALONE, deliberately, and not by
// `invokedAsEntrypoint()`.
//
// The entrypoint guard is the standard idiom, and it is copied from
// `github-cli-egress-runtime.ts` and `github-mcp-egress-runtime.ts` where it is
// safe. It is NOT safe here, and the failure direction is inverted: for `gh` and
// `github-mcp-server` a bootstrap that does not run is a command that produces
// no output, which is loud. For a pre-push hook it is a silent exit 0, and git
// reads exit 0 as "hook passed" — the one thing `prePushHookPresent` documents
// that this door cannot tolerate, reinstated one layer up.
//
// Measured end to end: with the package reached through a symlinked directory,
// a push carrying a credential-shaped literal exited 0 with no output and
// landed the commit on the remote, while the identical push through the
// unlinked path was refused and landed nothing. Causes that make the two paths
// diverge are ordinary, not exotic — pnpm's store layout, workspace hoisting,
// or a bundler emitting a re-export shim.
//
// `realpathSync` alone would not be enough: it repairs a symlink, but a
// re-export shim is a DIFFERENT FILE, so no amount of path canonicalisation
// makes the comparison true. The only form that fails closed is to take argv as
// the contract — `--pre-push-hook` is a private spelling nothing but the seeded
// hook passes — and keep path resolution out of the decision entirely.
const invokedAsPrePushHook = process.argv[2] === "--pre-push-hook";

if (invokedAsPrePushHook) {
  void readStdin()
    .then(async (input) => {
      const exitCode = await runPrePushHook({ input, runGit: makeGitReader(gitBinary(), undefined, process.env.GIT_DIR) });
      return exitCode === 0 ? runRepositoryPrePush(input, process.argv.slice(3)) : exitCode;
    })
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch(reportRuntimeError);
} else if (invokedAsEntrypoint()) {
  const target = process.argv[2];
  const argv = process.argv.slice(3);
  try {
    if (!target) throw new GitEgressRuntimeError("missing git target");
    void runGitEgressRuntime({ target, argv, hooksDir: hooksDirectory() })
      .then((exitCode) => {
        process.exitCode = exitCode;
      })
      .catch(reportRuntimeError);
  } catch (error) {
    reportRuntimeError(error);
  }
}
