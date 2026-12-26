import { isDeepStrictEqual } from "node:util";
import type { Request } from "express";
import { forbidden } from "../errors.js";
import { type AgentExecutionConfig, refuseHostExecutionChange, refusedStrategyKeys } from "../services/agent-host-execution.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function prefixPath(prefix: string, key: string) {
  return prefix.length > 0 ? `${prefix}.${key}` : key;
}

/** Commands, and whatever else an agent may not decide about a worktree the server creates. */
function collectWorkspaceStrategyPaths(raw: unknown, prefix: string, stored?: unknown): string[] {
  return refusedStrategyKeys(raw, stored).map((key) => prefixPath(prefix, key));
}

function collectExecutionWorkspaceConfigCommandPaths(raw: unknown, prefix: string): string[] {
  if (!isRecord(raw)) return [];
  const paths: string[] = [];
  if (hasOwn(raw, "provisionCommand")) {
    paths.push(prefixPath(prefix, "provisionCommand"));
  }
  if (hasOwn(raw, "teardownCommand")) {
    paths.push(prefixPath(prefix, "teardownCommand"));
  }
  if (hasOwn(raw, "cleanupCommand")) {
    paths.push(prefixPath(prefix, "cleanupCommand"));
  }
  paths.push(...collectWorkspaceRuntimePaths(raw, prefix));
  return paths;
}

/**
 * `workspaceRuntime` holds the commands that `runtime-services/*` and `runtime-commands/*` run on the
 * host. Refused whole, `null` included: agents read it masked or as `null`, so a write-back would
 * replace the board's services. `desiredState` and `serviceStates` name no command and stay open.
 */
function collectWorkspaceRuntimePaths(raw: unknown, prefix: string): string[] {
  return isRecord(raw) && hasOwn(raw, "workspaceRuntime") ? [prefixPath(prefix, "workspaceRuntime")] : [];
}

export function assertNoAgentHostWorkspaceCommandMutation(req: Request, paths: string[]) {
  if (req.actor.type !== "agent" || paths.length === 0) return;
  throw forbidden(
    `Agent keys cannot modify host-executed workspace commands or where worktrees go (${paths.join(", ")}).`,
  );
}

/**
 * `existing` is the stored config, when there is one. A value equal to the stored one is not a
 * change: `PATCH /agents/:id` also checks the merged config, which carries every stored key.
 */
export function collectAgentAdapterWorkspaceCommandPaths(
  adapterConfig: unknown,
  prefix = "adapterConfig",
  existing?: unknown,
): string[] {
  if (!isRecord(adapterConfig)) return [];
  const paths = collectWorkspaceStrategyPaths(
    adapterConfig.workspaceStrategy,
    `${prefix}.workspaceStrategy`,
    isRecord(existing) ? existing.workspaceStrategy : null,
  );
  if (!isRecord(existing) || !isDeepStrictEqual(adapterConfig.workspaceRuntime, existing.workspaceRuntime)) {
    paths.push(...collectWorkspaceRuntimePaths(adapterConfig, prefix));
  }
  return paths;
}

export function collectProjectExecutionWorkspaceCommandPaths(policy: unknown, stored?: unknown): string[] {
  if (!isRecord(policy)) return [];
  return [
    ...collectWorkspaceStrategyPaths(
      policy.workspaceStrategy,
      "executionWorkspacePolicy.workspaceStrategy",
      isRecord(stored) ? stored.workspaceStrategy : null,
    ),
    ...collectWorkspaceRuntimePaths(policy, "executionWorkspacePolicy"),
  ];
}

