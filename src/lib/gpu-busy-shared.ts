// Client-safe half of src/lib/gpu-busy.ts: the source type and the labels the
// UI puts on the busy figure and its secondaries.

export type GpuBusySource = "gr_engine" | "gpu_util";

export interface GpuBusyFields {
  /** 0–100. GR_ENGINE_ACTIVE × 100, or GPU_UTIL when `source` is "gpu_util". */
  busyPct: number;
  source: GpuBusySource;
  /** PIPE_TENSOR_ACTIVE × 100; null when the exporter does not emit it. */
  tensorPct: number | null;
  /** DCGM_FI_DEV_GPU_UTIL, 0–100; null when absent. Secondary only. */
  devUtilPct: number | null;
}

/** Name of the headline figure. A box without the PROF fields says so. */
export function busyLabel(source: GpuBusySource | undefined): string {
  return source === "gpu_util" ? "GPU util (GPU_UTIL, no PROF fields)" : "GPU busy";
}

/** The secondaries, e.g. "tensor 26% · GPU_UTIL 2%". GPU_UTIL is shown only
 *  when it is not already the headline. Empty when neither is known. */
export function busySecondary(g: {
  utilSource?: GpuBusySource;
  tensorPct?: number | null;
  devUtilPct?: number | null;
}): string {
  const parts: string[] = [];
  if (g.tensorPct != null) parts.push(`tensor ${Math.round(g.tensorPct)}%`);
  if (g.utilSource !== "gpu_util" && g.devUtilPct != null) {
    parts.push(`GPU_UTIL ${Math.round(g.devUtilPct)}%`);
  }
  return parts.join(" · ");
}
