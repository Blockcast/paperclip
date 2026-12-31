import { redactCommandText } from "@paperclipai/adapter-utils";
import { envBindingSecretRefSchema, envBindingUserSecretRefSchema, REDACTED_VALUE_SENTINEL } from "@paperclipai/shared";
import {
  CLAUDE_CODE_VERSION_CONFIG_KEY,
  isAdmissibleClaudeCodeVersion,
} from "./adapters/claude-code-version.js";

/**
 * Tier 1: key-name stems with no ambiguous benign reading (BLO-20810 / CEO
 * design constraint on #943). Any key matching one of these is redacted
 * unconditionally — no value gate, inherited by every descendant of the
 * matched value (object and array alike). A `credential`- or `password`-named
 * field is never prose; the tradeoff this accepts is that a field that merely
 * *contains* one of these words (e.g. `decision_3_traffic_ops_credential`)
 * keeps redacting even when the ask itself isn't secret material — the filer
 * is told which fields were scrubbed at create time (`redactedFields`) and
 * restates them in a comment instead.
 */
const SECRET_TIER1_STEMS =
  String.raw`api[-_]?key|access[-_]?token|auth(?:entication|orization|[-_]?token)|bearer|token|passwd|password|credential|jwt|private[-_]?key|cookie|connectionstring`;

/**
 * Tier 2: substrings that collide with ordinary words — bare `auth` catches
 * `author`/`authored`, bare `secret` catches sentence-shaped names like
 * `no_secrets_in_payload`, and `base_url` is a benign config field that
 * happens to contain `url`-adjacent text. These get a narrow positive
 * credential test (`looksLikeCredentialValue`) rather than unconditional
 * redaction, so `ask_2_author_identity` survives but `ask_2_author_identity:
 * "ghp_..."` still redacts.
 */
const SECRET_TIER2_STEMS = String.raw`auth|secret|base[-_]?url`;

const SECRET_FIELD_NAME_PATTERN =
  String.raw`(?=[A-Za-z0-9_-]*?(?:${SECRET_TIER1_STEMS}|${SECRET_TIER2_STEMS}))[A-Za-z0-9_-]+`;

const SECRET_TIER1_KEY_RE = new RegExp(SECRET_TIER1_STEMS, "i");
const SECRET_TIER2_KEY_RE = new RegExp(SECRET_TIER2_STEMS, "i");

/**
 * `auth`/`secret` are Tier 2 because they collide with ordinary words
 * (`author`, `no_secrets_in_payload`), but as a *whole token* in a key
 * that otherwise reads as an identifier — not a sentence — they're never
 * that collision: `secret`, `client_secret`, `webhook_secret`,
 * `stripe_webhook_secret`, `auth` are ordinary credential field names, not
 * prose. Promote those to Tier 1 so a short value under them
 * (`{ secret: "hunter2" }`) doesn't fall through `looksLikeCredentialValue`'s
 * length/shape gate (BLO-20810 residual finding, #943 review).
 *
 * A flat token-count cap (originally <=2) under-promoted real three-token
 * field names like `stripe_webhook_secret` and `database_client_secret`
 * (#943 review, still-present finding). The count alone can't tell
 * `stripe_webhook_secret` (an identifier) from `secret_fields_must_stay_
 * redacted` (a sentence that happens to contain the word "secret") — but
 * *position* can: every sentence-shaped collision in this codebase's own
 * census (`secret_fields_must_stay_redacted`, `no_secret_values_in_this_
 * report`, `ask_2_author_identity`) has the trigger word somewhere in the
 * middle, never as the trailing token, because English sentences end on a
 * verb/object/adjective, not the subject noun. Real credential field names
 * follow the opposite convention (`*_secret`, `*_auth`). So: promote when
 * the trigger word is the *last* token regardless of total length, in
 * addition to the original short-key case (<=2 tokens, any position) so
 * `auth`/`secret` alone still promote. `author`/`authors` keep Tier 2
 * because "auth" isn't a whole token in them; `base_url` is excluded on
 * purpose — it is two tokens but never itself a credential value.
 */
const AMBIGUOUS_PROMOTABLE_TOKENS = new Set(["auth", "secret"]);

function keyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase());
}

function promotesTier2ToTier1(key: string): boolean {
  const tokens = keyTokens(key);
  if (tokens.length === 0) return false;
  if (tokens.length <= 2) return tokens.some((token) => AMBIGUOUS_PROMOTABLE_TOKENS.has(token));
  return AMBIGUOUS_PROMOTABLE_TOKENS.has(tokens[tokens.length - 1]);
}

/**
 * Single source of truth for a key's tier, used both for the top-level scan
 * in `sanitizeRecord` and to re-evaluate object children in
 * `sanitizeSecretMatchedValue` — a Tier-2 parent must not suppress a child
 * key that independently classifies as Tier 1 (BLO-20810 / #943 review
 * Critical: `{ authorInfo: { password: "hunter2" } }` used to inherit
 * `authorInfo`'s Tier 2 all the way down and never re-test `password`).
 */
function classifyKeyTier(key: string): 1 | 2 | null {
  if (SECRET_TIER1_KEY_RE.test(key)) return 1;
  if (SECRET_TIER2_KEY_RE.test(key)) return promotesTier2ToTier1(key) ? 1 : 2;
  return null;
}
const COMMAND_PAYLOAD_KEY_RE =
  /(^command$|^cmd$|command[-_]?line|resolved[-_]?command|PAPERCLIP_RESOLVED_COMMAND)/i;
const COMMAND_ARGS_PAYLOAD_KEY_RE = /^(commandArgs|command_?args|argv)$/i;
/**
 * `args` is the spelling real MCP stdio server configs use — see
 * `services/tool-access.ts` (`Array.isArray(server.args)`) — so the three
 * synonyms above covered every form except the one actually on the wire, and
 * `adapterConfig.mcpServers.*.args: ["--api-key", "…"]` went out in the clear
 * while `argv` carrying the identical value was masked (PEN-2747).
 *
 * Kept OUT of `COMMAND_ARGS_PAYLOAD_KEY_RE` and gated on `agentConfig`
 * on purpose: a bare `args` array in a *generic* event payload is not command
 * argv (tool-call arguments, job parameters), and treating it as such is an
 * exclusion this module already made deliberately — see the "does not treat
 * bare args payloads as command args" case in `redaction.test.ts`. Inside an
 * agent config the key is unambiguous, so widen there and only there.
 */