/**
 * PEN-5226 — `setupCommand` is guarded even though nothing executes it today.
 *
 * `cleanupCommand` reaches a shell: `services/workspace-runtime.ts` builds `cleanupCommands` from
 * `input.projectWorkspace?.cleanupCommand` and runs each through `recordWorkspaceCommandOperation`.
 * `setupCommand` has **no executor** — swept repo-wide, its only consumers are the service mapper
 * (`services/projects.ts`), two masked read projections (`publicProjectWorkspace`, and the
 * issue-detail projection in `routes/issues.ts`), portability import/export, the workspace UI edit
 * form and the CLI import. None of them hands it to a shell.
 *
 * It is collected here anyway, and that is deliberate — do NOT remove it as over-caution:
 *
 *   1. The rest of the codebase already treats the column as dangerous. The read side masks it
 *      (`routes/workspace-response.ts`, under the PEN-3073 rule that a string this control plane
 *      hands to a shell is withheld wherever it is stored), and `services/company-portability.ts`
 *      treats it as host-executed in BOTH directions — it refuses it on safe import and drops it
 *      from export when it carries an absolute path. Leaving it out of the write guard made this
 *      the one subsystem of three that called it inert, so an agent could set
 *      `project_workspaces.setup_command` and then could not read it back.
 *   2. `doc/plans/workspace-product-model-and-work-product.md` plans to execute it — "`setupCommand`
 *      and `cleanupCommand` should be allowed here for workspace-root bootstrap". The guard has to
 *      exist BEFORE the executor lands, not be remembered on the day it does.
 *
 * So the invariant this collector encodes is the write-side mirror of the read-side mask: the two
 * project-workspace command columns are agent-immutable as a pair. If a third command column is
 * added to `project_workspaces`, add it here in the same commit that adds it to the mask.
 *
 * This takes nothing away from board users or the workspace UI — neither passes through
 * `assertNoAgentHostWorkspaceCommandMutation`, which returns early for any non-agent actor.
 */
export function collectProjectWorkspaceCommandPaths(
  workspacePatch: unknown,
  prefix = "",
): string[] {
  if (!isRecord(workspacePatch)) return [];
  const paths: string[] = [];
  if (hasOwn(workspacePatch, "setupCommand")) {
    paths.push(prefixPath(prefix, "setupCommand"));
  }
  if (hasOwn(workspacePatch, "cleanupCommand")) {
    paths.push(prefixPath(prefix, "cleanupCommand"));
  }
  // `runtimeConfig` is stored inside `metadata`, and both can be written directly.
  paths.push(...collectWorkspaceRuntimePaths(workspacePatch.runtimeConfig, prefixPath(prefix, "runtimeConfig")));
  if (isRecord(workspacePatch.metadata)) {
    paths.push(
      ...collectWorkspaceRuntimePaths(
        workspacePatch.metadata.runtimeConfig,
        prefixPath(prefix, "metadata.runtimeConfig"),
      ),
    );
  }
  return paths;
}

export function collectIssueWorkspaceCommandPaths(input: {
  executionWorkspaceSettings?: unknown;
  assigneeAdapterOverrides?: unknown;
}): string[] {
  const paths: string[] = [];
  if (isRecord(input.executionWorkspaceSettings)) {
    paths.push(
      ...collectWorkspaceStrategyPaths(
        input.executionWorkspaceSettings.workspaceStrategy,
        "executionWorkspaceSettings.workspaceStrategy",
      ),
    );
  }
  if (isRecord(input.assigneeAdapterOverrides)) {
    const adapterConfig = input.assigneeAdapterOverrides.adapterConfig;
    if (isRecord(adapterConfig)) {
      paths.push(
        ...collectWorkspaceStrategyPaths(
          adapterConfig.workspaceStrategy,
          "assigneeAdapterOverrides.adapterConfig.workspaceStrategy",
        ),
      );
    }
  }
  return paths;
}

