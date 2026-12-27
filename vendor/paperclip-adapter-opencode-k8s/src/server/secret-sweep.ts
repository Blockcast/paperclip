/**
 * Ownerless-Secret sweep (BLO-67741): collects run Secrets left behind when no Job ever owned them.
 *
 * A trimmed copy of paperclip-adapter-claude-k8s/src/server/secret-sweep.ts (BLO-21857), which
 * explains each check. The trees are vendored separately, so they cannot share a module. This
 * adapter never adopts a Secret, so it needs no launch-at annotation.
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
  coreApi: Pick<k8s.CoreV1Api, "listNamespacedSecret" | "deleteNamespacedSecret">;
  batchApi: Pick<k8s.BatchV1Api, "readNamespacedJob">;
  onLog: AdapterExecutionContext["onLog"];
}

export async function sweepOrphanedRunSecrets({ namespace, coreApi, batchApi, onLog }: SweepOptions): Promise<void> {
  const secrets = await coreApi.listNamespacedSecret({ namespace, labelSelector: LABEL_SELECTOR });
  for (const { metadata } of secrets.items) {
    const { name, resourceVersion, creationTimestamp } = metadata ?? {};
    if (!name || !resourceVersion || !creationTimestamp || !RUN_SECRET_SUFFIX.test(name)) continue;
    if (metadata?.ownerReferences?.length || metadata?.deletionTimestamp) continue;
    // Negated so an unreadable timestamp (NaN) keeps the Secret.
    if (!(Date.now() - new Date(creationTimestamp).getTime() >= SWEEP_AGE_FLOOR_MS)) continue;
    try {
      await batchApi.readNamespacedJob({ name: name.replace(RUN_SECRET_SUFFIX, ""), namespace });
      continue;
    } catch (err) {
      // Only a 404 proves the Job is gone.
      if ((err as { code?: unknown }).code !== 404) continue;
    }
    try {
      await coreApi.deleteNamespacedSecret({ name, namespace, body: { preconditions: { resourceVersion } } });
      await onLog("stdout", `[paperclip] Swept ownerless Secret ${name} (no owning Job)\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await onLog("stderr", `[paperclip] Failed to sweep ownerless Secret ${name}: ${msg}\n`);
    }
  }
}

const lastSweptAt = new Map<string, number>();

/**
 * At most one sweep per namespace per interval in this process. Never throws, and never holds the run past the
 * timeout (a hung API call is abandoned, not cancelled).
 * shortcut: runs only when an opencode_k8s run starts; give it a timer if orphans outlive quiet periods.
 */
export async function maybeSweepOrphanedRunSecrets(opts: SweepOptions): Promise<void> {
  if (Date.now() - (lastSweptAt.get(opts.namespace) ?? 0) < SWEEP_INTERVAL_MS) return;
  lastSweptAt.set(opts.namespace, Date.now());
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
