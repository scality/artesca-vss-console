// Whether VSS is running — the one definition the pages that show live VSS
// state gate on. Shared by the server reader (src/lib/vss-status.ts),
// GET /api/vss-status and the client gate (src/components/VssGate.tsx). No
// server imports: client components import this file.
//
// VSS runs when the box is in `vss` mode AND every VSS GPU workload is ready
// (readyReplicas ≥ spec replicas ≥ 1). The mode alone is not enough: after a
// switch back to `vss` the workloads take minutes to be ready, and until then
// per-camera recording, ingestion and VLM state read as faults that are not.

import { isBoxPaused, pausedHeadline, type BoxMode } from "@/lib/box-mode-shared";

/**
 * - `running`:  mode `vss`, every VSS workload ready. Live status is true.
 * - `llm`:      the AI Factory has the box in another GPU mode (`llm` is the
 *               one it switches to); the VSS GPU workloads are at 0 by design.
 * - `starting`: mode `vss`, but a workload is not ready — VSS coming back after
 *               a switch, or still at 0 while a switch is under way.
 * - `unknown`:  a workload could not be read (forbidden, missing, timeout);
 *               `message` says which and why.
 */
export type VssState = "running" | "llm" | "starting" | "unknown";

export interface VssWorkload {
  kind: "Deployment" | "StatefulSet";
  namespace: string;
  name: string;
  /** spec.replicas; null when the workload could not be read. */
  replicas: number | null;
  /** status.readyReplicas (absent = 0); null when the workload could not be read. */
  ready: number | null;
  /** Why the read failed; null on a good read. */
  error: string | null;
}

export interface VssStatus {
  state: VssState;
  /** The box's GPU mode as the console reads it (`vss` when there is no record). */
  mode: string;
  /** One line naming the state and, when not running, what is not ready. */
  message: string;
  workloads: VssWorkload[];
}

/** How often the client gate re-asks. */
export const VSS_STATUS_POLL_MS = 15_000;

export function isWorkloadReady(w: VssWorkload): boolean {
  return w.error === null && w.replicas !== null && w.replicas >= 1 && (w.ready ?? 0) >= w.replicas;
}

/** `vss-rtvi-vlm 0/1`, or `vss-rtvi-vlm scaled to 0`. */
export function workloadReadiness(w: VssWorkload): string {
  if (w.replicas === 0) return `${w.name} scaled to 0`;
  return `${w.name} ${w.ready ?? 0}/${w.replicas ?? 0}`;
}

/** Classify a box mode and the workloads' readiness. Pure. */
export function classifyVss(boxMode: Pick<BoxMode, "mode">, workloads: VssWorkload[]): VssStatus {
  const mode = boxMode.mode;
  if (isBoxPaused(boxMode)) {
    return { state: "llm", mode, message: pausedHeadline(mode), workloads };
  }
  if (workloads.length === 0) {
    return { state: "unknown", mode, message: "VSS state unknown: no VSS workload is configured", workloads };
  }
  const unreadable = workloads.filter((w) => w.error !== null);
  const notReady = workloads.filter((w) => w.error === null && !isWorkloadReady(w));
  if (notReady.length > 0) {
    // All at 0 with the mode at vss: nothing is coming up — a switch to another
    // mode releasing them before it records the new mode, or someone scaled them.
    const stopped = notReady.every((w) => w.replicas === 0);
    const parts = [
      ...notReady.map(workloadReadiness),
      ...unreadable.map((w) => `${w.name} unreadable (${w.error})`),
    ];
    return {
      state: "starting",
      mode,
      message: `${stopped ? "VSS is not running" : "VSS is starting"}: ${parts.join(", ")}`,
      workloads,
    };
  }
  if (unreadable.length > 0) {
    return {
      state: "unknown",
      mode,
      message: `VSS state unknown: ${unreadable.map((w) => `${w.kind.toLowerCase()} ${w.namespace}/${w.name}: ${w.error}`).join("; ")}`,
      workloads,
    };
  }
  return { state: "running", mode, message: "VSS is running", workloads };
}
