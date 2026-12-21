# Claude Opus 5.6 and Sonnet 5.6 (2026-12-21)

**Files:** `src/server/models.ts`, `src/server/pricing.ts`.

**Why.** Anthropic released both models on 2026-12-21 and Penstock serves them
(a direct call to each returned 200 with the id echoed; an invented id returned 404).

**What.** Lists the two ids as `anthropic/*` and their fallback list prices (cache read 0.05x input).
The fleet allowlist is not changed here; it follows the Penstock price rows (PEN-3875).
