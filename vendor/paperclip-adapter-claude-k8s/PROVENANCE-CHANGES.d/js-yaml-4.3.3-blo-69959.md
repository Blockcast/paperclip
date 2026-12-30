# js-yaml override floor raised to >=4.3.3

Files: `package.json`, `package-lock.json`.

The `overrides` entry for `js-yaml` moves from `>=4.3.2 <5` to `>=4.3.3 <5`, and
`package-lock.json` re-resolves `node_modules/js-yaml` from 4.3.2 to 4.3.3.

## Why

GHSA-2xrw-5p2q-h55j (uncontrolled resource consumption, js-yaml >=4.0.0 <4.3.3;
Dependabot alert #342, BLO-69959). The image runs `npm ci` from this lockfile,
so the lockfile must resolve the patched version. No source files change.
