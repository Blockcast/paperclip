/**
 * Ownerless-Secret sweep (BLO-67741): collects run Secrets left behind when no Job ever owned them.
 *
 * A trimmed copy of paperclip-adapter-claude-k8s/src/server/secret-sweep.ts (BLO-21857), which
 * explains each check. The trees are vendored separately, so they cannot share a module. This
 * adapter replaces a leftover Secret instead of adopting it, so it needs no launch-at annotation.
 */
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import type * as k8s from "@kubernetes/client-node";

export const SWEEP_AGE_FLOOR_MS = 15 * 60_000;
export const SWEEP_INTERVAL_MS = 5 * 60_000;
export const SWEEP_TIMEOUT_MS = 15_000;

const LABEL_SELECTOR =
  "app.kubernetes.io/managed-by=paperclip,paperclip.io/adapter-type=opencode_k8s,paperclip.io/run-id";
const RUN_SECRET_SUFFIX = /-(prompt|env|mcp|shared-docs)$/;

export interface SweepOptions {
  namespace: string;
  kubeconfigPath?: string;
  coreApi: Pick<k8s.CoreV1Api, "listNamespacedSecret" | "deleteNamespacedSecret">;
  batchApi: Pick<k8s.BatchV1Api, "readNamespacedJob">;
  onLog: AdapterExecutionContext["onLog"];
}

const statusOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

const unless404 = <T>(fallback: T) => (err: unknown): T => {
  if (statusOf(err) === 404) return fallback;
  throw err;
};

export const K8S_CALL_TIMEOUT_MS = 15_000;

// The hung call is abandoned, not cancelled: a write may still land. `timedOut` marks that case.
export async function withK8sTimeout<T>(operation: Promise<T>, ms = K8S_CALL_TIMEOUT_MS): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(Object.assign(new Error(`Kubernetes API call timed out after ${ms / 1000}s`), { timedOut: true }));
    }, ms);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

// Throws on a timeout, and on anything but a success or a 404. Bounded: callers hold the creation mutex.
export const jobExists = (batchApi: SweepOptions["batchApi"], jobName: string, namespace: string): Promise<boolean> =>
  withK8sTimeout(batchApi.readNamespacedJob({ name: jobName, namespace }))
    .then(() => true, unless404(false));

// Only a 404 proves the Job is gone.
export const jobIsGone = (batchApi: SweepOptions["batchApi"], jobName: string, namespace: string): Promise<boolean> =>
  jobExists(batchApi, jobName, namespace).then((exists) => !exists, () => false);

/**
 * Creates a run Secret, replacing one an earlier attempt of the same run left behind: the server
 * retries a gateway timeout under the same run id, after a create that may have landed.
 * Records in `created` the uid of a Secret made under a free name, for a failing caller to delete.
 * A reclaimed name is not recorded: a sibling execution may share it, so it is left to the sweep.
 * Nor is a Secret returned without a uid: a delete by name alone could hit a sibling's.
 */
