/** Which config and cluster credentials a run (or an environment test) uses. */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { asString, parseObject } from "@paperclipai/adapter-utils/server-utils";

/**
 * Environment fields win over adapterConfig. Unset values are skipped, and so
 * are empty lists and maps: an environment that sets no tolerations, labels or
 * node selector must not erase the agent's.
 */
export function mergeEnvironmentConfig(
  adapterConfig: Record<string, unknown>,
  envConfig: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const merged = { ...adapterConfig };
  for (const [key, value] of Object.entries(envConfig ?? {})) {
    if (value === null || value === undefined) continue;
    if (typeof value === "object" && Object.keys(value).length === 0) continue;
    merged[key] = value;
  }
  return merged;
}

/**
 * Write the environment's kubeconfig to a private file for the kube client
 * builders, which take a path. Cached per content so repeated runs don't churn
 * temp files. Throws on failure: falling back to in-cluster auth would run the
 * Job on a different cluster from the one the environment names.
 */
const kubeconfigPathCache = new Map<string, string>();
async function materializeKubeconfigContent(content: string): Promise<string> {
  const cached = kubeconfigPathCache.get(content);
  if (cached) return cached;
  const dir = await mkdtemp(path.join(tmpdir(), "codex-k8s-kc-"));
  const file = path.join(dir, "kubeconfig");
  await writeFile(file, content, { mode: 0o600 });
  kubeconfigPathCache.set(content, file);
  return file;
}

export async function resolveK8sTarget(executionTarget: unknown, adapterConfig: Record<string, unknown>) {
  const target = parseObject(executionTarget);
  const isK8sRemote = target.kind === "remote" && target.transport === "k8s";
  const environment = isK8sRemote ? parseObject(target.config) : {};
  // Cluster credentials come only from the environment config, which the server
  // resolves from a secret reference. Absent => in-cluster auth.
  const content = asString(environment.kubeconfig, "").trim();
  return {
    config: isK8sRemote ? mergeEnvironmentConfig(adapterConfig, environment) : adapterConfig,
    // Which volume a Job mounts is the environment's choice. An agent or issue
    // naming a claim could otherwise mount any claim in the namespace.
    workspaceVolumeClaim: asString(environment.workspaceVolumeClaim, "").trim() || undefined,
    workspaceMountPath: asString(environment.workspaceMountPath, "").trim() || undefined,
    kubeconfigPath: content ? await materializeKubeconfigContent(content) : undefined,
    labelsFromEnvironment: Object.keys(parseObject(environment.labels)).length > 0,
  };
}
