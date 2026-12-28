import { describe, expect, it } from "vitest";
import { classifyCostSource, computeOpenAICompatibleCost, OPENAI_PRICING_USD_PER_MTOK } from "./pricing.js";
import { models as openCodeModels, modelProfiles as openCodeModelProfiles } from "../index.js";

describe("computeOpenAICompatibleCost", () => {
  it("returns positive cost for gpt-5.6-sol with non-zero usage", () => {
    const cost = computeOpenAICompatibleCost("openai/gpt-5.6-sol", {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 1_000_000,
    });
    // openai/gpt-5.6-sol: $5/Mtok input + $30/Mtok output = $35.00
    expect(cost).not.toBeNull();
    expect(cost!).toBeCloseTo(35.0, 6);
  });

  it("prices Claude Opus 5 by Anthropic list rates", () => {
    expect(OPENAI_PRICING_USD_PER_MTOK["anthropic/claude-opus-5"]).toEqual({
      input: 5.0,
      cachedInput: 0.5,
      output: 25.0,
    });
    expect(
      computeOpenAICompatibleCost("anthropic/claude-opus-5", {
        inputTokens: 1_000_000,
        cachedInputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
    ).toBeCloseTo(30.5, 6);
  });

  it("prices GPT-5.6 Codex variants by their public tiers", () => {
    expect(OPENAI_PRICING_USD_PER_MTOK["openai/gpt-5.6-sol"]).toEqual({
      input: 5.0,
      cachedInput: 0.5,
      output: 30.0,
    });
    expect(OPENAI_PRICING_USD_PER_MTOK["openai/gpt-5.6-terra"]).toEqual({
      input: 2.0,
      cachedInput: 0.2,
      output: 12.0,
    });
    expect(OPENAI_PRICING_USD_PER_MTOK["openai/gpt-5.6-luna"]).toEqual({
      input: 0.2,
      cachedInput: 0.02,
      output: 1.2,
    });
  });

  it("returns positive cost for a known model with non-zero usage", () => {
    const cost = computeOpenAICompatibleCost("openai/gpt-5.5", {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 1_000_000,
    });
    // openai/gpt-5.5: $5/Mtok input + $30/Mtok output = $35.00
    expect(cost).not.toBeNull();
    expect(cost!).toBeCloseTo(35.0, 6);
  });

  it("adds the long-context surcharge only on tiered models (BLO-68145)", () => {
    const usage = { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 };
    // 5.5, all above the line: 2x (5 + 0.5) + 1.5x 30
    expect(computeOpenAICompatibleCost("openai/gpt-5.5", usage, usage)).toBeCloseTo(56.0, 6);
    for (const model of ["openai/gpt-5.4-mini", "openai/gpt-5.3-codex", "openai/gpt-5.2", "anthropic/claude-opus-5"]) {
      expect(computeOpenAICompatibleCost(model, usage, usage), model).toBe(computeOpenAICompatibleCost(model, usage));
    }
  });

  it("prices gpt-5.4-mini at the models.dev rate (BLO-68145)", () => {
    expect(OPENAI_PRICING_USD_PER_MTOK["openai/gpt-5.4-mini"]).toEqual({ input: 0.75, cachedInput: 0.075, output: 4.5 });
  });

  it("returns null for an unknown model (fail-safe — preserves existing $0 behavior)", () => {
    const cost = computeOpenAICompatibleCost("openai/gpt-99-nonexistent", {
      inputTokens: 1_000,
      cachedInputTokens: 0,
      outputTokens: 1_000,
    });
    expect(cost).toBeNull();
  });

  it("returns null for all-zero usage (guards against false positives on empty runs)", () => {
    const cost = computeOpenAICompatibleCost("openai/gpt-5.5", {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    });
    expect(cost).toBeNull();
  });

  it("returns null when model is null (matches the model || null upstream pattern)", () => {
    const cost = computeOpenAICompatibleCost(null, {
      inputTokens: 1_000,
      cachedInputTokens: 0,
      outputTokens: 1_000,
    });
    expect(cost).toBeNull();
  });

  it("matches the expected cost for a realistic Ally-sized run within tolerance", () => {
    // Real sample from BLO-7436 24h audit (2026-05-24 Ally run):
    //   138_336 input at $5 + 1_400_320 cached at $0.5 + 5_226 output at $30 ≈ $1.55
    const cost = computeOpenAICompatibleCost("openai/gpt-5.5", {
      inputTokens: 138_336,
      cachedInputTokens: 1_400_320,
      outputTokens: 5_226,
    });
    expect(cost).not.toBeNull();
    // ±10% to absorb table-drift; the asserted shape (positive, single-dollar range) is the load-bearing claim
    expect(cost!).toBeGreaterThan(1.4);
    expect(cost!).toBeLessThan(1.7);
  });

  it("covers every model in the pricing table with a sanity check", () => {
    // Every entry must have a positive output rate (output is always the
    // dominant axis at chat-completion ratios); guards against accidental
    // zero-out during table refresh.
    for (const [model, rate] of Object.entries(OPENAI_PRICING_USD_PER_MTOK)) {
      expect(rate.input, `${model} input`).toBeGreaterThan(0);
      expect(rate.cachedInput, `${model} cachedInput`).toBeGreaterThanOrEqual(0);
      expect(rate.output, `${model} output`).toBeGreaterThan(0);
      expect(rate.output, `${model} output >= input (typical for chat)`).toBeGreaterThanOrEqual(rate.input);
    }
  });

  it("prices gpt-5.3-codex (BLO-9102: the observed $0 hole) with non-zero usage", () => {
    // Regression: gpt-5.3-codex reported costUsd=0 across the whole window
    // because it was absent from the table. Must now estimate a positive cost.
    const cost = computeOpenAICompatibleCost("openai/gpt-5.3-codex", {
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 50_000,
    });
    expect(cost).not.toBeNull();
    expect(cost!).toBeGreaterThan(0);
  });

  it("BLO-9102 coverage invariant: every advertised opencode model is priced (no silent $0)", () => {
    // Acceptance #3: a model an opencode agent can be configured with must
    // appear in the pricing table, or computeOpenAICompatibleCost returns null
    // and the run silently reports $0. This guards against adding a model to
    // the index.ts allowlist / modelProfiles without a matching price.
    const advertised = new Set<string>();
    for (const m of openCodeModels) advertised.add(m.id);
    for (const profile of openCodeModelProfiles) {
      const model = profile.adapterConfig.model;
      if (typeof model === "string" && model) advertised.add(model);
    }
    const unpriced = [...advertised].filter((m) => !OPENAI_PRICING_USD_PER_MTOK[m]);
    expect(unpriced, `advertised opencode models missing from pricing table: ${unpriced.join(", ")}`).toEqual([]);
  });
});

describe("classifyCostSource", () => {
  it("returns 'list_estimate' when the list-price fallback produced a figure", () => {
    expect(classifyCostSource(0, 0.42)).toBe("list_estimate");
  });

  it("returns 'metered' when opencode reported a real positive cost", () => {
    expect(classifyCostSource(1.23, null)).toBe("metered");
  });

  it("returns 'unknown' when there is neither a meter nor a priced estimate", () => {
    // Zero-usage run, or an unpriced model — the $0 hole the coverage test guards.
    expect(classifyCostSource(0, null)).toBe("unknown");
  });
});

describe("computeOpenAICompatibleCost cache writes (BLO-68145)", () => {
  const writes = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 1_000_000 };

  it.each([
    ["openai/gpt-5.6-sol", 6.25], // 1.25x $5 input
    ["anthropic/claude-opus-5", 6.25],
    ["openai/gpt-5.5", 5.0], // no write rate listed: billed as input
  ])("prices %s cache writes", (model, expected) => {
    expect(computeOpenAICompatibleCost(model, writes)).toBeCloseTo(expected, 6);
  });

  it("doubles cache writes above the long-context line", () => {
    expect(computeOpenAICompatibleCost("openai/gpt-5.6-sol", writes, writes)).toBeCloseTo(12.5, 6);
  });
});
