# Claude Opus 5.6 and Sonnet 5.6 (2026-12-21)

**Files:** `src/server/models.ts`, `src/index.ts`, `src/server/models.test.ts`.

**Why.** Anthropic released both models on 2026-12-21 and Penstock serves them
(a direct call to each returned 200 with the id echoed; an invented id returned 404).

**What.** Lists the two ids with their `[1m]` variants.
No CLI pin bump: the adapter-managed default `2.1.322` completed a turn on both.
