import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@paperclipai/adapter-utils";
import { asString, parseObject } from "@paperclipai/adapter-utils/server-utils";
import { getSelfPodInfo, getCoreApi, getAuthzApi } from "./k8s-client.js";
import { resolveK8sTarget } from "./k8s-target.js";

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((c) => c.level === "error")) return "fail";
  if (checks.some((c) => c.level === "warn")) return "warn";
  return "pass";
}

async function checkApiReachable(checks: AdapterEnvironmentCheck[]): Promise<boolean> {
  try {
    const selfPod = await getSelfPodInfo();
    checks.push({
      code: "k8s_api_reachable",
      level: "info",
      message: `Kubernetes API reachable; running in namespace ${selfPod.namespace}`,
      detail: `Image: ${selfPod.image}`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      code: "k8s_api_unreachable",
      level: "error",
      message: `Cannot reach Kubernetes API: ${msg}`,
      hint: "Ensure the pod has a valid service account token mounted and the API server is accessible.",
    });
    return false;
  }
}

async function checkNamespace(
  namespace: string,
  selfPodNamespace: string,
  checks: AdapterEnvironmentCheck[],
  kubeconfigPath?: string,
): Promise<boolean> {
  // If targeting the same namespace we're running in, skip the cluster-scoped
  // readNamespace call — we know it exists, and the SA may lack cluster-level
  // namespace get permissions.
  if (namespace === selfPodNamespace) {
    checks.push({
      code: "k8s_namespace_exists",
      level: "info",
      message: `Target namespace is the pod namespace: ${namespace}`,
    });
    return true;
  }

  try {
    const coreApi = getCoreApi(kubeconfigPath);
    await coreApi.readNamespace({ name: namespace });
    checks.push({
      code: "k8s_namespace_exists",
      level: "info",
      message: `Target namespace exists: ${namespace}`,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      code: "k8s_namespace_check_failed",
      level: "warn",
      message: `Cannot verify namespace "${namespace}": ${msg}`,
      hint: "The service account may lack cluster-level namespace read permissions. The namespace may still be usable — verify RBAC checks below.",
    });
    // Don't block on this — RBAC checks below will catch actual permission issues
    return true;
  }
}