/**
 * PEN-6418 — the keys an AGENT actor may set in an issue's
 * `assigneeAdapterOverrides.adapterConfig`. It is an ALLOWLIST, and it is EMPTY.
 *
 * Why an allowlist and not a fifth denylist entry. `adapterConfig` is typed
 * `z.record(z.string(), z.unknown())` (`packages/shared/src/validators/issue.ts`)
 * — arbitrary keys, arbitrary values — and `services/heartbeat.ts` overlays it
 * LAST onto the run config that renders the agent Job pod. Three separate keys
 * have been closed one at a time after somebody noticed them
 * (`enableGitHubPublishBroker`, PEN-5017; the four `workspaceStrategy` command
 * paths, PEN-5225; `serviceAccountName`, PEN-6247), each time against a schema
 * that admits every key. A denylist over an open record is exactly as complete
 * as its last edit; the set of pod-security-relevant keys has never been
 * enumerated, and an empty allowlist is the one shape that does not require
 * that enumeration to be complete before it is safe.
 *
 * Why EMPTY rather than "the keys we can justify". Measured company-wide
 * 2026-11-10 (PEN-6418 §3, census paged to exhaustion and reproduced): of 5,822
 * issue rows, 589 carry `assigneeAdapterOverrides`, **583 of those carry only
 * the typed `modelProfile`**, and the 4 carrying a non-empty `adapterConfig`
 * are all `done`/`cancelled`. Zero non-terminal rows depend on this surface, so
 * starting empty costs nothing live and makes every future addition a
 * deliberate, reviewed act rather than an omission.
 *
 * ⚠ THE COST, STATED. This is a real capability loss for AGENT actors, and it
 * is not nil: `paperclipCreateIssue` / `paperclipUpdateIssue` merge the shared
 * issue schemas, so an agent CAN reach this field today, and one historical row
 * (PEN-2019, `done`) used `adapterConfig.model`. The sanctioned replacement is
 * the sibling `modelProfile`, a typed `z.enum` under the same `.strict()`
 * object with 583 live uses, which this list does not touch.
 *
 * ⚠ NOT a cost for the board or the UI. `assertNoAgentIssueAdapterConfigMutation`
 * returns early for any actor that is not an agent, so the UI's "custom model
 * lane" (`ui/src/lib/issue-assignee-overrides.ts`, which emits
 * `adapterConfig.model` / `.effort` / `.variant` / `.modelReasoningEffort` /
 * `.chrome`) keeps working unchanged. Pinned by the non-agent control in
 * `issue-workspace-command-authz.test.ts`.
 *
 * ⚠ ADDING A KEY. Membership is pinned by a test, so adding one is deliberate.
 * The question to answer is not "is this key harmless?" but "is it harmless
 * when set by the LOWEST-privileged principal that can write an issue, on
 * ANOTHER agent's row?" — cross-seat overlay writes are admitted by the
 * assignment gate and durably persisted (PEN-6418, measured n=2). And note that
 * the VALUE stays `unknown`: permitting a key here permits every value of it,
 * so a key whose safety depends on its value needs a type as well as an entry.
 *
 * ⚠ SCOPE. `adapterConfig` was not the only bare
 * `z.record(z.string(), z.unknown())` an agent could write on an issue:
 * `executionWorkspaceSettings.workspaceRuntime` was a second one on the same
 * four routes, and this allowlist does not reach it. That residual was carried
 * as PEN-6430 rather than silently widened into — the blast-radius census that
 * justifies an empty permitted set was taken over `adapterConfig` alone — and
 * PEN-6430 has since CLOSED it, with its own census, through a separate
 * field-level refusal below (`collectAgentDisallowedIssueWorkspaceRuntimePaths`)
 * rather than by extending this list. ⇒ no bare open record is reachable
 * through the four ISSUE WRITE ROUTES this guard runs at, which is why
 * `issue-comment-reopen-routes.test.ts` no longer bounds its denied-payload
 * fixtures on one. ⛔ That is a claim about THESE FOUR ROUTES and nothing
 * wider — see the carrier list on
 * `collectAgentDisallowedIssueWorkspaceRuntimePaths` below for the pipeline
 * stage-config surfaces that reach the same field without passing through here.
 * Those are refused SINCE 2026-11-14 (PEN-6595), by a guard of their own in
 * `routes/pipelines.ts`; they still do not pass through here, so this list is
 * about reachability of THIS module and is not a map of where the field is
 * refused.
 *
 * ⚠ THIS IS THE WRITE SIDE ONLY. `AGENT_SCOPE_ONLY_CONFIG_KEYS` in
 * `services/heartbeat.ts` answers a different question — which SCOPE wins at
 * render — and deliberately DISCARDS rather than throws, because refusing to
 * render would let anyone who can assign an issue brick another agent's
 * dispatch. That reasoning is untouched here: an API refusal lands on the
 * WRITER, not on the target agent, so it creates no such denial of service.
 * Both layers, not either: this one cannot reach an overlay already stored, or
 * one written by a non-agent actor.
 */