const AGENT_CONFIG_ARGS_KEY_RE = /^args$/i;
// The second arm is the five-part JWE, where any part after the header may be empty. Its prefix
// is `{` then a quote or JSON whitespace in base64url; a bare `ey` also takes host names like `eyrie`.
// The minimum length after it keeps short first labels like `ewr1` readable.
const JWT_VALUE_RE = /^(?:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?|e(?:y[AJ]|w[0-3k-r])[A-Za-z0-9_-]{13,}(?:\.[A-Za-z0-9_-]*){4})$/;
// For strings with no key of their own (array entries, plain bindings). Same prefix, for the same reason.
const COMPACT_TOKEN_VALUE_RE = /^e(?:y[AJ]|w[0-3k-r])[A-Za-z0-9_-]{13,}(?:\.[A-Za-z0-9_-]*){2,4}$/;
const CLI_SECRET_FLAG_RE = new RegExp(String.raw`^-{1,2}${SECRET_FIELD_NAME_PATTERN}$`, "i");
// BLO-57549: the two text rules below are unanchored and SECRET_FIELD_NAME_PATTERN
// opens on any name character, so inside one long word-character run (base64, a
// hash, a minified blob) every start position re-scanned the rest of the run:
// O(n^2), ~5 s of blocked event loop for a 20 KB run, measured in worker CPU
// profiles. A key name can only usefully start where that run starts -- a
// mid-run match always has a leftmost twin at the run start, and `$1` carries the
// prefix verbatim -- so this lookbehind changes no output, only the cost.
const KEY_NAME_START = String.raw`(?<![A-Za-z0-9_-])`;
const JSON_SECRET_FIELD_TEXT_RE = new RegExp(
  String.raw`((?:"|')?${KEY_NAME_START}${SECRET_FIELD_NAME_PATTERN}(?:"|')?\s*:\s*(?:"|'))[^"'` + "`" + String.raw`\r\n]+((?:"|'))`,
  "gi",
);
const ESCAPED_JSON_SECRET_FIELD_TEXT_RE = new RegExp(
  String.raw`((?:\\")?${KEY_NAME_START}${SECRET_FIELD_NAME_PATTERN}(?:\\")?\s*:\s*(?:\\"))[^\\\r\n]+((?:\\"))`,
  "gi",
);
const PRIVATE_KEY_HEADER_RE = /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PRIVATE_KEY_END_PART_RE = /-----END ((?:(?!-----)[^\r\n])*)(-----)?/g;
// An END marker ends the key only if it names the header's own type, or is a cut-off prefix of that label.
function endsPrivateKeyBlock(block: string): boolean {
  const label = /^-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/.exec(block)?.[1];
  if (!label) return false;
  for (const [, end, closed] of block.matchAll(PRIVATE_KEY_END_PART_RE)) {
    if (closed ? end === label : label.startsWith(end)) return true;
  }
  return false;
}
// Key body on the header's own line. No `+` or `\s*` here: both go quadratic on long runs.
const INLINE_KEY_BODY_RE = /(?:\s|\\[rn])[A-Za-z0-9+/=]{16}/;
// The next line that holds more than escapes, tested for what the key rule would take after the header.
const NEXT_LINE_RE = /[\s\0]*(?:\\+[rn][\s\0]*)*([^\r\n\0]*)/y;
// Up to three short pieces, as the key rule takes (command-redaction.ts COMMAND_PEM_CUT_KEY_RE).
const KEY_CONTINUATION_RE = /^(?:[A-Za-z0-9+/]{16}|[A-Za-z0-9+/]+={0,2}(?:\s+[A-Za-z0-9+/]+={0,2}){0,2}(?:\.[A-Za-z0-9_-]|\s*(?:\\+[rn]\s*)*\\*(?:$|["'\x60}\])<>\[(…]|\.{3}|-----))|(?:Version|Comment|MessageID|Hash|Charset|Proc-Type|DEK-Info):)/;
const ENV_DUMP_SECRET_KEY_RE =
  // The lookahead keeps a line of many of these words linear (BLO-66856).
  /(?=[A-Za-z_][A-Za-z0-9_]*?(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|TOKEN|SECRET|PASSWD|PASSWORD|CREDENTIAL|JWT|PRIVATE_KEY|COOKIE|BASE_URL))[A-Za-z_][A-Za-z0-9_]*/i;
const ENV_DUMP_SECRET_ASSIGNMENT_RE = new RegExp(
  String.raw`(^|[\r\n\x00])((?:export\s+|declare\s+-x\s+)?${ENV_DUMP_SECRET_KEY_RE.source}=)("[^"\r\n\x00]*"|'[^'\r\n\x00]*'|[^\r\n\x00]*)`,
  "gi",
);
const PRIVATE_KEY_MARKER_RE = /-----(BEGIN|END) ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)(?=-----)/g;

// A header that no later end marker of its own key type closes. One pass, so a long line stays linear.
function findOpenPrivateKeyHeader(value: string): string | undefined {
  const open = new Map<string, number>();
  for (const [, edge, type] of value.matchAll(PRIVATE_KEY_MARKER_RE)) {
    open.set(type, edge === "BEGIN" ? (open.get(type) ?? 0) + 1 : Math.max(0, (open.get(type) ?? 0) - 1));
  }
  for (const [type, count] of open) if (count > 0) return `-----BEGIN ${type}-----`;
}
// PEN-2370: a connection string carries its credential in the *value*, so it
// has to be reachable even when the surrounding text contains none of the
// name-shaped hints below (`redis://u:p@cache:6379` has no hint word and no
// dot). Gating on the scheme separator keeps URI-bearing text eligible.
const URI_SEPARATOR_HINT = "://";
// Value-shaped, deliberately name-blind: `scheme://user:secret@host`. The
// name-based allowlist in ENV_DUMP_SECRET_KEY_RE only reaches a DSN when the
// variable happens to be spelled *BASE_URL -- DATABASE_URL matches purely
// because it contains the substring "BASE_URL", while REDIS_URL and AMQP_URL
// do not match at all, and a DSN quoted inline in prose is not an assignment
// so no name rule can see it. Matching the value closes the class.
// The user component is preserved: knowing *which* principal is configured is
// the diagnostic value; the password after it is the secret.
//
// The userinfo quantifier is `*`, not `+`, and that is load-bearing rather than
// defensive: RFC 3986 makes the user optional, and `redis://:secret@host` is the
// ORDINARY spelling for Redis and AMQP, which authenticate with a password and
// no username at all (`requirepass`). A `+` here matches the textbook
// `user:pass@` form and misses the shape those two services actually emit --
// i.e. it would leak precisely the DSNs this rule was added for. Found by
// probing the rule for a way around it rather than re-reading it.
//
// The trailing `@` is what keeps this from over-matching: a credential-free
// URL (`https://example.com:8080/path`) has no `@`, and a bare userinfo URL
// `https://user@host`) has no `:` before it, so neither can match.
//
// Matching starts once per run of scheme characters; a `\b` start would rescan the run from every
// boundary. The lookbehind still requires a scheme that starts at a `\b`. The password stops at a
// `://` (a new URI), so repeated starts do not each rescan the 4096-char span.
// Only an empty, digit or `${VAR}` port is let through: `host:PORT/a@b` looks the same as a password with a slash.
// shortcut: a password that itself contains `://` is cut there and left unredacted; upgrade if seen.
const URI_CREDENTIAL_RE = /(?<![a-z0-9+.-])([a-z0-9+.-]*:\/\/)(?<=\b[a-z][a-z0-9+.-]*:\/\/)([^\s:/@]*):([^\s/@]+|(?!(?:\d*|\$\{\w+\})[/?#])(?:(?!:\/\/)[^\s@]){1,4096})@/gi;
/**
 * Replacing sibling of {@link URL_CREDENTIAL_QUERY_RE}, which is a detector
 * (boolean) used by the Tier-2 value gate. The boundary class includes `#` so a
 * fragment-borne credential (`…#access_token=…`, the OAuth2 implicit-flow
 * shape) is covered by the same rule as a query-borne one, rather than needing
 * the synthesized-`?` re-test `looksLikeCredentialValue` does.
 */
const URL_CREDENTIAL_PARAM_VALUE_RE =
  /([?&#](?:token|sig|signature|api[-_]?key|access[-_]?token|authentication|auth|passwd|password|credential|x-amz-signature)=)[^&\s#]+/gi;

const SECRET_TEXT_HINTS = [
  "api",
  "key",
  "token",
  "auth",
  "bearer",
  "secret",
  "pass",
  "credential",
  "jwt",
  "private",
  "cookie",
  "connectionstring",
  "base_url",
  "baseurl",
  "sk-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  // PEN-3139: `redactSensitiveText` returns early when no hint matches, so this
  // gate has to admit a bare vendor credential before the value-shaped patterns
  // in `redactCommandText` ever see it. Keep in step with `COMMAND_SECRET_HINTS`
  // in `@paperclipai/adapter-utils` — the two gates are in series, and widening
  // only one leaves the pair reading green while still passing the credential.
  "akia",
  "asia",
  "aiza",
  "xox",
  "github_pat_",
] as const;
export const REDACTED_EVENT_VALUE = REDACTED_VALUE_SENTINEL;

function maybeContainsSecretText(input: string) {
  const lower = input.toLowerCase();
  return SECRET_TEXT_HINTS.some((hint) => lower.includes(hint))
    || lower.includes(URI_SEPARATOR_HINT)
    || input.includes(".");
}

/**
 * PEN-2747: value-shaped credential masking on the *structured* path.
 *
 * `sanitizeRecord`'s fallthrough hands an unrecognized key's string value back
 * verbatim, so credential material carried inside a URL escaped every rule in
 * this file. Three separate near-misses lined up:
 *
 *  - `url` is in no tier. `SECRET_TIER2_STEMS` spells `base[-_]?url`, which
 *    requires the literal `base`, so `baseUrl` matched and a plain `url` did
 *    not — nor did `endpoint`, `webhookUrl`, `serverUrl`, `proxyUrl`.
 *  - The repo already owned {@link URI_CREDENTIAL_RE} and never called it here:
 *    it was wired only into {@link redactSensitiveText}, which `sanitizeRecord`
 *    reaches only for keys matching `COMMAND_PAYLOAD_KEY_RE`.
 *  - The one test covering `mcpServers.*.url` used a credential-free fixture,
 *    so it asserted the pass-through as correct output.
 *
 * Fixed by matching the *value*, in one place, rather than by adding four more
 * key names: a key-name denylist fails open on the fifth spelling, and
 * `adapterConfig.mcpServers.*.url` is precisely where an agent's k8s MCP
 * upstream is swapped for a privileged (`ns-rw` / `admin`) tier.
 *
 * Deliberately surgical — only the credential component is masked, so scheme,
 * principal, host, port and path survive. Knowing *which* upstream and *which*
 * principal an agent is pointed at is the diagnostic value these read paths
 * exist for; blanking the whole URL would destroy it, and over-redaction is the
 * failure mode this module has been corrected for repeatedly (see the
 * `looksLikeReadableSlug` comments). It also means a credential-free URL still
 * round-trips byte-identical.
 *
 * Gated on the scheme separator so prose that merely contains `token=` is left
 * alone; a bare `user@host` (no `:`) and a credential-free
 * `https://host:8080/path` (no `@`) cannot match `URI_CREDENTIAL_RE` either.
 */
function redactUriCredentialsInValue(value: string): string {
  if (!value.includes(URI_SEPARATOR_HINT)) return value;
  return value
    .replace(URI_CREDENTIAL_RE, `$1$2:${REDACTED_EVENT_VALUE}@`)
    .replace(URL_CREDENTIAL_PARAM_VALUE_RE, `$1${REDACTED_EVENT_VALUE}`);
}

/**
 * Exported because it is the admission gate for every sanitizer in this file:
 * `sanitizeValue` and `redactAgentConfigPayload` both return their argument
 * *by reference* when it fails this predicate. A caller that admits a payload
 * on some weaker "is it an object" test therefore has a fail-open the sanitizer
 * cannot see — it hands back the raw value and the caller spreads it.
 *
 * Gating on this is necessary but not sufficient: where the caller's assignment
 * sits *inside* the gate, a failing gate leaves the raw value wherever it
 * already was. The value has to be replaced with a contained one. See
 * `containAgentConfig` in `agent-redaction.ts`, which is the shared wrapper that
 * does both and is what call sites there should use.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Writes one own data property onto a key-accumulating walk's output.
 *
 * `out[key] = …` with `key === "__proto__"` does NOT add a key: it hits `Object.prototype`'s
 * inherited `__proto__` SETTER and re-parents the accumulator, so the key is absent from the
 * output and from `JSON.stringify`. `JSON.parse` defines `__proto__` as a real OWN data
 * property, so any jsonb column or request body can carry one — this is reachable input, not a
 * curiosity. An `Object.prototype.hasOwnProperty.call(...)` guard is NOT a substitute: it fixes
 * an `in` check and leaves the setter in place, so the key still vanishes.
 *
 * Dropping a key discloses strictly less than masking it, so nothing ever leaked here. What it
 * broke is the PEN-2370 ask-1 invariant this module exists to provide — key NAMES survive so a
 * reader can tell "withheld" from "never set", values elide. `withholdAgentConfigKeys` is the
 * sharpest case: a withheld `__proto__` was missing from the output AND from `withheldFields`,
 * so the approval card under-reported what it withheld.
 *
 * `Object.defineProperty` defines the own property directly and never consults an inherited
 * accessor, so the key lands as ordinary data and is masked like any other.
 *
 * Spread seeds (`{ ...incoming }`) are already safe and are deliberately left alone: spread uses
 * CreateDataProperty, which defines an own `__proto__` rather than invoking the setter. So are
 * the fixed-key-list writers (`withholdRunEventTranscriptContent` and friends), which iterate a
 * module constant that cannot contain `__proto__`.
 *
 * WHY NOT `Object.create(null)` SEEDS, which is the fix `d6da53d04` (PEN-3073) applied to the
 * two `maskWorkspaceRuntimeForRead` accumulators: a null prototype also defeats the setter, but
 * these outputs ESCAPE the module into code that assumes an ordinary object. `drizzle-orm`'s
 * `is()` helper reads `Object.getPrototypeOf(value).constructor` unguarded, so the null
 * prototype crashed every `.set()` carrying a redacted jsonb value —
 * `persistAdapterFailureRecoveryClassification` (`services/recovery/service.ts`) writes
 * `redactRunResultJson(...)` straight into `heartbeatRuns.resultJson`, and it threw
 * `TypeError: Cannot read properties of null (reading 'constructor')` on 5 of 6 server shards.
 * Defining the property leaves the accumulator an ordinary `{}` with `Object.prototype`, so no
 * consumer can tell the difference. The seeds here stay `{}` deliberately; the fail-safe
 * direction matters, because a 13th walk that forgets this helper drops a key (the benign
 * original bug) rather than crashing a write.
 *
 * PEN-3288. The sibling defect in `services/secrets.ts` (PEN-3257) is deliberately NOT routed
 * through this helper — that is a WRITE boundary, where refusing the key with a 422 is the right
 * answer. Here the input is already stored, so refusing would turn a harmless stored oddity into
 * a failed read.
 */
function assignRecordKey(out: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
    return;
  }
  out[key] = value;
}

function isSecretPointerCandidate(value: unknown): value is Record<string, unknown> & { type: "secret_ref" | "user_secret_ref" } {
  return isPlainObject(value) && (value.type === "secret_ref" || value.type === "user_secret_ref");
}

/**
 * `agentConfig` switches on the structural rules described on
 * {@link redactAgentConfigPayload}. Off (the default) keeps the generic
 * key-name behaviour every other event payload relies on.
 */
type SanitizeOptions = { agentConfig?: boolean };

/**
 * A `secret_ref` / `user_secret_ref` binding is a pointer. Preserve only its
 * schema-owned pointer fields; a `value` or any other unknown field can only be
 * resolved plaintext or untrusted baggage riding along with it.
 */
function sanitizeSecretRefPointer(binding: Record<string, unknown>): Record<string, unknown> | null {
  const parsed = envBindingSecretRefSchema.safeParse(binding);
  if (!parsed.success) return null;
  const data = parsed.data;
  const pointer: Record<string, unknown> = {
    type: data.type,
    secretId: data.secretId,
  };
  for (const key of ["version", "projectionClass", "projectionAllowlistKey"] as const) {
    if (key in binding && data[key] !== undefined) pointer[key] = data[key];
  }
  return pointer;
}

function sanitizeUserSecretRefPointer(binding: Record<string, unknown>): Record<string, unknown> | null {
  const parsed = envBindingUserSecretRefSchema.safeParse(binding);
  if (!parsed.success) return null;
  const data = parsed.data;
  const pointer: Record<string, unknown> = {
    type: data.type,
    key: data.key,
  };
  for (const key of ["version", "required", "allowMissingOverride"] as const) {
    if (key in binding && data[key] !== undefined) pointer[key] = data[key];
  }
  return pointer;
}

function sanitizeValue(value: unknown, options?: SanitizeOptions): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry, options));
  if (options?.agentConfig && isSecretPointerCandidate(value)) {
    return (
      value.type === "secret_ref"
        ? sanitizeSecretRefPointer(value)
        : sanitizeUserSecretRefPointer(value)
    ) ?? REDACTED_EVENT_VALUE;
  }
  if (isSecretRefBinding(value) || isUserSecretRefBinding(value)) {
    return value;
  }
  if (isPlainBinding(value)) {
    // In an agent config a plain binding IS credential material, by
    // construction — the key it hangs off tells us nothing.
    return options?.agentConfig
      ? { type: "plain", value: REDACTED_EVENT_VALUE }
      : { type: "plain", value: sanitizeValue(value.value, options) };
  }
  if (typeof value === "string") {
    return COMPACT_TOKEN_VALUE_RE.test(value) ? REDACTED_EVENT_VALUE : redactUriCredentialsInValue(value);
  }
  if (!isPlainObject(value)) return value;
  return sanitizeRecord(value, options);
}

/**
 * Every value of an `env` map is credential-bearing regardless of its key, so
 * mask the value and keep only safe shapes: a pointer stays a pointer, a plain
 * binding stays a redacted plain binding, and every legacy or malformed value
 * becomes the sentinel string.
 */
function sanitizeAgentEnvRecord(record: Record<string, unknown>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isSecretRefBinding(value)) {
      assignRecordKey(redacted, key, sanitizeSecretRefPointer(value) ?? REDACTED_EVENT_VALUE);
      continue;
    }
    if (isUserSecretRefBinding(value)) {
      assignRecordKey(redacted, key, sanitizeUserSecretRefPointer(value) ?? REDACTED_EVENT_VALUE);
      continue;
    }
    if (isPlainBinding(value)) {
      assignRecordKey(redacted, key, { type: "plain", value: REDACTED_EVENT_VALUE });
      continue;
    }
    assignRecordKey(redacted, key, REDACTED_EVENT_VALUE);
  }
  return redacted;
}

/**
 * The header map of an MCP server entry is credential-bearing by construction
 * in the same way an `env` map is, so it gets the same allowlist treatment
 * (PEN-2747). `Authorization` was masked only incidentally — "auth" is a Tier-1
 * stem — which left every differently-spelled credential header in the clear:
 * `X-Tenant-Signature`, `X-Gbrain-Bearer`, `Cookie`-adjacent vendor spellings.
 * A denylist over header names has no bounded vocabulary to enumerate; a
 * request header that is *not* content negotiation is, on this surface,
 * overwhelmingly authorization or tenant-routing material.
 *
 * The exemption list is deliberately short and closed: headers whose value can
 * never itself be a credential. Anything else masks, and the round-trip guard
 * in `routes/agents.ts` (`restoreRedactedAdapterValue`) puts the stored value
 * back if a caller PATCHes the redacted config in.
 */
const BENIGN_HEADER_NAMES = new Set([
  "accept",
  "accept-charset",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-type",
  "user-agent",
]);

function sanitizeAgentHeaderRecord(record: Record<string, unknown>, options?: SanitizeOptions): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const benign = BENIGN_HEADER_NAMES.has(key.trim().toLowerCase());
    assignRecordKey(redacted, key, benign ? sanitizeValue(value, options) : REDACTED_EVENT_VALUE);
  }
  return redacted;
}

function isSecretRefBinding(value: unknown): value is { type: "secret_ref"; secretId: string; version?: unknown } {
  if (!isPlainObject(value)) return false;
  return value.type === "secret_ref" && typeof value.secretId === "string";
}

function isUserSecretRefBinding(value: unknown): value is { type: "user_secret_ref"; key: string; version?: unknown } {
  if (!isPlainObject(value)) return false;
  return value.type === "user_secret_ref" && typeof value.key === "string";
}

function isPlainBinding(value: unknown): value is { type: "plain"; value: unknown } {
  if (!isPlainObject(value)) return false;
  return value.type === "plain" && "value" in value;
}

function sanitizeCommandArgs(args: unknown[], options?: SanitizeOptions): unknown[] {
  let redactNext = false;
  return args.map((arg) => {
    if (redactNext) {
      redactNext = false;
      return REDACTED_EVENT_VALUE;
    }
    if (typeof arg !== "string") return sanitizeValue(arg, options);
    if (CLI_SECRET_FLAG_RE.test(arg.trim())) {
      redactNext = true;
      return arg;
    }
    return redactSensitiveText(arg);
  });
}

