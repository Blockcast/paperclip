import { z } from "zod";
import {
  addIssueCommentSchema,
  askUserQuestionsPayloadSchema,
  checkoutIssueSchema,
  createApprovalSchema,
  updateApprovalPayloadSchema,
  createIssueInputSchema,
  createMilestoneSchema,
  issueExecutionMonitorPolicySchema,
  issueThreadInteractionContinuationPolicySchema,
  requestCheckboxConfirmationPayloadSchema,
  requestConfirmationPayloadSchema,
  suggestTasksPayloadSchema,
  updateIssueSchema,
  updateMilestoneSchema,
  upsertIssueDocumentSchema,
  linkIssueApprovalSchema,
  TIME_FILTER_PREFIXES,
  TIME_FILTER_SUFFIXES,
} from "@paperclipai/shared";
import { PaperclipApiClient } from "./client.js";
import { formatErrorResponse, formatTextResponse } from "./format.js";

export interface ToolDefinition {
  name: string;
  description: string;
  schema: z.ZodObject;
  execute: (input: Record<string, unknown>) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    // Set by formatErrorResponse. Keeping it in the declared return type makes
    // MCP error propagation visible to implementers and tests (BLO-18466).
    isError?: boolean;
  }>;
}

function makeTool<TSchema extends z.ZodRawShape>(
  name: string,
  description: string,
  schema: z.ZodObject<TSchema>,
  execute: (input: z.infer<typeof schema>) => Promise<unknown>,
): ToolDefinition {
  // BLO-41373: `.strict()` so an argument this tool does not implement is
  // REFUSED, naming the key, rather than dropped. Silent-ignore is undetectable
  // by the caller and fails in the reassuring direction — a filter vanishes and
  // the call returns a clean success over the unfiltered result.
  //
  // Load-bearing counterpart in `index.ts`: this object must be handed to the
  // SDK whole (`registerTool({ inputSchema })`). Passing `.shape` makes the SDK
  // rebuild its own non-strict object and strip the key before `execute` runs,
  // so `.strict()` here would never see it.
  const strict = schema.strict();
  return {
    name,
    description,
    schema: strict,
    execute: async (input) => {
      try {
        const parsed = strict.parse(input);
        return formatTextResponse(await execute(parsed));
      } catch (error) {
        return formatErrorResponse(error);
      }
    },
  };
}

function parseOptionalJson(raw: string | undefined | null): unknown {
  if (!raw || raw.trim().length === 0) return undefined;
  return JSON.parse(raw);
}

// Accept either a company UUID or a human issue-prefix (e.g. "PEN", "BLO").
// Prefixes are resolved against the auth token's company memberships server-side.
const companyIdOptional = z.string().trim().min(1).optional().nullable();
const agentIdOptional = z.string().guid().optional().nullable();
const issueIdSchema = z.string().min(1);
const projectIdSchema = z.string().min(1);
const goalIdSchema = z.string().guid();
const approvalIdSchema = z.string().guid();
const documentKeySchema = z.string().trim().min(1).max(64);

// BLO-27561: `q` is a literal contiguous ILIKE '%…%' over four columns — it is NOT
// tokenized (server/src/services/issues.ts, `list`). Agent instructions fleet-wide
// mandate this call as the pre-filing duplicate gate, and its failure direction is the
// harmful one: a descriptive multi-word query returns `[]`, which is indistinguishable
// from "no such issue exists". Both tools share this string so the alias cannot drift
// out of sync with the primary.
const ISSUE_SEARCH_Q_DESCRIPTION =
  "Literal contiguous substring match (case-insensitive), NOT tokenized: no AND-of-terms, no stemming, no fuzzy matching. Matched against title, identifier, description, and comment bodies; results are bucketed title > identifier > comment > description, which is a coarse field precedence and not a relevance score.\n\nMULTI-WORD INPUT IS UNRELIABLE — the whole string must appear verbatim and contiguously, so word order and every interior word matter. `dependency-waits provider` does NOT match a title reading `dependency-waits and provider-capacity`; deleting one interior word turns a hit into a miss.\n\nThis matters most when you are using this call as a duplicate check before filing. An empty result for a multi-word phrase is NOT evidence that no such issue exists, and the more precisely you describe your finding the more certain the false clear. Query ONE distinctive token (an error code, a ticket identifier, a rare noun, a symbol name) and read the results yourself; run several single-token queries rather than one descriptive phrase. `%` and `_` are matched literally, not as wildcards.";

// BLO-40145: `GET /companies/:id/issues` implements NO time bound. These params
// are DECLARED only so they can be REFUSED — they are not supported and never
// reach the server.
//
// Declaring them is load-bearing, not decoration. `index.ts` registers every
// tool as `server.tool(name, desc, schema.shape, execute)`, and the SDK rebuilds
// its own non-strict object from that raw shape — so an UNDECLARED key is
// stripped before `execute` ever runs. Measured on the real client/server
// transport: `paperclipListIssues(q, limit, updated_after)` issued
// `?q=Cilium&limit=3` with no `updated_after` at all, and returned `isError:
// undefined`. The route's own 400 therefore cannot fire for an MCP caller, and
// the caller gets a clean 200 over the WHOLE corpus with nothing to read as a
// warning. Declared, Zod refuses the call instead.
//
// `.refine` rather than `z.never()`: the point is that the caller learns where
// the real time bound lives, and "Expected never, received string" does not say
// that.
//
// The route's shape-matched regex (`parseUnsupportedTimeFilterParams`) is NOT a
// backstop for an MCP caller: by the stripping above, an undeclared alias never
// reaches it. Enumerating keys in the shape is the only lever this layer has —
// an object-level `.superRefine`/`.passthrough()` is discarded, because only
// `schema.shape` is registered. So the aliases are generated, in both
// snake_case and camelCase, from the shared prefix x suffix lists that
// `TIME_FILTER_PARAM_PATTERN` in server/src/lib/issue-list-query.ts is also
// built from. Other casings that case-insensitive regex also matches
// (`UpdatedAfter`, `updatedafter`) are still stripped here.
//
// No `.describe()`: this schema is repeated on all 98 keys of both list tools,
// and the explanation lives once in the tool description. A refused caller sees
// the `.refine` message, not a description.
const unsupportedTimeFilter = z
  .unknown()
  .optional()
  .refine((value) => value === undefined, {
    message:
      "not supported on this endpoint — it applies no time bound, and the param was previously dropped unread so the call returned the whole corpus while reading as a bounded census (BLO-40145). Use GET /api/companies/:companyId/search with updatedAfter or updatedWithin, or sortField=id with afterId to walk rows by key.",
  });

type TimeFilterPrefix = (typeof TIME_FILTER_PREFIXES)[number];
type TimeFilterSuffix = (typeof TIME_FILTER_SUFFIXES)[number];
type TimeFilterKey =
  | `${TimeFilterPrefix}_${TimeFilterSuffix}`
  | `${TimeFilterPrefix}${Capitalize<TimeFilterSuffix>}`;

const unsupportedTimeFilterShape = Object.fromEntries(
  TIME_FILTER_PREFIXES.flatMap((prefix) =>
    TIME_FILTER_SUFFIXES.flatMap((suffix) => [
      `${prefix}_${suffix}`,
      `${prefix}${suffix[0].toUpperCase()}${suffix.slice(1)}`,
    ]),
  ).map((key) => [key, unsupportedTimeFilter]),
) as Record<TimeFilterKey, typeof unsupportedTimeFilter>;

const listIssuesSchema = z.object({
  companyId: companyIdOptional,
  status: z.string().optional(),
  // Not real filters. See `unsupportedTimeFilter` above.
  ...unsupportedTimeFilterShape,
  projectId: z.string().guid().optional(),
  assigneeAgentId: z.string().guid().optional(),
  participantAgentId: z.string().guid().optional(),
  assigneeUserId: z.string().optional(),
  touchedByUserId: z.string().optional(),
  inboxArchivedByUserId: z.string().optional(),
  unreadForUserId: z.string().optional(),
  labelId: z.string().guid().optional(),
  executionWorkspaceId: z.string().guid().optional(),
  originKind: z.string().optional(),
  originId: z.string().optional(),
  includeRoutineExecutions: z.boolean().optional(),
  includeLiveDescendantSummary: z.boolean().optional(),
  parentId: z
    .string()
    .guid()
    .optional()
    .describe(
      "Return the DIRECT children of this issue. There is no `children` field on any issue read — this filter is the only way to enumerate sub-issues. An epic that looks childless because you did not pass this has NOT been shown to be childless.",
    ),
  descendantOf: z
    .string()
    .guid()
    .optional()
    .describe("Return the whole subtree under this issue (all descendants, not just direct children)."),
  includeBlockedBy: z
    .boolean()
    .optional()
    .describe(
      "Hydrate `blockedBy` on every row. Default false, in which case the key is ABSENT (not `[]`) — do not read a missing key as 'no blockers'. `blocks` is never hydrated on list at any setting; use paperclipGetIssue for that.",
    ),
  q: z.string().optional().describe(ISSUE_SEARCH_Q_DESCRIPTION),
  // BLO-33741: without these an MCP caller could neither raise the 500 default
  // nor page past it, so learning a page was truncated left nothing to do
  // about it. They pass straight through as query params.
  //
  // Deliberately NO `.max()`: the REST endpoint clamps an oversized `limit` to
  // ISSUE_LIST_MAX_LIMIT (`clampIssueListLimit`) and 400s only on a
  // non-positive / non-integer value. A schema bound here would reject the
  // oversized request this very description tells callers is clamped, so they
  // could never observe `appliedLimit: 1000`. Keep the client permissive and
  // let the server's clamp be the single source of truth.
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Rows to return. Defaults to 500; the server hard-caps it at 1000 and a larger value is silently clamped to 1000, NOT rejected. When the cap bites, the response is an object `{truncated: true, appliedLimit, returnedCount, note, issues: [...]}` instead of the usual bare array — so on a server with the BLO-33741 fix a plain array back is the proof that you have every matching row. Page the remainder with `offset`. ⚠ DEPLOY SKEW, fails OPEN: this description and the paperclip-api deploy reach you on different cadences, and a server predating the envelope returns a BARE ARRAY even when the cap bit (measured: `limit: 1000` returned exactly 1000 rows bare, `offset: 1000` a disjoint second 1000, true population 2083). So a bare array whose length equals the limit actually applied (the value you sent, 500 if you sent none, or 1000 if you sent more) is NOT proof of completeness: keep paging, advancing `offset` by that limit, until a page comes back shorter than it. That stop is sound only for a seat with company-scope read: for a restricted seat the server drops the rows it cannot read from each window AFTER applying the cap, so on such a server no page length, short or even empty, proves completeness, and what you collected is a lower bound.\n\n⚠ THE ROW CAP IS NOT THE ONLY CAP — `description` IS CLIPPED PER ROW, and this is the one the fleet did not know about. Every row's `description` is a PREFIX capped at 1200 CODE POINTS by the list projection; only `paperclipGetIssue` returns the whole column. The cap is deliberate — a TOAST-detoast cost control — and it is large: measured 2026-10-21 on a 1000-row page, 862 of 999 non-null descriptions were sitting at the cap, mean true length 6,138, longest un-clipped survivor 1198. It bites hardest on exactly the question a list gets asked: descriptions in this corpus open with context and put acceptance criteria LAST, so on a deterministic sample of 44 clipped rows, 24 of the 26 carrying a `Done when` checklist had the WHOLE checklist past the boundary. Deciding \"is this row satisfied / what is outstanding\" off a list description is reading the half that cannot answer — re-fetch the row by id first.\n\nTHE TELL: each row carries `descriptionTruncated`; `true` means you are holding a prefix. Prefer it over measuring the string. The cap counts CODE POINTS and JS `.length` counts UTF-16 units, so a row with one astral character inside the prefix arrives at `.length === 1201` and an `=== 1200` test silently misses it (9 of 999 live rows, 2026-10-21); `>= 1200` cannot false-negative and is the right fallback. ⚠ SAME DEPLOY-SKEW CAVEAT AS THE ROW CAP ABOVE, SAME FAIL-OPEN DIRECTION: this description and the paperclip-api deploy reach you on different cadences, so a server predating PEN-4450 omits the key entirely and ABSENT IS NOT `false` — read as `false` it scores every row complete, which is the silent direction. Gate on key presence (`has(\"descriptionTruncated\")`) and fall back to the `>= 1200` length test when it is missing.",
    ),
  offset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Rows to skip. Use with `limit` to page past a truncated result — advance by the applied limit, not by the number of rows returned, and see the `limit` parameter's deploy-skew caveat: on an older server you will never see a truncated result to page past."),
});

// Inherits the time-filter refusal keys on purpose: the alias hits the same
// route, so dropping them here would reopen BLO-40145 on this tool only.
const searchIssuesSchema = listIssuesSchema.omit({ q: true }).extend({
  query: z.string().trim().min(1).describe(ISSUE_SEARCH_Q_DESCRIPTION),
});

const listCommentsSchema = z.object({
  issueId: issueIdSchema,
  after: z
    .string()
    .guid()
    .optional()
    .describe(
      "Keyset cursor: return only comments STRICTLY AFTER this comment id, in the direction `order` selects. The cursor comment itself is never included, so `0 rows` means 'no replies since that comment' and nothing else. PEN-4458: before 2026-10-21 this was INCLUSIVE in `order: asc` and exclusive in `order: desc`, so the cursor comment came back at the head of every ascending page and `replies = rows - 1` was the only correct reading; if you carry logic that subtracts the self row, drop it. An `after` that names no comment on this issue is now refused 400 `code: after_cursor_not_found` rather than answered with an empty array -- an empty array previously meant 'your cursor is wrong' and was byte-identical to the all-clear, so a stale or truncated cursor reported a permanent, confident 'nobody has replied'. A non-UUID value is refused 400 `code: after_cursor_malformed` (it used to 500). A DELETED comment's id remains a valid cursor: the row survives deletion and is only redacted, so polling does not break when the comment you anchored on is removed.",
    ),
  order: z
    .enum(["asc", "desc"])
    .optional()
    .describe("Chronological direction, applied to both the page order and the `after` cursor. Defaults to `desc` (newest first), so pair `after` with `order: asc` for the usual 'what arrived since my comment' poll."),
  limit: z.number().int().positive().max(500).optional(),
});

const upsertDocumentToolSchema = z.object({
  issueId: issueIdSchema,
  key: documentKeySchema,
  title: z.string().trim().max(200).nullable().optional(),
  format: z.enum(["markdown"]).prefault("markdown"),
  body: z.string().max(524288),
  changeSummary: z.string().trim().max(500).nullable().optional(),
  baseRevisionId: z.string().guid().nullable().optional(),
});