export const AGENT_PERMITTED_ISSUE_ADAPTER_CONFIG_KEYS: ReadonlySet<string> = new Set<string>();

export function collectAgentDisallowedIssueAdapterConfigPaths(input: {
  assigneeAdapterOverrides?: unknown;
}): string[] {
  if (!isRecord(input.assigneeAdapterOverrides)) return [];
  const adapterConfig = input.assigneeAdapterOverrides.adapterConfig;
  if (!isRecord(adapterConfig)) return [];
  // Sorted so the refusal message is deterministic for an arbitrary input
  // object, whose key order is the caller's.
  return Object.keys(adapterConfig)
    .filter((key) => !AGENT_PERMITTED_ISSUE_ADAPTER_CONFIG_KEYS.has(key))
    .sort()
    .map((key) => prefixPath("assigneeAdapterOverrides.adapterConfig", key));
}

export function assertNoAgentIssueAdapterConfigMutation(req: Request, paths: string[]) {
  if (req.actor.type !== "agent" || paths.length === 0) return;
  throw forbidden(
    `Agent keys cannot set issue adapter config overrides (${paths.join(", ")}). `
      + "Use `assigneeAdapterOverrides.modelProfile` for model selection; every other "
      + "`adapterConfig` key is agent-immutable on an issue.",
  );
}