export async function createRunSecret(
  coreApi: Pick<k8s.CoreV1Api, "createNamespacedSecret" | "readNamespacedSecret" | "deleteNamespacedSecret">,
  batchApi: SweepOptions["batchApi"],
  body: k8s.V1Secret,
  created: Map<string, string>,
): Promise<void> {
  const { name, namespace, labels } = body.metadata as { name: string; namespace: string; labels?: Record<string, string> };
  try {
    const secret = await withK8sTimeout(coreApi.createNamespacedSecret({ namespace, body }));
    if (secret.metadata?.uid) created.set(name, secret.metadata.uid);
  } catch (err) {
    if (statusOf(err) !== 409) throw err;
    const jobName = name.replace(RUN_SECRET_SUFFIX, "");
    // An earlier attempt may have reached the Job, so a failed read invites a retry only if the Job is gone.
    const unproven = async (readErr: unknown): Promise<never> => {
      if (await jobIsGone(batchApi, jobName, namespace)) throw readErr;
      throw Object.assign(readErr as object, { runHasJob: true });
    };
    // A 409 from a write below means another execution holds this Secret, and may create the Job.
    const contended = (writeErr: unknown): never => {
      if (statusOf(writeErr) === 409) Object.assign(writeErr as object, { runHasJob: true });
      throw writeErr;
    };
    // Read errors propagate: the server's same-run retry matches on a timeout's text, not on a 409.
    const found = (await withK8sTimeout(coreApi.readNamespacedSecret({ name, namespace }))
      .catch(unless404(undefined))
      .catch(unproven))?.metadata;
    if (found) {
      const sameRun = ["paperclip.io/run-id", "paperclip.io/adapter-type"].every(
        (key) => labels?.[key] !== undefined && found.labels?.[key] === labels[key],
      );
      if (!sameRun) throw err;
    }
    // This run has a Job, which may have done the work: flagged so the caller does not invite a retry.
    if (found?.ownerReferences?.length || (await jobExists(batchApi, jobName, namespace).catch(unproven))) {
      throw Object.assign(err as object, { runHasJob: true });
    }
    if (found) {
      await withK8sTimeout(coreApi.deleteNamespacedSecret({
        name,
        namespace,
        body: { preconditions: { resourceVersion: found.resourceVersion } },
      }))
        .catch(unless404(undefined))
        .catch(contended);
    }
    await withK8sTimeout(coreApi.createNamespacedSecret({ namespace, body })).catch(contended);
  }
}

export async function sweepOrphanedRunSecrets({ namespace, coreApi, batchApi, onLog }: SweepOptions): Promise<void> {
  const secrets = await coreApi.listNamespacedSecret({ namespace, labelSelector: LABEL_SELECTOR });
  for (const { metadata } of secrets.items) {
    const { name, resourceVersion, creationTimestamp } = metadata ?? {};
    if (!name || !resourceVersion || !creationTimestamp || !RUN_SECRET_SUFFIX.test(name)) continue;
    if (metadata?.ownerReferences?.length || metadata?.deletionTimestamp) continue;
    // Negated so an unreadable timestamp (NaN) keeps the Secret.
    if (!(Date.now() - new Date(creationTimestamp).getTime() >= SWEEP_AGE_FLOOR_MS)) continue;
    if (!(await jobIsGone(batchApi, name.replace(RUN_SECRET_SUFFIX, ""), namespace))) continue;
    try {
      await coreApi.deleteNamespacedSecret({ name, namespace, body: { preconditions: { resourceVersion } } });
      await onLog("stdout", `[paperclip] Swept ownerless Secret ${name} (no owning Job)\n`);
    } catch (err) {
      // Already gone, or changed since the list: the precondition did its job.
      if (statusOf(err) === 404 || statusOf(err) === 409) {
        await onLog("stdout", `[paperclip] Skipped ownerless Secret ${name}: already gone or changed\n`);
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      await onLog("stderr", `[paperclip] Failed to sweep ownerless Secret ${name}: ${msg}\n`);
    }
  }
}

const lastSweptAt = new Map<string, number>();

/**
 * At most one sweep per kubeconfig and namespace per interval in this process. Never throws, and never holds the run past the
 * timeout (a hung API call is abandoned, not cancelled).
 * shortcut: runs only when an opencode_k8s run starts; give it a timer if orphans outlive quiet periods.
 */
export async function maybeSweepOrphanedRunSecrets(opts: SweepOptions): Promise<void> {
  const key = `${opts.kubeconfigPath ?? ""}\n${opts.namespace}`;
  if (Date.now() - (lastSweptAt.get(key) ?? 0) < SWEEP_INTERVAL_MS) return;
  lastSweptAt.set(key, Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      sweepOrphanedRunSecrets(opts),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${SWEEP_TIMEOUT_MS}ms`)), SWEEP_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Not awaited: a log sink that never settles must not hold the run either.
    void Promise.resolve(opts.onLog("stderr", `[paperclip] Orphan-secret sweep failed (non-fatal): ${msg}\n`))
      .catch(() => {});
  } finally {
    clearTimeout(timer);
  }
}
