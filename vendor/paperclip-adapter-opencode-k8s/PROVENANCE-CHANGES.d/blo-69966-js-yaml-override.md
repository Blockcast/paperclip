# BLO-69966: override js-yaml to >=4.3.3 (GHSA-2xrw-5p2q-h55j)

Added `overrides: { "js-yaml": ">=4.3.3 <5" }` to `package.json` and regenerated
`package-lock.json` (js-yaml 4.1.1 -> >=4.3.3). js-yaml is a transitive
**runtime** dependency (via `@kubernetes/client-node`). The override and lockfile
only govern this package's own `npm ci` (the Docker build/test stage) and close
the lockfile-based Dependabot alert. The shipped runtime installs the packed tgz
separately (`Dockerfile` `npm install --omit=dev`), which ignores this lockfile
and override and re-resolves `js-yaml ^4.1.0` to the newest 4.x at image build
time; no pin is added there, so >=4.3.3 at runtime is not guaranteed by this change.
Follow-up from Ally's review of paperclip#4447 (parent BLO-69959).