/**
 * PEN-6430 — `executionWorkspaceSettings.workspaceRuntime` is refused WHOLE for
 * an AGENT actor. This is deliberately NOT the allowlist shape its sibling
 * `AGENT_PERMITTED_ISSUE_ADAPTER_CONFIG_KEYS` takes one screen up, and the
 * difference is the read side.
 *
 * WHY NOT AN ALLOWLIST. An allowlist's premise is that some key might one day
 * be permitted. Here that premise is false for EVERY key: `workspace_runtime:read`
 * is unmapped in `permissionForAction` and is not a `PermissionKey` at all
 * (`services/authorization.ts`), so no grant row exists that could deliver it —
 * there is no key an agent could write and then verify. A permanently-empty
 * allowlist would invite a later addition made without re-deriving that
 * asymmetry; a field-level refusal states the actual reason.
 *
 * WHY IT MATTERS. The field is an open `z.record(z.string(), z.unknown())`
 * (`packages/shared/src/validators/issue.ts`) on the same `createIssueBaseSchema`
 * object as `adapterConfig`, so it is reachable from the same four agent routes.
 * It is not inert: `parseIssueExecutionWorkspaceSettings` spreads it VERBATIM
 * with no key filtering, `services/execution-workspace-policy.ts` clones it into
 * the execution workspace's `config.workspaceRuntime`, and
 * `routes/execution-workspaces.ts` lifts `entry.command` out of it and hands it
 * to `startRuntimeServicesForWorkspaceControl`, which starts host processes.
 * `authorization.ts` says it outright: the field "routinely carries service
 * commands and the environment they run with".
 *
 * ⚠ THIS IS THE WRITE-SIDE MIRROR OF THE READ-SIDE MASK, which is the invariant
 * `collectProjectWorkspaceCommandPaths` above already encodes (PEN-5226).
 * `workspaceRuntime` was the one field where the two sides disagreed: masked on
 * read (PEN-3252 / PEN-3073), collected by nothing on write.
 *
 * ⚠ BLAST RADIUS, MEASURED. Company-wide census 2026-11-10 (PEN-6430 §DW1, every
 * id enumerated, detail route only — the LIST route projects this column as
 * `sql<null>`null`` and answers the question with a confident wrong zero):
 * 5,838 rows, 0 read errors, 2,560 carrying a non-null
 * `executionWorkspaceSettings`, and the COMPLETE set of key names company-wide is
 * `mode` (2,183) and `workspaceStrategy` (4), plus 373 empty objects.
 * **`workspaceRuntime`: zero rows.** Nothing live depends on this for an agent.
 *
 * ⚠ NOT a cost for the board or the UI: the assert below returns early for any
 * actor that is not an agent, pinned by the non-agent control in
 * `issue-workspace-command-authz.test.ts`.
 *
 * ⚠ SCOPE. `executionWorkspaceSettings.workspaceStrategy` is not refused whole —
 * `collectIssueWorkspaceCommandPaths` admits the keys and values listed in
 * `services/agent-host-execution.ts` and refuses the rest of that object.
 *
 * ⛔⛔ AND THE SCOPE IS THE FOUR ISSUE WRITE ROUTES, NOT THE FIELD. Do not read
 * this guard — or the refusal message below — as "`workspaceRuntime` is
 * agent-immutable". `issueExecutionWorkspaceSettingsSchema` is embedded by
 * THREE other request schemas. ONE of them now reaches this guard; TWO still
 * do not, and the two halves must be read separately.
 *
 * ⚠ CORRECTED 2026-11-13 (PEN-6595) — this IS the correction the retired
 * trigger at the end of this block asked for, and it is a NARROWING: blanking
 * the list would make a live gap invisible. The 2026-11-11 measurement this
 * carried — that `routes/routines.ts` and `routes/pipelines.ts` each held ZERO
 * references to this module — was true when taken and is now false for BOTH
 * files: `#3701` (PEN-6532) gave `routines.ts` an import of
 * `assertNoAgentIssueHostControlledMutation` and `pipelines.ts` one of
 * `assertNoAgentHostWorkspaceCommandMutation`. Re-measured at source against
 * `master` on 2026-11-13.
 *
 *   1. `runRoutineSchema` (`packages/shared/src/validators/routine.ts`) →
 *      `POST /routines/:id/run`. ✅ CLOSED. `#3701` added
 *      `assertNoAgentIssueHostControlledMutation(req, req.body)` to that route,
 *      and because that is the COMPOUND guard the route inherited THIS refusal
 *      on the day `#3699` landed, with no edit of its own — which is exactly
 *      the reason that call site chose the compound form over the command-only
 *      one, recorded in its own comment.
 *   2 & 3. The two pipeline stage-settings schemas
 *      (`packages/shared/src/validators/pipeline.ts`), carried by
 *      `services/pipelines.ts` and written at THREE routes: stage CREATE, stage
 *      PATCH, and the `stages[]` array of pipeline CREATE.
 *      ✅ `workspaceRuntime` IS CLOSED AT THESE THREE PIPELINE ROUTES, 2026-11-14
 *      (PEN-6595), in two hand-wired halves rather than by inheritance. `#3701` refused the two COMMAND paths at all three
 *      (`assertNoAgentStageConfigCommandMutation` in `routes/pipelines.ts`);
 *      `assertNoAgentStageConfigWorkspaceRuntimeMutation` in the same file now
 *      refuses `workspaceRuntime`, OUTRIGHT at the two CREATE paths and for any
 *      value but an unmodified echo of a masked read at stage PATCH.
 *      ⛔ Still read these three as NOT inheriting from this module: the next
 *      field added to `assertNoAgentIssueHostControlledMutation` will reach them
 *      only when someone wires it, exactly as this one did.
 *
 * Reachability of carriers 2 & 3 is no longer unmeasured — but the measurement
 * is narrower than it reads. On 2026-11-12 (PEN-6595) ONE ordinary agent seat
 * was measured to hold no `pipelines:write`: the key is absent from the
 * same-company agent allow list in `services/authorization.ts`, so a grant row
 * is the only path to these routes, and that company held zero pipelines.
 * ⛔ Peer grants are withheld from an agent seat, so "no agent holds
 * `pipelines:write`" is NOT established and must not be written here. One
 * board-issued grant row restores the exposure, which is why the gap is carried
 * rather than closed as moot.
 *
 * ⛔ AND DO NOT READ THE CLOSE AS "THEY JUST EXTENDED THE COLLECTOR" — IT IS A
 * SEPARATE GUARD WITH A DIFFERENT PREDICATE, AND COLLAPSING THE TWO WOULD
 * REOPEN THE HAZARD. PEN-6595 decided to extend this collector and then refused
 * on evidence: that surface already carries a DIFFERENT remedy for the
 * round-trip hazard that the refusal below closes on the issue routes. `restoreWithheldPipelineStageConfig`
 * (`../redaction.ts`, PEN-3266/PEN-3288) restores the stored value when a
 * withheld reader PATCHes a masked stage config home, and `services/pipelines.ts`
 * calls it on the stage-PATCH path. No agent resolves `revealRuntimeConfig`
 * (`routes/agents.ts`), so EVERY agent read of a stage config is masked, and
 * `maskWorkspaceRuntimeForRead` returns a plain OBJECT with masked leaves — not
 * `null`. A blanket refusal would therefore fire on that faithful round-trip,
 * because the route guard runs BEFORE the service restore, and the remedy this
 * refusal's own message offers ("send `null`") would DELETE the operator's
 * runtime config rather than clear a marker — which is why the pipeline guard
 * carries its own message, naming `null` as the way out at a CREATE path and
 * explicitly forbidding it at stage PATCH. ⛔ Do not reuse THIS refusal's text
 * there.
 *
 * ⛔ AND THAT IS PATCH-ONLY — the distinction is load-bearing in the opposite
 * direction. `services/pipelines.ts` keys the restore on `input.patch.config`,
 * so stage CREATE and pipeline CREATE's `stages[]` have nothing to restore FROM:
 * there a masked echo would persist the literal sentinel whatever the guard
 * does, and a plain refusal breaks no round-trip. Admitting an all-sentinel echo
 * at those two routes would be a HOLE rather than a carve-out — it would let
 * `REDACTED_EVENT_VALUE` be written into a fresh stage config. ⇒ the close
 * refuses OUTRIGHT at stage CREATE and pipeline CREATE, and at stage PATCH
 * admits an unmodified echo of a masked read and refuses a fresh value. Landed
 * 2026-11-14 on PEN-6595 with that shape; the PATCH/CREATE split was raised by
 * Ally on `#3745`.
 *
 * ⚠ And do NOT route a reader to PEN-3266 for this. That row is `done` and is
 * the READ side of the same schema; it states "Routines are input-only for this
 * field", which is true of RESPONSES and says nothing about an agent WRITING
 * one. A title search for this class lands there first and it reads as closed.
 */
