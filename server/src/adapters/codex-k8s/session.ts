import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";
import { sessionCodec as codexSessionCodec } from "@paperclipai/adapter-codex-local/server";
import { readUsageTotals } from "./result.js";

/** codex_local's codec, keeping the thread's token totals used to report per-run usage. */
function withTotals(
  out: Record<string, unknown> | null,
  source: unknown,
): Record<string, unknown> | null {
  const totals = readUsageTotals((source as Record<string, unknown> | null)?.usageTotals);
  return out && totals ? { ...out, usageTotals: totals } : out;
}

export const sessionCodec: AdapterSessionCodec = {
  deserialize: (raw) => withTotals(codexSessionCodec.deserialize(raw), raw),
  serialize: (params) => withTotals(codexSessionCodec.serialize(params), params),
  getDisplayId: (params) => codexSessionCodec.getDisplayId?.(params) ?? null,
};
