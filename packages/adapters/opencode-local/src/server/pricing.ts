import type { AdapterCostSource } from "@paperclipai/adapter-utils";

// LIST-PRICE ESTIMATE TABLE — NOT metered billing.
//
// opencode does not populate `part.cost` for openai-compatible routes
// (LiteLLM / openai-direct), so we estimate cost = tokens × list price. Every
// figure derived from this table is flagged `costSource: "list_estimate"`
// (BLO-9102) so rollups never compare it against true metered cost as if equal.
//
// Coverage invariant (BLO-9102 acceptance #3): every model an opencode agent
// can be configured with — the `models` allowlist + `modelProfiles` in
// ../index.ts, plus any model observed in live run data — MUST appear here, or
// it silently reports costUsd=0. `openai/gpt-5.3-codex` was the observed $0
// hole that motivated this pass.
//
// RATE ACCURACY: values are best-effort. Where a version exists in LiteLLM's
// model_prices_and_context_window.json we anchor to it; otherwise we anchor to
// the nearest in-family sibling (see per-line notes). The gpt-5.x `openai/`
// versions below are largely ABSENT from LiteLLM as of 2026-06, so most rates
// remain UNVERIFIED estimates — wrong cents misattribute rollups but cannot
// break functionality (the fallback is informational and never gates a run).
// The `list_estimate` flag is precisely what makes a later rate re-verification
// auditable. Refresh policy: bump when LiteLLM's table or OpenAI's pricing page
// changes; re-verify all entries against LiteLLM and narrow the estimate set.
//
// Rows marked UNVERIFIED are older sibling-anchored estimates (cachedInput ≈
// input/10, output ≈ input×4); their siblings' published rates have since moved.
export const OPENAI_PRICING_USD_PER_MTOK: Record<
  string,
  { input: number; cachedInput: number; output: number }
> = {
  "anthropic/claude-opus-5": { input: 5.0, cachedInput: 0.5, output: 25.0 },
  // --- gpt-5.6 / 5.5 / 5.4: models.dev standard rates, checked 2026-12-28. ---
  "openai/gpt-5.6-sol": { input: 5.0, cachedInput: 0.5, output: 30.0 },
  "openai/gpt-5.6-terra": { input: 2.0, cachedInput: 0.2, output: 12.0 },
  "openai/gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, output: 1.2 },
  "openai/gpt-5.5": { input: 5.0, cachedInput: 0.5, output: 30.0 },
  "openai/gpt-5.4": { input: 2.5, cachedInput: 0.25, output: 15.0 },
  "openai/gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  // gpt-5.2-codex: not listed on models.dev. UNVERIFIED estimate.
  "openai/gpt-5.2-codex": { input: 1.5, cachedInput: 0.15, output: 6.0 },
  // --- BLO-9102: in-use ∪ advertised models previously missing (→ $0). ---
  // gpt-5.3-codex: the observed $0 hole. models.dev rate, checked 2026-12-28.
  "openai/gpt-5.3-codex": { input: 1.75, cachedInput: 0.175, output: 14.0 },
  // gpt-5.2 (non-codex base): models.dev rate, checked 2026-12-28.
  "openai/gpt-5.2": { input: 1.75, cachedInput: 0.175, output: 14.0 },
  // gpt-5.1-codex-max: advertised "max" tier. UNVERIFIED estimate.
  "openai/gpt-5.1-codex-max": { input: 2.5, cachedInput: 0.25, output: 10.0 },
  // gpt-5.1-codex-mini: the `modelProfiles` "Cheap" lane. UNVERIFIED estimate.
  "openai/gpt-5.1-codex-mini": { input: 0.5, cachedInput: 0.05, output: 2.0 },
};

// An OpenAI request above this many prompt tokens bills 2x input/cached and
// 1.5x output for the whole request (models.dev `tiers`, checked 2026-12-27).
export const LONG_CONTEXT_THRESHOLD_TOKENS = 272_000;
const NO_LONG_CONTEXT_TIER = new Set([
  "openai/gpt-5.4-mini",
  "openai/gpt-5.3-codex",
  "openai/gpt-5.2-codex",
  "openai/gpt-5.2",
  "openai/gpt-5.1-codex-max",
  "openai/gpt-5.1-codex-mini",
]);

// models.dev lists cache writes at 1.25x input for these families and no write
// rate for older OpenAI models, which bill them as input (checked 2026-12-28).
const CACHE_WRITE_PREMIUM = /^(anthropic\/|openai\/gpt-(5\.6|6))/;

type Usage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens?: number;
};

// `longContext` is the part of `usage` that came from requests above the threshold.
export function computeOpenAICompatibleCost(
  model: string | null,
  usage: Usage,
  longContext?: Usage,
): number | null {
  if (!model) return null;
  const rate = OPENAI_PRICING_USD_PER_MTOK[model];
  if (!rate) return null;
  if (usage.inputTokens + usage.cachedInputTokens + usage.outputTokens + (usage.cacheCreationInputTokens ?? 0) === 0) {
    return null;
  }
  const cacheWriteRate = rate.input * (CACHE_WRITE_PREMIUM.test(model) ? 1.25 : 1);
  const price = (u: Usage, inputMultiplier: number, outputMultiplier: number) =>
    ((u.inputTokens * rate.input +
      u.cachedInputTokens * rate.cachedInput +
      (u.cacheCreationInputTokens ?? 0) * cacheWriteRate) *
      inputMultiplier +
      u.outputTokens * rate.output * outputMultiplier) /
    1_000_000;
  const tiered = model.startsWith("openai/") && !NO_LONG_CONTEXT_TIER.has(model);
  // The base price already counts these tokens once, so add only the extra.
  return price(usage, 1, 1) + (tiered && longContext ? price(longContext, 1, 0.5) : 0);
}

/**
 * Classify the provenance of a run's cost figure (BLO-9102). Pure so it is unit
 * testable in isolation from the execute harness.
 *
 * @param parsedCostUsd  cost reported by opencode (`part.cost` sum); 0 when the
 *                       openai-compatible route did not populate it.
 * @param fallbackCost   result of {@link computeOpenAICompatibleCost}; non-null
 *                       only when we estimated from the list-price table.
 */
export function classifyCostSource(
  parsedCostUsd: number,
  fallbackCost: number | null,
): AdapterCostSource {
  if (fallbackCost !== null) return "list_estimate";
  if (parsedCostUsd > 0) return "metered";
  // costUsd 0 and nothing to estimate from: a zero-usage run, or an unpriced
  // model (the $0 hole the coverage invariant above is meant to eliminate).
  return "unknown";
}
