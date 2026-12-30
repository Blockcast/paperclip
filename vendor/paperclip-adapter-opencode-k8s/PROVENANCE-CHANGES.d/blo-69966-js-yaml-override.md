# BLO-69966: override js-yaml to >=4.3.3 (GHSA-2xrw-5p2q-h55j)

Added `overrides: { "js-yaml": ">=4.3.3 <5" }` to `package.json` and regenerated
`package-lock.json` (js-yaml 4.1.1 -> >=4.3.3). Dev/build-stage dependency only
(the packed tgz ships `dist`); change closes the lockfile-based Dependabot alert.
Follow-up from Ally's review of paperclip#4447 (parent BLO-69959).