const OPAQUE_VALUE_SCHEME_PREFIX_RE = /^(?:bearer|basic|token)\s+/i;
const URL_LIKE_VALUE_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]+-----/;
const URL_USERINFO_RE = /:\/\/[^/\s@]+:[^/\s@]+@/;
const URL_CREDENTIAL_QUERY_RE = /[?&](?:token|sig|signature|api[-_]?key|access[-_]?token|authentication|auth|passwd|password|credential|x-amz-signature)=/i;
const KNOWN_SECRET_PREFIX_RE = /^(?:sk-|sk_live_|pk_live_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[baprs]-|AKIA|glpat-|gsk_)/i;
const JWT_LIKE_VALUE_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MIN_OPAQUE_TOKEN_LENGTH = 20;

/**
 * A URL's total length trivially exceeds any opaque-token threshold, so a
 * whole-string length backstop is useless for URLs — nearly every real URL
 * would trip it (CTO finding, #943 review). Gate per path segment instead:
 * an ordinary URL's segments (`pull`, `1898`, `Blockcast`) are short, while a
 * capability/webhook URL that embeds its credential directly in the path
 * (no `user:pass@`, no `?token=`) puts the whole secret in a single segment,
 * e.g. `https://hooks.slack.test/services/T000/B000/<opaque-secret>`.
 *
 * Length alone over-redacts: a 40-char commit SHA or a canonical UUID is a
 * benign evidence identifier, not a capability, and length-only gating
 * blanks it right back (Important finding, #943 review — the exact
 * over-redaction this issue exists to remove, just relocated into the URL
 * branch). Exempt the two identifier shapes that are common, unambiguous,
 * and never themselves a bearer credential: bare hex (git SHAs, hex object
 * ids) and canonical UUIDs. Also exempt a segment that reads as a
 * human-authored slug — several short hyphen/underscore-joined words rather
 * than one unbroken blob.
 *
 * "Chunked into short parts" is NOT on its own evidence of readability
 * (Important finding, #1136 review, head b78bb2e9): a delimiter-chunked
 * opaque token such as `a1b2c3d4-e5f6g7h8-i9j0k1l2` is three parts of <=12
 * chars and passed a pure arity/length test, so the generic backstop that is
 * supposed to fail closed on unrecognized long values let it through. Judge
 * the parts *lexically* instead: a slug's parts are whole words
 * (`pending`, `merge`) or bare numbers (`20810`, an issue id), whereas the
 * signature of an opaque chunk is letters and digits interleaved *within*
 * one part. Require at least two word-shaped parts as well, so an all-numeric
 * chunking (`12345678-87654321-11223344`) stays fail-closed too.
 *
 * Residual, deliberately accepted: a secret chunked into purely alphabetic
 * parts (`abcdefgh-ijklmnop-qrstuvwx`) is still exempted. Separating that
 * from a real word list needs a dictionary; the alternative — dropping the
 * exemption — re-blanks the status slugs and evidence links this issue
 * exists to stop over-redacting, which is the more common and more costly
 * failure. Tier-1 keys never reach this test, so a value under a genuinely
 * secret-named field is redacted regardless of shape.
 */
const HEX_IDENTIFIER_RE = /^[0-9a-f]{20,64}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_WORD_PART_RE = /^[A-Za-z]+$/;
const SLUG_NUMERIC_PART_RE = /^[0-9]+$/;
const MAX_SLUG_PART_LENGTH = 12;

function looksLikeReadableSlug(segment: string): boolean {
  const parts = segment.split(/[-_]/).filter(Boolean);
  if (parts.length < 3) return false;
  let wordParts = 0;
  for (const part of parts) {
    if (part.length > MAX_SLUG_PART_LENGTH) return false;
    if (SLUG_WORD_PART_RE.test(part)) {
      wordParts += 1;
      continue;
    }
    // Bare numbers (issue ids, years, counts) are ordinary slug components.
    // Anything else — notably letters and digits mixed inside a single
    // part — is an opaque chunk, so fail closed.
    if (!SLUG_NUMERIC_PART_RE.test(part)) return false;
  }
  return wordParts >= 2;
}

function hasOpaqueUrlPathSegment(pathname: string): boolean {
  return pathname.split("/").some((rawSegment) => {
    if (!rawSegment) return false;
    let segment = rawSegment;
    try {
      segment = decodeURIComponent(rawSegment);
    } catch {
      // Malformed percent-encoding: judge the raw segment as-is.
    }
    if (/\s/.test(segment) || segment.length < MIN_OPAQUE_TOKEN_LENGTH) return false;
    if (HEX_IDENTIFIER_RE.test(segment) || UUID_RE.test(segment)) return false;
    if (looksLikeReadableSlug(segment)) return false;
    return true;
  });
}

/**
 * Tier 2's value gate (BLO-20810 / CEO design constraint on #943 review). This
 * is a *positive* credential test, not a benign-shape allowlist — the earlier
 * version of this function ("does it look like prose?") let real credentials
 * through whenever they happened to contain whitespace (a spaced passphrase)
 * or a scheme (a presigned/webhook URL, a Postgres DSN), because those are
 * properties real credentials can have too. Classify the *value* as
 * credential-shaped by matching known secret prefixes, JWT shape, PEM
 * blocks, URL userinfo/credential query params, a path-embedded opaque
 * segment, or (as a backstop for unrecognized formats) a long single opaque
 * token — rather than inferring "not a credential" from the absence of those
 * properties.
 *
 * A short single word ("octocat", "alice") is common under ambiguous
 * tier-2 keys like `author`/`authors` and is deliberately NOT treated as
 * credential-shaped (BLO-20810 Important finding) — real secrets this
 * function must catch either carry a recognizable prefix/shape or are long
 * enough that `MIN_OPAQUE_TOKEN_LENGTH` catches them.
 */
function looksLikeCredentialValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (PEM_BLOCK_RE.test(trimmed)) return true;
  if (URL_LIKE_VALUE_RE.test(trimmed)) {
    if (URL_USERINFO_RE.test(trimmed) || URL_CREDENTIAL_QUERY_RE.test(trimmed)) return true;
    try {
      const url = new URL(trimmed);
      // `url.search` is covered by the `trimmed` test above via
      // URL_CREDENTIAL_QUERY_RE, but a fragment (`#access_token=...`, the
      // OAuth2 implicit-flow shape) is not: its param never has a leading
      // `?`/`&` to match on, since it starts right after `#` (Critical
      // finding, #943 review). Re-run the same credential-param test against
      // the fragment with a synthesized `?` so the fragment's first param
      // matches the same way a query string's first param does.
      if (url.hash.length > 1 && URL_CREDENTIAL_QUERY_RE.test(`?${url.hash.slice(1)}`)) return true;
      return hasOpaqueUrlPathSegment(url.pathname);
    } catch {
      return false;
    }
  }
  if (OPAQUE_VALUE_SCHEME_PREFIX_RE.test(trimmed)) return true;
  const withoutScheme = trimmed.replace(OPAQUE_VALUE_SCHEME_PREFIX_RE, "");
  if (withoutScheme.length === 0) return false;
  if (KNOWN_SECRET_PREFIX_RE.test(withoutScheme)) return true;
  if (JWT_LIKE_VALUE_RE.test(withoutScheme)) return true;
  if (/\s/.test(withoutScheme)) return false;
  if (withoutScheme.length < MIN_OPAQUE_TOKEN_LENGTH) return false;
  // Same over-redaction as the URL path-segment case, one level up: a
  // whitespace-free length-20+ *status slug* (`pending_human_merge_review`)
  // is exactly as common under a Tier-2 collision key as a real opaque
  // token, and the length backstop alone can't tell them apart. Confirmed
  // live on a currently-pending card, not hypothetical: an
  // `authoritative_state` field (Tier 2 — "auth" is a substring of
  // "authoritative", the same collision class as "author") got blanked by
  // this exact branch post-#943-merge. Reuse the same
  // dictionary-word-shaped-parts exemption already applied to URL path
  // segments.
  return !looksLikeReadableSlug(withoutScheme);
}

/**
 * Applies key-based redaction to a value already known to sit under a
 * secret-ish-named key, without assuming the value is a bare string —
 * recurses into arrays *and* objects so a name collision on the parent key
 * (e.g. `ask_2_author_identity`, `links.PR_1898_app_authored`) doesn't
 * destroy structured or non-opaque content nested beneath it, and so a
 * genuinely secret parent (e.g. `authorization: { value, current }`) keeps
 * every descendant leaf covered by *at least* the parent's tier — a neutral
 * child key doesn't downgrade it — while a child key that independently
 * classifies as a *stronger* tier than the parent (e.g. `password` under the
 * ambiguous `authorInfo`) is redacted unconditionally rather than inheriting
 * the parent's weaker narrow-value-test tier (BLO-20810 / #943 review
 * Critical 2 — the object branch used to delegate to `sanitizeRecord`, which
 * re-tested each child key from scratch and silently dropped the parent's
 * sensitivity in the other direction; the array branch never had that bug,
 * so array and object must take the same path here).
 *
 * `tier === 1` mirrors the unconditional Tier-1 key match: every string leaf
 * is redacted regardless of shape. `tier === 2` applies the narrow
 * credential test (`looksLikeCredentialValue`) at every leaf, unless a child
 * key itself resolves to Tier 1.
 */
function sanitizeSecretMatchedValue(value: unknown, options: SanitizeOptions | undefined, tier: 1 | 2): unknown {
  if (isSecretRefBinding(value) || isUserSecretRefBinding(value)) {
    return sanitizeValue(value, options);
  }
  if (isPlainBinding(value)) {
    return { type: "plain", value: REDACTED_EVENT_VALUE };
  }
  if (typeof value === "string") {
    if (tier === 1) return REDACTED_EVENT_VALUE;
    return looksLikeCredentialValue(value) ? REDACTED_EVENT_VALUE : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeSecretMatchedValue(entry, options, tier));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // A child key's own classification only ever strengthens the
      // inherited tier (min(1, 2) = 1), never weakens it — a neutral child
      // (`value`, `current`) keeps the parent's tier, exactly as before.
      const childTier = classifyKeyTier(k);
      const effectiveTier = childTier !== null && childTier < tier ? childTier : tier;
      assignRecordKey(out, k, sanitizeSecretMatchedValue(v, options, effectiveTier));
    }
    return out;
  }
  return value;
}

/**
 * PEN-6586 — the one false positive of {@link JWT_VALUE_RE} that costs a
 * capability rather than merely looking odd.
 *
 * That regex masks any 3-or-4-segment dot-delimited base64url-ish string, with
 * no key-name term. An exact npm version IS one: `2.1.292` is three segments
 * of `[A-Za-z0-9_-]`. So `adapterConfig.claudeCodeVersion` — whose admissible
 * values are blank, `"image"`, or exactly `x.y.z[-prerelease]` — reads back as
 * `***REDACTED***` to its own writer for every version anyone would pin, with
 * `withheldFields` null, because this is a generic value-shape scrub and not a
 * withholding that has somewhere to announce itself.
 *
 * Measured 2026-11-12 over 420 values the adapter's own validator accepts:
 * 300 masked, and every one of the 120 readable ones carries a prerelease with
 * two or more dots, which overruns the regex's four-segment ceiling. All 60
 * plain `x.y.z` forms mask. The remaining correlation is the bad half: the
 * malformed values that THROW at dispatch — `latest`, `^2.1.0`, `2.1` — are
 * not dot-shaped, so they read back perfectly. The field was legible exactly
 * when it was wrong.
 *
 * ## Why this is a value test and not a key allowlist
 *
 * Exempting the key outright would be a hole: nothing stops some other writer
 * storing a real JWT under that name, and this redactor has no adapter type to
 * scope by. So the exemption is gated on the value ALREADY matching the
 * admissible grammar, which no JWT can — a JWT's first segment is base64url of
 * a JSON header and so always begins `ey`, while this grammar admits only
 * digits before the first dot.
 *
 * ⚠ THAT ARGUMENT RULES OUT JWTs AND NOTHING WIDER, and an earlier draft of
 * this comment claimed it ruled out everything secret-shaped (PEN-6586
 * review). It does not. The grammar's prerelease tail is `[0-9A-Za-z.-]+` with
 * NO LENGTH BOUND, mirroring the vendored adapter, so `1.0.0-<40 hex chars>`
 * satisfies both the grammar and {@link JWT_VALUE_RE} and reads back unmasked.
 * `claude-code-version.test.ts` pins exactly that value so the residual stays
 * measured rather than asserted.
 *
 * What actually bounds the disclosure is three things, none of them the `ey`
 * argument. The value must be SHAPED like a version to get here at all, which
 * no opaque secret is by accident — only one deliberately prefixed `N.N.N-`.
 * The key is not a credential field, and nothing in this system writes a
 * secret to it. And the exemption is scoped to `agentConfig` reads, where
 * `adapterConfig` is withheld cross-seat, so the principal who can read an
 * exempted value is the one who wrote it.
 *
 * ⛔ Do NOT cap the prerelease here to recover the stronger claim. This
 * grammar is a MIRROR of the adapter's, pinned by a test that parses the
 * vendored source; narrowing it would refuse at the write a version the
 * adapter accepts, and narrowing it HERE ALONE would silently re-break the
 * read-back this exemption exists to restore, for the exotic-but-legal values
 * nobody would think to re-test.
 *
 * Scoped to `agentConfig` reads, which is the surface the capability needs
 * (`GET /api/agents/:id` -> `redactAgentSecrets`); a generic event payload
 * that happens to carry the key keeps the mask.
 *
 * ⛔ Read this as a one-key exemption, not a precedent to extend by adding
 * names. Any key added here needs its own write-time grammar guard first —
 * that guard is what makes the value test exhaustive. For this key it is
 * `findInadmissibleClaudeCodeVersion`, enforced in `routes/agents.ts`.
 */