export function collectAgentDisallowedIssueWorkspaceRuntimePaths(input: {
  executionWorkspaceSettings?: unknown;
}): string[] {
  if (!isRecord(input.executionWorkspaceSettings)) return [];
  // No separate `hasOwn` presence test, and its absence is deliberate rather
  // than an oversight: an absent key already reads `undefined` and is caught by
  // the nullish test below, so a presence test is REDUNDANT here — mutation
  // testing confirmed it, deleting it alone left all 19 arms green. The one
  // case where the two could differ is an OWN key explicitly set to
  // `undefined`, which `express.json()` cannot produce because its bodies are
  // `JSON.parse` output. Belt-and-braces inside one assertion is not defence in
  // depth, it is a branch no test can red; the sibling collectors use `hasOwn`
  // because they ask a genuinely different question (is this key present at
  // all, whatever its value).
  const value = input.executionWorkspaceSettings.workspaceRuntime;
  // `null` / `undefined` are the one admitted write, and the reason is measured
  // rather than assumed. `parseIssueExecutionWorkspaceSettings` drops a nullish
  // `workspaceRuntime` entirely, and BLO-27706 makes an absent key mean "leave
  // the shared workspace config intact" — so a nullish write provably cannot
  // reach `config.workspaceRuntime` at all, let alone introduce a command. It
  // can only remove the key from the ISSUE ROW's own settings object, which is
  // the one undo an agent has for a field it cannot read back.
  //
  // ⛔ `{}` is NOT in that class and is refused with everything else, even
  // though the sibling `adapterConfig: {}` is admitted. That guard enumerates
  // keys, so an empty record yields no paths; here an empty record is a real
  // value — `parse` emits `{ workspaceRuntime: {} }` because `{}` is truthy,
  // and the BLO-27706 control proves a supplied value is written THROUGH to the
  // shared `config.workspaceRuntime`. An empty record therefore REPLACES
  // whatever services an operator configured. The asymmetry is deliberate.
  //
  // Refusing a non-nullish value also closes a read/write round-trip hazard:
  // the withheld projection returns a MASKED OBJECT whose leaves are
  // `REDACTED_EVENT_VALUE` (`maskWorkspaceRuntimeForRead`), not `null`, so an
  // agent that read an issue and PATCHed its settings back would otherwise
  // write redaction markers over a live operator record.
  if (value === null || value === undefined) return [];
  return ["executionWorkspaceSettings.workspaceRuntime"];
}

