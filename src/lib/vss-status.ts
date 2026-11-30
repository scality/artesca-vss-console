// Whether VSS is running, read live: the box's GPU mode (src/lib/box-mode.ts)
// and the readiness of the VSS GPU workloads from the Kubernetes API. The
// definition and the states are in src/lib/vss-status-shared.ts.
//
// The workloads are the two VSS GPU workloads the AI Factory's switch scales:
// the VLM Deployment and the VST recorder. Per-camera recording, ingestion and
// VLM state come from those two. The switch's third workload, the KV-cache
// demo's vLLM, is not part of VSS — /kvcache labels its own data as demo data
// when that vLLM does not answer — so a KV-cache vLLM that is down does not
// hide the cameras.
//
// RBAC: `get` on the VLM Deployment (console-reader's cluster-wide deployments
// read) and on the recorder StatefulSet (a resourceNames-scoped rule in
// console-reader, k8s/01-rbac.yaml). A 403 reads as `unknown` with the reason.

import "server-only";
import { CLUSTER } from "@/lib/cluster-refs";
import { getBoxMode, switchOwnedWorkloads, type WorkloadRef } from "@/lib/box-mode";
import { isBoxPaused, type BoxMode } from "@/lib/box-mode-shared";
import { classifyVss, type VssStatus, type VssWorkload } from "@/lib/vss-status-shared";

export type { VssStatus, VssState, VssWorkload } from "@/lib/vss-status-shared";

/** Reuse a read this long. The client polls every 15 s; a switch takes minutes. */
export const VSS_STATUS_TTL_MS = 5_000;
/** A workload read that has not answered by then counts as unreadable. */
export const VSS_WORKLOAD_READ_TIMEOUT_MS = 3_000;

/** The VSS GPU workloads, in this console's names: the switch-owned set
 *  without the KV-cache demo's vLLM. Derived from CLUSTER through
 *  switchOwnedWorkloads(), so an override (VSS_NAMESPACE, …) moves them too. */
export function vssWorkloads(): WorkloadRef[] {
  const kv = (CLUSTER as { kvcache?: { vllmNamespace?: string; vllmDeployment?: string } } | undefined)?.kvcache;
  return switchOwnedWorkloads().filter((w) => !(w.namespace === kv?.vllmNamespace && w.name === kv?.vllmDeployment));
}

/** Reads one workload: resolves to the object (anything with `spec`/`status`),
 *  rejects with the API error. */
export type WorkloadReader = (w: WorkloadRef) => Promise<unknown>;

async function k8sReadWorkload(w: WorkloadRef): Promise<unknown> {
  const { appsV1 } = await import("@/lib/k8s");
  return w.kind === "StatefulSet"
    ? appsV1().readNamespacedStatefulSet({ name: w.name, namespace: w.namespace })
    : appsV1().readNamespacedDeployment({ name: w.name, namespace: w.namespace });
}

function readError(err: unknown, w: WorkloadRef): string {
  const e = (err ?? {}) as { code?: unknown; statusCode?: unknown; response?: { statusCode?: unknown }; message?: unknown };
  const status = [e.code, e.statusCode, e.response?.statusCode].find((v): v is number => typeof v === "number");
  const what = `${w.kind.toLowerCase()} ${w.namespace}/${w.name}`;
  if (status === 404) return "not found";
  if (status === 403) return `forbidden: the console's ServiceAccount cannot get ${what}`;
  const msg = err instanceof Error ? err.message : typeof e.message === "string" ? e.message : String(err);
  return `could not read: ${msg.slice(0, 200)}`;
}

/** Map what the API returned for a workload. Pure. */
export function parseWorkload(obj: unknown, w: WorkloadRef): VssWorkload {
  const o = (obj ?? {}) as { spec?: { replicas?: unknown }; status?: { readyReplicas?: unknown } };
  // spec.replicas defaults to 1 in the API; an object without it is a 1-replica workload.
  const replicas = typeof o.spec?.replicas === "number" ? o.spec.replicas : 1;
  const ready = typeof o.status?.readyReplicas === "number" ? o.status.readyReplicas : 0;
  return { ...w, replicas, ready, error: null };
}

async function readOne(w: WorkloadRef, read: WorkloadReader, timeoutMs: number): Promise<VssWorkload> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    return parseWorkload(await Promise.race([read(w), timeout]), w);
  } catch (err) {
    return { ...w, replicas: null, ready: null, error: readError(err, w) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One uncached read. Never throws. */
export async function readVssStatus(
  opts: { reader?: WorkloadReader; boxMode?: () => Promise<BoxMode>; timeoutMs?: number } = {},
): Promise<VssStatus> {
  const boxMode = await (opts.boxMode ?? (() => getBoxMode()))();
  // In another GPU mode the workloads are at 0 by design: no need to read them.
  if (isBoxPaused(boxMode)) return classifyVss(boxMode, []);
  const read = opts.reader ?? k8sReadWorkload;
  const timeoutMs = opts.timeoutMs ?? VSS_WORKLOAD_READ_TIMEOUT_MS;
  const workloads = await Promise.all(vssWorkloads().map((w) => readOne(w, read, timeoutMs)));
  return classifyVss(boxMode, workloads);
}

// ─── the cached read ─────────────────────────────────────────────────────────

let cached: { at: number; value: VssStatus } | null = null;
let inflight: Promise<VssStatus> | null = null;
let injected: { reader?: WorkloadReader; boxMode?: () => Promise<BoxMode> } = {};

/** Whether VSS is running, cached for VSS_STATUS_TTL_MS. Concurrent callers
 *  share one read. Never throws. */
export async function getVssStatus(now: () => number = Date.now): Promise<VssStatus> {
  if (cached && now() - cached.at < VSS_STATUS_TTL_MS) return cached.value;
  if (inflight) return inflight;
  const p = readVssStatus(injected)
    .then((value) => {
      cached = { at: now(), value };
      return value;
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/** Tests: drop the cache and, optionally, replace the reads. */
export function resetVssStatusCache(opts: { reader?: WorkloadReader; boxMode?: () => Promise<BoxMode> } = {}): void {
  cached = null;
  inflight = null;
  injected = opts;
}