function isVersionShapedConfigValue(
  options: SanitizeOptions | undefined,
  key: string,
  value: string,
): boolean {
  if (options?.agentConfig !== true) return false;
  if (key !== CLAUDE_CODE_VERSION_CONFIG_KEY) return false;
  return isAdmissibleClaudeCodeVersion(value);
}

export function sanitizeRecord(record: Record<string, unknown>, options?: SanitizeOptions): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (options?.agentConfig && key === "env") {
      assignRecordKey(redacted, key, isPlainObject(value) ? sanitizeAgentEnvRecord(value) : REDACTED_EVENT_VALUE);
      continue;
    }
    if (options?.agentConfig && key === "headers") {
      assignRecordKey(redacted, key, isPlainObject(value) ? sanitizeAgentHeaderRecord(value, options) : REDACTED_EVENT_VALUE);
      continue;
    }
    const argsLikeKey =
      COMMAND_ARGS_PAYLOAD_KEY_RE.test(key)
      || (options?.agentConfig === true && AGENT_CONFIG_ARGS_KEY_RE.test(key));
    if (argsLikeKey && Array.isArray(value)) {
      assignRecordKey(redacted, key, sanitizeCommandArgs(value, options));
      continue;
    }
    if (COMMAND_PAYLOAD_KEY_RE.test(key) && typeof value === "string") {
      assignRecordKey(redacted, key, redactSensitiveText(value));
      continue;
    }
    const keyTier = classifyKeyTier(key);
    if (keyTier !== null) {
      assignRecordKey(redacted, key, sanitizeSecretMatchedValue(value, options, keyTier));
      continue;
    }
    if (typeof value === "string" && JWT_VALUE_RE.test(value) && !isVersionShapedConfigValue(options, key, value)) {
      assignRecordKey(redacted, key, REDACTED_EVENT_VALUE);
      continue;
    }
    assignRecordKey(redacted, key, sanitizeValue(value, options));
  }
  return redacted;
}

export function redactEventPayload(payload: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!payload) return null;
  if (!isPlainObject(payload)) return payload;
  return sanitizeRecord(payload);
}

/** True if the mask is anywhere in the value, also inside a longer string such as a URL. */
export function containsRedactedMarker(value: unknown): boolean {
  if (typeof value === "string") return value.includes(REDACTED_EVENT_VALUE);
  if (Array.isArray(value)) return value.some(containsRedactedMarker);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some(containsRedactedMarker);
}

/**
 * Stricter sibling of {@link redactEventPayload} for anything that embeds an
 * agent configuration: `adapterConfig`, `runtimeConfig`, a config-revision
 * snapshot, or a hire-approval payload.
 *
 * `redactEventPayload` decides what to mask from the key's *name*, which is the
 * wrong test here. A `{type:"plain",value}` binding in an agent config is
 * credential material by construction, so an ordinary-looking key kept its
 * plaintext on the wire — `runtimeConfig.modelProfiles.*.adapterConfig.env`
 * entries such as `SIGNING_MATERIAL`, or a bare `FOO`, were echoed verbatim
 * (BLO-18969).
 *
 * Two structural rules, applied at any depth, on top of the generic ones:
 *  - every `{type:"plain",value}` binding is masked;
 *  - every value of an `env` map is masked, covering the legacy bare-string
 *    form that `envBindingSchema` still accepts.
 *
 * `secret_ref` / `user_secret_ref` bindings stay readable — they are pointers —
 * but lose any resolved `value`.
 */
export function redactAgentConfigPayload(payload: unknown): Record<string, unknown> | null {
  if (!payload) return null;
  if (!isPlainObject(payload)) return payload as Record<string, unknown> | null;
  return sanitizeRecord(payload, { agentConfig: true });
}

export function redactApprovalPayloadByType(type: unknown, payload: unknown): Record<string, unknown> {
  if (!payload || !isPlainObject(payload)) return {};
  if (type === "hire_agent") return redactAgentConfigPayload(payload) ?? {};
  return redactEventPayload(payload) ?? {};
}

/**
 * The agent-config pair, as one list. Exported so `maskUnwalkableAgentConfigForRead`
 * (`agent-redaction.ts`) classifies the SAME two keys this gate withholds rather than restating
 * them — a second copy of the key list is how the two gates would drift apart.
 */
export const WITHHELD_AGENT_CONFIG_KEYS = new Set(["adapterConfig", "runtimeConfig"]);

/**
 * Authorization filter for the approval read paths. Distinct in kind from the
 * redactors above: those decide what is *secret*, this decides what the caller
 * is *entitled to*.
 *
 * A `hire_agent` payload embeds the hire's `adapterConfig` / `runtimeConfig`.
 * `redactAgentConfigPayload` masks the credential values inside them but
 * deliberately keeps the config diagnosable, so the scheme, principal, host,
 * port and path of every `mcpServers.*.url` survive. That residue is the
 * agent's MCP upstream topology — which upstream a peer is pointed at and under
 * which principal — and `GET /agents/:id` only hands it to a caller holding
 * `agent_config:read` (`redactForRestrictedAgentView`). The approval card
 * reaches the same material under `company_scope:read`, which every
 * same-company agent is auto-allowed, so the weaker sibling path disclosed a
 * reconnaissance surface the gated one withheld (PEN-2777).
 *
 * Applied at any depth and to any shape: the payload already carries the pair
 * twice (`requestedConfigurationSnapshot.adapterConfig`), and a new copy — or a
 * caller-chosen shape under the same key — would otherwise reopen the hole
 * silently.
 *
 * Blanked to `{}` rather than `REDACTED_EVENT_VALUE` to match
 * `redactForRestrictedAgentView`'s restricted-agent shape, and to keep that
 * sentinel meaning "a scanner blanked this" rather than "you may not see this".
 *
 * Read projection only — the stored snapshot `activatePendingApproval` replays
 * over the agent row is untouched.
 */
export function withholdAgentConfigFromApprovalPayload(
  type: unknown,
  payload: Record<string, unknown>,
): { payload: Record<string, unknown>; withheldFields: string[] } {
  if (type !== "hire_agent" || !isPlainObject(payload)) return { payload, withheldFields: [] };
  return withholdAgentConfigKeys(payload);
}

/**
 * The entitlement filter itself, with no payload-type precondition, so every
 * read projection that reaches an agent's config pair under a weaker
 * entitlement than `agent_config:read` can share one implementation.
 *
 * Extracted from `withholdAgentConfigFromApprovalPayload` rather than copied.
 * This class propagates by copying: each of doors #7-#10 was the same
 * disclosure re-derived on a path whose author could not see the others, and
 * the array bypass Ally caught in #1574 is exactly the sort of correction a
 * second copy silently misses. One walk means a finding against it lands
 * everywhere at once.
 *
 * Callers, all reaching the pair under `company_scope:read`:
 * - `hire_agent` approval cards (PEN-2777)
 * - skill test-run `agentConfigSnapshot` (PEN-2839) — which additionally
 *   persisted the pair unredacted, so this read projection is what repairs
 *   rows already written.
 *
 * Read projection only: nothing here rewrites a stored row.
 */
export function withholdAgentConfigKeys(
  payload: Record<string, unknown>,
): { payload: Record<string, unknown>; withheldFields: string[] } {
  if (!isPlainObject(payload)) return { payload, withheldFields: [] };
  const withheldFields: string[] = [];

  function walk(value: unknown, path: string): unknown {
    if (Array.isArray(value)) return value.map((entry, index) => walk(entry, `${path}[${index}]`));
    if (!isPlainObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      // Entitlement cannot depend on shape. Every path that builds a hire card
      // server-side writes an object here, but `approvalPayloadSchema` is a
      // `.catchall(z.unknown())`, so `POST /companies/:companyId/approvals` and
      // the resubmit route persist whatever the filer sent, and
      // `normalizeHireApprovalPayloadForPersistence` passes a non-record through
      // untouched. An array of configs or a JSON-encoded string carries exactly
      // the topology this gate withholds, so an object-only test would let the
      // shape pick the authorization outcome. `null`/`undefined` stay readable:
      // they carry no topology and are the honest "no config was requested" the
      // board queue renders.
      if (WITHHELD_AGENT_CONFIG_KEYS.has(key) && entry !== null && entry !== undefined) {
        withheldFields.push(childPath);
        assignRecordKey(out, key, {});
        continue;
      }
      assignRecordKey(out, key, walk(entry, childPath));
    }
    return out;
  }

  return { payload: walk(payload, "") as Record<string, unknown>, withheldFields };
}

/**
 * The two run-event fields that carry transcript content (PEN-3142).
 *
 * `message` and `payload` are the only fields `appendRunEvent` fills from
 * caller-supplied material; the rest of the row (`id`, `runId`, `agentId`,
 * `seq`, `eventType`, `stream`, `level`, `color`, `createdAt`) is an envelope
 * the server writes, and it stays readable so a company peer can still watch
 * the *shape* of a run.
 */
const WITHHELD_RUN_EVENT_CONTENT_KEYS = ["message", "payload"] as const;

/**
 * Entitlement filter for `GET /heartbeat-runs/:runId/events`, and a sibling in
 * kind to {@link withholdAgentConfigKeys}: it decides what the caller may
 * *see*, not what is *secret*. `redactEventPayload` still runs first and does
 * the secret-scanning job.
 *
 * WITHHELDS EVERY EVENT'S CONTENT, NOT A CLASSIFIED SUBSET — this is the whole
 * design, and an eventType allowlist was considered and rejected:
 *
 *  - `heartbeat.ts` accepts an adapter-chosen `eventType` (length-clamped only)
 *    and writes that event's `message`/`payload` verbatim, so the type space is
 *    open and an adapter can self-declare any label, including `lifecycle`.
 *  - `lifecycle` is not state-only even from in-repo emitters. It carries the
 *    agent-written `issue-continuation-summary` document body through
 *    `nextAction`, and it promotes the adapter's own failure text into
 *    `message` on the terminal-decision paths.
 *
 * So a type allowlist would make the security property depend on a convention
 * no test enforces, and would reopen silently the first time someone routes
 * output through an allowlisted label. Withholding by default inverts that: a
 * new event type is withheld until someone deliberately widens this.
 *
 * Run STATE is unaffected. Everything the PEN-3140 decision holds
 * company-readable — status, exit/park reason, the retry edge, watchdog
 * decisions, `lastActivityAt`, error text, workspace operations — is served by
 * `GET /heartbeat-runs/:runId` and `/workspace-operations`, not from here.
 *
 * `null` rather than a `REDACTED_EVENT_VALUE` sentinel, for the reason given on
 * `withholdAgentConfigKeys`: that sentinel means "a scanner blanked this", and
 * both columns are already nullable, so an unentitled read is shaped exactly
 * like an event that genuinely carried no content. `withheldFields` is what
 * tells the two apart — without it a client cannot distinguish "not entitled"
 * from "empty", which is the ambiguity that makes a filter look like a bug.
 *
 * Read projection only: nothing here rewrites a stored row.
 */
export function withholdRunEventTranscriptContent(
  event: Record<string, unknown>,
): Record<string, unknown> & { withheldFields: string[] } {
  const out: Record<string, unknown> = { ...event };
  const withheldFields: string[] = [];
  for (const key of WITHHELD_RUN_EVENT_CONTENT_KEYS) {
    if (out[key] !== null && out[key] !== undefined) withheldFields.push(key);
    out[key] = null;
  }
  return { ...out, withheldFields };
}

/**
 * The live-event PUSH channel carries the same transcript content the two REST
 * routes above withdraw, to the same peers (PEN-3142, Ally review at
 * `7d859154`). `subscribeCompanyLiveEvents` fans every company event out to
 * every subscriber, so narrowing only the pull paths would have left the
 * highest-fidelity copy of the material on an ungated socket — the PEN-2777
 * split-sibling failure this change exists to close, one sibling further out.
 *
 * Three published types carry it: `heartbeat.run.log` (`chunk`, a verbatim
 * slice of the run log body), `heartbeat.run.event` (`message` / `payload`, the
 * same two keys {@link withholdRunEventTranscriptContent} nulls), and
 * `heartbeat.run.progress` (`lastAssistantSnippet`, a
 * `WITHHELD_RUN_STATE_CONTENT_KEYS` member).
 *
 * KEY-SHAPED RATHER THAN TYPE-SHAPED, and deliberately so. `LiveEventType` is a
 * closed server-owned union (`LIVE_EVENT_TYPES`), so a type allowlist would be
 * *sound* today — unlike the adapter-chosen `eventType` space that forced the
 * all-events posture on `withholdRunEventTranscriptContent`. It is still the
 * wrong shape: a type allowlist silently reopens the moment someone adds a
 * twelfth live event type carrying prose, and nothing would fail. Matching on
 * the key names instead means a new type carrying `chunk` / `message` /
 * `payload` / `lastAssistantSnippet` is withheld the day it is added, and
 * widening is the deliberate act rather than the accident.
 *
 * Verified against every current emitter: no state-only type carries any of
 * these four keys. `heartbeat.run.status` carries `error`, `heartbeat.run.queued`
 * carries `triggerDetail`, `agent.status` carries `outcome`, and
 * `activity.logged` carries `details` — all four stay untouched here, because
 * the PEN-3140 decision keeps error text and activity state company-readable.
 *
 * `currentToolName` is NOT withheld, matching the REST side exactly: the
 * projection there recomputes `currentStatusMessage` *from* it rather than
 * nulling it, which makes it state. Withholding it here would contradict the
 * decision this function exists to enforce.
 *
 * Withholds the fields rather than dropping the event, for the reason the
 * envelope on `/events` is preserved: a peer must still be able to see that a
 * run is producing output, which is run STATE, while not being able to read it.
 */
const WITHHELD_LIVE_EVENT_CONTENT_KEYS = [
  "chunk",
  "message",
  "payload",
  "lastAssistantSnippet",
] as const;

