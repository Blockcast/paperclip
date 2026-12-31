# REVIEW.md

What a reviewer checks in this repository. Ally, the AI PR reviewer, reads this file from the default branch on every review. When Ally keeps flagging (or missing) the same thing, edit this file.

## What counts as a failure here

- A route or service that reads or writes another company's data, or an agent key that reaches past its company (`AGENTS.md` §5, §8).
- A broken control-plane invariant: single-assignee atomic checkout, approval gates, budget hard-stop auto-pause, activity logging on mutations.
- Contract drift: a schema or API change not carried through `packages/db`, `packages/shared`, `server` and `ui`, or a mounted route missing from the OpenAPI spec.
- A change that fails while old and new pods run side by side in a rolling deploy: a migration the running release cannot tolerate, or a lock or lease that does not exclude the previous release's holders.
- Long synchronous work on the server event loop. A periodic collector that blocks it fails liveness probes and gets pods restarted.
- Docs, runbooks, agent instructions or code comments whose commands, paths or claims do not match the code; credentials exposed, or an authorization check weakened to make a test pass.

## Review deeply

These paths get the deep tier (full multi-angle review plus security review) and are flagged "human review recommended":

- CI and supply chain: `.github/workflows/**`, `.github/actions/**`, `.github/scripts/**`, `.github/CODEOWNERS`, `.github/dependabot.yml`, `REVIEW.md`, `.gitleaks*.toml`, `**/package.json`, `pnpm-workspace.yaml`, `.npmrc`, `patches/**`
- Agent instructions, which steer every agent here: `CLAUDE.md`, `AGENTS.md`, `.claude/**`, `.agents/**`, `skills/**`
- Auth, secrets and egress: `server/src/auth/**`, `server/src/middleware/auth.ts`, `server/src/agent-auth-jwt.ts`, `server/src/routes/*auth*.ts`, `server/src/routes/access.ts`, `server/src/routes/secrets.ts`, `server/src/services/access.ts`, `server/src/services/authorization.ts`, `server/src/services/*-auth.ts`, `server/src/secrets/**`, `server/src/services/*secret*.ts`, `server/src/services/plugin-database.ts`, `packages/adapter-utils/src/github-*`, `packages/adapter-utils/src/egress-guard-path.ts`, `packages/adapter-utils/src/git-exec-guard.ts`, `scripts/gh-token-wrapper.sh`, `docker/github-wrappers/**`, `docker/github-hooks/**`
- Vendored k8s adapters, which template each agent Job's spec, PATH included: `vendor/*/src/**`
- Approvals, budgets and spend: `server/src/services/approval*.ts`, `server/src/services/budgets.ts`, `server/src/services/costs.ts`, `server/src/services/quota-*.ts`
- Review and merge gates: `server/src/services/pr-comment-review-gate*.ts`, `server/src/services/ally-review-detection.ts`, `server/src/services/github-review-gate-authority.ts`, `scripts/land-clean-prs.mjs`, `.planning/ally-agent/**`
- Schema, deploy and release: `packages/db/src/schema/**`, `packages/db/src/migrations/*.sql`, `deploy/helm/**`, `Dockerfile*`, `scripts/release*`, `scripts/build-npm.sh`, `scripts/create-github-release.sh`, `scripts/publish-penstock-scope.mjs`, `scripts/rollback-latest.sh`

## Skip

- `pnpm-lock.yaml`, `**/package-lock.json`: CI owns `pnpm-lock.yaml` and fails hand edits; for an npm lockfile, only confirm it moves with its `package.json` or the dependency the PR bumps.
- `packages/db/src/migrations/meta/**`: only confirm the `.sql` migration it records, and any `packages/db/src/schema/**` change behind it, came with it.
- `packages/*-catalog/generated/**`: only confirm the matching `packages/*-catalog/catalog/**` source changed with it.
- `server/src/graphify-out/**` (graph reindex bot) and `scripts/general-server-shard-durations.json` (`.github/workflows/refresh-shard-manifest.yml`): only confirm nothing hand-written rides along.

## Do not flag

- Formatting, naming, import order, comment style or placement. CI runs no formatter or ESLint on the TypeScript (the two Python bots get `ruff check`), so these are preferences.
- What CI already fails on: workflow parse errors (actionlint), manual `pnpm-lock.yaml` edits, unlogged vendored-adapter changes, migration-number collisions and new server tests missing from the typecheck allowlist (all in `policy`); a secret gitleaks reports in `Secret scan` (still flag a credential it misses); PR-body and commit-trailer rules (`review`).
- A red `verify` reading `awaiting-ally-verdict`, or a neutral `ci/ally-head-attested`: schedule states, not findings.
- Drift the diff did not introduce: a deprecated action input that still works, mutable tags beside SHA pins, composite actions Dependabot does not scan, or a push-only step that PR CI cannot run.
- A Suggestion already made on an earlier head, unless it is still open: an open Suggestion is repeated until it is fixed, answered or waived (`AGENTS.md` section 11). Each Dependabot rebase gets a fresh review, and repeating a note that was already answered on every head is noise.
- Stale line numbers in `docs/security/**` anchors: `scripts/check-doc-line-anchors.mjs` reports them, and they are non-fatal by design.
- "Add a boundary test" with no input that fails today.

## Recurring issues

- A route added under `server/src/routes/` must be registered in `server/src/routes/openapi.ts`, and a new route file needs its prefix in `server/src/__tests__/openapi-routes.test.ts`. The server test that catches a miss runs only after review.
- A fallback, retry or catch-all must not count a failed or half-done operation as success, and every retry or re-dispatch needs a bound. A failed worker must not leave a handle that throws later. A child process that failed or timed out must not be read as an empty answer: check its exit status.
- A guard in front of `gh` or `git` (`packages/adapter-utils/src/github-*`, `scripts/gh-token-wrapper.sh`) must read a command the way the tool does. Check a value that looks like a flag, `--`, `--help` as another flag's value, attached short flags (`-Fvalue`), `=` forms, stdin and file input, escaped JSON, and environment settings such as `GH_REPO` and `GIT_DIR`. When `Dockerfile*` bumps `gh`, check its new flags against both guards.
- Periodic collectors and hot queries stay bounded: aggregate in SQL instead of loading rows to filter in JS, and keep long synchronous loops off the main event loop.
- An allowlist or exemption in front of a secret or entropy detector must not skip the detector or admit unbounded content.
- A property of a write or query, such as a one-shot read being consumed atomically, must be proven by a test against the real database, not by a mock of the query.

## Verification the author shows

- Any code change: `pnpm test`. Broad or PR-ready changes: `pnpm -r typecheck`, `pnpm test:run`, `pnpm build`.
- New or changed server tests: `pnpm --filter @paperclipai/server run typecheck:tests`; only files listed in `server/tsconfig.tests.json` are typechecked.
- Schema: `pnpm db:generate`, then `pnpm -r typecheck`. UI: `pnpm run typecheck:build-gaps` (the UI build does not run `tsc`), and no new `pnpm check:token-gates` violation in the files you touched (master already fails it).
- `.github/scripts/**` or `scripts/**`: the matching `node --test` suite, e.g. `node --test ./.github/scripts/tests/<name>.test.mjs`. Helm chart: `node --test ./deploy/helm/paperclip/tests/*.test.mjs` (needs `helm`). `docs/security/**`, or code it cites: `node scripts/check-doc-line-anchors.mjs --base origin/master`.
- The PR's Verification section lists each command with its result, or links the CI run that shows it. "CI passes" alone is not evidence.
