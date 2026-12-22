/**
 * List-price estimate per 1M tokens, the same table opencode_k8s uses for these
 * models (developers.openai.com/api/docs/pricing). Codex reports no cost.
 * Unknown models return null rather than a guess.
 */
const PRICING_USD_PER_MTOK: Record<string, { input: number; cachedInput: number; output: number }> = {
  "gpt-6.3-astra": { input: 8.0, cachedInput: 0.4, output: 40.0 },
  "gpt-6.2-astra": { input: 8.0, cachedInput: 0.4, output: 40.0 },
  "gpt-6.2-sol": { input: 2.0, cachedInput: 0.1, output: 10.0 },
  "gpt-6.1-terra": { input: 1.0, cachedInput: 0.05, output: 5.0 },
  "gpt-6-astra": { input: 10.0, cachedInput: 1.0, output: 50.0 },
  "gpt-6.1-sol": { input: 2.0, cachedInput: 0.1, output: 10.0 },
  "gpt-6-sol": { input: 2.0, cachedInput: 0.2, output: 10.0 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-5.6-sol": { input: 5.0, cachedInput: 0.5, output: 30.0 },
  "gpt-5.6-terra": { input: 2.0, cachedInput: 0.2, output: 12.0 },
  "gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, output: 1.2 },
  "gpt-5.5": { input: 5.0, cachedInput: 0.5, output: 30.0 },
  "gpt-5.4": { input: 2.5, cachedInput: 0.25, output: 15.0 },
  "gpt-5.4-mini": { input: 0.5, cachedInput: 0.05, output: 2.0 },
  "gpt-5.2-codex": { input: 1.5, cachedInput: 0.15, output: 6.0 },
};

/** `inputTokens` includes `cachedInputTokens`, as Codex reports them. */
export function computeCodexCost(
  model: string | null,
  usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number },
): number | null {
  const rate = model ? PRICING_USD_PER_MTOK[model] : undefined;
  if (!rate || usage.inputTokens + usage.outputTokens === 0) return null;
  const uncached = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  return (uncached * rate.input + usage.cachedInputTokens * rate.cachedInput + usage.outputTokens * rate.output) / 1_000_000;
}