export function withholdLiveEventTranscriptContent(
  payload: Record<string, unknown>,
): Record<string, unknown> & { withheldFields: string[] } {
  const out: Record<string, unknown> = { ...payload };
  const withheldFields: string[] = [];
  for (const key of WITHHELD_LIVE_EVENT_CONTENT_KEYS) {
    if (!(key in out)) continue;
    if (out[key] !== null && out[key] !== undefined) withheldFields.push(key);
    out[key] = null;
  }
  return { ...out, withheldFields };
}

/**
 * True when a live-event payload carries any transcript-bearing key, so the
 * caller can skip the decision entirely for the state-only majority
 * (`heartbeat.run.queued`, `agent.status`, `external_object.updated`, …).
 *
 * This is an optimisation, not the control: {@link withholdLiveEventTranscriptContent}
 * is what enforces the boundary, and it is safe to call on any payload.
 */
export function liveEventCarriesTranscriptContent(payload: Record<string, unknown>): boolean {
  return WITHHELD_LIVE_EVENT_CONTENT_KEYS.some(
    (key) => payload[key] !== null && payload[key] !== undefined,
  );
}

/**
 * The run-STATE routes carry transcript content too (PEN-3149 decision, folded
 * into PEN-3142). `GET /heartbeat-runs/:runId` returns every column of
 * `heartbeat_runs`, which includes captured output and the adapter's own result
 * blob; the company list route and `/issues/:issueId/live-runs` carry narrower
 * slices of the same material.
 *
 * Narrowing `/log` and `/events` while leaving these open would have been
 * decorative: the same prose exits here, in bulk, without even a per-run fetch.
 */
// `contextSnapshot` deliberately remains company-readable run state, as the
// PEN-3149 field ruling (comment 5703eb19) explicitly specifies. This includes
// its free-text wake/review inputs; the list route's compact summary is not an
// authorization boundary. This carve-out does not assert the snapshot is free
// of sensitive text, or exempt its writers from credential scrubbing.
const WITHHELD_RUN_STATE_CONTENT_KEYS = [
  "stdoutExcerpt",
  "stderrExcerpt",
  "lastAssistantSnippet",
  // The four `result_*` columns below are Postgres GENERATED columns
  // (`packages/db/src/schema/heartbeat_runs.ts`, migration 0079) defined as
  // `left(result_json ->> '<key>', 500)`. They are the same free text this
  // function strips out of `resultJson`, mirrored to the top level under
  // different key names — so projecting the blob alone closes one door and
  // leaves its twin open.
  //
  // They reach the wire because `getRun` selects `heartbeatRunSafeColumns`,
  // which spreads `getTableColumns(heartbeatRuns)` and therefore includes every
  // generated column (verified: 71 columns, these four among them). The company
  // LIST route is unaffected — `heartbeat.list` destructures them out of each
  // row and folds them into its own `resultJson` summary — which is exactly why
  // a fixture copied from the list route would not have caught this.
  //
  // `resultError` is deliberately NOT here, matching `error` inside the blob and
  // `error` / `errorCode` at the top level: the PEN-3140 decision keeps error
  // text on the company-readable side.
  "resultSummary",
  "resultResult",
  "resultMessage",
  // `nextAction` is a DISTILLATE of every source this function withholds, not an
  // independent state field, and that makes it the third instance of the same
  // re-derivation trap as `currentStatusMessage` below. `classifyRunLiveness`
  // persists it from `extractNextAction` (`services/run-liveness.ts`), whose
  // candidate list is, in order: issue comment bodies, `resultJson.nextAction`,
  // `resultFinalText` (= `resultJson.summary` / `.result` / `.message` /
  // `.error`), the issue continuation-summary body, then `rawSources` (=
  // `resultJson.stdout` / `.stderr`, `stdoutExcerpt`, `stderrExcerpt`). Every
  // one of those except `error` is withheld here or in
  // `WITHHELD_RUN_RESULT_JSON_CONTENT_KEYS`.
  //
  // It is not a summary or a classification of that text either — the extractor
  // returns the matched line VERBATIM, capped at 500 chars. So leaving it
  // populated hands an unentitled reader a literal excerpt of the transcript
  // this row exists to withhold, on the same response, one key over.
  //
  // Nulling it on the wire does not touch any consumer: the continuation
  // decider (`heartbeat.ts`), the liveness classifier and the activity sweep
  // all read the column from the database, never this projection.
  "nextAction",
] as const;

/**
 * `resultJson` is NOT all-or-nothing, and withholding the whole blob would break
 * live fleet diagnosis: PEN-2501 switched its throttle-family filter to
 * `resultJson.penstockReason`, and PEN-3129 / PEN-2513 read capacity refusals
 * out of it. So project *inside* the object.
 *
 * **Why a denylist could not work here.** `resultJson` is an open
 * `Record<string, unknown>` written straight from a third party's own result
 * event — four adapter families persist it verbatim (`claude-local` and
 * `claude_k8s` `parse.ts`, `gemini-local/execute.ts:717`, and the
 * `openclaw-gateway` JSON-RPC payloads) — and PEN-3153 establishes that
 * **nothing scrubs it on the write path at all**. A denylist of the five
 * free-text keys we happen to know therefore fails open twice over: an adapter
 * that renames its output field, or a new adapter that invents one, writes
 * unscrubbed run output under a key no list mentions and the peer projection
 * passes it through. Ally's review of PR #1741 called this out; it is the same
 * open-`Record` boundary failure as door #12 / #15.
 *
 * **Why a pure key allowlist could not work either.** A census of every reader
 * of the blob found ~90 live keys across those four adapter families plus the
 * vendor passthrough keys nobody enumerates (`uuid`, `num_turns`,
 * `duration_ms`, `modelUsage`, …), and five more that do not exist in the
 * database at all — `truncated`, `truncationReason`, `originalSizeBytes`,
 * `stdoutTruncated`, `stderrTruncated` are synthesized into the wire object by
 * the oversize-blob SQL in `heartbeat.ts:3938-3972`. A key allowlist silently
 * drops every key it forgets, and that list is not knowable from this file.
 *
 * **So the rule is value-shaped, not key-shaped**, which is the second option
 * the review offered. The exposure is *prose*, and prose is a string:
 *
 * - a string value is kept only if its key is named below,
 * - numbers, booleans and null are kept regardless of key — they cannot carry
 *   a transcript, which is what preserves every unenumerated vendor counter,
 * - objects and arrays recurse under the same rule.
 *
 * The recursion is the half a key allowlist cannot reach. `workspaceValidation`
 * and `externalLifecycleRecovery` read as platform-authored machine blocks and
 * an earlier cut of this change allowlisted them whole — but
 * `workspaceValidation.plainLanguageReason` (`workspace-runtime.ts:1683`),
 * `externalLifecycleRecovery.jobMessage` / `.prReviewErrorMessage`, and
 * `.containerDiagnostics` (which carries container log tails, i.e. captured
 * output) are prose sitting inside them. Recursing withholds those subkeys
 * without needing anyone to have enumerated them.
 *
 * `error` and `errorMessage` are prose and are kept anyway: the PEN-3140
 * decision names "error text" on the company-readable side, and the same
 * reasoning that keeps `error` / `errorCode` at the top level applies inside the
 * blob. That is the decision's call, not an oversight.
 *
 * Withheld keys are reported in `withheldFields`, so a consumer that needs a
 * newly-added *string* machine key sees why it vanished instead of silently
 * reading `undefined`.
 */
const RUN_RESULT_JSON_MACHINE_TEXT_KEYS = new Set([
  // outcome / failure enums — matched against a fixed regex by
  // `resultJsonIndicatesFailure` (`services/heartbeat.ts:11128-11145`)
  "status", "outcome", "type", "subtype", "stopReason", "stop_reason",
  // error text — kept per the PEN-3140 decision, see above
  "error", "errorMessage", "errorCode", "errorFamily",
  "api_error_status", "error_status",
  // provider capacity / throttle family (PEN-2501, PEN-3129, PEN-2513) and the
  // park-diagnosis fields `paperclipListParkedAgents` renders
  "penstockReason", "penstockProvider", "penstockModel",
  "penstockAdvertisedResumeAt", "penstockCapacityParkClampedFrom",
  "penstockCapacityFirstDeferredAt",
  // BLO-42916: the sixth park-diagnosis field. Its value is a bounded enum
  // ("capacity" | "messages_fallback"), but it is a *string*, so the
  // value-shape rule withholds it unless named here — and it would have been
  // the one field of the six this endpoint renders that an unentitled reader
  // could not see.
  "penstockProbePath",
  "providerCapacityResetAt", "providerQuotaRetryNotBefore",
  "upstreamCapacityCode", "ccrotateTarget", "recoveryClassification",
  // retry timing (ISO instants)
  "retryNotBefore", "transientRetryNotBefore",
  // stop/timeout provenance — the run-ledger stop labels
  // (`ui/src/components/IssueRunLedger.tsx:311-327`) read these
  "timeoutSource",
  // interruption provenance (`ui/src/lib/interrupt-handoff.ts`)
  "interruptionSource", "interruptedIssueId",
  "interruptedByActorType", "interruptedByActorId",
  // run/session identity
  "session_id", "model", "uuid", "requestId", "runId",
  "cursorAgentId", "cursorRunId", "envType", "envName",
  "requestedModel", "requestedThinkingEffort", "permissionMode", "mode",
  "phase", "agent", "billingType", "billing_type",
  // gate + lifecycle codes
  "wakeReason", "maintenanceCleanupAt", "reason", "reasonCode",
  "issueId", "serviceName", "pipelineStageExitCancellationRequestedAt",
  // synthesized by the oversize-blob SQL, never present in the column
  "truncationReason",
]);

/**
 * Project one `resultJson` value under the rule documented above. Returns
 * `{ kept }` with `undefined` meaning "withheld"; `path` is only used to name
 * the withheld field for `withheldFields`.
 *
 * `depth` bounds the walk at `MAX_RUN_RESULT_JSON_REDACT_DEPTH`, deliberately
 * the SAME constant as the sibling traversal of this same column
 * (`redactRunResultJsonValue`) — adapter output is attacker-influenced in shape
 * as well as content, and two walks over one blob should not disagree about
 * where that shape stops being plausible (Ally review 5438353035). Unlike the
 * sibling, which returns `null`, this one fails closed by WITHHOLDING the
 * over-deep subtree: on the read side the conservative answer is to disclose
 * less, and `withheldFields` still names the path so the cut is visible rather
 * than silent.
 */
function projectRunResultJsonValue(
  key: string,
  value: unknown,
  path: string,
  withheldFields: string[],
  depth: number,
): { kept: boolean; value?: unknown } {
  // Non-prose primitives cannot carry a transcript. This is what keeps the
  // vendor counters (`num_turns`, `duration_api_ms`, cost, `is_error`) working
  // without anyone having to enumerate them.
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return { kept: true, value };
  }

  if (typeof value === "string") {
    if (RUN_RESULT_JSON_MACHINE_TEXT_KEYS.has(key)) return { kept: true, value };
    if (value.length > 0) withheldFields.push(path);
    return { kept: false };
  }

  // Leaves are settled above, so only the recursive branches are bounded --
  // same placement as the sibling walk, which also classifies strings before
  // consulting `depth`. A value nested this deep is shape no adapter produces
  // honestly, so the subtree is withheld rather than walked.
  if (depth >= MAX_RUN_RESULT_JSON_REDACT_DEPTH) {
    withheldFields.push(path);
    return { kept: false };
  }

  if (Array.isArray(value)) {
    // Elements inherit the *array's* key, so `permission_denials: [...]` of
    // objects recurses, while an array of raw strings under a non-machine key
    // (a provider's `errors: [...]`) drops its prose and keeps its shape --
    // presence still reads as presence, content does not leak.
    //
    // A withheld element becomes `null` IN PLACE rather than being spliced out
    // (Ally review 5375217878). Compacting would silently re-index everything
    // after it, so a consumer reading `errors[1]` positionally would get the
    // wrong element rather than a missing one -- and `withheldFields` already
    // names the exact `path[index]`, so a null here is distinguishable from an
    // element that was genuinely null.
    const projected: unknown[] = [];
    let droppedAny = false;
    let keptAny = false;
    for (const [index, element] of value.entries()) {
      const result = projectRunResultJsonValue(
        key,
        element,
        `${path}[${index}]`,
        withheldFields,
        depth + 1,
      );
      projected.push(result.kept ? result.value : null);
      if (result.kept) keptAny = true;
      else droppedAny = true;
    }
    // Every element withheld: drop the field itself rather than returning an
    // array of nulls, which would disclose the arity of a value whose every
    // element was transcript.
    if (droppedAny && !keptAny && value.length > 0) return { kept: false };
    return { kept: true, value: projected };
  }

  if (isPlainObject(value)) {
    const projected: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      const result = projectRunResultJsonValue(
        childKey,
        childValue,
        `${path}.${childKey}`,
        withheldFields,
        depth + 1,
      );
      if (result.kept) assignRecordKey(projected, childKey, result.value);
    }
    return { kept: true, value: projected };
  }

  // Anything else (a function, a symbol) has no business on the wire.
  withheldFields.push(path);
  return { kept: false };
}



/**
 * Entitlement filter for the run-STATE responses (PEN-3142 + the PEN-3149
 * ruling). Sibling of {@link withholdRunEventTranscriptContent}: same
 * "what may this caller see" job, applied to the run row rather than an event.
 *
 * Run state itself is untouched and stays company-readable — `status`,
 * `error`, `errorCode`, exit/park reason, the retry edge, watchdog fields,
 * `lastActivityAt`, `lastOutput*`, `logBytes`, usage/cost, `currentToolName`,
 * and every machine key inside `resultJson`. A peer can still see that a run
 * parked, failed, or was retried, which the decision requires.
 *
 * `currentStatusMessage` is RE-DERIVED rather than nulled, and that is the
 * subtle half. It is not a stored field: `buildRunEventRuntimeProgress`
 * (`heartbeat.ts`) computes it as
 *
 *     currentToolName ? `Using ${currentToolName}` : lastAssistantSnippet ?? fallbackMessage
 *
 * and `fallbackMessage` prefers the raw event `message` string before falling
 * back to the event type. So withholding `lastAssistantSnippet` alone leaves
 * the identical prose reachable on the same response through a different key.
 * For an unentitled reader the message must come from `currentToolName` or the
 * event type only — here, from `currentToolName`, else nothing. Closing one
 * direction and not the other is the class of miss this row exists to fix.
 */
