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

const only = (tpl, extra) =>
  execFileSync(
    "helm",
    ["template", "paperclip", "deploy/helm/paperclip", "--namespace", "paperclip",
      "--set", "rbac.create=true", "--set", "serviceAccount.automountToken=true",
      "--show-only", tpl, ...extra],
    { cwd: repoRoot, encoding: "utf8" },
  );

test("resourcePolicy=keep annotates both Role and RoleBinding", () => {
  for (const t of ["templates/role.yaml", "templates/rolebinding.yaml"])
    assert.match(only(t, ["--set", "rbac.k8sAdaptersRole.resourcePolicy=keep"]), /helm\.sh\/resource-policy: "keep"/, t);
});

test("an unsupported resourcePolicy fails the render", () => {
  assert.throws(() => kinds(["--set", "rbac.k8sAdaptersRole.resourcePolicy=retain"]), /must be empty or "keep"/);
});

test("rbac.create=false wins over k8sAdaptersRole.create=true", () => {
  const out = execFileSync(
    "helm",
    ["template", "paperclip", "deploy/helm/paperclip", "--namespace", "paperclip", "--set", "rbac.create=false"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.ok(!has(out, "Role") && !has(out, "RoleBinding"));
});
