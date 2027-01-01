// BLO-21598: the k8s-adapters Role/RoleBinding can be split out of Helm's reconcile
// (a scoped CI deploy SA cannot satisfy RBAC escalation prevention on it) without
// touching the cluster-scoped SSAR pair.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const kinds = (extra) =>
  execFileSync(
    "helm",
    ["template", "paperclip", "deploy/helm/paperclip", "--namespace", "paperclip",
      "--set", "rbac.create=true", "--set", "serviceAccount.automountToken=true", ...extra],
    { cwd: repoRoot, encoding: "utf8" },
  );
const policies = (out) => (out.match(/helm\.sh\/resource-policy/g) ?? []).length;
const has = (out, kind) => new RegExp(`^kind: ${kind}$`, "m").test(out);

test("default renders Role, RoleBinding and the SSAR pair", () => {
  const out = kinds([]);
  for (const k of ["Role", "RoleBinding", "ClusterRole", "ClusterRoleBinding"]) assert.ok(has(out, k), k);
});

test("k8sAdaptersRole.create=false drops only Role/RoleBinding", () => {
  const out = kinds(["--set", "rbac.k8sAdaptersRole.create=false"]);
  assert.ok(!has(out, "Role") && !has(out, "RoleBinding"));
  assert.ok(has(out, "ClusterRole") && has(out, "ClusterRoleBinding"));
});

test("resourcePolicy=keep annotates both", () => {
  const out = kinds(["--set", "rbac.k8sAdaptersRole.resourcePolicy=keep"]);
  assert.equal(policies(out), policies(kinds([])) + 2);
});