export function withholdRunTranscriptStateContent<T extends Record<string, unknown>>(
  run: T,
): T & { withheldFields: string[] } {
  const out: Record<string, unknown> = { ...run };
  const withheldFields: string[] = [];

  for (const key of WITHHELD_RUN_STATE_CONTENT_KEYS) {
    if (key in out) {
      if (out[key] !== null && out[key] !== undefined) withheldFields.push(key);
      out[key] = null;
    }
  }

  if ("currentStatusMessage" in out) {
    const toolName = out.currentToolName;
    const rederived = typeof toolName === "string" && toolName ? `Using ${toolName}` : null;
    if (out.currentStatusMessage !== rederived && out.currentStatusMessage !== null) {
      withheldFields.push("currentStatusMessage");
    }
    out.currentStatusMessage = rederived;
  }

  if (isPlainObject(out.resultJson)) {
    const resultJson: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(out.resultJson)) {
      const result = projectRunResultJsonValue(key, value, `resultJson.${key}`, withheldFields, 1);
      if (result.kept) assignRecordKey(resultJson, key, result.value);
    }
    out.resultJson = resultJson;
  }

  return { ...(out as T), withheldFields };
}

/**
 * PEN-3204, implementing the PEN-3202 ruling: a `workspace_operations` row is a
 * MIX, and only the captured command OUTPUT narrows.
 *
 * Kept company-readable, deliberately: `phase`, `status`, `exitCode`, the log
 * volume/location/digest (`logStore`, `logRef`, `logBytes`, `logSha256`,
 * `logCompressed`), the ids and the timestamps — and `command`, `cwd` and
 * `metadata`, which PEN-3202 rules stay readable here and which are already
 * masked one projection over by `publicWorkspaceOperation` under the ORTHOGONAL
 * workspace-runtime gate (CTO Ruling F / BLO-33568). Two gates land on these
 * rows for different reasons; this one must not quietly absorb the other's
 * fields, and an unentitled reader must still be able to see that an operation
 * ran and how it ended.
 *
 * Only `stdoutExcerpt` / `stderrExcerpt` are transcript. They are the same
 * class of material as `heartbeat_runs.stdoutExcerpt` above — the captured
 * output of a command run inside an agent's own execution — and they reach the
 * wire through three read routes with no projection at all today. The docblock
 * on `publicWorkspaceOperation` records that they were deliberately left out of
 * THAT gate as command output rather than a copied operator string; this gate
 * is the one that was missing, not a reversal of that call.
 *
 * `logRef` deliberately survives: it is a pointer, and the body it points at is
 * gated separately on `GET /workspace-operations/:operationId/log`. Withholding
 * the pointer would hide that captured output exists without protecting a byte
 * of it.
 *
 * Same `withheldFields` contract as `withholdRunTranscriptStateContent`, so a
 * client can tell "not entitled" from "this operation captured no output".
 */
const WITHHELD_WORKSPACE_OPERATION_CONTENT_KEYS = [
  "stdoutExcerpt",
  "stderrExcerpt",
] as const;

export function withholdWorkspaceOperationCapturedOutput<T extends object>(
  operation: T,
): T & { withheldFields: string[] } {
  const out: Record<string, unknown> = { ...(operation as Record<string, unknown>) };
  const withheldFields: string[] = [];

  for (const key of WITHHELD_WORKSPACE_OPERATION_CONTENT_KEYS) {
    if (key in out) {
      if (out[key] !== null && out[key] !== undefined) withheldFields.push(key);
      out[key] = null;
    }
  }

  return { ...(out as T), withheldFields };
}


/**
 * `commands` / `services` / `jobs` are the three arrays `listWorkspaceCommandDefinitions`
 * (`packages/shared/src/workspace-commands.ts`) reads command entries out of. The
 * identity set below is the subset of an entry's keys that same parser reads into a
 * typed field *and* that a caller has to be able to see to keep addressing the entry:
 * `buildWorkspaceCommandDefinition` derives the command id from `id`/`name`/`label`/
 * `title`, and `paperclipControlIssueWorkspaceServices` targets a configured command by
 * that id. Masking them would leave the control tools unable to name what they act on.
 *
 * Deliberately absent: `command`, `cwd`, `disabledReason`. Those are free-text operator
 * strings — a service command is one of the more likely places for an inline credential
 * (`psql postgres://user:pw@host/db`) — and nothing addresses an entry by them.
 */
const WORKSPACE_RUNTIME_COMMAND_LIST_KEYS = new Set(["commands", "services", "jobs"]);
const WORKSPACE_RUNTIME_IDENTITY_KEYS = new Set(["id", "name", "label", "title"]);
/** Closed enums the same parser reads. Any value outside the set is masked. */
const WORKSPACE_RUNTIME_ENUM_KEYS = new Map<string, ReadonlySet<string>>([
  ["kind", new Set(["service", "job"])],
  ["lifecycle", new Set(["shared", "ephemeral"])],
]);
const WORKSPACE_RUNTIME_MAX_DEPTH = 12;

/**
 * Mask every value inside an execution workspace's `workspaceRuntime`, keeping the
 * structure and every key *name* (PEN-2846, door #12 of the PEN-2370 series; ask 1 —
 * names survive, values elided).
 *
 * `compactIssueExecutionWorkspace` in `routes/issues.ts` is a projection, not a spread:
 * it enumerates ~24 named fields and sets `metadata: null`, so it is a deliberate
 * withholding boundary. `config.workspaceRuntime` crossed it verbatim. That field is
 * typed `Record<string, unknown> | null` — an *open* shape an operator authors by hand —
 * and `buildWorkspaceCommandDefinition` keeps the whole entry (`rawConfig: {...entry}`),
 * so any `..._TOKEN`/`..._KEY` an operator put in a service definition reached the
 * response. Three tools in every agent's MCP grant read that response
 * (`paperclipGetIssue`, `paperclipGetHeartbeatContext`, `paperclipGetIssueWorkspaceRuntime`)
 * under `assertIssueReadAllowed`, which admits same-company agents.
 *
 * ## Why this is not a denylist, and why neither existing helper fits
 *
 * A `SENSITIVE_KEYS`-style name list cannot close this: the leaves are arbitrary
 * operator-authored key names, and a credential can sit as a *direct sibling* of `name`
 * rather than under any container anybody could enumerate in advance. So the burden is
 * inverted — the default is mask, and the only values that cross are the handful the
 * shared parser reads into a typed field and the control tools address entries by. A key
 * added to a service definition next month is covered without anyone editing this file,
 * which is the property a name list cannot have (PEN-2370 criterion b2).
 *
 * `withholdAgentConfigKeys` above was checked first and does not fit twice over: it is
 * keyed on the literal names `adapterConfig`/`runtimeConfig`, and it blanks its target to
 * `{}` — which is the right answer for an approval card nobody reads the config off, and
 * the wrong one here, where erasing the names is exactly what ask 1 forbids.
 *
 * ## Shapes
 *
 * Anything that is not an object or array is masked outright rather than returned, so an
 * array-shaped or JSON-string-shaped runtime config cannot walk past the mask — the two
 * bypasses this series has already shipped once each (#1574, #1583). `null`/`undefined`
 * pass through: they carry nothing and are the honest "no runtime configured" every
 * caller already branches on. Beyond the depth cap the walk masks rather than recursing,
 * so a pathological nesting fails closed.
 */
export function maskWorkspaceRuntimeForRead(value: unknown): unknown {
  if (value === null || value === undefined) return value;

  function maskEntry(entry: unknown, depth: number, identityScope: boolean): unknown {
    if (entry === null || entry === undefined) return entry;
    if (depth > WORKSPACE_RUNTIME_MAX_DEPTH) return REDACTED_EVENT_VALUE;
    if (Array.isArray(entry)) return entry.map((item) => maskEntry(item, depth + 1, false));
    if (!isPlainObject(entry)) return REDACTED_EVENT_VALUE;

    // Every key written below comes from operator-authored JSON, so it reaches this walk through
    // `assignRecordKey` rather than `out[key] = …` — see that helper for why the bare assignment
    // drops a key named `__proto__`. `JSON.parse` makes `__proto__` a real own key, so a jsonb
    // runtime record can carry one at any depth.
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(entry)) {
      // Identity keys are honoured only on an entry sitting directly inside a
      // `commands`/`services`/`jobs` array — the one position the parser reads them
      // from. Honouring them at any depth would let a variable that happens to be
      // named `name` inside an `env` map survive on the strength of its spelling,
      // which is the denylist failure this walk exists to avoid.
      if (identityScope && WORKSPACE_RUNTIME_IDENTITY_KEYS.has(key)) {
        assignRecordKey(out, key, typeof child === "string" ? child : REDACTED_EVENT_VALUE);
        continue;
      }
      const enumValues = identityScope ? WORKSPACE_RUNTIME_ENUM_KEYS.get(key) : undefined;
      if (enumValues) {
        assignRecordKey(out, key, typeof child === "string" && enumValues.has(child) ? child : REDACTED_EVENT_VALUE);
        continue;
      }
      assignRecordKey(out, key, maskEntry(child, depth + 1, false));
    }
    return out;
  }

  if (!isPlainObject(value)) return REDACTED_EVENT_VALUE;

  // Routed through `assignRecordKey` for the same reason as `maskEntry`'s accumulator above —
  // this is the OTHER half of the same walk (the record's top level; `maskEntry` handles every
  // level below it), and both halves need it or a `__proto__` key is dropped at whichever level
  // is missed.
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (WORKSPACE_RUNTIME_COMMAND_LIST_KEYS.has(key) && Array.isArray(child)) {
      assignRecordKey(out, key, child.map((item) => maskEntry(item, 1, isPlainObject(item))));
      continue;
    }
    assignRecordKey(out, key, maskEntry(child, 1, false));
  }
  return out;
}

/**
 * PEN-6595. Is this incoming `workspaceRuntime` the EXACT value a withheld reader
 * would have been handed for the STORED one — i.e. an unmodified round-trip that
 * `restoreWithheldPipelineStageConfig` will put straight back?
 *
 * ⛔⛔ IT TAKES THE STORED VALUE, AND THAT PARAMETER IS THE WHOLE GUARD. An earlier
 * version of this compared the incoming value against ITS OWN mask — `mask(x)`
 * deep-equal `x`, a FIXPOINT test — reasoning that the mask is idempotent so a
 * fixpoint is exactly "carries nothing a withheld reader could not already see".
 * That reasoning is WRONG and was caught in review on `#3764` before it landed.
 * **A FIXPOINT IS NOT AN ECHO.** The mask deliberately lets identity keys
 * (`id`/`name`/`label`/`title`) and the in-set `kind`/`lifecycle` enums through
 * verbatim, so an agent can AUTHOR those freely and still be a fixpoint:
 *
 *   - DUPLICATE an operator service — `[{id:"web",…},{id:"web",…}]` against a
 *     single stored `web`. `matchExistingArrayElement` resolves the one stored
 *     element for BOTH, so the operator's real command is restored twice and the
 *     runtime starts it twice.
 *   - FLIP EXECUTION SEMANTICS — echo with `kind:"service"`→`"job"` or
 *     `lifecycle:"shared"`→`"ephemeral"`. Both are in-set, so the fixpoint test
 *     admits them and the stored command restores into an agent-chosen lifecycle.
 *   - RE-POINT or INTRODUCE entries — rename an element's identity onto another
 *     stored service's, or add `{id:"x",command:<sentinel>}` with nothing stored
 *     to match, which persists the literal sentinel as a service command.
 *
 * None of those writes a fresh command string, and every one of them changes what
 * the host executes — so "refuses a fresh value" was true of the LEAVES and false
 * of the STRUCTURE, which is the half that matters here.
 *
 * Comparing against `mask(stored)` closes all of them at once, plus `{}` (admitted
 * only when the stored value is also `{}`, where it is a true no-op) and the
 * partial-echo deletion the fixpoint form had to carry as a documented residual.
 * ⇒ there is no longer a second special case to keep in step.
 *
 * ⭐ The mask is still its own oracle for the CLASSIFICATION — which leaves survive
 * and which are elided is read from `maskWorkspaceRuntimeForRead` rather than
 * re-listed here, so an identity or enum key added there is honoured in the same
 * commit. What changed is the OPERAND: the mask is applied to the stored value, not
 * to the caller's.
 *
 * ⛔ A non-plain-object `incoming` is REFUSED rather than compared. The mask returns
 * the bare sentinel STRING for every non-object shape, so a scalar `workspaceRuntime`
 * could otherwise match a scalar stored one — the array-shaped and JSON-string-shaped
 * bypasses this series has already shipped once each (#1574, #1583), read in the
 * write direction. Nothing legitimate round-trips that way: the column is typed
 * `Record<string, unknown> | null` at every schema that declares it.
 *
 * ⚠ THIS IS NOT AN ENTITLEMENT CHECK AND IT PROVES NOTHING ABOUT THE CALLER — the
 * same viewer-independent reasoning `restoreWithheldPipelineStageConfig` records
 * below. An ENTITLED reader echoes REAL values, which this refuses; that is correct
 * for the one caller today (no agent resolves `revealRuntimeConfig`, so every agent
 * read is masked) and it is the fail-closed direction if that ever changes.
 *
 * ⚠ A nullish `stored` makes every non-nullish `incoming` refuse, which is right:
 * with nothing stored there is nothing to round-trip and any value is fresh.
 */
