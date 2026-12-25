// The worker's private-hostname guard must allow the exact name the API tier dials.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const render = (template) =>
  execFileSync(
    "helm",
    ["template", "paperclip", "deploy/helm/paperclip", "-f", "deploy/helm/paperclip/values.blockcast.yaml", "--show-only", template],
    { cwd: repoRoot, encoding: "utf8" },
  );

test("worker PAPERCLIP_INTERNAL_HOSTNAME matches the API's workers URL host", () => {
  const url = render("templates/deployment-api.yaml").match(/PAPERCLIP_WORKERS_INTERNAL_URL\s+value: (\S+)/)[1];
  const name = render("templates/statefulset.yaml").match(/PAPERCLIP_INTERNAL_HOSTNAME\s+value: (\S+)/)[1];
  assert.equal(name, new URL(url).hostname);
});