export function assertNoAgentIssueWorkspaceRuntimeMutation(req: Request, paths: string[]) {
  if (req.actor.type !== "agent" || paths.length === 0) return;
  throw forbidden(
    `Agent keys cannot set issue execution workspace runtime config (${paths.join(", ")}). `
      + "`executionWorkspaceSettings.workspaceRuntime` is an open record that reaches host "
      + "process execution and is withheld from agent reads, so an agent cannot set it on "
      + "the issue write routes; send `null` to clear it.",
  );
}

/**
 * The single guard the issue write routes call. One call per site on purpose:
 * the four entry points that admit `assigneeAdapterOverrides`
 * (`POST /companies/:companyId/issues`, `POST /issues/:id/children`,
 * `POST /issues/:id/accepted-plan-decompositions`, `PATCH /issues/:id`) are the
 * complete set — they are exactly the routes validated by a schema built on
 * `createIssueBaseSchema` — and a fifth one must not be able to pick up half of
 * this.
 *
 * ⚠ ORDER IS LOAD-BEARING FOR THE MESSAGE, not for the verdict. The
 * host-command refusal runs first so a body tripping both guards still reports
 * the more specific message, which names the path that actually reaches a
 * shell. Pinned by the two denylist tests in
 * `issue-workspace-command-authz.test.ts`.
 *
 * PEN-6430 added the third assert and APPENDED it rather than inserting it: the
 * denylist is more specific than either field refusal because it names the
 * literal command string, while the adapter-config and workspace-runtime
 * refusals are both whole-field and are at the same level of specificity, so
 * their relative order is arbitrary and is pinned only so a reader can see that
 * it was chosen rather than inherited. Every ordering refuses the same bodies.
 */
export function assertNoAgentIssueHostControlledMutation(req: Request, body: unknown) {
  const input = isRecord(body) ? body : {};
  assertNoAgentHostWorkspaceCommandMutation(req, collectIssueWorkspaceCommandPaths(input));
  assertNoAgentIssueAdapterConfigMutation(req, collectAgentDisallowedIssueAdapterConfigPaths(input));
  assertNoAgentIssueWorkspaceRuntimeMutation(
    req,
    collectAgentDisallowedIssueWorkspaceRuntimePaths(input),
  );
}

export function collectExecutionWorkspaceCommandPaths(input: {
  config?: unknown;
  metadata?: unknown;
}): string[] {
  const paths: string[] = [];
  if (input.config !== undefined) {
    paths.push(...collectExecutionWorkspaceConfigCommandPaths(input.config, "config"));
  }
  if (isRecord(input.metadata) && hasOwn(input.metadata, "config")) {
    paths.push(...collectExecutionWorkspaceConfigCommandPaths(input.metadata.config, "metadata.config"));
  }
  return paths;
}

/**
 * An execution workspace's `cwd` and `providerRef` decide where its commands run. A value equal to the
 * stored one is not a change.
 */
export function assertNoAgentExecutionWorkspaceLocationMutation(
  req: Request,
  patch: { cwd?: unknown; providerRef?: unknown },
  existing: { cwd: string | null; providerRef: string | null },
) {
  if (req.actor.type !== "agent") return;
  const changed = (["cwd", "providerRef"] as const).filter(
    (key) => patch[key] !== undefined && patch[key] !== existing[key],
  );
  if (changed.length === 0) return;
  throw forbidden(
    `Agent keys cannot change where an execution workspace's commands run (${changed.join(", ")}). `
      + "Ask a board user to repoint the workspace, or move the issue to a new one.",
  );
}

/** Refuse an agent actor's write of an agent's configuration that changes what runs on the server. */
export function assertNoAgentHostExecutionChange(
  req: Request,
  stored: AgentExecutionConfig | null,
  next: AgentExecutionConfig,
) {
  if (req.actor.type !== "agent") return;
  const refusal = refuseHostExecutionChange("Agents", stored, next);
  if (refusal) throw forbidden(refusal);
}