export function isMaskedEchoOfStoredWorkspaceRuntime(incoming: unknown, stored: unknown): boolean {
  if (!isPlainObject(incoming)) return false;
  return isSameMaskedShape(maskWorkspaceRuntimeForRead(stored), incoming);
}

/**
 * Structural equality for the comparison above. Deliberately not
 * `JSON.stringify` on both sides: that is key-ORDER sensitive and silently
 * drops an `undefined` value, so it would answer a question about key order
 * that neither the mask nor this guard is asking.
 *
 * `hasOwnProperty` before the read on `b`, for the reason
 * `restoreWithheldValue` records at length: once an own `__proto__` key
 * survives into a walk, a bare `b[key]` resolves up the chain to
 * `Object.prototype` and compares as "present".
 */
function isSameMaskedShape(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => isSameMaskedShape(item, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => (
    Object.prototype.hasOwnProperty.call(b, key) && isSameMaskedShape(a[key], b[key])
  ));
}

/**
 * Mask one operator-authored free-text scalar that was *promoted out of*
 * `workspaceRuntime` onto a typed column (PEN-2854, door #14).
 *
 * `maskWorkspaceRuntimeForRead` above already elides `command`/`cwd` where the
 * operator wrote them — inside the runtime config. But the same strings are
 * copied onto the `workspace_runtime_services` row when the service starts
 * (`resolveRuntimeServiceReuseIdentity` reads `input.service.command` /
 * `.cwd` from that very entry, `services/workspace-runtime.ts`), and
 * `compactIssueRuntimeService` in `routes/issues.ts` emitted them verbatim.
 * So a single response carried a masked copy and a cleartext copy of the same
 * string, eight lines apart. Being a typed column bounds the *key set*; it says
 * nothing about the *value*, which is the reasoning error this helper exists to
 * correct.
 *
 * This is deliberately **not** `maskWorkspaceRuntimeForRead`: these are two
 * scalars, not a nested map, and reusing the walk would mean either forcing
 * scalars through an object traversal or copying its body — the duplication
 * PEN-2839 (#1581) was extracted to prevent.
 *
 * `null` passes through rather than becoming the sentinel. It carries nothing,
 * it is the honest "no command configured" that callers branch on, and
 * `scoreWorkspaceRuntimeServiceMatch` in `packages/shared/src/workspace-commands.ts`
 * guards on truthiness before comparing — turning `null` into a string would
 * change matching behaviour rather than only hiding a value.
 */
export function maskWorkspaceRuntimeTextForRead(value: string | null): string | null {
  return value === null ? null : REDACTED_EVENT_VALUE;
}

/**
 * PEN-5225. The ONE classifier of which keys on a workspace *strategy* reach a shell.
 *
 * `publicExecutionWorkspaceStrategy` (`routes/workspace-response.ts`) used to spell this list out
 * inline, which was fine while the strategy object only ever reached a response through a workspace,
 * project or issue row — all of which pass that module's boundary. It does not: the SAME object is a
 * sub-key of an agent's `adapter_config`, a raw `jsonb` column that reaches
 * `GET /api/agents/:id` through `agent-redaction.ts` and never touches the route layer at all. The
 * write side already knew that (`collectAgentAdapterWorkspaceCommandPaths` addresses it by exactly
 * that path and refuses every agent mutation of it); the read side did not, so a peer holding
 * `agents:configure` or `agents:suggest-changes` received `provisionCommand` in the clear — the same
 * bytes `workspace_runtime:read` withholds from every agent everywhere else.
 *
 * Both layers now share this function rather than each knowing the key list. That is the point:
 * `agent-redaction.ts` is a deliberate leaf that imports only this module (PEN-3757), so it cannot
 * reach `routes/workspace-response.ts`, and the alternative was a second copy of the classification —
 * which is how a key ends up withheld on one exit and disclosed on another. Same placement reasoning
 * as `restoreWithheldPipelineStageConfig` below: the shared rule lives here because the layer that
 * must apply it cannot import from routes.
 *
 * Membership is the PEN-3073 rule — **a string this control plane hands to a shell is withheld,
 * wherever it is stored and whatever it is named** — not a list of field names that happened to be
 * found. `provisionCommand` / `teardownCommand` are executed as `bash -lc <string>`
 * (`services/environment-run-orchestrator.ts`), which makes an inline `FOO_TOKEN=… ./deploy.sh` an
 * ordinary idiom. `worktreeParentDir` joins them as an operator-authored host path that no caller
 * needs to reach its own tree. `type` / `runScope` are closed enums and `baseRef` / `branchTemplate`
 * are git refs the branch-naming UI renders; they are deliberately NOT here, and
 * `publicExecutionWorkspaceStrategy`'s docblock is where that call is recorded.
 *
 * Behaviour is `maskWorkspaceRuntimeTextForRead`'s, unchanged, so withheld-is-not-absent survives at
 * three levels: an absent key stays absent, a `null` stays `null` ("not configured"), and anything
 * else becomes the sentinel ("withheld"). A reader that cannot tell those apart is the failure
 * PEN-4775 spent an hour on.
 *
 * Non-string values are masked rather than passed through. On the typed call site they cannot occur;
 * on the agent one the column has no shape guarantee at any layer, so this fails closed instead of
 * trusting the declared type.
 *
 * Spread-based, and that is load-bearing for the agent caller: every key the caller stored survives,
 * so masking cannot silently delete an unclassified sibling on a column whose key set is open.
 * Spread also defines `__proto__` as an own data property rather than invoking the inherited setter,
 * so a `JSON.parse`d strategy carrying that key keeps it (PEN-4240) — and the writes below route
 * through `assignRecordKey` for the same reason.
 */
const WORKSPACE_STRATEGY_SHELL_TEXT_KEYS = [
  "provisionCommand",
  "teardownCommand",
  "worktreeParentDir",
] as const;

export function maskWorkspaceStrategyShellTextForRead<T extends object>(strategy: T): T {
  const masked = { ...strategy } as Record<string, unknown>;
  for (const key of WORKSPACE_STRATEGY_SHELL_TEXT_KEYS) {
    // OWN-property read, not `strategy[key]`. None of the three names exists on
    // `Object.prototype` today, so the bare lookup happens to be equivalent — but this is the
    // read half of the `__proto__` hazard `ownRecordValue` documents, and the failure direction
    // is the bad one: an inherited hit would mask a key the row never carried, manufacturing a
    // "withheld" where the honest answer is "absent".
    if (!Object.prototype.hasOwnProperty.call(strategy, key)) continue;
    const value = (strategy as Record<string, unknown>)[key];
    // A present-but-`undefined` key is left exactly as the spread found it: inventing a sentinel
    // for a key that was never set is the other half of withheld-is-not-absent, read in reverse.
    if (value === undefined) continue;
    assignRecordKey(
      masked,
      key,
      typeof value === "string" || value === null
        ? maskWorkspaceRuntimeTextForRead(value)
        : REDACTED_EVENT_VALUE,
    );
  }
  return masked as T;
}

/**
 * PEN-3266. The write-side counterpart to `publicPipelineStageConfig`
 * (`routes/workspace-response.ts`), without which that read projection would be a
 * regression rather than a partial fix.
 *
 * The pipeline editor round-trips this field: `ui/src/pages/PipelineSettings.tsx`
 * seeds its form state from the GET response and writes the whole automation
 * block back on save. So an editor holding `pipelines:write` but NOT
 * `workspace_runtime:read` holds the masked sentinel where the operator-authored
 * command is, and saving any unrelated field — the stage name — would persist
 * that sentinel over the real command and destroy it.
 *
 * That shape has reached production here before: the `restoreRedactedAdapterValue`
 * guard in `routes/agents.ts` exists because "a sentinel written back into live
 * config killed every run". This is the same guard for the stage-config carrier.
 *
 * The check is viewer-INDEPENDENT by design — it asks what the incoming bytes
 * say, not who sent them — because an entitled caller has no cause to send the
 * sentinel and no legitimate configured value contains it. That keeps it correct
 * even if the read projection and the write path ever disagree about entitlement.
 *
 * Substring rather than equality, matching the precedent: a masked value can sit
 * inside a longer string, and an equality test would miss it and persist a broken
 * value. `onEnter` and `automation` are enumerated rather than walked whole
 * because the rest of `config` is unrelated operator prose that must round-trip
 * byte-for-byte.
 */
export function restoreWithheldPipelineStageConfig(incoming: unknown, existing: unknown): unknown {
  if (!isPlainObject(incoming)) return incoming;
  const existingRecord = isPlainObject(existing) ? existing : {};

  // BOTH incoming keys restore from the SAME stored block, and that asymmetry is the whole
  // point: `persistedStageConfig` (`services/pipelines.ts`) destructures `automation` out
  // before every write, so no stored row can carry one. Keying the `automation` branch on
  // `existing.automation` therefore always found `undefined` and stripped the command instead
  // of restoring it — and `syncPipelineStageAutomation` (`services/pipelines.ts:2818`) then
  // rebuilds `onEnter` from that stripped context (`:2886`, `:2924`:
  // `onEnter: { type, routineId, ...input.executionContext }`), overwriting
  // the copy the `onEnter` branch had just restored correctly. `onEnter` is the only persisted
  // copy of this carrier; `automation` is derived from it on read.
  const storedBlock = isPlainObject(existingRecord.onEnter) ? existingRecord.onEnter : {};
  const storedSettings = storedBlock.executionWorkspaceSettings;

  const restored: Record<string, unknown> = { ...incoming };
  for (const key of ["onEnter", "automation"]) {
    const block = restored[key];
    if (!isPlainObject(block)) continue;
    if (!("executionWorkspaceSettings" in block)) continue;
    restored[key] = {
      ...block,
      executionWorkspaceSettings: restoreWithheldValue(block.executionWorkspaceSettings, storedSettings),
    };
  }
  return restored;
}

function readArrayElementIdentity(value: unknown): { key: string; value: string } | null {
  if (!isPlainObject(value)) return null;
  // The mask's OWN set, not a copy: an identity key added there must start being honoured here in
  // the same commit, or the restore silently loses the ability to align on it.
  for (const key of WORKSPACE_RUNTIME_IDENTITY_KEYS) {
    const candidate = value[key];
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    // A MASKED identity is not an identity. `maskWorkspaceRuntimeForRead` honours these keys only
    // on an entry sitting directly inside a top-level `commands`/`services`/`jobs` array
    // (`identityScope`), and only when the value is already a string. Everywhere else — a nested
    // `env` array inside a service, a top-level array the parser does not bless (`containers`,
    // `volumes`, …), or a blessed entry whose `id` is a NUMBER — the identity key comes back as the
    // sentinel. Accepting that sentinel as an identity made this function match zero stored
    // elements, which `matchExistingArrayElement` reads as "ambiguous" and fails closed on, so the
    // caller persisted the sentinel OVER the operator's real value on an UNMODIFIED round-trip —
    // the exact destructive write this guard exists to prevent, one nesting level down.
    // Treating it as absent instead falls through to the length-guarded index alignment below,
    // which is correct whenever the editor did not add or remove elements.
    if (candidate.includes(REDACTED_EVENT_VALUE)) continue;
    return { key, value: candidate };
  }
  return null;
}

/**
 * PEN-3266. Which stored element an incoming array element should restore from.
 *
 * Aligning by index alone is wrong for a read-modify-write that removes or reorders an
 * element: the sentinel at index *i* would be restored from the stored element at index *i*,
 * silently writing one service's real command onto another. `workspaceRuntime` holds exactly
 * such arrays (`services`, and the `commands`/`jobs` siblings `maskWorkspaceRuntimeForRead`
 * walks), and that mask deliberately lets identity keys through on those entries — so an
 * unentitled round-tripper still holds a real `id`/`name` to key on.
 *
 * Ambiguity fails closed: an identity matching zero or several stored elements yields
 * `undefined`, and the caller then leaves the incoming value untouched rather than guessing a
 * neighbour. ⚠️ Be precise about what that costs — "fails closed" here is NOT a no-op. The
 * incoming value under a sentinel IS the sentinel, so leaving it untouched persists
 * `***REDACTED***` and the operator's stored value is lost. It is a *visible* loss rather than a
 * silent one (a literal sentinel in the config is obviously wrong, whereas a neighbour's real
 * command is not), and that is the only sense in which it is the safer branch.
 *
 * The one case that genuinely reaches it is a DUPLICATE identity in the stored array — two
 * services both named `web`. That is left fail-closed deliberately: with the identity ambiguous
 * there is no way to tell a reorder from a no-op, and silently writing one service's command onto
 * another is the failure this alignment was introduced to stop. It is pinned by a test so the
 * cost is a recorded choice rather than an accident.
 *
 * Index alignment survives as the fallback for elements with no USABLE identity — including one
 * whose identity the mask replaced with a sentinel — in an array that demonstrably did not change
 * length.
 */
function matchExistingArrayElement(
  incoming: unknown,
  index: number,
  incomingLength: number,
  existingArray: readonly unknown[],
): unknown {
  const identity = readArrayElementIdentity(incoming);
  if (identity) {
    const matches = existingArray.filter((candidate) => {
      const candidateIdentity = readArrayElementIdentity(candidate);
      return candidateIdentity?.key === identity.key && candidateIdentity?.value === identity.value;
    });
    return matches.length === 1 ? matches[0] : undefined;
  }
  return existingArray.length === incomingLength ? existingArray[index] : undefined;
}