async function checkRbac(
  namespace: string,
  checks: AdapterEnvironmentCheck[],
  kubeconfigPath?: string,
): Promise<void> {
  const authzApi = getAuthzApi(kubeconfigPath);

  const rbacChecks = [
    { resource: "jobs", group: "batch", verb: "create", code: "k8s_rbac_job_create", label: "create jobs" },
    { resource: "jobs", group: "batch", verb: "delete", code: "k8s_rbac_job_delete", label: "delete jobs" },
    { resource: "jobs", group: "batch", verb: "get", code: "k8s_rbac_job_get", label: "get jobs" },
    { resource: "jobs", group: "batch", verb: "list", code: "k8s_rbac_job_list", label: "list jobs" },
    { resource: "pods", group: "", verb: "list", code: "k8s_rbac_pod_list", label: "list pods" },
    { resource: "pods/log", group: "", verb: "get", code: "k8s_rbac_pod_log_get", label: "get pods/log" },
    { resource: "secrets", group: "", verb: "create", code: "k8s_rbac_secret_create", label: "create secrets" },
    { resource: "secrets", group: "", verb: "delete", code: "k8s_rbac_secret_delete", label: "delete secrets" },
    { resource: "secrets", group: "", verb: "list", code: "k8s_rbac_secret_list", label: "list secrets" },
    { resource: "secrets", group: "", verb: "patch", code: "k8s_rbac_secret_patch", label: "patch secrets" },
  ];

  for (const check of rbacChecks) {
    try {
      const review = await authzApi.createSelfSubjectAccessReview({
        body: {
          apiVersion: "authorization.k8s.io/v1",
          kind: "SelfSubjectAccessReview",
          spec: {
            resourceAttributes: {
              namespace,
              verb: check.verb,
              resource: check.resource,
              group: check.group,
            },
          },
        },
      });
      if (review.status?.allowed) {
        checks.push({
          code: check.code,
          level: "info",
          message: `RBAC: allowed to ${check.label} in ${namespace}`,
        });
      } else {
        checks.push({
          code: check.code,
          level: "error",
          message: `RBAC: not allowed to ${check.label} in ${namespace}`,
          hint: `Grant the service account permission to ${check.verb} ${check.resource} in namespace ${namespace}.`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      checks.push({
        code: check.code,
        level: "warn",
        message: `RBAC check failed for ${check.label}: ${msg}`,
        hint: "SelfSubjectAccessReview may not be available; verify permissions manually.",
      });
    }
  }
}

async function checkPvc(
  selfPod: { pvcClaimName: string | null; namespace: string },
  checks: AdapterEnvironmentCheck[],
  kubeconfigPath?: string,
): Promise<void> {
  if (!selfPod.pvcClaimName) {
    checks.push({
      code: "k8s_pvc_not_detected",
      level: "warn",
      message: "No PVC detected on /paperclip mount — session resume and workspace sharing will not work.",
      hint: "Ensure the Paperclip Deployment has a PVC mounted at /paperclip with ReadWriteMany access mode.",
    });
    return;
  }

  try {
    const coreApi = getCoreApi(kubeconfigPath);
    const pvc = await coreApi.readNamespacedPersistentVolumeClaim({
      name: selfPod.pvcClaimName,
      namespace: selfPod.namespace,
    });
    const accessModes = pvc.spec?.accessModes ?? [];
    const isRwx = accessModes.includes("ReadWriteMany");
    if (isRwx) {
      checks.push({
        code: "k8s_pvc_rwx",
        level: "info",
        message: `PVC "${selfPod.pvcClaimName}" has ReadWriteMany access — Job pods can mount it.`,
      });
    } else {
      checks.push({
        code: "k8s_pvc_not_rwx",
        level: "warn",
        message: `PVC "${selfPod.pvcClaimName}" access modes: ${accessModes.join(", ")}. ReadWriteMany is required for Job pods to share the volume.`,
        hint: "Change the PVC accessMode to ReadWriteMany in Helm values.",
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      code: "k8s_pvc_check_failed",
      level: "warn",
      message: `Could not read PVC "${selfPod.pvcClaimName}": ${msg}`,
    });
  }
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  // The same config and cluster a run with this target would use.
  const { isK8sRemote, config, kubeconfigPath } = await resolveK8sTarget(ctx.executionTarget, parseObject(ctx.config));

  // 1. K8s API reachable + self-pod introspection (the server's own, in-cluster)
  const apiOk = await checkApiReachable(checks);
  if (!apiOk) {
    return { adapterType: ctx.adapterType, status: summarizeStatus(checks), checks, testedAt: new Date().toISOString() };
  }

  const selfPod = await getSelfPodInfo();
  const namespace = asString(config.namespace, "") || selfPod.namespace;

  // 2. Target namespace exists
  const nsOk = await checkNamespace(
    namespace,
    // On another cluster a matching namespace name proves nothing.
    kubeconfigPath ? "" : selfPod.namespace,
    checks,
    kubeconfigPath,
  );
  if (!nsOk) {
    return { adapterType: ctx.adapterType, status: summarizeStatus(checks), checks, testedAt: new Date().toISOString() };
  }

  const env = parseObject(config.env);
  const has = (name: string) =>
    env[name] !== undefined ||
    Boolean(selfPod.inheritedEnv[name]) ||
    selfPod.inheritedEnvValueFrom.some((entry) => entry.name === name);
  checks.push(
    has("PAPERCLIP_CODEX_PROVIDERS") || has("OPENAI_API_KEY")
      ? { code: "codex_provider_configured", level: "info", message: "A Codex model provider is configured." }
      : {
          code: "codex_provider_missing",
          level: "error",
          message: "No Codex model provider.",
          hint: "Set PAPERCLIP_CODEX_PROVIDERS, or OPENAI_API_KEY (with optional OPENAI_BASE_URL).",
        },
  );

  // Run remaining checks in parallel
  await Promise.all([
    checkRbac(namespace, checks, kubeconfigPath),
    // The claim the Job would mount, looked up where the Job would run.
    checkPvc(
      { pvcClaimName: (isK8sRemote && asString(config.workspaceVolumeClaim, "")) || selfPod.pvcClaimName, namespace },
      checks,
      kubeconfigPath,
    ),
  ]);

  return {
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  };
}