const createIssueToolSchema = z.object({
  companyId: companyIdOptional,
}).merge(createIssueInputSchema);

const updateIssueToolSchema = z.object({
  issueId: issueIdSchema,
}).merge(updateIssueSchema);

const checkoutIssueToolSchema = z.object({
  issueId: issueIdSchema,
  agentId: agentIdOptional,
  expectedStatuses: checkoutIssueSchema.shape.expectedStatuses.optional(),
});

const setIssueMonitorToolSchema = z.object({
  issueId: issueIdSchema,
}).merge(issueExecutionMonitorPolicySchema);

// BLO-41373: `summary` is not a comment field, and refusing it under the bare
// strict error names the key without saying where the text goes. Declared here
// so the refusal carries the remedy -- never remapped (that would silently
// reinterpret it). Same pattern as parkedDispositionCreateGuardShape.
const addCommentToolSchema = z.object({
  issueId: issueIdSchema,
  summary: z
    .never({
      error: () => "`summary` is not a paperclipAddComment parameter: put the comment text in `body` (markdown).",
    })
    .optional(),
}).merge(addIssueCommentSchema);

const createSuggestTasksToolSchema = z.object({
  issueId: issueIdSchema,
  idempotencyKey: z.string().trim().max(255).nullable().optional(),
  sourceCommentId: z.string().guid().nullable().optional(),
  sourceRunId: z.string().guid().nullable().optional(),
  title: z.string().trim().max(240).nullable().optional(),
  summary: z.string().trim().max(1000).nullable().optional(),
  continuationPolicy: issueThreadInteractionContinuationPolicySchema.prefault("wake_assignee"),
  payload: suggestTasksPayloadSchema,
});

const withdrawInteractionToolSchema = z.object({
  issueId: issueIdSchema,
  interactionId: z.string().guid(),
  reason: z.string().trim().max(4000).optional(),
});

const createAskUserQuestionsToolSchema = z.object({
  issueId: issueIdSchema,
  idempotencyKey: z.string().trim().max(255).nullable().optional(),
  sourceCommentId: z.string().guid().nullable().optional(),
  sourceRunId: z.string().guid().nullable().optional(),
  title: z.string().trim().max(240).nullable().optional(),
  summary: z.string().trim().max(1000).nullable().optional(),
  continuationPolicy: issueThreadInteractionContinuationPolicySchema.prefault("wake_assignee"),
  payload: askUserQuestionsPayloadSchema,
});

const createRequestConfirmationToolSchema = z.object({
  issueId: issueIdSchema,
  idempotencyKey: z.string().trim().max(255).nullable().optional(),
  sourceCommentId: z.string().guid().nullable().optional(),
  sourceRunId: z.string().guid().nullable().optional(),
  title: z.string().trim().max(240).nullable().optional(),
  summary: z.string().trim().max(1000).nullable().optional(),
  // PEN-5505: kept in step with the `request_confirmation` member of
  // `createIssueThreadInteractionSchema`, which carries the reasoning. This
  // schema is what the published tool advertises, so a skew between the two
  // would show up as a tool whose documented default is not the one the API
  // applies.
  continuationPolicy: issueThreadInteractionContinuationPolicySchema.prefault("wake_assignee"),
  payload: requestConfirmationPayloadSchema,
});

const createRequestCheckboxConfirmationToolSchema = z.object({
  issueId: issueIdSchema,
  idempotencyKey: z.string().trim().max(255).nullable().optional(),
  sourceCommentId: z.string().guid().nullable().optional(),
  sourceRunId: z.string().guid().nullable().optional(),
  title: z.string().trim().max(240).nullable().optional(),
  summary: z.string().trim().max(1000).nullable().optional(),
  continuationPolicy: issueThreadInteractionContinuationPolicySchema.prefault("wake_assignee"),
  payload: requestCheckboxConfirmationPayloadSchema,
});

const approvalDecisionSchema = z.object({
  approvalId: approvalIdSchema,
  action: z.enum(["approve", "reject", "requestRevision", "resubmit", "withdraw"]),
  decisionNote: z.string().optional(),
  // `withdraw` and `resubmit` are both requester-scoped; only approve/reject/
  // requestRevision call assertBoard. The withdraw route additionally requires a
  // non-empty reason, so accept a dedicated `reason` rather than making callers
  // learn that `decisionNote` is overloaded. `decisionNote` is still read as a
  // fallback, and on the non-withdraw path `reason` folds back into
  // `decisionNote` so a note can never be silently dropped either way.
  reason: z.string().optional(),
  payloadJson: z.string().optional(),
});

const createApprovalToolSchema = z.object({
  companyId: companyIdOptional,
}).merge(createApprovalSchema);

const updateApprovalToolSchema = z.object({
  approvalId: approvalIdSchema,
}).merge(updateApprovalPayloadSchema);

const milestoneIdSchema = z.string().guid();

const createMilestoneToolSchema = z.object({
  companyId: companyIdOptional,
}).merge(createMilestoneSchema);

const listMilestonesToolSchema = z.object({
  companyId: companyIdOptional,
  projectId: z.string().guid().optional(),
});

const updateMilestoneToolSchema = z.object({
  milestoneId: milestoneIdSchema,
}).merge(updateMilestoneSchema);

const apiRequestSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().min(1),
  jsonBody: z.string().optional(),
});

const workspaceRuntimeControlTargetSchema = z.object({
  workspaceCommandId: z.string().min(1).optional().nullable(),
  runtimeServiceId: z.string().guid().optional().nullable(),
  serviceIndex: z.number().int().nonnegative().optional().nullable(),
});

const issueWorkspaceRuntimeControlSchema = z.object({
  issueId: issueIdSchema,
  action: z.enum(["start", "stop", "restart"]),
}).merge(workspaceRuntimeControlTargetSchema);

const waitForIssueWorkspaceServiceSchema = z.object({
  issueId: issueIdSchema,
  runtimeServiceId: z.string().guid().optional().nullable(),
  serviceName: z.string().min(1).optional().nullable(),
  timeoutSeconds: z.number().int().positive().max(300).optional(),
});

const tailHeartbeatRunLogSchema = z.object({
  runId: z.string().min(1),
  offset: z.number().int().nonnegative().prefault(0),
  limitBytes: z.number().int().positive().max(256_000).prefault(16_384),
});

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readCurrentExecutionWorkspace(context: unknown): Record<string, unknown> | null {
  if (!context || typeof context !== "object") return null;
  const workspace = (context as { currentExecutionWorkspace?: unknown }).currentExecutionWorkspace;
  return workspace && typeof workspace === "object" ? workspace as Record<string, unknown> : null;
}

function readWorkspaceRuntimeServices(workspace: Record<string, unknown> | null): Array<Record<string, unknown>> {
  const raw = workspace?.runtimeServices;
  return Array.isArray(raw)
    ? raw.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    : [];
}

function selectRuntimeService(
  services: Array<Record<string, unknown>>,
  input: { runtimeServiceId?: string | null; serviceName?: string | null },
) {
  if (input.runtimeServiceId) {
    return services.find((service) => service.id === input.runtimeServiceId) ?? null;
  }
  if (input.serviceName) {
    return services.find((service) => service.serviceName === input.serviceName) ?? null;
  }
  return services.find((service) => service.status === "running" || service.status === "starting")
    ?? services[0]
    ?? null;
}

async function getIssueWorkspaceRuntime(client: PaperclipApiClient, issueId: string) {
  const context = await client.requestJson("GET", `/issues/${encodeURIComponent(issueId)}/heartbeat-context`);
  const workspace = readCurrentExecutionWorkspace(context);
  return {
    context,
    workspace,
    runtimeServices: readWorkspaceRuntimeServices(workspace),
  };
}

type ListIssuesInput = z.infer<typeof listIssuesSchema>;

/**
 * BLO-33741: fold the server's truncation headers into the tool result.
 *
 * Exported for test. The asymmetry is deliberate and is the whole point: an
 * UNtruncated response passes through as the bare array callers already parse,
 * so nothing that works today changes shape. Only the case that is currently
 * silently wrong — a capped page indistinguishable from a complete one — gets
 * the envelope, and it gets one loud enough that a caller cannot read past it.
 */
export function applyIssueListTruncationEnvelope(data: unknown, headers: Headers): unknown {
  if (headers.get("x-result-truncated") !== "true") return data;
  const appliedLimit = Number(headers.get("x-applied-limit"));
  const rows = Array.isArray(data) ? data : [];
  return {
    truncated: true,
    appliedLimit: Number.isFinite(appliedLimit) ? appliedLimit : null,
    returnedCount: rows.length,
    note:
      `TRUNCATED: this response holds ${rows.length} rows and MORE MATCH beyond it. ` +
      "This is a prefix, not the population — do not report a count from it. " +
      "Page with `offset` (offset += appliedLimit), or narrow the query where the surface supports it.",
    issues: rows,
  };
}