/**
 * The commands the board stored in `stored` that are missing from `next`, as paths. For an
 * object that replaces the stored one, where leaving a key out removes it.
 */
export function collectRemovedCommandPaths<T>(stored: T, next: T, collect: (value: T) => string[]): string[] {
  const remaining = new Set(collect(dropNullish(next)));
  return collect(dropNullish(stored)).filter((path) => !remaining.has(path));
}

function dropNullish<T>(value: T): T {
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== null && entry !== undefined)
      .map(([key, entry]) => [key, dropNullish(entry)]),
  ) as T;
}

/** Whether the project policy, or this workspace, holds commands only the board may set. */
export function holdsBoardCommands(policy: unknown, workspace?: unknown): boolean {
  return (
    collectProjectExecutionWorkspaceCommandPaths(dropNullish(policy)).length > 0
    || collectProjectWorkspaceCommandPaths(dropNullish(workspace)).length > 0
  );
}

/**
 * The same, counting every workspace: which workspace is primary or default decides whose commands
 * new issues get.
 */
export function projectHoldsBoardCommands(project: {
  executionWorkspacePolicy?: unknown;
  workspaces?: unknown[];
}): boolean {
  return (
    holdsBoardCommands(project.executionWorkspacePolicy)
    || (project.workspaces ?? []).some((workspace) => holdsBoardCommands(null, workspace))
  );
}

/** The board's commands run wherever the project's workspaces point, so an agent may not move them. */
export function assertNoAgentWorkspaceMove(req: Request, moved: string[]) {
  if (req.actor.type !== "agent" || moved.length === 0) return;
  throw forbidden(
    `Agent keys cannot change where the board's workspace commands run (${moved.join(", ")}). Ask a board user.`,
  );
}

/**
 * `metadata` as an agent may write it. The route replaces `metadata` as a whole and an agent reads it
 * as `null`, so the part that holds the board's commands is carried over unless the agent wrote its own.
 */
export function keepStoredCommandConfig(
  req: Request,
  metadata: Record<string, unknown> | null | undefined,
  stored: Record<string, unknown> | null | undefined,
  key: "config" | "runtimeConfig",
): Record<string, unknown> | null | undefined {
  if (req.actor.type !== "agent" || metadata === undefined || !isRecord(stored?.[key])) return metadata;
  if (metadata !== null && hasOwn(metadata, key)) return metadata;
  return { ...metadata, [key]: stored[key] };
}

/** The same for a project policy, where an agent reads the board's commands masked, and for where its worktrees go. */
export function keepStoredPolicyCommands(req: Request, policy: unknown, stored: unknown): unknown {
  if (req.actor.type !== "agent" || !isRecord(policy) || !isRecord(stored)) return policy;
  const next = { ...policy };
  if (stored.workspaceRuntime) next.workspaceRuntime = stored.workspaceRuntime;
  if (isRecord(stored.workspaceStrategy)) {
    const strategy = stored.workspaceStrategy;
    const kept = refusedStrategyKeys(strategy, null).filter((key) => strategy[key]);
    if (kept.length > 0) {
      next.workspaceStrategy = {
        // The parser drops a strategy that has no `type`, the board's commands with it.
        type: strategy.type,
        ...Object.fromEntries(kept.map((key) => [key, strategy[key]])),
        // Whatever the agent wrote here has passed the check above.
        ...(isRecord(policy.workspaceStrategy) ? policy.workspaceStrategy : strategy),
      };
    }
  }
  return next;
}

/** For writes that carry no actor, such as a plugin's: they may be made for an agent. */
export function collectIssueHostCommandPaths(input: {
  executionWorkspaceSettings?: unknown;
  assigneeAdapterOverrides?: unknown;
}): string[] {
  return [
    ...collectIssueWorkspaceCommandPaths(input),
    ...collectAgentDisallowedIssueWorkspaceRuntimePaths(input),
    ...collectAgentDisallowedIssueAdapterConfigPaths(input),
  ];
}
