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

- CI and supply chain: `.github/workflows/**`, `.github/actions/**`, `.github/scripts/**`, `.github/CODEOWNERS`, `REVIEW.md`, `.gitleaks*.toml`, `**/package.json`, `pnpm-workspace.yaml`, `.npmrc`, `patches/**`
- Auth, secrets and egress: `server/src/auth/**`, `server/src/middleware/auth.ts`, `server/src/agent-auth-jwt.ts`, `server/src/routes/*auth*.ts`, `server/src/secrets/**`, `server/src/services/*secret*.ts`, `packages/adapter-utils/src/github-*egress*`
- Vendored k8s adapters, which template each agent Job's spec, PATH included: `vendor/*/src/**`
- Approvals, budgets and spend: `server/src/services/approval*.ts`, `server/src/services/budgets.ts`, `server/src/services/costs.ts`, `server/src/services/quota-*.ts`
- Review and merge gates: `server/src/services/pr-comment-review-gate*.ts`, `server/src/services/ally-review-detection.ts`, `server/src/services/github-review-gate-authority.ts`, `scripts/land-clean-prs.mjs`, `.planning/ally-agent/**`
- Schema, deploy and release: `packages/db/src/schema/**`, `packages/db/src/migrations/*.sql`, `deploy/helm/**`, `Dockerfile*`, `scripts/release*`, `scripts/rollback-latest.sh`

## Skip

- `pnpm-lock.yaml`, `vendor/*/package-lock.json`: CI owns `pnpm-lock.yaml` and fails hand edits; for a vendored lockfile, only confirm its `package.json` changed with it.
- `packages/db/src/migrations/meta/**`: only confirm the `packages/db/src/schema/**` change and its `.sql` migration came with it.
- `server/src/graphify-out/**` (graph reindex bot) and `scripts/general-server-shard-durations.json` (`.github/workflows/refresh-shard-manifest.yml`): only confirm nothing hand-written rides along.

## Do not flag

- Formatting, naming, import order, comment style or placement. CI runs no formatter or ESLint here, so these are preferences.
- What CI already fails on: workflow parse errors (actionlint), manual `pnpm-lock.yaml` edits, unlogged vendored-adapter changes, migration-number collisions and server tests missing from the typecheck allowlist (all in `policy`); secrets (gitleaks, `Secret scan`); PR-body and commit-trailer rules (`review`).
- A red `verify` reading `awaiting-ally-verdict`, or a neutral `ci/ally-head-attested`: schedule states, not findings.
- Drift the diff did not introduce: a deprecated action input that still works, mutable tags beside SHA pins, composite actions Dependabot does not scan, push-only steps PR CI cannot run.
- A Suggestion already made on an earlier head. Each Dependabot rebase gets a fresh review, and repeating the same note on every head is noise.
- Stale line numbers in `docs/security/**` anchors: `scripts/check-doc-line-anchors.mjs` reports them, and they are non-fatal by design.
- "Add a boundary test" with no input that fails today.

## Recurring issues

- A route added under `server/src/routes/` must be registered in `server/src/routes/openapi.ts`, and a new route file needs its prefix in `server/src/__tests__/openapi-routes.test.ts`. The server test that catches a miss runs only after review.
- A fallback, retry or catch-all must not count a failed or half-done operation as success, and every retry or re-dispatch needs a bound. A failed worker must not leave a handle that throws later.
- Periodic collectors and hot queries stay bounded: aggregate in SQL instead of loading rows to filter in JS, and keep long synchronous loops off the main event loop.
- An allowlist in front of a secret or entropy detector must not skip the detector, and a one-shot sensitive read must be consumed atomically, proven by a test that runs the real query rather than a mock of it.

## Verification the author shows

- Any code change: `pnpm test`. Broad or PR-ready changes: `pnpm -r typecheck`, `pnpm test:run`, `pnpm build`.
- New or changed server tests: `pnpm --filter @paperclipai/server run typecheck:tests`; only files listed in `server/tsconfig.tests.json` are typechecked.
- Schema: `pnpm db:generate`, then `pnpm -r typecheck`. UI: `pnpm check:token-gates`.
- `.github/scripts/**` or `scripts/**`: the matching `node --test` suite, e.g. `node --test ./.github/scripts/tests/<name>.test.mjs`. Helm chart: `node --test ./deploy/helm/paperclip/tests/*.test.mjs` (needs `helm`). `docs/security/**`, or code it cites: `node scripts/check-doc-line-anchors.mjs --base origin/master`.
- The PR's Verification section lists each command with its result, or links the CI run that shows it. "CI passes" alone is not evidence.