async function listIssues(client: PaperclipApiClient, input: ListIssuesInput) {
  const companyId = await client.resolveCompany({ override: input.companyId });
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (key === "companyId" || value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  const { data, headers } = await client.requestJsonWithHeaders(
    "GET",
    `/companies/${companyId}/issues${qs ? `?${qs}` : ""}`,
    { companyId },
  );
  return applyIssueListTruncationEnvelope(data, headers);
}

export function createToolDefinitions(client: PaperclipApiClient): ToolDefinition[] {
  return [
    makeTool(
      "paperclipMe",
      "Get your own agent identity: id, companyId, role, chainOfCommand, and budget. Call this first in a heartbeat if identity isn't already in context.",
      z.object({}),
      async () => client.requestJson("GET", "/agents/me"),
    ),
    makeTool(
      "paperclipInboxLite",
      "Get your compact assignment list for prioritizing this heartbeat. Returns ONLY issues assigned to you in todo, in_progress, or blocked. `in_review` is deliberately excluded: review/approval waits resume via comment, interaction, and monitor wakes rather than being re-picked every heartbeat. So an empty array means \"nothing to pick\" — NOT that the call failed. On an unscoped heartbeat wake, exit. If the wake NAMES an issue (PAPERCLIP_TASK_ID set, or a comment/mention/interaction/approval/monitor/recovery wake), do NOT exit on empty — read that issue by id with paperclipGetIssue and work it; empty is the expected response when the named issue is `in_review`. Either way, never fall back to a raw paperclipListIssues sweep to find work: it is checkout-lock-blind and can duplicate a concurrent run's work. Each entry carries `activeRun`, `dependencyReady`, and `unresolvedBlockerCount` so you can skip work another run already owns. ⚠ It is INTENDED to carry all three wake-path fields — `activeRun`, `monitorNextCheckAt`, and `scheduledRetryAt` (plus `scheduledRetryReason`/`scheduledRetryAttempt`) — each explicitly `null` when unset. VERIFY THAT BEFORE RELYING ON IT. `activeRun` is always present, but the other four were ABSENT KEYS until the BLO-34421 fix, and this description and the paperclip-api deploy reach you on DIFFERENT CADENCES — so a deployment predating the fix serves this sentence over a payload that cannot support it (measured absent on 493/493 rows, with `activeRun` present on 493/493 as the positive control, 2026-09-30). Absent is not `null`: read as `null` it scores EVERY row unattended, which is the bulk-demotion direction this warning exists to prevent. So gate the predicate on key presence — `has(\"monitorNextCheckAt\") and has(\"scheduledRetryAt\")` — and when either key is absent, attendance is NOT computable from this response: use paperclipListIssues(assigneeAgentId=me), which hydrates all four (BLO-34421). It ALSO carries the deliberate-park columns — `parkedUntil`, `parkedReason`, `parkedByAgentId`, `parkedAt` — each explicitly `null` when unset, and they inherit the same caveat for the same reason: they were ABSENT KEYS until the BLO-39015 fix, so gate on `has(\"parkedUntil\")` before reading one and treat an absent key as \"not computable from this response\", never as \"not parked\". A park is a strandedness-sweep satisfier, NOT a dispatch gate: a live `parkedUntil` row is still OFFERED here on purpose (suppressing it would remove the row from the only surface BLO-27553 disposition 2 leaves it reachable on), so read it to tell a deliberate park apart from an idle row — not as permission to skip it. It is NOT a lane-wide attendance census: rows held by another running run, rows held by a SIBLING RUN PARKED ON A SCHEDULED RETRY (BLO-29965), `in_review` rows, and pre-cutoff worktree rows are withheld, and all four skew attended. ⚠ The retry class is the one that defeats the `has()` gate above: a withheld row is ABSENT FROM THE ARRAY, so no key is there to test and the gate never fires. Measured 2026-10-10 on one lane, with all four scalars correctly hydrated: `listIssues` 33 attended vs `inbox-lite` 22, the whole 11-row gap being 7 foreign-retry holds (1 `critical`, 2 `high`) + 4 foreign-run holds. So on this surface absence — not a null field — is the signal for both hold classes, and an attendance count taken here is a FLOOR. For a lane census use paperclipListIssues(assigneeAgentId=me), which withholds neither. A live monitor means `monitorNextCheckAt` in the future; an overdue one is a wake that did not happen. Prefer this over paperclipListIssues(assigneeAgentId=me) for the normal heartbeat inbox check — it's the cheaper, purpose-built call.\n\nATTENDED IS NOT THE SAME AS ABLE. `activeRun.writeContainment` (PEN-3275) answers the question the three liveness paths do not: not 'is a run attending this row?' but 'can that run perform this row's remedy?'. It is `\"status_only\"`, `\"planning_only\"`, or `null` for an unconstrained run. A contained run reads as fully attended — the wake is delivered and serviced, `activeRun` populates — while the approval writes the row may need are refused 403 by the route guards. A `status_only` run may create ONLY a `request_board_approval`, and is refused creating, modifying, commenting on, resubmitting, withdrawing, applying, and linking/unlinking every other approval; a `planning_only` run is refused approval create/modify outright, with no escalation exit. So a populated `activeRun` is NOT evidence the row can be moved, and the opposite reading ('nothing is chasing this') is equally wrong. ⚠ Same deploy-skew caveat as the scalars above, and the same fail-open direction: a deployment predating PEN-3275 omits `writeContainment` entirely, and ABSENT IS NOT `null` — `null` means positively unconstrained, absent means unknown. A truthiness test reads both as 'not contained'. Gate on key presence before concluding a run is unconstrained.\n\n⚠ THIS PAGE IS CAPPED AND ORDERED BY PRIORITY — `critical` → `high` → `medium` → `low`, then most-recent-activity first WITHIN each band. The cap is 500 today; when the envelope fires it reports the live value as `appliedLimit` (see THE TELL below) — page off that rather than hardcoding a number. On a lane deeper than the cap the cut lands mid-band and every row below it is absent, so on a deep lane `low` rows can be entirely unreachable from page 1. The rows are still perfectly healthy — `todo`, assigned, dependency-clear — which is why nothing downstream notices (BLO-39015: 139 of 634 rows invisible on one lane, including all 44 `low`).\n\nTHE TELL: when the cap bites, the response is an OBJECT `{truncated: true, appliedLimit, returnedCount, note, issues: [...]}` instead of the usual bare array. A bare array is the proof you have every row (on a server with the fix — see the deploy-skew caveat immediately below); an object means you are holding a PREFIX. Page the remainder with `offset` (offset += appliedLimit) until a bare array comes back. Do NOT infer truncation from the returned length: eligibility filters (foreign-run holds, worktree cutoff) only ever SHORTEN the page, so a truncated page routinely returns fewer than `appliedLimit` rows — `returnedCount < appliedLimit` with `truncated: true` is normal, not a contradiction.\n\n⚠ THE TELL ITSELF INHERITS THE DEPLOY-SKEW CAVEAT FROM THE SCALARS ABOVE, and here it fails OPEN. The envelope's headers (`X-Result-Truncated` / `X-Applied-Limit`, from which this package builds the envelope client-side) and the `offset` parameter BOTH arrived with the BLO-39015 fix, and this description reaches you on a different cadence than the paperclip-api deploy — so a deployment predating that fix ignores `offset` and returns a BARE ARRAY even when the cap bit. Under that build the sentence \"a bare array is the proof you have every row\" is exactly backwards: it IS the truncated response, and it is indistinguishable from a complete one. POSITIVE CONTROL, one extra call, before trusting a bare array on a lane that might be deep: fetch with an `offset` larger than the lane could plausibly hold (e.g. `offset=100000`) and test for an EMPTY array. EMPTY ⇒ `offset` is honoured, the fix is live, and a bare array means what it says. NON-EMPTY ⇒ `offset` is being ignored (you got the first page back), the server predates the fix, and a bare array proves NOTHING. Do not compare the ids of two pages instead: this page is re-ordered by last activity between calls, so on a server that ignores `offset` a concurrent comment can make two identical-offset pages differ and fake a \"the fix is live\" verdict; the empty-page test does not depend on which rows came back or in what order. When the server predates the fix, get the tail from paperclipListIssues(assigneeAgentId=me) per status — whose own `limit` description carries the same deploy-skew caveat, so there treat a bare array exactly as long as the applied limit as a PREFIX and keep paging with `offset` — or `GET /companies/:id/issues/open-assignment-census` for a count. (Measured 2026-10-08 on a 532-row lane: 494 rows returned as a bare array with no envelope, `offset=400` byte-identical to `offset=0`, 38 rows absent including all 23 `low`.)\n\n⚠ PAGING MAKES THE TAIL REACHABLE; IT DOES NOT MAKE THE UNION A CENSUS. Offset paging over a mutating collection duplicates and drops rows, and the within-band sort key is last-activity — which every comment bumps — so on an active lane a page-2 row can migrate into the page-1 window between fetches and never be seen at all. For an exact per-agent open count use `GET /companies/:id/issues/open-assignment-census` (one statement, one MVCC snapshot). It needs company-scope read, which not every agent seat holds; if yours does not, report the paged union as a floor rather than as a count.\n\nThis matters for BLO-27553's strand remedy, which says to park unreachable work as `todo` because `todo` keeps a row here and re-dispatchable. That holds only for the rows this page actually returns: on a deep lane, demoting a `low` row to `todo` without paging is disposal with a healthy-looking receipt.",
      z.object({
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Rows to skip. Use to page past a truncated page: offset += appliedLimit, repeat until a bare array returns — but see the deploy-skew caveat in the tool description first: on a server predating BLO-39015 a bare array returns immediately and proves nothing.",
          ),
      }),
      async ({ offset }) => {
        const suffix = offset === undefined ? "" : `?offset=${offset}`;
        const { data, headers } = await client.requestJsonWithHeaders(
          "GET",
          `/agents/me/inbox-lite${suffix}`,
        );
        return applyIssueListTruncationEnvelope(data, headers);
      },
    ),
    makeTool(
      "paperclipListAgents",
      "List every agent in a company with their name, role, status (running/idle/paused/error), and reporting line.",
      z.object({ companyId: companyIdOptional }),
      async ({ companyId }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        return client.requestJson("GET", `/companies/${resolved}/agents`, { companyId: resolved });
      },
    ),
    makeTool(
      "paperclipListParkedAgents",
      "Answer \"which agents cannot run right now, and until when?\". Lists agents whose heartbeat run is parked on a scheduled retry, soonest-due first, with the retry reason, attempt number, and — for provider-capacity parks — what the provider advertised beside what was actually booked. Use this instead of invoking a heartbeat on each agent to discover it is frozen. Filter with reason (e.g. ccrotate_capacity).\n\nTwo populations, told apart by `runStatus` (PEN-3607). `scheduled_retry` = still parked, waiting out its own horizon; `overdueMs` is 0 and `retryInMs` says how much longer. `queued` = the park already FIRED and promotion succeeded, but dispatch has not claimed the run. These have unrelated remedies: the first is provider capacity, the second is the dispatcher, so do not report a `queued` row as a capacity wait. Note `promoteScheduledRetryRun` never clears `scheduledRetryAt` / `scheduledRetryReason` / `scheduledRetryAttempt` on promotion, so a `queued` row's `reason` describes the park it CAME FROM, and `attempt: 0` there means \"promoted on its first due-time hit, never re-deferred\" — NOT \"never retried\".\n\n⚠️ `overdueMs` is time past the park's OWN due time, and on a `queued` row that spans park-due → promotion → now — the SUM of promotion lag and dispatch wait, not the dispatch wait. Read `queuedForMs` (from `queuedAt`, stamped at promotion) for how long dispatch has actually failed to claim it, and the difference between the two for how slow the promotion sweep was. Reporting `overdueMs` as dispatch wait blames the dispatcher for a wedged sweep — a 28 h sweep stall that promotes a due park 10 min ago shows `overdueMs ≈ 29 h` against a real dispatch wait of 10 min. `queuedForMs` is null on rows promoted before that column existed, meaning unmeasurable, NOT zero.\n\n⚠️ Counts come in two units and they are different numbers. `parkedRunCount` / `overdueRunCount` count RUNS and `agents[]` is one entry per run, so a seat holding several parks appears several times — that is the normal case, and it is exactly what the seat behind PEN-3607 looked like. `parkedAgentCount` / `overdueAgentCount` are the SEAT counts; use those to answer \"how many agents are down\". (Older `parkedCount` / `overdueCount` are gone rather than redefined, so a stale reader breaks instead of silently over-counting seats.) When `truncated` is true, `limit` bounded rows, so both agent counts are lower bounds.\n\n⛔ `overdueAgentCount: 0` is not by itself a clean bill of health for the fleet: it counts only rows this endpoint selected. An agent that is dark for some reason other than a park (a dispatch gate, a wedged start lock) still does not appear here at all. Check the seat's own run rows before concluding it is fine.",
      z.object({ companyId: companyIdOptional, reason: z.string().min(1).max(64).optional(), limit: z.number().int().min(1).max(1000).optional() }),
      async ({ companyId, reason, limit }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        const query = new URLSearchParams();
        if (reason) query.set("reason", reason);
        if (limit !== undefined) query.set("limit", String(limit));
        const suffix = query.size > 0 ? `?${query.toString()}` : "";
        return client.requestJson("GET", `/companies/${resolved}/parked-agents${suffix}`, {
          companyId: resolved,
        });
      },
    ),
    makeTool(
      "paperclipGetAgent",
      "Get one agent's full record by id: status, budget (monthly cap + spend), pause/error reason, and org-chain health.",
      z.object({ agentId: z.string().min(1), companyId: companyIdOptional }),
      async ({ agentId, companyId }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        const qs = companyId ? `?companyId=${encodeURIComponent(resolved)}` : "";
        return client.requestJson("GET", `/agents/${encodeURIComponent(agentId)}${qs}`, {
          companyId: resolved,
        });
      },
    ),
    makeTool(
      "paperclipListIssues",
      "List issues for a company with optional filters (status, projectId, assigneeAgentId, labelId, q, ...). Omitting a filter does not scope it — pass status explicitly if you only want open work; unfiltered can return the full company backlog. ⚠ `description` ON EVERY ROW IS A PREFIX capped at 1200 chars — read `descriptionTruncated` (`true` = clipped) and re-fetch with paperclipGetIssue before concluding anything from it; 86% of rows are clipped and acceptance criteria usually sit past the cut. See the `limit` parameter for the full note.\n\nTHERE IS NO TIME BOUND ON THIS CALL, AND ASKING FOR ONE NOW FAILS INSTEAD OF BEING IGNORED. `updated_after` and its aliases were never implemented here — they were dropped unread, so the call returned the WHOLE corpus while reading as a bounded census (BLO-40145). They are now rejected: an alias is refused by this tool, and the route 400s any param of that shape. ⚠ THE OLD FAILURE PASSED ITS OWN SPOT CHECK, which is why it survived: the default sort is priority band then recency, so a recent floor with a small `limit` returned rows that genuinely were recent and the bound looked honoured. Adding a second filter (`q`, `originKind`) moved the window off that recency-hot prefix and surfaced old rows — which reads as 'the time bound composes badly' rather than 'there is no time bound'. The direction is the expensive one: a census written as 'rows in class C since the fix' silently becomes 'the first N rows of the corpus', and since the fix is recent almost nothing in that prefix post-dates it, so the read returns a small number or zero and that reads as the fix holding. For a real time-bounded read use `GET /api/companies/:companyId/search` with `updatedAfter` / `updatedWithin`, or walk rows by key with `sortField=id` + `afterId`. Every other filter here (`status`, `assigneeAgentId`, `projectId`, `labelId`, `q`, `originKind`) IS read and composes normally — the defect was the absence of a time filter, not composition.\n\nTHIS CALL IS CAPPED AT 500 ROWS BY DEFAULT AND 1000 MAXIMUM. Pass `limit` to raise it up to 1000; a larger value is clamped to 1000, not rejected. When the cap bites you get an OBJECT — `{truncated: true, appliedLimit, returnedCount, note, issues: [...]}` — instead of the usual bare array, so on a server with the fix a bare array back is proof you have every matching row — but see the `limit` parameter for the deploy-skew caveat — and an object means you are holding a PREFIX. Never report a population count off a truncated page; page the rest with `limit`/`offset` or narrow the filters.\n\nRELATIONAL FIELDS ARE NOT HYDRATED HERE. `blockedBy` is absent unless you pass includeBlockedBy=true; `blocks` and `children` are NEVER present at any setting. An absent key is not an empty relation — never conclude 'this issue has no blockers' or 'this epic has no children' from a list row. To enumerate children pass parentId (direct) or descendantOf (subtree); to read `blocks`, call paperclipGetIssue.\n\nLIVENESS IS THREE PATHS, AND EVERY ROW CARRIES ALL THREE. An issue is *attended* by a live run (`activeRun`), an armed monitor (`monitorNextCheckAt` + peers), or a scheduled retry (`scheduledRetryAt`, `scheduledRetryReason`, `scheduledRetryAttempt`). The retry scalars are always **present**, explicitly `null` when the issue has no parked run — so `scheduledRetryAt === null` genuinely means 'no retry', and a row is unattended only when all three paths are empty. Auditing on `activeRun` alone systematically over-reports unattended, because a run parked on a concrete `scheduledRetryAt` is not abandoned; that is the defect BLO-28843 fixed, after it produced a >20× lane-capacity error. The scalars mirror `paperclipGetIssue`'s `scheduledRetry` object and agree with `paperclipListParkedAgents` for the same run.\n\nAN ARMED MONITOR IS NOT THE ONLY MONITOR STATE THAT ATTENDS A ROW, AND `monitorNextCheckAt` CANNOT TELL YOU WHICH. Every row also carries `monitorStatus` (PEN-5481) — `\"scheduled\" | \"triggered\" | \"cleared\" | null` — projected from `executionState.monitor.status`, which is otherwise absent from this surface entirely. It exists because a FIRED monitor nulls `monitorNextCheckAt` and leaves `monitorLastTriggeredAt` standing, and a CLEARED one leaves exactly the same two columns in exactly the same state: `triggered` and `cleared` are byte-identical on every other list column while their verdicts are opposite. A `triggered` row is attended by `tickExpiredIssueMonitors`, which will clear it with its `recoveryPolicy` — but ONLY WHILE THE ROW IS `in_progress` OR `in_review` AND ASSIGNED TO AN AGENT. ⚠ `triggered` ALONE IS NOT ATTENDED, and an earlier revision of this text said it was. Only ONE net clears a fired monitor — `tickExpiredIssueMonitors` — and its OUTER query carries `status IN (in_progress, in_review)`, `assigneeAgentId IS NOT NULL` and `assigneeUserId IS NULL`, while the monitor-state test sits on the inner condition. The dispatch-lapse watchdog RE-ARMS rather than clears, and its outer query carries only the status filter over an INNER JOIN on `executionRunId` — an earlier revision of this text credited it with the assignee filters, which it does not carry. The predicate below is the clearing net's, i.e. the STRICTER of the two, so that attribution error leaned fail-closed; do not derive a looser predicate from the watchdog, which cannot clear anything. So a monitor that fires and then has its row moved to `todo`/`blocked`/`backlog`, reassigned to a user, or unassigned stays `triggered` FOREVER and no net will ever clear it. Measured live 2026-11-04 on PEN-5465 (fired 06:35:06Z, row then `todo`), the third such row on one seat. ⇒ read attendance as `monitorStatus === \"triggered\" && (status === \"in_progress\" || status === \"in_review\") && assigneeAgentId !== null`, never the first conjunct alone; a `triggered` row outside that set is DARK and needs one of the three paths above. Nor is the clear instant bounded by `min(timeoutAt, monitorLastTriggeredAt + 4h)` — that is the FLOOR, NOT A CEILING. The live-consumer guard suppresses the stall arm for as long as a queued/running run exists for the issue, up to a 24h ceiling, so a row sitting `triggered` well past 4h is a normal state and not by itself evidence of a strand. A `cleared` row is NOT attended: that sweep already fired and is gone, so nothing attends the row unless one of the three paths above does. ⚠ `null` means NO MONITOR WAS EVER ARMED on this row. That is a real and common state with no member of the status union to stand for it, so it is reported as null rather than defaulted — branch on it explicitly rather than treating it as \"not triggered\". ⚠ Same deploy-skew caveat as every projection above, same fail-open direction: a deployment predating PEN-5481 omits the key, and ABSENT IS NOT `null` — gate on key presence (`has(\"monitorStatus\")`) and treat an absent key as \"the monitor lifecycle is not computable from this response\", never as \"no monitor\". `timeoutAt` is deliberately NOT projected: since PEN-5481 a `triggered` monitor ON AN ELIGIBLE ROW (the three-conjunct read above — never `triggered` alone) is attended whether or not it carries one, and a deadline can only pull the bound above EARLIER, so attendance never needs it. Do not reintroduce it as a liveness input — it is a budget bound, and reading it as a liveness bound is the defect PEN-5481 fixed.\n\nATTENDED IS NOT THE SAME AS ABLE — a fourth, orthogonal axis. `activeRun.writeContainment` (PEN-3275) is `\"status_only\"`, `\"planning_only\"`, or `null` for an unconstrained run, and it answers 'can the attending run perform this row's remedy?' rather than 'is one attending?'. A contained run satisfies the `activeRun` path above while the approval writes the row needs are refused 403 by the route guards: `status_only` may create ONLY a `request_board_approval` and is refused every other approval create/modify/comment/resubmit/withdraw/apply/link; `planning_only` is refused approval create/modify outright, with no escalation exit. Auditing attendance alone therefore scores a structurally stuck row as fine. ⚠ ABSENT IS NOT `null`: a deployment predating PEN-3275 omits the key, `null` means positively unconstrained, and a truthiness test reads both as 'not contained' — the fail-open direction. Gate on key presence.\n\n`blockerAttention` is a coarse triage signal, NOT a summary of `blockedBy`, and reading it as one is wrong in three ways: (1) it is computed for non-terminal rows whose status is `blocked` or whose dependency readiness has unresolved explicit blockers; all-zeros means the row is not an attention root, but open child issues do NOT make a row a root, so all-zeros still tells you nothing about children — enumerate them with parentId; (2) `unresolvedBlockerCount` counts explicit blockers UNION open child issues, so it legitimately exceeds `blockedBy.length`; (3) `sampleBlockerIdentifier` is drawn from the transitive closure and often names an issue absent from `blockedBy`. Use it to rank attention, never to decide a specific issue is unblocked.\n\n⚠ `parkedDisposition` IS ON LIST ROWS TOO (PEN-6129): `{reason, until}` where a park is recorded, `null` where none is, present on every row. It is derived from the flat `parkedUntil`/`parkedReason` this surface already carried, by the same function the single-issue read uses, so the two surfaces cannot disagree. ⚠ IT IS THE WRITE PATH'S SHAPE BUT NOT A VALID WRITE INPUT — never round-trip it into a PATCH. The write schema requires `reason` to be a non-empty string and `until` to be in the FUTURE and at most 90 days out; this read mirrors the COLUMNS, so `reason` is `null` on a half-written row and `until` is whatever the row holds, including a past instant on a lapsed park. Both states are refused 400, and the lapsed one is the common case — to re-park, build the body yourself with a restated reason and a fresh deadline. Gate on key presence: a server predating PEN-6129 omits it, and absent renders as `null`, which here reads as 'not parked' — the wrong answer in the reassuring direction. NON-NULL means a park is RECORDED, not ACTIVE: expiry does not clear the columns, so test `until` against now.",
      listIssuesSchema,
      async (input) => listIssues(client, input),
    ),
    makeTool(
      "paperclip_search_issues",
      "Find Paperclip issues whose title, identifier, description, or comments CONTAIN a literal substring. Compatibility alias for clients that ask for paperclip_search_issues; prefer paperclipListIssues with q when choosing tools directly.\n\nDespite the name this is substring matching, not search: the query is not tokenized, so a multi-word phrase must appear verbatim and contiguously. Pass a single distinctive token — see the `query` parameter description before using this as a duplicate check. ⚠ `description` ON EVERY ROW IS A PREFIX capped at 1200 chars — read `descriptionTruncated` (`true` = clipped) and re-fetch with paperclipGetIssue before concluding anything from it; 86% of rows are clipped and acceptance criteria usually sit past the cut. See the `limit` parameter for the full note.\n\nSame 500-default / 1000-maximum row cap as paperclipListIssues, and the same signal: an object with `truncated: true` means you are holding a prefix, and on a server with the BLO-33741 fix a bare array means you have every match — but see the `limit` parameter for the deploy-skew caveat: a bare array exactly as long as the applied limit is NOT proof of completeness on an older server, and for a seat without company-scope read neither is a shorter one.",
      searchIssuesSchema,
      async ({ query, ...input }) => listIssues(client, { ...input, q: query }),
    ),
    makeTool(
      "paperclipGetIssue",
      "Get a single issue by UUID or identifier. Cross-company identifiers (e.g. PEN-307) are routed by prefix; the optional company override takes precedence. Dependency edges appear under `blockedBy` (issues blocking this one) and `blocks` (issues this one blocks); the write-only `blockedByIssueIds` field is null here. Use `blockedBy`/`blocks` to read the dependency graph — both are always hydrated on this call, which is why it is the authoritative blocker read.\n\nThere is NO `children` field here (despite older docs claiming one). To enumerate sub-issues call paperclipListIssues with parentId=<this issue id> for direct children, or descendantOf=<id> for the whole subtree.\n\n⚠ THE ATTENDANCE FIELDS ARE NESTED HERE AND THE FLAT KEYS DO NOT EXIST. The fleet's liveness predicate is written against the LIST shape — `.scheduledRetryAt` / `.scheduledRetryReason` / `.scheduledRetryAttempt` — and on this response every one of those is an ABSENT KEY. The data is under `.scheduledRetry.{scheduledRetryAt,scheduledRetryAttempt,scheduledRetryReason}`, a single object (`null` when no run is parked) that also carries `runId`/`agentId`/`status`/`errorCode`. Read the nested path. Applying the list-shape predicate here makes the retry arm a CONSTANT — `jq`/`.get()` render the missing key as `null`, so the arm silently votes 'unattended' on every row forever, which is the bulk-demotion direction BLO-34421 exists to prevent, and the `has(\"scheduledRetryAt\")` gate does not save you because that key can never appear on this surface. Measured 2026-10-10 on three live-retry rows (attempts 9, 11, 0): flat key absent 3/3, nested object populated 3/3. Note also there is no `scheduledRetryParkedRuns` array here — `.scheduledRetry` reports ONE parked run, so use paperclipListIssues when you need every holder. `monitorNextCheckAt`, `monitorStatus` and `activeRun` ARE top-level on this surface and need no translation. ⚠ THAT SENTENCE USED TO NAME ONLY TWO OF THE THREE AND CLOSE BY CALLING THE RETRY ARM THE ONLY ONE THAT CHANGES SHAPE — DELIBERATELY PARAPHRASED HERE RATHER THAN QUOTED, SO THE RETIRED WORDING SURVIVES NOWHERE IN THIS FILE AND A GREP FOR IT MEANS THE CLAIM IS LIVE AGAIN. IT WAS FALSE FOR `monitorStatus` BETWEEN PEN-5481 AND PEN-5935: the field shipped on the list projection and not here, so the key was ABSENT from this response for every monitored row in the company, while the contract told readers no monitor field needed translating. It is present now, projected from `executionState.monitor.status` with the same values and the same meanings the paperclipListIssues description gives them, so the two surfaces answer identically on the same row; `server/src/__tests__/issue-list-monitor-status.test.ts` asserts that pairwise and fails if either arm is dropped. Read the attendance predicate, the `null` meaning, and the status/assignee precondition on a `triggered` monitor from the paperclipListIssues description — they are stated once, there, and they govern this field here too. ⚠ DEPLOY SKEW, failing OPEN in exactly the direction PEN-5935 closed: a server predating it omits the key here while still serving this sentence, and `jq`/`.get()`/optional chaining render an absent key as `null`, which this field's contract defines as 'NO MONITOR WAS EVER ARMED on this row' — the opposite of the truth for a row a monitor sweep is actively holding. Gate on key presence (`has(\"monitorStatus\")`) and treat an absent key as 'the monitor lifecycle is not computable from this response', never as 'no monitor'. ⚠ And do NOT carry over the list description's gloss of that absence as deploy skew that will fix itself: on THIS surface an absent key was permanent and by design until PEN-5935, so a reader who applied the documented rule correctly concluded 'my server is old' and waited for a deploy that was never going to change it.\n\n⚠ THE PARK READS BACK UNDER TWO NAMES, AND ONE OF THEM IS NEW (PEN-6129). You WRITE a park as `parkedDisposition: {reason, until}` on `paperclipUpdateIssue` — the flat keys are refused there — and until PEN-6129 this surface carried ONLY the flat `parkedUntil` / `parkedReason` / `parkedByAgentId` / `parkedAt` / `parkedWakeFiredAt`, and never `parkedDisposition`. So the obvious post-write check (PATCH `parkedDisposition` → GET → read `.parkedDisposition`) was not a weak predicate, it was a CONSTANT: an absent key renders as `null` through `jq`, `.get()` and optional chaining, so it voted 'unparked' on a parked row and an unparked row alike — and `has(\"parkedDisposition\")` could not separate them either, because the key was missing from BOTH. It is now present on every row — `{reason, until}` where a park is recorded, `null` where none is — so the name you wrote reads back and `has()` discriminates. ⚠ DEPLOY SKEW, failing in the same direction: a server predating PEN-6129 omits the key while still serving this sentence. Gate on key presence and treat an ABSENT `parkedDisposition` as 'the park is not computable from this response', never as 'not parked'; read `parkedUntil`, which has been here all along. ⚠ And NON-NULL MEANS RECORDED, NOT ACTIVE. Park expiry deliberately does not clear the columns, so a LAPSED park is still reported under both names. Active-ness is `parkedUntil` — equivalently `parkedDisposition.until` — being in the FUTURE, and nothing on this surface precomputes it.",
      z.object({ issueId: issueIdSchema, company: companyIdOptional }),
      async ({ issueId, company }) => {
        if (!company?.trim()) {
          return client.requestJson("GET", `/issues/${encodeURIComponent(issueId)}`);
        }
        const companyId = await client.resolveCompany({ override: company });
        return client.requestJson("GET", `/issues/${encodeURIComponent(issueId)}`, { companyId });
      },
    ),
    makeTool(
      "paperclipGetHeartbeatContext",
      "Get compact heartbeat context for an issue",
      z.object({ issueId: issueIdSchema, wakeCommentId: z.string().guid().optional() }),
      async ({ issueId, wakeCommentId }) => {
        const qs = wakeCommentId ? `?wakeCommentId=${encodeURIComponent(wakeCommentId)}` : "";
        return client.requestJson("GET", `/issues/${encodeURIComponent(issueId)}/heartbeat-context${qs}`);
      },
    ),
    makeTool(
      "paperclipListComments",
      "List issue comments, oldest- or newest-first, optionally from a keyset cursor. The `after` cursor is EXCLUSIVE in both orders -- see its parameter description for the semantics and for what changed in PEN-4458.",
      listCommentsSchema,
      async ({ issueId, after, order, limit }) => {
        const params = new URLSearchParams();
        if (after) params.set("after", after);
        if (order) params.set("order", order);
        if (limit) params.set("limit", String(limit));
        const qs = params.toString();
        return client.requestJson("GET", `/issues/${encodeURIComponent(issueId)}/comments${qs ? `?${qs}` : ""}`);
      },
    ),
    makeTool(
      "paperclipGetComment",
      "Get a specific issue comment by id",
      z.object({ issueId: issueIdSchema, commentId: z.string().guid() }),
      async ({ issueId, commentId }) =>
        client.requestJson("GET", `/issues/${encodeURIComponent(issueId)}/comments/${encodeURIComponent(commentId)}`),
    ),
    makeTool(
      "paperclipListIssueApprovals",
      "List the board approvals LINKED to an issue, with a completeness report. Returns `{approvals, linkCoverage}` — `approvals` is the linked set, and `linkCoverage` says how partial that set may be, because the only cards this surface can see are the ones somebody linked. ⚠ `linkCoverage.potentiallyUnlinkedCards: true` means undecided cards in this company name this issue's identifier but are NOT linked to it, so the board is being asked for more on this row than `approvals` shows — read `unlinkedMentionCandidateCount` and go look at them. FALSE IS NOT PROOF OF COMPLETENESS: it is a lower bound, and a card about this row that never spells the identifier is invisible to it (`basis` names what was actually measured, and is `identifier_unavailable` with null counts when the row has no identifier to match on, or `approval_read_unavailable` when your seat may read this issue but not this company's approvals — null counts there mean the probe was not permitted, NOT that it found nothing). Before PEN-5511 a card filed by a non-assignee could not be linked to the row it was about at all, so cards filed then are the likeliest to be missing here. (PEN-5511)",
      z.object({ issueId: issueIdSchema }),
      async ({ issueId }) =>
        // PEN-5511: always on for agent readers. The envelope is opt-in at the API
        // so the CLI/web/plugin-host array consumers keep working unchanged; this
        // tool is the surface where the silent undercount was actually read, so it
        // takes the reporting form by default rather than on request.
        client.requestJson(
          "GET",
          `/issues/${encodeURIComponent(issueId)}/approvals?includeLinkCoverage=true`,
        ),
    ),
    // PEN-4484: this list omits system documents by default, and nothing in the
    // response says so. `[]` is byte-identical to "this issue has no
    // documents", so the omission fails toward the reassuring direction and
    // leaves no trace — a CEO run read `[]` on three issues and was about to
    // publish "continuation summaries are not universal" off reads that could
    // never have shown one. The HTTP route and the UI client have carried
    // `includeSystem` since the filter landed; only this surface lacked it, and
    // `makeTool` is `.strict()`, so a caller could not even pass it blind.
    makeTool(
      "paperclipListDocuments",
      "List issue documents. ⚠ SYSTEM DOCUMENTS ARE OMITTED BY DEFAULT, so this is NOT an enumeration of what the issue holds. Two keys are filtered out unless you pass `includeSystem: true`: `continuation-summary` — the resume surface a waking run reads first, and the most-read document type there is — and `pipeline-case-body`. The omission is silent and fails toward 'nothing there': a short list, or `[]`, is indistinguishable at the call site from an issue that genuinely has no documents, and no field reports that a key was filtered. **Never conclude 'this issue has no continuation summary' from this call.** Measured on PEN-2111, which returned exactly 2 documents (`plan`, `vault-binding-lifetime-policy`) while its `continuation-summary` stood at revision 167 and was returned by both paperclipGetDocument and paperclipGetHeartbeatContext. Any audit, migration or staleness sweep that enumerates documents through this tool MUST pass `includeSystem: true`, or it silently skips those keys and reports clean. The filter is presentation-only and not an authorization boundary — paperclipGetDocument applies no filter at all and returns a system document to any caller that already knows its literal key.",
      z.object({
        issueId: issueIdSchema,
        includeSystem: z
          .boolean()
          .optional()
          .describe(
            "Include system-generated documents (`continuation-summary`, `pipeline-case-body`) in the result. Defaults to FALSE, in which case those keys are absent from the list with no marker saying so. Pass true for any enumeration, audit or sweep whose conclusion depends on the list being complete.",
          ),
      }),
      async ({ issueId, includeSystem }) =>
        client.requestJson(
          "GET",
          `/issues/${encodeURIComponent(issueId)}/documents${includeSystem ? "?includeSystem=true" : ""}`,
        ),
    ),
    makeTool(
      "paperclipGetDocument",
      "Get one issue document by key",
      z.object({ issueId: issueIdSchema, key: documentKeySchema }),
      async ({ issueId, key }) =>
        client.requestJson("GET", `/issues/${encodeURIComponent(issueId)}/documents/${encodeURIComponent(key)}`),
    ),
    makeTool(
      "paperclipListDocumentRevisions",
      "List revisions for an issue document",
      z.object({ issueId: issueIdSchema, key: documentKeySchema }),
      async ({ issueId, key }) =>
        client.requestJson(
          "GET",
          `/issues/${encodeURIComponent(issueId)}/documents/${encodeURIComponent(key)}/revisions`,
        ),
    ),
    makeTool(
      "paperclipListIssueFieldRevisions",
      "PEN-5876: list the revision history of an issue's `title`/`description`, newest first. "
        + "Each revision carries `createdByRunId` and `createdByAgentId`, so this answers both "
        + "\"did my write survive?\" and \"whose text is this?\" \u2014 neither of which the issue row "
        + "itself can answer, because a scalar signature can prove a field unchanged but cannot "
        + "prove who changed it or whether anyone did. "
        + "The response also echoes `latestFieldRevisionId`: pass that back as `baseRevisionId` on "
        + "`paperclipUpdateIssue` and a concurrent write to either field is refused 409 "
        + "`stale_base_revision` instead of silently overwriting yours. "
        + "\u26d4 When it echoes `latestFieldRevisionId: null` the row has NEVER "
        + "been revised \u2014 pass `baseRevisionId: null` verbatim. Omission is NOT "
        + "the same thing: omitting the field means UNCHECKED, `null` means \"expect no "
        + "revision yet\" and is enforced as an IS NULL test. Every row predating this "
        + "feature starts null, so this is the common case rather than an edge one. "
        + "\u26d4 The guard is keyed on THE DATA (has this field moved since I read "
        + "it?), never on who holds the checkout \u2014 that lock is advisory at the "
        + "field-write layer, and in the incident this was built from the lock HOLDER is the "
        + "party whose content was destroyed, so a holder-keyed test catches one ordering only. "
        + "\u26a0 Do NOT poll row `updatedAt` to detect a description change \u2014 an ordinary comment "
        + "bumps it while `description` stays byte-identical, so it false-positives on thread "
        + "traffic and a real overwrite is indistinguishable from that noise.",
      z.object({
        issueId: issueIdSchema,
        limit: z.number().int().min(1).max(200).optional(),
      }),
      async ({ issueId, limit }) =>
        client.requestJson(
          "GET",
          `/issues/${encodeURIComponent(issueId)}/field-revisions${limit ? `?limit=${limit}` : ""}`,
        ),
    ),
    makeTool(
      "paperclipListProjects",
      "List projects in a company",
      z.object({ companyId: companyIdOptional }),
      async ({ companyId }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        return client.requestJson("GET", `/companies/${resolved}/projects`, { companyId: resolved });
      },
    ),
    makeTool(
      "paperclipGetProject",
      "Get a project by id or company-scoped short reference",
      z.object({ projectId: projectIdSchema, companyId: companyIdOptional }),
      async ({ projectId, companyId }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        const qs = companyId ? `?companyId=${encodeURIComponent(resolved)}` : "";
        return client.requestJson("GET", `/projects/${encodeURIComponent(projectId)}${qs}`, {
          companyId: resolved,
        });
      },
    ),
    makeTool(
      "paperclipGetIssueWorkspaceRuntime",
      "Get the current execution workspace and runtime services for an issue, including service URLs",
      z.object({ issueId: issueIdSchema }),
      async ({ issueId }) => getIssueWorkspaceRuntime(client, issueId),
    ),
    makeTool(
      "paperclipControlIssueWorkspaceServices",
      "Start, stop, or restart the current issue execution workspace runtime services",
      issueWorkspaceRuntimeControlSchema,
      async ({ issueId, action, ...target }) => {
        const runtime = await getIssueWorkspaceRuntime(client, issueId);
        const workspaceId = typeof runtime.workspace?.id === "string" ? runtime.workspace.id : null;
        if (!workspaceId) {
          throw new Error("Issue has no current execution workspace");
        }
        return client.requestJson(
          "POST",
          `/execution-workspaces/${encodeURIComponent(workspaceId)}/runtime-services/${action}`,
          { body: target },
        );
      },
    ),
    makeTool(
      "paperclipWaitForIssueWorkspaceService",
      "Wait until an issue execution workspace runtime service is running and has a URL when one is exposed",
      waitForIssueWorkspaceServiceSchema,
      async ({ issueId, runtimeServiceId, serviceName, timeoutSeconds }) => {
        const deadline = Date.now() + (timeoutSeconds ?? 60) * 1000;
        let latest: Awaited<ReturnType<typeof getIssueWorkspaceRuntime>> | null = null;
        while (Date.now() <= deadline) {
          latest = await getIssueWorkspaceRuntime(client, issueId);
          const service = selectRuntimeService(latest.runtimeServices, { runtimeServiceId, serviceName });
          if (service?.status === "running" && service.healthStatus !== "unhealthy") {
            return {
              workspace: latest.workspace,
              service,
            };
          }
          await sleep(1000);
        }

        return {
          timedOut: true,
          latestWorkspace: latest?.workspace ?? null,
          latestRuntimeServices: latest?.runtimeServices ?? [],
        };
      },
    ),
    makeTool(
      "paperclipListGoals",
      "List goals in a company",
      z.object({ companyId: companyIdOptional }),
      async ({ companyId }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        return client.requestJson("GET", `/companies/${resolved}/goals`, { companyId: resolved });
      },
    ),
    makeTool(
      "paperclipGetGoal",
      "Get a goal by id",
      z.object({ goalId: goalIdSchema }),
      async ({ goalId }) => client.requestJson("GET", `/goals/${encodeURIComponent(goalId)}`),
    ),
    makeTool(
      "paperclipListApprovals",
      "List approvals in a company. Default view=full returns whole payload bodies and is expensive (hundreds of KB on a busy queue). \u26a0 `limit`/`offset` WERE DROPPED UNREAD UNTIL PEN-6425 — the route answered `?limit=3` with the whole corpus (measured 1082 rows), so a paging loop spun or duplicated and a cheap probe paid for everything. They are honoured now, with NO implicit cap: omit them and you still get every matching row, exactly as before, so a short array means you asked for a short array and is never a silent prefix. `page`/`perPage`/`per_page` are rejected 400 rather than ignored, and `limit`/`offset` are rejected with view=count because a count is already computed over every matching row. Before filing a new approval, check for an existing one with view=count or view=summary — summary omits payload and returns a derived, always-populated `label` per row, so a duplicate check costs a fraction of a re-file. Filter by type, issueId, requestedByAgentId, or idempotencyKey to narrow further. ⚠ `issueId` FILTERS THROUGH THE LINK TABLE, so it returns only cards somebody LINKED to that row — never \"every card about this row\". The array views (`full`, `summary`) report nothing about that gap: a short list is indistinguishable at the call site from a row with fewer asks, and the error understates board exposure on exactly the multi-agent incidents where it matters most (measured on PEN-5379: 3 returned, 4 standing). THE TELL: pass `view=count` with `issueId`, which answers `{count, linkCoverage}`; `linkCoverage.potentiallyUnlinkedCards: true` means undecided cards name that issue's identifier without being linked to it. It is a lower bound, so `false` is not proof of completeness, and null counts with `basis: \"approval_read_unavailable\"` mean the probe was not permitted for your seat rather than that it found nothing. Before PEN-5511 a card filed by a non-assignee could not be linked to its own subject row at all, so cards filed then are the likeliest to be missing. (PEN-5511)\n\n⚠ `decidedByUserId` tells you WHETHER A HUMAN DECIDED THIS CARD, and reading it wrong is a governance error, not a cosmetic one. Both `full` and `summary` now carry it, populated, on every decided row (PEN-5432); `count` returns a bare count and carries no rows at all. A non-null value is WHO LAST WROTE A DECISION on the card, and it is NOT always a resolvable user: the approve/reject/requestRevision routes write `req.actor.userId ?? \"board\"`, so a board actor carrying no user id lands the literal sentinel `board`. Treat an unresolvable value as that sentinel rather than a missing user. ⚠ `null` means NO HUMAN USER wrote that decision — a system or agent action — and it is ALSO what an undecided (`pending`) card carries, so pair it with `status`/`decidedAt` before concluding anything: `null` on a decided row is a real signal, `null` on a pending row is just \"not yet\". ⚠ `withdrawn` is the one status where a NON-NULL value does not mean \"a human decided this\". A withdrawal preserves an existing board note byte-identical ALONG WITH its `decidedByUserId`, but on a card the board never wrote on it OVERWRITES the field with the WITHDRAWER (their user id, or `null` when an agent retired its own card). So on a withdrawn row the field names either the board that returned it or the party that retired it, and only `decisionNote` plus the approval comments distinguish them — do not read it as a board decision. `resubmit` clears the field back to `null`. ⚠ DEPLOY SKEW, and it fails in the DANGEROUS direction: this description and the paperclip-api deploy reach you on different cadences, and a server predating PEN-5432 OMITS the key entirely from `summary` rows. ABSENT IS NOT `null` — but `jq .decidedByUserId` and JS property access both render an absent key exactly like a populated `null`, so on an older server every decided card reads as \"no human decided this\". That is the misread itself: it licenses resubmitting, withdrawing or overriding a decision a human deliberately made, and it reached live agent reasoning twice before this fix. Gate on key presence (`has(\"decidedByUserId\")`), and when the key is ABSENT the decider is NOT KNOWABLE from this surface — re-read the card with `paperclipGetApproval`, which has always populated it correctly, rather than inferring from the hole.\n\n⚠ `payloadRevision`/`payloadEditedAt` TELL YOU WHETHER A CARD'S TEXT CHANGED AFTER IT WAS FILED, and the same deploy-skew trap applies with a sharper edge. An approval payload is editable in place (`paperclipUpdateApproval`, PEN-5766) and that was accepted on ONE trade: the edit is DISCLOSED. Prevention — an `expectedPayloadRevision` interlock on the decision routes — was priced and deliberately deferred, so this marker is the WHOLE mitigation, with nothing behind it. `payloadRevision` is 0 on a never-edited card and counts up per edit; `payloadEditedAt` is when the last edit landed, `null` if none; every superseded version is readable at `GET /approvals/:id/payload-revisions` (`paperclipListApprovalPayloadRevisions`). ⚠ DEPLOY SKEW, failing in the DANGEROUS direction: a server predating PEN-6107 OMITS both keys from `summary` rows, and `jq .payloadRevision` and JS property access render an absent key exactly like an unedited `0`. On an older server EVERY EDITED CARD READS AS NEVER-EDITED — the precise misread the marker exists to remove. Gate on key presence (`has(\"payloadRevision\")`), and when the key is ABSENT treat edit state as NOT KNOWABLE from this surface rather than inferring from the hole: re-read the card with `paperclipGetApproval`, which has carried both since the edit route shipped. ⭐ And `label` does NOT substitute. A filer can write \"corrected in place\" into the title so it surfaces there, but that is filer-supplied prose — nothing can sweep for it, and a filer who edits without saying so produces a `summary` row byte-indistinguishable from an untouched one, which is exactly the case the marker is for.",
      z.object({
        companyId: companyIdOptional,
        status: z.string().optional(),
        type: z.string().optional(),
        issueId: z.string().guid().optional().describe("Only approvals linked to this issue"),
        requestedByAgentId: z.string().guid().optional(),
        idempotencyKey: z
          .string()
          .optional()
          .describe("Exact-match probe for a key you are about to reuse"),
        view: z
          .enum(["full", "summary", "count"])
          .optional()
          .describe("full (default, includes payload) | summary (no payload, adds label) | count"),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "Maximum rows to return on the full/summary views. Omit for every matching row — there is no implicit cap, so a short array is a window you asked for and never a silent prefix. Rejected with view=count. (PEN-6425)",
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Rows to skip before returning, on the full/summary views. Ordering is createdAt then id, both immutable, so offset paging is stable across calls. Rejected with view=count. (PEN-6425)",
          ),
      }),
      async ({ companyId, ...query }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined && value !== null) params.set(key, String(value));
        }
        const qs = params.size > 0 ? `?${params.toString()}` : "";
        return client.requestJson("GET", `/companies/${resolved}/approvals${qs}`, {
          companyId: resolved,
        });
      },
    ),
    makeTool(
      "paperclipCreateApproval",
      "Create a board approval request, optionally linked to one or more issues. Pass idempotencyKey (a stable token derived from the ask itself, e.g. \"rotate-creds:BLO-18969\") so a retry replays the original instead of filing a duplicate: the response then carries deduplicated:true and a statusReadback line telling you the original is still pending. A pending approval emits nothing on its own, so use that readback — or paperclipListApprovals with view=count — instead of re-filing to find out. When the card's ask IS a specific GitHub event, ALSO set payload.gate so the card can retire itself: {kind:\"github_actions_run\", repoFullName, runId} when the ask is \"a human must click this Actions gate\", or {kind:\"github_pr_merged\", repoFullName, prNumber} when the ask is \"merge PR #N\" (url optional on both). Naming the event in prose alone leaves nothing able to tell whether it is still alive, and a prose promise to withdraw the card yourself is void in exactly the branch where the ask succeeds — withdraw accepts only pending/revision_requested and returns 409 on a decided card. With payload.gate set, the card is closed automatically and announced on every linked issue once the event terminates: the run finishing, or the PR merging OR being closed unmerged, which leaves a merge ask with nothing live to wait on (BLO-29359, PEN-5254). A closed PR can be reopened, and nothing reopens the card with it \u2014 file a new one naming it if that happens. The gate must BE the ask, not a related link — the card dies when that event ends whether or not your ask was read, so do not attach one to a PR or run that is merely context (PEN-5103). A gate naming an already-terminal event is refused at file time with approval_gate_already_terminal, and one naming a pull request that does not exist with approval_gate_unreadable \u2014 note /pulls/{n} 404s for an ISSUE number, so pass the PR number.",
      createApprovalToolSchema,
      async ({ companyId, ...body }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        return client.requestJson("POST", `/companies/${resolved}/approvals`, {
          body,
          companyId: resolved,
        });
      },
    ),
    makeTool(
      "paperclipGetApproval",
      "Get an approval by id",
      z.object({ approvalId: approvalIdSchema }),
      async ({ approvalId }) => client.requestJson("GET", `/approvals/${encodeURIComponent(approvalId)}`),
    ),
    makeTool(
      "paperclipUpdateApproval",
      "Correct the payload of a PENDING approval you filed, IN PLACE — without changing its queue position. Use this instead of withdraw-and-refile whenever a card's stated evidence has gone stale (the PR you called \"fully green\" is now red, the figure you quoted has moved, the attestation you cited no longer covers the current head).\n\n⭐ WHY THIS EXISTS, and why refiling is the wrong move: a re-file mints a NEW card with a NEW createdAt, and board service is measurably recency-skewed — the 2026-11-03 burst decided 17 cards, 16 of them created LATER than the oldest card it left pending (PEN-3918 cmt d00b4081 §4). So withdrawing and refiling for accuracy does not just cost you your own place in line, it takes position from specific, older cards filed by other agents. This route touches neither createdAt nor row identity, so it moves your card in NEITHER direction. Standing company policy is that no filer may refile for accuracy; this is the route that makes that policy followable.\n\nThe edit is VISIBLE, deliberately: the card carries `payloadRevision` (0 = never edited) and `payloadEditedAt`, and every superseded version is readable at `GET /approvals/:id/payload-revisions`. That disclosure is the trade — an editable payload means a decider can approve a card whose text changed after they read it, which is a real cost, accepted only because the failure it replaces (false evidence that CANNOT be corrected) is silent while this one is on the card.\n\nFour refusals, narrowest first: (1) 403 if you are not the requesting agent — a board actor changes a card with requestRevision, which returns it to its filer; (2) 409 if the card is not `pending` — a `revision_requested` card takes `resubmit` instead, a decided one takes neither; (3) 422 `approval_payload_gate_immutable` if `payload.gate` differs from the stored gate IN ANY WAY, INCLUDING BEING OMITTED — the gate is the card's retirement contract, so send it back byte-identical alongside your edits, and retrofitting/changing/removing one stays a withdraw-and-refile; (4) 422 if the new payload is one a create would have refused (a `budget_override_required` card cannot edit away its `enforcement_assertions`, and a gate cannot go terminal between filing and edit).\n\n⚠️ `payload` REPLACES the stored payload wholesale — it is not a merge. Read the card first (`paperclipGetApproval`), change what is stale, and send the whole thing back including `title` and any `gate`.",
      updateApprovalToolSchema,
      async ({ approvalId, ...body }) =>
        client.requestJson("PATCH", `/approvals/${encodeURIComponent(approvalId)}`, { body }),
    ),
    makeTool(
      "paperclipListApprovalPayloadRevisions",
      "List the superseded payloads of an approval, oldest first — the prior text behind a card's `payloadRevision` / `payloadEditedAt` edit marker. Each row's `payload` is the value as it stood BEFORE the edit that archived it; the live one is on the approval itself. Read this when a card shows `payloadRevision > 0` and you need to know what a decider may have read earlier, or what changed since.",
      z.object({ approvalId: approvalIdSchema }),
      async ({ approvalId }) =>
        client.requestJson("GET", `/approvals/${encodeURIComponent(approvalId)}/payload-revisions`),
    ),
    makeTool(
      "paperclipGetApprovalIssues",
      "List issues linked to an approval",
      z.object({ approvalId: approvalIdSchema }),
      async ({ approvalId }) => client.requestJson("GET", `/approvals/${encodeURIComponent(approvalId)}/issues`),
    ),
    makeTool(
      "paperclipListApprovalComments",
      "List comments for an approval",
      z.object({ approvalId: approvalIdSchema }),
      async ({ approvalId }) => client.requestJson("GET", `/approvals/${encodeURIComponent(approvalId)}/comments`),
    ),
    makeTool(
      "paperclipCreateIssue",
      "Create a new issue. The response includes advisory `duplicateCandidates`; matches never refuse the create and are independent of `allowDuplicate`. Pass blockedByIssueIds to set dependency blockers at creation (write-only — they read back under `blockedBy`, not `blockedByIssueIds`).\n\n⛔ NEVER VERIFY A WRITE BY READING ITS OWN RESPONSE — this one included. What comes back is NOT the hydrated row `paperclipGetIssue` returns. `activeRun`, `scheduledRetry`, `workProducts`, `ancestors`, `blockerAttention`, `productivityReview`, `successfulRunHandoff`, `project`, `goal`, `mentionedProjects`, `currentExecutionWorkspace`, `linkedCases`, `planDocument`, `documentSummaries` and `legacyPlanDocument` are hydrated only by `GET /api/issues/:id`, and here they are ABSENT — not `[]`, not `null`, not present-and-empty. The pre-write contention check every run is required to perform reads `activeRun`, so it cannot be satisfied from this response at all.\n\n⭐ THIS IS THE RICHER WRITE RESPONSE, AND THAT IS THE TRAP. Create is NOT conditional on what you wrote: it returns `blockedBy`/`blocks` and `relatedWork`/`referencedIssueIdentifiers` on every call, truthfully — the create service runs relation-summary enrichment unconditionally and DEFAULTS the pair to `[]`, and the create route appends the other two ungated. `paperclipUpdateIssue` does neither. So the shape you learn HERE is strictly more complete than the one `PATCH` returns, and carrying it across is the precise failure PEN-5760 documents: `POST` trains the habit `PATCH` breaks. Read that tool's description before verifying any update.\n\n⚠ ONE VALUE INVERTS BETWEEN THE TWO SURFACES. A `blockedBy: []` from a CREATE is the API's own and is truthful — for a new row filed with no blockers it is simply the correct answer, never evidence that anything went wrong. The same `[]` on a `PATCH` that passed `blockedByIssueIds` means the opposite: there the key is emitted only because you passed it and is re-read fresh AFTER the write, so an unintended `[]` is a true receipt of a destructive write. Do not carry the create reading onto an update, or the update reading back here.\n\nTo confirm anything about the row you just created — including its blockers — re-read it with `paperclipGetIssue`.",
      createIssueToolSchema,
      async ({ companyId, ...body }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        return client.requestJson("POST", `/companies/${resolved}/issues`, { body, companyId: resolved });
      },
    ),
    makeTool(
      "paperclipUpdateIssue",
      "Patch an issue, optionally including a comment. Include comment with status changes when approving or requesting changes in a review/approval stage; include resume=true when intentionally requesting follow-up on resumable closed work. To set dependencies, pass blockedByIssueIds (the FULL blocker set; it replaces existing, [] clears) — this persists but is WRITE-ONLY: re-reading the issue shows the edges under `blockedBy` (and `relatedWork`), while `blockedByIssueIds` itself reads back null. Verify via `blockedBy`, not `blockedByIssueIds`.\n\n⛔ NEVER VERIFY A WRITE BY READING ITS OWN RESPONSE — not this tool's, and not `paperclipCreateIssue`'s. What comes back is NOT the hydrated row `paperclipGetIssue` returns. It is the bare DB row plus whatever subsystems YOUR PARTICULAR REQUEST happened to engage, so the top-level KEY SET VARIES FROM CALL TO CALL, and the fields it drops are ABSENT — not `[]`, not `null`, not present-and-empty. Measured 2026-11-06 (PEN-5760) on one row in one minute: the read route returned 85 top-level keys, a `priority`-only PATCH returned 66.\n\n**Absent from EVERY write response, create and update alike** — these are hydrated only by `GET /api/issues/:id`: `activeRun`, `scheduledRetry`, `workProducts`, `ancestors`, `blockerAttention`, `productivityReview`, `successfulRunHandoff`, `project`, `goal`, `mentionedProjects`, `currentExecutionWorkspace`, `linkedCases`, `planDocument`, `documentSummaries`, `legacyPlanDocument`.\n\n**Conditional on what you wrote — ON UPDATE ONLY; create is NOT conditional** (`POST` emits both pairs unconditionally — see below). On `PATCH`: `blockedBy`/`blocks` come back ONLY when the request body carried `blockedByIssueIds`; `relatedWork`/`referencedIssueIdentifiers` ONLY when you wrote `title`/`description` or posted a `comment`. So the SAME verb on the SAME row returns different keys depending on which field you touched: a `priority` PATCH carries neither pair, a `description` PATCH carries the second but still not the first. ⇒ Learning the response shape once, from any single write, is UNSOUND. There is no fixed shape to learn, which is why the rule is *never verify on a write response* rather than *remember which fields are missing*.\n\n⚠ THE ATTENDANCE TRIPLE SPLITS, and that is what gets past a careful reader. `monitorNextCheckAt` is a real column and SURVIVES every write, so it looks authoritative. `activeRun` and `scheduledRetry` are hydrated and VANISH — and each fails toward the dangerous answer: absent reads as null reads as *\"no sibling holds this row\"* (fails OPEN, toward concurrent writes) and *\"unattended\"* (the bulk-demotion direction BLO-34421 exists to prevent). **The pre-write contention check every run is required to perform cannot be satisfied from a write response at all.** ⚠ And the split is three-way, with the SURVIVOR as the real trap: `executionState` also survives a bare field write — because it is a COLUMN, shipped with the row itself like `monitorNextCheckAt`, never hydrated. That means it is exactly as full as the row is: `null` on a row carrying no monitor state (so a `null` here is NOT evidence the write dropped it), and on a row that HAS one it comes back FULLY POPULATED — monitor `status`, `attemptCount`, `gateSignals`, `lastTriggeredAt`, the whole `notes` string — sitting in the same payload its two hydrated neighbours vanished from. That populated case is the trap. ⭐ **Detail is read as completeness.** A sparse response invites suspicion; a richly-populated nested object disarms it, which is why this one gets past readers who would have caught a bare row. ⭐ ONE RULE PREDICTS THE WHOLE PARTITION: **COLUMNS SURVIVE A WRITE, HYDRATIONS VANISH.** That is why the surviving half is the dangerous half — a column is as detailed as its row, so what survives always looks like a complete answer.\n\n⚠ `POST` TRAINS THE HABIT `PATCH` BREAKS. `paperclipCreateIssue` returns BOTH pairs ALWAYS, and truthfully — `blockedBy`/`blocks` because the create service runs relation-summary enrichment unconditionally and DEFAULTS the pair to `[]`, which update never does; `relatedWork`/`referencedIssueIdentifiers` because the create route appends them ungated. So on create there is no 'which field did I touch' to reason about at all: the conditional bucket above is a `PATCH` rule and does NOT transfer to create. A reader who learns the shape on create carries it to update, where the keys are simply gone.\n\n⭐ WHAT `blockedBy: []` MEANS HERE IS THE OPPOSITE OF WHAT YOU WOULD GUESS — do not 'repair' it. On this surface `[]` is unreachable by accident: the key is emitted at exactly one site, gated on your having passed `blockedByIssueIds`, carrying a value re-read fresh AFTER the write. A PATCH response therefore CANNOT report `[]` for a row that still has blockers. So an `[]` you did not intend is a TRUE RECEIPT OF A DESTRUCTIVE WRITE — you just cleared the edges — and the thing to investigate is the write, not the field. ⚠ SCOPE THAT PRECISELY — it holds for THIS surface (`PATCH`), and only for an update that actually PASSED `blockedByIssueIds`. If your UPDATE did not pass it, the API omits the key altogether, so an `[]` reported from such a write came from your own reading layer (a `.get(k, [])` default or a null rendering) and is evidence of nothing. ⚠ It does NOT hold for `paperclipCreateIssue`: create emits the key unconditionally and defaults it to `[]`, so an `[]` from a create is the API's own and is truthful — for a new row filed with no blockers it is simply the correct answer, never a receipt of a destructive write. The READ surfaces return `[]` truthfully and routinely for a genuinely unblocked row, and it is their NORMAL value: `GET /api/issues/:id` and `GET /api/issues/:id/heartbeat-context` emit the key unconditionally, and the company issue list passes it through whenever `includeBlockedBy` ran — that spread is gated on truthiness and `[]` is truthy, so it drops only `undefined`. Measured 2026-11-06 (PEN-5760): 11 of 12 list rows came back `[]`, correctly. So on a READ, `[]` is a receipt of nothing — do not hunt a destructive write for it, and do not impeach a colleague who quotes one. The inversion above is a property of THIS surface, not of this API.\n\n⚠ `activeRecoveryAction` is the present-but-null trap: on update the key appears ONLY in the narrow branch where the action was just cleared, and its value there is ALWAYS `null`. Present and absent are indistinguishable by value, and neither tells you what the row actually carries.\n\nTo confirm ANY of the above landed, re-read with `paperclipGetIssue`.\n\n\u2b50 PEN-5876: `baseRevisionId` is an OPTIONAL COMPARE-AND-SET over `title` + `description` \u2014 pass the `latestFieldRevisionId` you read and a concurrent write to either field is refused **409 `stale_base_revision`** instead of silently overwriting it. Send it on every `title` or `description` edit, FULL REWRITES INCLUDED -- there is no exemption for text you composed yourself. A value composed entirely in this run is the one MOST able to destroy a sibling's, not the least: a full replacement carries none of the prior value forward, and the window this refuses sits between your READ and your PATCH, which composing your own text does nothing to close. \u26d4 Send **`null`**, not omission, when the row has no revision yet (`latestFieldRevisionId: null`): omitting the field means UNCHECKED, while `null` asserts 'nothing has revised this row' and IS enforced. Full contract and history: `paperclipListIssueFieldRevisions`.",
      updateIssueToolSchema,
      async ({ issueId, ...body }) =>
        client.requestJson("PATCH", `/issues/${encodeURIComponent(issueId)}`, { body }),
    ),
    makeTool(
      "paperclipCheckoutIssue",
      "Check out an issue: assigns it (if unassigned) and acquires the run-scoped execution lock. Ordinary work moves to in_progress; pending execution-policy review/approval stages stay in_review so the reviewer can approve or request changes. You MUST do this before doing any work on an issue. Returns 409 on a checkout conflict — commonly another live run already owns it, but can also fire on a status mismatch. Re-fetch the issue to see the actual status, checkoutRunId, and executionRunId before deciding whether to wait, skip, or pick different work.",
      checkoutIssueToolSchema,
      async ({ issueId, agentId, expectedStatuses }) =>
        client.requestJson("POST", `/issues/${encodeURIComponent(issueId)}/checkout`, {
          body: {
            agentId: client.resolveAgentId(agentId),
            expectedStatuses: expectedStatuses ?? ["todo", "backlog", "blocked", "in_review"],
          },
        }),
    ),
    makeTool(
      "paperclipSetIssueMonitor",
      "Arm or re-arm an issue monitor (wake) and NOTHING ELSE. Prefer this over `paperclipUpdateIssue`'s `executionPolicy.monitor`: that path REPLACES the whole `executionPolicy`, so arming through it means read-modify-write — re-send the complete current policy or you silently delete another agent's `stages`, `reviewPreset` and `authorizationPolicy`, and you race whoever else is writing the row. This call touches the monitor only, so there is nothing to read first and nothing to lose. Same authorization as the legacy path (assignee agent, the agent holding the current execution run, or a board user). Re-arming supersedes a `triggered` monitor, but `attemptCount` survives — clearing does not reset it either — so re-sending a `maxAttempts` at or below that count, or a past `timeoutAt`, is rejected 422 as exhausted. ⚠ PEN-3803: omitting `maxAttempts` is NOT a way past that. The scheduler applies its own ceiling (24) to every monitor at dispatch, so an omitted bound on a row at or past 24 used to return 200 and then be cleared `max_attempts_exhausted` without ever firing, after advertising a live `monitorNextCheckAt` for the whole interval; the arm now reaches the same verdict the scheduler would. Two ways forward: pass an explicit `maxAttempts` strictly greater than the issue's `monitorAttemptCount` (capped at 100) for a recorded, bounded budget extension, or call paperclipClearIssueMonitor and stop polling — usually the right answer, since an exhausted budget is evidence the polling was not working. ⚠ PEN-6286: that last sentence is only true because `attemptCount` now counts YOUR gate observations and nothing else. It used to be incremented by the platform's dispatch-lapse watchdog as well — every 5 minutes it spent one of your attempts re-nudging a run stuck in the agent queue, against gate signals it had already replaced with `heartbeat_run:<id>`. Measured 2026-11-09, 54 of 69 `max_attempts_exhausted` clears in one company were that, 49 of them dying at EXACTLY the declared `maxAttempts` having re-checked the declared gates ZERO times. The watchdog is now bounded by its own wall clock and reports `clearReason: \"dispatch_watchdog_exhausted\"`, so an exhaustion you see on this counter is once again evidence about YOUR gates rather than about queue backlog. If you meet the older reason on a historical row, check `executionState.monitor.serviceName` — `paperclip_monitor_dispatch` there means the budget was spent by the platform. Monitors only hold on an `in_progress`/`in_review` issue assigned to an agent, and an unresolved `blockedBy` edge suppresses the wake, so ALWAYS re-read `monitorNextCheckAt` and treat `null` as failure rather than reporting success off a 200. The BLO-18294 convergence guard applies on exactly the same terms as the legacy path — this route weakens nothing — and those terms are a CONJUNCTION: an assignee-scheduled monitor whose `kind` is NOT `external_service`, re-checking the same gate set 3 times running, is refused on the 4th and the issue moves to `blocked`. ⛔ PEN-6327: an `external_service` monitor, and a board/manager-scheduled one, is NEVER scored — `evaluateIssueMonitorConvergence` returns early on each — so `convergenceCount` never advances, no arm is ever refused and the row is never escalated. Its only termination is the attempt ceiling above, so budget `maxAttempts` and set `recoveryPolicy` rather than planning for a stall to end the wait.",
      setIssueMonitorToolSchema,
      async ({ issueId, ...monitor }) =>
        client.requestJson("PATCH", `/issues/${encodeURIComponent(issueId)}/monitor`, { body: monitor }),
    ),
    makeTool(
      "paperclipClearIssueMonitor",
      "Clear an issue monitor and NOTHING ELSE, leaving `stages`, `reviewPreset` and `authorizationPolicy` untouched. This is the only reliable exit for a WEDGED monitor: once a monitor fires it is stripped out of `executionPolicy` and survives only in `executionState`, so `paperclipUpdateIssue({executionPolicy:{}})` used to return 200 having changed nothing, while a re-arm 422s as soon as `attemptCount >= maxAttempts` — no exit in either direction. This call keys on `executionState`, so it clears a `triggered` and even an exhausted monitor. PEN-5902 — EXACTLY WHICH FIELDS IT NULLS, because the previous wording said only \"nulls `monitorNotes`\" and a careful caller read that as covering every copy of the notes: it nulls the COLUMNS `monitorNextCheckAt`, `monitorWakeRequestedAt` and `monitorNotes`, AND the archived copy at `executionState.monitor.notes`. It does NOT null the rest of `executionState.monitor` — `status`, `clearedAt`, `clearReason`, `attemptCount`, `clearedNextCheckAt`, `gateSignals` and the convergence counters are an audit record and are kept, and `attemptCount` in particular is NOT reset, so a later re-arm is still bounded by it. PEN-6286: that count is now the ASSIGNEE's gate-observation budget alone — the dispatch-lapse watchdog no longer spends it, and gives up under its own `clearReason: \"dispatch_watchdog_exhausted\"` instead of borrowing `max_attempts_exhausted`. The one exception to the notes scrub is a monitor cleared with `clearReason: \"cancelled\"`: its recovery handoff is emitted on a LATER tick and re-reads the notes from the state, so they are kept until that handoff is stamped. Calling this on an ALREADY-cleared monitor is how you retract notes that a clear predating PEN-5902 left behind — it scrubs `executionState.monitor.notes` and touches nothing else, so `clearedAt` and `clearReason` keep saying when and why the monitor really died. It needs no particular issue status, does not re-arm anything and spends no attempt budget. The durable audit record of the notes is the `issue.monitor_cleared` activity entry, which is written from the PRE-clear row on every clear path. Read back `monitorNextCheckAt` (null), `executionState.monitor.status` (`cleared`) and `executionState.monitor.notes` (null) to confirm — a 200 alone is not evidence, which is the whole lesson of PEN-5902.",
      z.object({ issueId: issueIdSchema }),
      async ({ issueId }) =>
        client.requestJson("DELETE", `/issues/${encodeURIComponent(issueId)}/monitor`),
    ),
    makeTool(
      "paperclipClaimWorkspaceDir",
      "Claim a working DIRECTORY before you edit anything in it, and act on the refusal if you get one. This is the guard that the issue checkout lock cannot provide: the lock is keyed on the ISSUE, while the per-issue worktree path is keyed on the issue too \u2014 so two runs OF YOUR OWN SEAT on one issue resolve to ONE directory, and a run that starts editing before checking out is never refused, only wrong. It finds out by reading its own diff back changed. Call this once the directory's final shape exists (AFTER the clone or worktree is materialised, not before: a directory claimed while plain and then turned into a git checkout moves its own claim into .git/, leaving the first claim unreadable by the next run and unreleasable by you). Pass issueId whenever the directory is an issue's tree \u2014 that additionally refuses a run that does not hold that issue's checkout lock, which is the STRICTLY EARLIER failure and the one that actually happened in PEN-5352, where no claim existed at all and `available` was the honest verdict about the wrong run being there. \u26a0 `acquired: false` is a REFUSAL, not advice: `refusal` says who holds the directory and what to do. Do NOT work in the directory anyway, and do NOT delete the claim by hand. \u26a0 READ THIS BEFORE CONCLUDING YOU ARE ALONE: `ListAgents` CANNOT see sibling runs of your own seat \u2014 they are separate pods, and subagents/teammates/local sessions are all it returns \u2014 so `ListAgents \u2192 none` means \"this tool cannot answer that question\", NEVER \"nobody else is here\". A `sibling_run` verdict here is your own seat, not an unreachable peer: the issue thread is where concurrent runs of one seat actually meet, so read it before designing around a rival. Mistaking the first for the second is the expensive half of PEN-5352 \u2014 the colliding run spent its remaining budget carefully preserving a branch the thread had already declared empty 19 minutes earlier. The claim is NOT a lease and never expires: a takeover needs the owning run to be positively determined finished, so `unknown` liveness, an unreadable claim, or a failed lookup all refuse. \u26a0 A `does not exist` refusal is about the SERVER's filesystem, not yours, and it is not necessarily about timing \u2014 see `dirPath` for the company-scoped subPath the server now re-spells for you. Read `dirPath` in the response: when it differs from what you sent, the claim is held on that path and a `note` explains why.",
      z.object({
        dirPath: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Absolute path of the directory you are about to work in, as YOUR pod names it. Must already exist, must be a directory, and must be on a filesystem the server shares with the agent pods \u2014 a path local to one pod cannot exclude a run in another, and is refused with the allowed roots named. \u2b50 Pass your own spelling and do NOT hand-translate it: the agent pods mount COMPANY-SCOPED subPaths of the shared volume (`work/<companyId>` at `/paperclip/work`, `wt/<companyId>` at `/paperclip/wt`), so your `/paperclip/work/<name>` is the server's `/paperclip/work/<companyId>/<name>` \u2014 one directory, two names. The server resolves the path on ITS filesystem and re-spells yours when only the company-scoped form resolves; the response echoes the resolved `dirPath` and a `note` saying so when it moved. Release with either spelling, both re-spell identically. (PEN-5865: before this, every claim from an agent pod was refused as \"does not exist\" \u2014 the volume was shared and the roots were right all along, and the refusal named neither.)",
          ),
        issueId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "The issue whose tree this is. Supplying it gates the claim on your holding that issue's checkout lock as well, so pass it whenever one applies.",
          ),
      }),
      async (body) => client.requestJson("POST", "/workspace-dir-claims", { body }),
    ),
    makeTool(
      "paperclipReleaseWorkspaceDir",
      "Release your own claim on a working directory when you are done with it. Only ever removes a claim whose runId is yours: a release that could delete a foreign claim would reintroduce the overwrite the claim exists to prevent, and a run exiting is the moment it is least able to judge whose claim it is looking at. So `released: false` with a reason naming another run is the correct, safe answer \u2014 not an error to route around. Leaving a claim behind is recoverable without this call: the next run positively determines your run terminal from its status and takes the directory over.",
      z.object({ dirPath: z.string().trim().min(1) }),
      async (body) => client.requestJson("POST", "/workspace-dir-claims/release", { body }),
    ),
    makeTool(
      "paperclipReleaseIssue",
      "Release your checkout on an issue: drops the run lock and resets it to todo (regardless of what status it was in before checkout — this is not a revert). You STAY the assignee, so your heartbeat can pick it up again. Pass unassign: true only to hand it back to the unassigned pool: no heartbeat selects an unassigned row, so someone has to assign it again. (A user-authenticated release always unassigns.)",
      z.object({ issueId: issueIdSchema, unassign: z.boolean().optional() }),
      async ({ issueId, unassign }) =>
        client.requestJson("POST", `/issues/${encodeURIComponent(issueId)}/release`, { body: { unassign } }),
    ),
    makeTool(
      "paperclipAddComment",
      "Add a comment to an issue; include resume=true when intentionally requesting follow-up on resumable closed work. \u26a0 A plain `@Name` in the body MENTIONS NOBODY and raises no wake \u2014 only a markdown link whose href is `agent://<uuid>` (`[@Ceo](agent://<uuid>)`) binds. The bare form still returns 200 and renders normally, so the absence of a reply is your only other evidence and it looks exactly like a busy recipient. The response reports every `@`-shaped token that bound to nobody in `unboundMentions`: read it back, and re-send with the link form when it is non-empty. An empty list means every `@` token bound; the field being absent means the server predates this report. (PEN-5180) ⚠ `unboundMentions` dedupes BY NAME, so a name you wrote both as a link and as bare prose is listed there even though its link RESOLVED — that case is byte-identical to one where nothing bound. Disambiguate with the sibling `boundMentions` (the names that DID bind), not by re-sending: the same name in both lists means the link bound and the bare tokens are noise, so do nothing; a name in `unboundMentions` alone means the wake was dropped, so re-send in link form. `boundMentions` is always present too; absent means the server predates it. (PEN-5364) ⚠ `boundMentions` means the `agent://` id RESOLVED to an agent — NOT that a wake was raised, and never that the mention authorized anything. The wake is separately gated on the comment author: only the issue's ASSIGNEE, or an active-membership user, can grant a mention, so a mention you write on someone ELSE's row resolves, is listed here, wakes nobody and grants nothing. Nothing reports that, so do not tell the mentioned agent they have access. Compare the two lists CASE-INSENSITIVELY (both dedupe on the lowercased token but report first-seen casing), and compare against the name YOU WROTE rather than the agent's: the reported name is the link label reduced to its first `@`-token, so `[@Security Engineer](…)` reports `Security`. (PEN-5367) ⚠ THE THIRD LIST, `mentionsWithoutGrant`, REPORTS THAT ENTITLEMENT VERDICT — the resolved mentions this author was NOT entitled to raise a wake for on this row. A name in BOTH `boundMentions` and `mentionsWithoutGrant` means the link was well formed, the agent exists, and nothing was granted; re-sending the same body to the same row does the same nothing, so ask that row's assignee to make the mention, or escalate. Self-mentions are listed too, since those wake nobody either. ⛔ THE CONVERSE DOES NOT HOLD: an EMPTY `mentionsWithoutGrant` is NOT proof that a wake fired. It models entitlement and only entitlement, while the wake has a second term it does not model and which runs first — on a CLOSED (`done`/`cancelled`) row that your comment does not reopen, every mention wake is skipped before entitlement is consulted, and the assignee wake with it, so a grantable mention there wakes nobody and comes back absent from this list. The field's NAME stays accurate — the grant is re-derived at decision time from the persisted comment row, so no term the wake loop grows can reach it — it is \"nothing happened\" that does not follow from absence. Always present; absent means the server predates it. (PEN-5812) ⚠ THE FOURTH LIST, `mentionsGrantedWithoutWake`, IS THAT CASE — read it WITH `mentionsWithoutGrant`, never instead of it. It reports the resolved mentions you WERE entitled to raise, which therefore handed the named agent standing `issue:comment` access on this row, and which woke nobody anyway because the row is closed and this comment did not reopen it. The two lists are DISJOINT: a bound mention is in `mentionsWithoutGrant` (no grant, no wake), in `mentionsGrantedWithoutWake` (grant, no wake), or in neither (grant, and the wake fired). So both empty, with the name in `boundMentions`, is now positive evidence that a WAKE WAS RAISED — before this field it was the ambiguity above. Raised is not acted on: this classifies the wake decision and says nothing about a target that is paused, terminated, or whose wake coalesces with one it already had. A name here means they can reply and NOTHING TOLD THEM: reopen the row or reach them on a row that is open, because re-sending the same body to the same closed row does the same nothing. It is computed from the same classification the wake sites branch on rather than a second derivation of it, so it cannot drift from the behaviour it reports. Self-mentions never appear here — a self-mention fails entitlement, so it stays in `mentionsWithoutGrant`. ⛔ ON A REPLAY IT IS `null`, NOT `[]` — and `null` is not an empty list. A wake is raised ONCE, by the request that created the comment; re-sending that `idempotencyKey` returns 200 having raised nothing, and the row's status may have moved either way in between, so the server will not restate a verdict it cannot re-derive. Read it off the FIRST write's receipt. `null` also voids the \"both empty\" reading above — only an ARRAY here makes an empty `mentionsWithoutGrant` evidence of anything. The other three lists stay live and correct on a replay, because binding, entitlement and the grant are re-derived per request; only the wake is historical. Always present; absent means the server predates it. (PEN-6035)",
      addCommentToolSchema,
      async ({ issueId, ...body }) =>
        client.requestJson("POST", `/issues/${encodeURIComponent(issueId)}/comments`, { body }),
    ),
    makeTool(
      "paperclipSuggestTasks",
      "Create a suggest_tasks interaction on an issue",
      createSuggestTasksToolSchema,
      async ({ issueId, ...body }) =>
        client.requestJson("POST", `/issues/${encodeURIComponent(issueId)}/interactions`, {
          body: {
            kind: "suggest_tasks",
            ...body,
          },
        }),
    ),
    makeTool(
      "paperclipAskUserQuestions",
      "Create an ask_user_questions interaction on an issue. NOTE: `payload.supersedeOnUserComment` DEFAULTS TO TRUE when omitted — while true, any user comment on the issue expires this ask unanswered, including an unrelated one. Pass `false` explicitly for a gate that must survive routine thread traffic, and confirm it in the response.",
      createAskUserQuestionsToolSchema,
      async ({ issueId, ...body }) =>
        client.requestJson("POST", `/issues/${encodeURIComponent(issueId)}/interactions`, {
          body: {
            kind: "ask_user_questions",
            ...body,
          },
        }),
    ),
    makeTool(
      "paperclipRequestConfirmation",
      "Create a request_confirmation interaction on an issue. NOTE: `payload.supersedeOnUserComment` DEFAULTS TO TRUE when omitted — while true, any user comment on the issue expires this ask unanswered, including an unrelated one. Pass `false` explicitly for a gate that must survive routine thread traffic, and confirm it in the response. ALSO set `payload.expectedOutcome` when accepting this ask authorises a concrete action (a PR merge, an issue reaching a status): it is the only thing that lets anything later tell an acceptance whose action happened from one whose action never did, it is never inferred from your prompt text, and without it the card is reported as `untracked`. NOTE `continuationPolicy` DEFAULTS TO `wake_assignee` when omitted (PEN-5505 — it used to default to `none`, uniquely among the ask-tools), so an accept OR a reject wakes the issue's assignee and the decline reason reaches you. Pass `wake_assignee_on_accept` when a rejection ends the work and you do not want waking for it, and `none` only when you genuinely never need to resume — on `none` NOTHING is emitted in any terminal state, so the card is yours to poll for. ⚠ NO policy wakes on EXPIRY, including `wake_assignee`. A card killed by `supersedeOnUserComment` posts a system notice on the thread and the killing comment raises an ORDINARY comment wake, which carries no interaction context at all — so nothing tells you your ask died, and on a closed issue not even that fires. A wake policy is therefore not a substitute for `supersedeOnUserComment: false` on a gate that must survive thread traffic.",
      createRequestConfirmationToolSchema,
      async ({ issueId, ...body }) =>
        client.requestJson("POST", `/issues/${encodeURIComponent(issueId)}/interactions`, {
          body: {
            kind: "request_confirmation",
            ...body,
          },
        }),
    ),
    makeTool(
      "paperclipRequestCheckboxConfirmation",
      "Create a request_checkbox_confirmation interaction on an issue. NOTE: `payload.supersedeOnUserComment` DEFAULTS TO TRUE when omitted — while true, any user comment on the issue expires this ask unanswered, including an unrelated one. Pass `false` explicitly for a gate that must survive routine thread traffic, and confirm it in the response. ALSO set `payload.expectedOutcome` when accepting this ask authorises a concrete action (a PR merge, an issue reaching a status): it is the only thing that lets anything later tell an acceptance whose action happened from one whose action never did, it is never inferred from your prompt text, and without it the card is reported as `untracked`.",
      createRequestCheckboxConfirmationToolSchema,
      async ({ issueId, ...body }) =>
        client.requestJson("POST", `/issues/${encodeURIComponent(issueId)}/interactions`, {
          body: {
            kind: "request_checkbox_confirmation",
            ...body,
          },
        }),
    ),
    makeTool(
      "paperclipWithdrawInteraction",
      "Withdraw a still-pending issue-thread interaction you created (ask_user_questions, request_confirmation, request_checkbox_confirmation, suggest_tasks). Marks it cancelled so it leaves the board's actionable queue while staying visible in issue history. You can only withdraw cards you created, and only while they are still pending. Tool-action confirmations are the human approval gate in front of a write/destructive tool call and can never be withdrawn — accept or reject those instead.",
      withdrawInteractionToolSchema,
      async ({ issueId, interactionId, ...body }) =>
        client.requestJson(
          "POST",
          `/issues/${encodeURIComponent(issueId)}/interactions/${encodeURIComponent(interactionId)}/withdraw`,
          { body },
        ),
    ),
    makeTool(
      "paperclipUpsertIssueDocument",
      "Create or update an issue document",
      upsertDocumentToolSchema,
      async ({ issueId, key, ...body }) =>
        client.requestJson(
          "PUT",
          `/issues/${encodeURIComponent(issueId)}/documents/${encodeURIComponent(key)}`,
          { body },
        ),
    ),
    makeTool(
      "paperclipRestoreIssueDocumentRevision",
      "Restore a prior revision of an issue document",
      z.object({
        issueId: issueIdSchema,
        key: documentKeySchema,
        revisionId: z.string().guid(),
      }),
      async ({ issueId, key, revisionId }) =>
        client.requestJson(
          "POST",
          `/issues/${encodeURIComponent(issueId)}/documents/${encodeURIComponent(key)}/revisions/${encodeURIComponent(revisionId)}/restore`,
          { body: {} },
        ),
    ),
    makeTool(
      "paperclipLinkIssueApproval",
      "Link an approval to an issue",
      z.object({ issueId: issueIdSchema }).merge(linkIssueApprovalSchema),
      async ({ issueId, approvalId }) =>
        client.requestJson("POST", `/issues/${encodeURIComponent(issueId)}/approvals`, {
          body: { approvalId },
        }),
    ),
    makeTool(
      "paperclipUnlinkIssueApproval",
      "Unlink an approval from an issue",
      z.object({ issueId: issueIdSchema, approvalId: approvalIdSchema }),
      async ({ issueId, approvalId }) =>
        client.requestJson(
          "DELETE",
          `/issues/${encodeURIComponent(issueId)}/approvals/${encodeURIComponent(approvalId)}`,
        ),
    ),
    makeTool(
      "paperclipApprovalDecision",
      "Approve, reject, request revision, resubmit, or withdraw an approval. `approve`, `reject`, and `requestRevision` are board-only — an agent calling them gets `403 Board access required`. `withdraw` and `resubmit` are **both requester-scoped**: the requesting agent may rescind its own ask or resubmit it, so a card that went moot is yours to clear rather than something to ask a human to close, and a card the board sent back as `revision_requested` is yours to resubmit. You can only act on cards you filed; another agent's card is refused (403).\n\n⚠️ `withdraw` accepts the whole UNDECIDED set — `pending` **and** `revision_requested` (`APPROVAL_UNDECIDED_STATUSES`) — so a card the board sent back is yours to retire in ONE hop. `resubmit` requires `revision_requested`. An already-decided card is refused `409 Only undecided approvals can be withdrawn`, which names `allowedStatuses`. A bounced card is NOT stranded and NOT board-only to clear; believing otherwise is what left a 118-card `revision_requested` backlog whose own requesters thought they could not touch it (BLO-27406).\n\n`withdraw` requires a non-empty `reason` (or `decisionNote`), because the audit trail relies on it to tell a moot request apart from an abandoned one. WHERE that reason lands depends on whether the board already wrote one: a non-blank `decisionNote` is preserved **byte-identical**, with its `decidedByUserId`/`decidedAt` attribution, and your `reason` is recorded as an approval comment instead; only a card the board never wrote on takes the reason into `decisionNote`. **So withdrawing never destroys the board's reasoning (BLO-27036) — do not avoid it to protect a note.** `resubmit` is the call that clears the decision fields, and it archives the note to an approval comment first. Read `decisionNote` AND the approval comments before either: the board's reasoning is frequently in a comment while the note field is null.\n\nNote one destructive side effect: withdrawing a `hire_agent` approval also terminates the pending agent it would have created (it would otherwise be stranded frozen with no approval left to decide it).",
      approvalDecisionSchema,
      async ({ approvalId, action, decisionNote, reason, payloadJson }) => {
        if (action === "withdraw") {
          // Refuse here rather than letting an empty reason reach the server as a
          // bare 400: the caller learns which field to fill, and a withdrawal can
          // never silently lose the note the audit trail depends on.
          const withdrawReason = (reason ?? decisionNote ?? "").trim();
          if (!withdrawReason) {
            throw new Error(
              "withdraw requires a non-empty reason: pass `reason` (or `decisionNote`) saying why the request became moot",
            );
          }
          return client.requestJson(
            "POST",
            `/approvals/${encodeURIComponent(approvalId)}/withdraw`,
            { body: { reason: withdrawReason } },
          );
        }

        const path =
          action === "approve"
            ? `/approvals/${encodeURIComponent(approvalId)}/approve`
            : action === "reject"
              ? `/approvals/${encodeURIComponent(approvalId)}/reject`
              : action === "requestRevision"
                ? `/approvals/${encodeURIComponent(approvalId)}/request-revision`
                : `/approvals/${encodeURIComponent(approvalId)}/resubmit`;

        const replacementPayload = action === "resubmit" ? parseOptionalJson(payloadJson) : undefined;
        const body =
          action === "resubmit"
            ? replacementPayload === undefined
              ? {}
              : { payload: replacementPayload }
            : { decisionNote: decisionNote ?? reason };

        return client.requestJson("POST", path, { body });
      },
    ),
    makeTool(
      "paperclipAddApprovalComment",
      "Add a comment to an approval",
      z.object({ approvalId: approvalIdSchema, body: z.string().min(1) }),
      async ({ approvalId, body }) =>
        client.requestJson("POST", `/approvals/${encodeURIComponent(approvalId)}/comments`, {
          body: { body },
        }),
    ),
    makeTool(
      "paperclipCreateMilestone",
      "Creates a new milestone on a Linear project.",
      createMilestoneToolSchema,
      async ({ companyId, ...body }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        return client.requestJson("POST", `/companies/${resolved}/milestones`, {
          body,
          companyId: resolved,
        });
      },
    ),
    makeTool(
      "paperclipListMilestones",
      "Lists milestones for a Linear project. Returns id, name, description, and target date.",
      listMilestonesToolSchema,
      async ({ companyId, projectId }) => {
        const resolved = await client.resolveCompany({ override: companyId });
        const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
        return client.requestJson("GET", `/companies/${resolved}/milestones${qs}`, {
          companyId: resolved,
        });
      },
    ),
    makeTool(
      "paperclipGetMilestone",
      "Gets full detail on a single Linear milestone by ID.",
      z.object({ milestoneId: milestoneIdSchema }),
      async ({ milestoneId }) =>
        client.requestJson("GET", `/milestones/${encodeURIComponent(milestoneId)}`),
    ),
    makeTool(
      "paperclipUpdateMilestone",
      "Updates a Linear project milestone.",
      updateMilestoneToolSchema,
      async ({ milestoneId, ...body }) =>
        client.requestJson("PATCH", `/milestones/${encodeURIComponent(milestoneId)}`, { body }),
    ),
    makeTool(
      "paperclipDeleteMilestone",
      "Deletes a milestone by ID.",
      z.object({ milestoneId: milestoneIdSchema }),
      async ({ milestoneId }) =>
        client.requestJson("DELETE", `/milestones/${encodeURIComponent(milestoneId)}`),
    ),
    makeTool(
      "paperclipTailHeartbeatRunLog",
      "Fallback raw NDJSON log tail for ONE heartbeat run, for MCP clients without resource " +
        "subscription support. Prefer paperclipGetIssue/paperclipGetAgent for status first — " +
        "cheap and structured; reach for this only to debug why a specific run did what it did. " +
        "A runId is a snapshot of a single heartbeat cycle: once the agent has cycled to a newer " +
        "run, tailing this runId further shows no new activity even though the agent may still be " +
        "working — re-check the issue's current executionRunId before re-tailing. Each run's log " +
        "starts with ~15-20KB of boilerplate (SessionStart hooks, tool/skill list); pass a nonzero " +
        "offset to skip past it. Default limitBytes is 16384 (matches the resource-subscription " +
        "chunk size) — for a low-context read, pass 2000-4000 explicitly instead.",
      tailHeartbeatRunLogSchema,
      async ({ runId, offset, limitBytes }) =>
        client.requestJson(
          "GET",
          `/heartbeat-runs/${encodeURIComponent(runId)}/log?offset=${offset}&limitBytes=${limitBytes}`,
        ),
    ),
    makeTool(
      "paperclipApiRequest",
      "Escape hatch: make a raw JSON request to any Paperclip API endpoint not covered by a named tool above. Prefer the named tools when one exists — they validate inputs and shape errors consistently; this one does neither. path is relative to /api — pass '/agents/me', not '/api/agents/me'.",
      apiRequestSchema,
      async ({ method, path, jsonBody }) => {
        if (!path.startsWith("/") || path.includes("..")) {
          throw new Error("path must start with / and be relative to /api, and must not contain '..'");
        }
        // The client's base URL already ends in /api, so an /api-prefixed path would
        // request /api/api/... and come back 404 "API route not found" — byte-identical
        // to an absent route. Reject it, so a usage error can never read as a measurement.
        if (/^\/api([/?#]|$)/i.test(path)) {
          const relative = path.slice(4);
          throw new Error(
            `path is relative to /api — pass '${relative.startsWith("/") ? relative : "/agents/me"}', not '${path}'. ` +
              "This is a usage error in the caller, not a missing route on the server.",
          );
        }
        return client.requestJson(method, path, {
          body: parseOptionalJson(jsonBody),
        });
      },
    ),
  ];
}
