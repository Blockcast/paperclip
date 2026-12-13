# Add openai/gpt-6.3-astra to the opencode_k8s model list, and price the GPT-6 / 5.x rows from OpenAI's published table

Files: `src/server/models.ts`, `src/server/models.test.ts`, `src/server/execute.test.ts`,
`src/server/pricing.ts`, `src/server/pricing.test.ts`, `package.json`, `package-lock.json`, `PROVENANCE.md`.

Ports kkroo/paperclip-adapter-opencode-k8s#69 (merged 2b7c5bcb). `openai/gpt-6.3-astra` is the newest row of
`STATIC_MODELS`, so it appears in the `opencode_k8s` picker. The `^gpt-6` context-window pattern already covers it.

`OPENAI_PRICING_USD_PER_MTOK` now follows developers.openai.com/api/docs/pricing (Standard speed, checked 2026-12-13):
new rows gpt-6.3-astra and gpt-6.2-astra ($8/$0.40/$40), gpt-6.2-sol ($2/$0.10/$10), gpt-6.1-terra ($1/$0.05/$5); corrected
rows that disagreed with the page: gpt-5.6-terra ($2/$0.20/$12), gpt-5.6-luna ($0.20/$0.02/$1.20), gpt-5.5 ($5/$0.50/$30) and
gpt-5.4 output ($15). The gpt-5.5 change raises the fallback cost estimate for existing runs about 1.7x. `*-pro` rows are
omitted (no cached-input rate on the page). This table is only the fallback when the CLI reports zero cost; it does not bill.

NOT done here, deliberately: `PAPERCLIP_OPENCODE_MODEL_ALLOWLIST` is unchanged. Per PEN-3875 an id is allowlisted only once
Penstock admits it AND prices it in `src/billing/rate-card.ts`, and penstock-llm-proxy-core main has no gpt-6.3-astra row in
either rate-card namespace (6.2 has both). Allowlisting it now would bill at the 2/6 default instead of 8/40.