function restoreWithheldValue(incoming: unknown, existing: unknown): unknown {
  if (typeof incoming === "string") {
    if (!incoming.includes(REDACTED_EVENT_VALUE)) return incoming;
    // Nothing stored to put back. Leave the sentinel rather than returning `undefined`, which
    // would strip the key entirely — that is the destructive write this guard exists to stop,
    // and a literal sentinel in the config is at least visibly wrong instead of silently gone.
    // `null` is a real stored value ("no command configured") and is restored normally.
    return existing === undefined ? incoming : existing;
  }
  if (Array.isArray(incoming)) {
    const existingArray = Array.isArray(existing) ? existing : [];
    return incoming.map((value, index) => restoreWithheldValue(
      value,
      matchExistingArrayElement(value, index, incoming.length, existingArray),
    ));
  }
  if (!isPlainObject(incoming)) return incoming;

  const existingRecord = isPlainObject(existing) ? existing : {};
  const restored: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming)) {
    // OWN-property read, not `existingRecord[key]` (PEN-3288, Ally suggestion). This is the READ
    // half of the same `__proto__` hazard `assignRecordKey` fixes, and it needs its own remedy:
    // once an incoming `__proto__` key SURVIVES into this walk, a plain `existingRecord[key]`
    // lookup resolves it up the chain to `Object.prototype` —
    // which is not `undefined`, so the guard below reads it as "something was stored" and
    // restores a withheld sentinel to `Object.prototype`, persisting as `{}`. Measured:
    // incoming `{"__proto__":"<sentinel>","keep":"<sentinel>"}` against stored `{"keep":"real"}`
    // round-tripped to `{"__proto__":{},"keep":"real"}`.
    //
    // So the row's note that a `hasOwnProperty` guard is "not a substitute" for fixing the write
    // side is right, and the converse holds too: fixing the write side is not a substitute for
    // this guard. Each fixes one side, and this walk is the one place that needs both.
    const storedValue = Object.prototype.hasOwnProperty.call(existingRecord, key)
      ? existingRecord[key]
      : undefined;
    assignRecordKey(restored, key, restoreWithheldValue(value, storedValue));
  }
  return restored;
}

/**
 * Approval payloads are a human-facing escalation channel (BLO-20810), so a
 * field the scanner actually blanked must read differently from one the
 * filer simply left empty — a bare `***REDACTED***` is ambiguous on its own.
 * This walks the already-redacted output next to the untouched original —
 * never round-tripped back into approval decisions, see `services/approvals.ts`
 * `approve()`, which reads the raw DB row rather than this display payload —
 * and swaps each genuinely-scrubbed leaf for a message naming the field,
 * while also returning the list of paths so the filer can restate them in a
 * comment (comment bodies aren't scanned).
 *
 * Scoped to the generic, key-name-triggered redaction path only. `hire_agent`
 * goes through `redactAgentConfigPayload`'s unconditional structural rules
 * (BLO-18969: every `env` value and `plain` binding is credential material by
 * construction, not a name-collision false positive) and keeps the bare
 * sentinel — other code treats that exact string as a contract, e.g. the
 * `agents-pending-approval-config` test suite and the persistence guard in
 * `secrets.ts`.
 */
export function redactApprovalPayloadForDisplay(
  type: unknown,
  payload: unknown,
): { payload: Record<string, unknown>; redactedFields: string[] } {
  const redacted = redactApprovalPayloadByType(type, payload);
  if (type === "hire_agent") return { payload: redacted, redactedFields: [] };

  const redactedFields: string[] = [];
  const original = isPlainObject(payload) ? payload : {};

  function annotate(originalValue: unknown, redactedValue: unknown, path: string): unknown {
    if (redactedValue === REDACTED_EVENT_VALUE && originalValue !== REDACTED_EVENT_VALUE) {
      redactedFields.push(path);
      return `[redacted by secret scanner: ${path}]`;
    }
    if (Array.isArray(redactedValue) && Array.isArray(originalValue)) {
      return redactedValue.map((entry, i) => annotate(originalValue[i], entry, `${path}[${i}]`));
    }
    if (isPlainObject(redactedValue) && isPlainObject(originalValue)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(redactedValue)) {
        assignRecordKey(out, k, annotate(originalValue[k], redactedValue[k], path ? `${path}.${k}` : k));
      }
      return out;
    }
    return redactedValue;
  }

  const displayPayload = annotate(original, redacted, "") as Record<string, unknown>;
  return { payload: displayPayload, redactedFields };
}

/**
 * PEN-3153: depth cap for the `resultJson` traversal. Adapter output is
 * attacker-influenced in shape as well as content, so the walk is bounded.
 */
const MAX_RUN_RESULT_JSON_REDACT_DEPTH = 24;

/**
 * Root-anchored paths inside `heartbeat_runs.resultJson` that carry CONTROL
 * metadata and must survive key-name redaction.
 *
 * `externalLifecycleRecovery.terminalClaimToken` is a `randomUUID()` that
 * decides which caller owns a terminal run transition:
 * `setRunStatusIfCurrentStatus` compares the patch's token against the stored
 * one and refuses the write when they differ. `token` is a Tier-1 stem, so
 * key-name classification masks it unconditionally — and masking BOTH sides of
 * that comparison makes them compare EQUAL, inverting the guard so every
 * racing reconciler pass believes it won the claim. Exempting it by exact path
 * (not by key name) keeps the guard intact without exempting a
 * `terminalClaimToken` that appears anywhere else in the tree.
 *
 * `configurationIncomplete.missingBindings.{secretId,secretName}` are the
 * SECRET REFERENCE — a `secrets` row UUID and its operator-chosen name — not
 * the secret value, which by construction does not exist yet: this payload is
 * raised by the pre-dispatch gate precisely because the binding is MISSING, so
 * nothing was resolved. Both keys tokenize to two tokens containing `secret`,
 * which `promotesTier2ToTier1` promotes to Tier 1, so key-name classification
 * masked the only two fields that say WHICH binding to create. That reduced
 * `reason: "secret_binding_missing"` to an unactionable notification, which is
 * the same "opaque setup failure" the gate exists to replace. The sibling
 * `error` column deliberately carries the identical `secretName` in the clear
 * for triage (the PEN-3149 ruling keeps `error` company-readable), so masking
 * it here protected nothing and only desynchronized the two columns.
 *
 * Audited 2026-09-10, re-audited 2026-09-11 after this row's CI caught the gap.
 * The first audit covered only fields READ BACK OUT of `resultJson`
 * (`retryNotBefore`, `providerCapacityResetAt`, `errorFamily`, `stopReason`,
 * `processLoss`, `subtype`, …) and so could not see a HUMAN-TRIAGE field that
 * no code path reads. The re-audit instead enumerated all 55 keys appearing in
 * server-authored `resultJson` literals and ran every one through this walker:
 * `secretId` and `secretName` are the only two over-masked, and `token` /
 * `apiKey` / `password` / `authorization` / `secret` all still mask. Adding a
 * control field whose name contains a Tier-1 stem means adding it here, with a
 * test.
 *
 * These stay PATH-anchored rather than key-name exemptions on purpose: the
 * paths below are written by the server (`heartbeat.ts` from the secrets
 * service), never by an adapter, so adapter-authored content cannot reach them
 * and claim the carve-out. An array index contributes no path segment, so one
 * entry covers every element of `missingBindings`.
 */
const RUN_RESULT_JSON_CONTROL_PATHS: ReadonlySet<string> = new Set([
  "externalLifecycleRecovery.terminalClaimToken",
  "configurationIncomplete.missingBindings.secretId",
  "configurationIncomplete.missingBindings.secretName",
]);

/**
 * PEN-3153: secret-scrub a `heartbeat_runs.resultJson` tree on its way to the
 * column.
 *
 * ## Why this is a UNION of both primitives, and not either one alone
 *
 * Measured 2026-09-10 (probe over this module, not reasoned):
 *
 * | input                                            | leaf-text scrub | key-tier scrub |
 * |--------------------------------------------------|-----------------|----------------|
 * | `{ api_key: "hunter2" }`                         | SURVIVES        | redacted       |
 * | `{ summary: "…used token sk-ant-api03-… to…" }`  | redacted        | SURVIVES       |
 *
 * So each primitive misses exactly what the other catches:
 *
 *  - Key-name classification (`sanitizeRecord`) masks a short structured
 *    credential under a secret-ish key, but never inspects prose under a
 *    NEUTRAL key — and `resultJson.result`/`summary`/`message`/`stdout`/
 *    `stderr` are all neutral keys holding model- and CLI-authored free text.
 *    That is the class actually observed occupied in this column.
 *  - `redactSensitiveText` per string leaf catches credentials in that prose,
 *    but a bare `"hunter2"` matches no credential shape on its own, so a
 *    structured `{ password: "hunter2" }` walks straight through.
 *
 * Applying `redactSensitiveText` to `JSON.stringify(tree)` is NOT a shortcut
 * for the union: `JSON_SECRET_FIELD_TEXT_RE` matches `"<key>": "<value>"` in
 * text, so serializing smuggles key names into the scrubbed string and
 * reintroduces key-name masking — including of the control token above.
 *
 * Hence: classify by key name AND scrub every string leaf as text, with the
 * control-path allowlist carved out of the key-name half only.
 */
function redactRunResultJsonValue(
  value: unknown,
  tier: 1 | 2 | null,
  path: string,
  depth: number,
): unknown {
  if (typeof value === "string") {
    // The allowlist exempts a control field from KEY-NAME masking only. The
    // leaf-text scrub still runs: a UUID matches no credential shape, so the
    // token survives, but the field cannot become a laundering channel.
    if (RUN_RESULT_JSON_CONTROL_PATHS.has(path)) return redactSensitiveText(value);
    if (tier === 1) return REDACTED_EVENT_VALUE;
    if (tier === 2 && looksLikeCredentialValue(value)) return REDACTED_EVENT_VALUE;
    return redactSensitiveText(value);
  }
  if (depth >= MAX_RUN_RESULT_JSON_REDACT_DEPTH) return null;
  if (Array.isArray(value)) {
    // An array index contributes no key name, so tier and path both carry
    // through to the entries.
    return value.map((entry) => redactRunResultJsonValue(entry, tier, path, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      // A child key's own classification only ever STRENGTHENS the inherited
      // tier (min(1, 2) = 1), never weakens it — mirroring
      // `sanitizeSecretMatchedValue`, so a neutral child under a secret-ish
      // parent stays protected.
      const childTier = classifyKeyTier(key);
      const effectiveTier =
        tier === null ? childTier : childTier !== null && childTier < tier ? childTier : tier;
      const childPath = path.length === 0 ? key : `${path}.${key}`;
      assignRecordKey(out, key, redactRunResultJsonValue(entry, effectiveTier, childPath, depth + 1));
    }
    return out;
  }
  return value;
}

/**
 * Entry point for the `resultJson` column. Returns the input unchanged for
 * anything that is not a plain object or array — notably a drizzle `SQL`
 * fragment, which several callers pass instead of a value and which must
 * reach the driver verbatim.
 */
export function redactRunResultJson<T>(resultJson: T): T {
  if (!isPlainObject(resultJson) && !Array.isArray(resultJson)) return resultJson;
  return redactRunResultJsonValue(resultJson, null, "", 0) as T;
}

/**
 * PEN-3153: the `error` column was identity-redacted
 * (`redactCurrentUserText`) but never secret-scrubbed, so it was in the same
 * condition as `resultJson`. The PEN-3149 ruling keeps `error`
 * company-readable on purpose — it is machine-authored and load-bearing for
 * triage — so this masks credential shapes only and leaves the diagnosis
 * intact. Non-strings (drizzle `SQL` fragments built by the stage-exit
 * branch) pass through untouched.
 */
export function redactRunError<T>(error: T): T {
  return typeof error === "string" ? (redactSensitiveText(error) as unknown as T) : error;
}

export function redactSensitiveText(input: string): string {
  if (!maybeContainsSecretText(input)) return input;
  const envRedacted = input
    .replace(ENV_DUMP_SECRET_ASSIGNMENT_RE, (match, boundary, prefix, value, offset: number, source: string) => {
      const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : "";
      // This rule covers one line. Re-emit an unterminated key header so the key-block rule still gets the lines below.
      // A closed quoted value ends here, as does one holding its own body unless the next line carries on with the key.
      const closed = quote !== "" && value.length > 1 && value.endsWith(quote);
      const lastBegin = value.lastIndexOf("-----BEGIN ");
      const block = value.slice(lastBegin);
      const carriesOn = () => {
        NEXT_LINE_RE.lastIndex = offset + match.length;
        const next = NEXT_LINE_RE.exec(source)?.[1] ?? "";
        // Up to the first literal newline, and with escapes removed: either can be the shape the key rule takes.
        const first = next.split(/\\[rn]/, 1)[0]!.replace(/\\+/g, "");
        return [first, next.replace(/\\+[rn]?/g, "")].some((line) => KEY_CONTINUATION_RE.test(line));
      };
      const ended = closed || endsPrivateKeyBlock(block) || (INLINE_KEY_BODY_RE.test(block) && !carriesOn());
      // A key header left open before a later block on the same line outlives that block's end.
      // Cut both before and after the later BEGIN's dashes, as they may close a header or an end marker.
      const open = !closed && [lastBegin, lastBegin + 5].some((end) => findOpenPrivateKeyHeader(value.slice(0, end)));
      const earlier = open ? findOpenPrivateKeyHeader(value) : undefined;
      const openHeader = earlier ?? (ended ? "" : (PRIVATE_KEY_HEADER_RE.exec(block)?.[0] ?? ""));
      return `${boundary}${prefix}${quote}${REDACTED_EVENT_VALUE}${quote}${openHeader}`;
    })
    .replaceAll("\0", "\n");
  return redactCommandText(
    envRedacted
      .replace(JSON_SECRET_FIELD_TEXT_RE, `$1${REDACTED_EVENT_VALUE}$2`)
      .replace(ESCAPED_JSON_SECRET_FIELD_TEXT_RE, `$1${REDACTED_EVENT_VALUE}$2`)
      .replace(URI_CREDENTIAL_RE, `$1$2:${REDACTED_EVENT_VALUE}@`),
    REDACTED_EVENT_VALUE,
  );
}
